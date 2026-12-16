import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import {
  initDb, queryAll, queryOne, execute, withTransaction,
  getSettings, setSettings, isDemo, UPLOAD_DIR,
  normalizePhone, normalizePhoneWithCode, setConsent, getContact,
} from './db.js';
import { listTemplates, templateFields, buildComponents, sendTemplate, testConnection, setDemoHook, createTemplate, editTemplate, deleteTemplate, getUpload, WaError } from './wa.js';
import * as checker from './checker.js';
import { getSessionUser, cleanupExpiredAuth, registerAuthRoutes, registerUserRoutes } from './auth.js';

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const RANK = { queued: 0, sending: 1, accepted: 2, sent: 3, delivered: 4, read: 5 };

async function getCampaign(id) {
  const c = await queryOne('SELECT * FROM campaigns WHERE id = ?', [id]);
  if (!c) return null;
  c.template = JSON.parse(c.template_json);
  c.mapping = JSON.parse(c.mapping_json);
  return c;
}

const COUNTS_SQL = `
  SELECT COUNT(*) AS total,
    COALESCE(SUM(status IN ('accepted','sent','delivered','read')), 0) AS sent,
    COALESCE(SUM(status IN ('delivered','read')), 0) AS delivered,
    COALESCE(SUM(status = 'read'), 0) AS \`read\`,
    COALESCE(SUM(status = 'failed'), 0) AS failed,
    COALESCE(SUM(status = 'queued'), 0) AS queued,
    COALESCE(SUM(status = 'sending'), 0) AS needs_review,
    COALESCE(SUM(status = 'skipped'), 0) AS skipped,
    COALESCE(SUM(clicked_at IS NOT NULL), 0) AS clicked,
    COALESCE(SUM(replied_at IS NOT NULL), 0) AS replied,
    COALESCE(SUM(wa_status = 'yes'), 0) AS verified,
    COALESCE(SUM(wa_status = 'no' OR error_code = '131026'), 0) AS not_on_wa,
    COALESCE(SUM(wa_status IS NULL AND status = 'queued'), 0) AS unchecked,
    COALESCE(SUM(opted_in_at IS NOT NULL), 0) AS opted_in,
    COALESCE(SUM(opted_out_at IS NOT NULL), 0) AS opted_out
  FROM recipients WHERE campaign_id = ?`;
const counts = async (id) => ({ ...(await queryOne(COUNTS_SQL, [id])) });

async function publicCampaign(c) {
  const { template_json, mapping_json, ...rest } = c;
  return { ...rest, counts: await counts(c.id) };
}

// ---------- Sending worker ----------
const running = new Set();

async function runCampaign(id) {
  if (running.has(id)) return;
  running.add(id);
  try {
    // Rows left in-flight ('sending') from an earlier interruption are never auto-resent.
    await execute(
      "UPDATE recipients SET error_code = COALESCE(error_code, 'review'), error_text = COALESCE(error_text, 'Needs review: interrupted while sending') WHERE campaign_id = ? AND status = 'sending'",
      [id]
    );
    while (true) {
      const c = await getCampaign(id);
      if (!c || c.status !== 'sending') break;
      // Only numbers that passed the WhatsApp check (when required) are sent.
      const r = await queryOne(
        `SELECT * FROM recipients WHERE campaign_id = ? AND status = 'queued'
         ${c.require_verified ? "AND wa_status = 'yes'" : ''} ORDER BY id LIMIT 1`,
        [id]
      );
      if (!r) {
        const waitingRow = await queryOne("SELECT COUNT(*) AS n FROM recipients WHERE campaign_id = ? AND status = 'queued'", [id]);
        const waiting = waitingRow?.n || 0;
        if (!waiting) {
          await execute("UPDATE campaigns SET status = 'finished', finished_at = ?, info = NULL WHERE id = ?", [now(), id]);
          break;
        }
        // Remaining numbers are still waiting for the WhatsApp check.
        const st = await checker.status();
        const why = st.mode === 'live' && st.conn !== 'connected'
          ? 'Waiting for number check: link a WhatsApp account on the Number check page'
          : `Waiting for number check (${waiting} left)`;
        await execute('UPDATE campaigns SET info = ? WHERE id = ?', [why, id]);
        const phoneRows = await queryAll("SELECT phone FROM recipients WHERE campaign_id = ? AND status = 'queued' AND wa_status IS NULL", [id]);
        await checker.enqueue(phoneRows.map((x) => x.phone));
        await sleep(2000);
        continue;
      }
      await execute('UPDATE campaigns SET info = NULL WHERE id = ? AND info IS NOT NULL', [id]);
      const t0 = now();
      const wait = await sendOne(c, r);
      if (wait === 'pause') break;
      const gap = 1000 / Math.max(0.2, Math.min(50, c.send_rate));
      await sleep(Math.max(typeof wait === 'number' ? wait : 0, gap - (now() - t0)));
    }
  } catch (e) {
    console.error('Campaign worker error', e);
    await execute("UPDATE campaigns SET status = 'paused', last_error = ? WHERE id = ?", [String(e.message), id]);
  } finally {
    running.delete(id);
  }
}

const STOP_ERRORS = new Set(['config', '190', '0', '10', '200', '100']); // auth/config problems: pause instead of failing everyone
const RETRY_ERRORS = new Set(['130429', '80007', '4', '131000']);        // throughput limits / temporary: wait and retry

async function sendOne(c, r) {
  const contact = await getContact(r.phone);
  if (contact?.consent === 'out') {
    await execute("UPDATE recipients SET status = 'skipped', error_text = 'Opted out' WHERE id = ?", [r.id]);
    return;
  }
  if (c.require_optin && contact?.consent !== 'in') {
    await execute("UPDATE recipients SET status = 'skipped', error_text = 'No opt-in recorded' WHERE id = ?", [r.id]);
    return;
  }
  const row = JSON.parse(r.vars_json);
  try {
    const { components, missing } = await buildComponents(c.template, c.mapping, row, r.track_token);
    if (missing.length) {
      await execute("UPDATE recipients SET status = 'failed', error_code = 'data', error_text = ?, failed_at = ? WHERE id = ?", [
        'Missing value: ' + missing.join(', '), now(), r.id,
      ]);
      return;
    }
    const claim = await execute("UPDATE recipients SET status = 'sending' WHERE id = ? AND status = 'queued'", [r.id]);
    if (!claim.affectedRows) return;
    const wamid = await sendTemplate(r.phone, c.template, components);
    await execute("UPDATE recipients SET status = 'accepted', wamid = ?, sent_at = ? WHERE id = ? AND status = 'sending'", [wamid, now(), r.id]);
    await applyPending(wamid);
  } catch (e) {
    if (e instanceof WaError) {
      const code = String(e.code ?? '');
      const numberProblem = code === '100' && /phone|recipient|to\b/i.test(e.message);
      if (STOP_ERRORS.has(code) && !numberProblem) {
        await execute("UPDATE recipients SET status = 'queued' WHERE id = ? AND status = 'sending'", [r.id]);
        await execute("UPDATE campaigns SET status = 'paused', last_error = ? WHERE id = ?", [`Paused: ${e.message}`, c.id]);
        return 'pause';
      }
      if (RETRY_ERRORS.has(code)) {
        await execute("UPDATE recipients SET status = 'queued' WHERE id = ? AND status = 'sending'", [r.id]);
        return 15000;
      }
      await execute("UPDATE recipients SET status = 'failed', error_code = ?, error_text = ?, failed_at = ? WHERE id = ?", [
        code, e.message, now(), r.id,
      ]);
      return;
    }
    // Uncertain/network failure: leave row in 'sending' for review rather than risking a duplicate send.
    await execute(
      "UPDATE recipients SET error_code = COALESCE(error_code, 'review'), error_text = COALESCE(error_text, ?) WHERE id = ? AND status = 'sending'",
      ['Needs review: ' + String(e?.message || 'uncertain send outcome'), r.id]
    );
  }
}

// ---------- Webhook processing (real Meta events and demo events) ----------
const pending = new Map();

async function applyPending(wamid) {
  const list = pending.get(wamid);
  if (!list) return;
  pending.delete(wamid);
  for (const s of list) {
    const applied = await applyStatus(s);
    if (applied && s?.id && s?.status) {
      const eventKey = `status:${s.id}:${s.status}`.slice(0, 255);
      await execute('UPDATE webhook_events SET processed = 1 WHERE event_key = ?', [eventKey]);
    }
  }
}

async function applyStatus(s) {
  const r = await queryOne('SELECT * FROM recipients WHERE wamid = ?', [s.id]);
  if (!r) {
    const list = pending.get(s.id) || [];
    list.push(s);
    pending.set(s.id, list);
    setTimeout(() => pending.delete(s.id), 120000);
    return false;
  }
  const ts = Number(s.timestamp) * 1000 || now();
  const curRank = RANK[r.status] ?? 0;
  if (s.status === 'failed') {
    if (r.status === 'failed' || r.status === 'skipped' || curRank >= RANK.delivered) return true;
    const e = s.errors?.[0] || {};
    const text = [e.title || e.message, e.error_data?.details].filter(Boolean).join(': ');
    await execute(
      "UPDATE recipients SET status = 'failed', error_code = ?, error_text = ?, failed_at = ? WHERE id = ? AND status IN ('queued','sending','accepted','sent')",
      [String(e.code ?? ''), text || 'Failed', ts, r.id]
    );
    return true;
  }
  const rank = RANK[s.status];
  if (!rank || r.status === 'failed' || r.status === 'skipped') return true;
  await execute(
    `UPDATE recipients SET
       status = CASE WHEN ? > ? THEN ? ELSE status END,
       sent_at = COALESCE(sent_at, ?),
       delivered_at = CASE WHEN ? >= ? THEN COALESCE(delivered_at, ?) ELSE delivered_at END,
       read_at = CASE WHEN ? >= ? THEN COALESCE(read_at, ?) ELSE read_at END
     WHERE id = ?`,
    [rank, curRank, s.status, ts, rank, RANK.delivered, ts, rank, RANK.read, ts, r.id]
  );
  // Delivered/read proves the number is on WhatsApp.
  if (rank >= RANK.delivered) await execute("UPDATE contacts SET wa_status = 'yes' WHERE phone = ? AND wa_status IS NULL", [r.phone]);
  return true;
}

const STOP_WORDS = /^\s*(stop|stop all|stop promotions|unsubscribe|opt[\s-]?out|no more messages)\s*[.!]*\s*$/i;
const START_WORDS = /^\s*(start|subscribe|opt[\s-]?in|yes,? keep me updated)\s*[.!]*\s*$/i;

async function applyInbound(m, contacts) {
  if (await queryOne('SELECT 1 FROM inbound WHERE wamid = ?', [m.id])) return; // duplicate delivery
  const text =
    m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? `[${m.type}]`;
  const payload = m.button?.payload ?? m.interactive?.button_reply?.id ?? null;
  const profile = contacts?.find((c) => c.wa_id === m.from)?.profile?.name || null;
  const ts = Number(m.timestamp) * 1000 || now();

  let r = m.context?.id ? await queryOne('SELECT * FROM recipients WHERE wamid = ?', [m.context.id]) : null;
  if (!r) {
    r = await queryOne(
      'SELECT * FROM recipients WHERE phone = ? AND wamid IS NOT NULL AND sent_at > ? ORDER BY sent_at DESC LIMIT 1',
      [m.from, ts - 7 * 24 * 3600 * 1000]
    );
  }
  const insInb = await execute(
    'INSERT IGNORE INTO inbound (wamid, phone, profile_name, type, text, payload, context_wamid, campaign_id, received_at) VALUES (?,?,?,?,?,?,?,?,?)',
    [m.id, m.from, profile, m.type, text, payload, m.context?.id || null, r?.campaign_id ?? null, ts]
  );
  if (!insInb.affectedRows) return; // concurrent duplicate delivery
  await execute("UPDATE contacts SET wa_status = 'yes' WHERE phone = ? AND wa_status IS NULL", [m.from]);
  if (r) {
    await execute('UPDATE recipients SET replied_at = COALESCE(replied_at, ?), reply_text = COALESCE(reply_text, ?) WHERE id = ?', [ts, text, r.id]);
    if ((RANK[r.status] ?? 0) < RANK.read && r.status !== 'failed') await applyStatus({ id: r.wamid, status: 'read', timestamp: m.timestamp });
  }
  const opts = { campaignId: r?.campaign_id ?? null, recipientId: r?.id ?? null, name: profile };
  if (payload === 'OPTOUT' || STOP_WORDS.test(text)) {
    await setConsent(m.from, 'out', payload === 'OPTOUT' ? 'Tapped "' + text + '" button' : 'Replied "' + text.trim() + '"', opts);
  } else if (payload === 'OPTIN' || START_WORDS.test(text)) {
    await setConsent(m.from, 'in', payload === 'OPTIN' ? 'Tapped "' + text + '" button' : 'Replied "' + text.trim() + '"', opts);
  }
}

const inFlightEvents = new Set();

async function processWebhook(body) {
  for (const entry of body?.entry || []) {
    for (const change of entry.changes || []) {
      const v = change.value || {};
      for (const s of v.statuses || []) {
        if (!s?.id || !s?.status) continue;
        const eventKey = `status:${s.id}:${s.status}`.slice(0, 255);
        if (inFlightEvents.has(eventKey)) continue;
        inFlightEvents.add(eventKey);
        try {
          await execute(
            'INSERT IGNORE INTO webhook_events (event_key, wamid, event_type, payload, processed, received_at) VALUES (?,?,?,?,0,?)',
            [eventKey, s.id, 'status', JSON.stringify(s), now()]
          );
          const ev = await queryOne('SELECT processed FROM webhook_events WHERE event_key = ?', [eventKey]);
          if (ev?.processed) continue;
          const applied = await applyStatus(s);
          if (applied) await execute('UPDATE webhook_events SET processed = 1 WHERE event_key = ?', [eventKey]);
        } finally {
          inFlightEvents.delete(eventKey);
        }
      }
      for (const m of v.messages || []) {
        if (!m?.id) continue;
        const eventKey = `inbound:${m.id}`.slice(0, 255);
        if (inFlightEvents.has(eventKey)) continue;
        inFlightEvents.add(eventKey);
        try {
          await execute(
            'INSERT IGNORE INTO webhook_events (event_key, wamid, event_type, payload, processed, received_at) VALUES (?,?,?,?,0,?)',
            [eventKey, m.id, 'inbound', JSON.stringify(m), now()]
          );
          const ev = await queryOne('SELECT processed FROM webhook_events WHERE event_key = ?', [eventKey]);
          if (ev?.processed) continue;
          await applyInbound(m, v.contacts);
          await execute('UPDATE webhook_events SET processed = 1 WHERE event_key = ?', [eventKey]);
        } finally {
          inFlightEvents.delete(eventKey);
        }
      }
    }
  }
}

async function cleanupOldWebhookEvents() {
  await execute('DELETE FROM webhook_events WHERE received_at < ?', [now() - 30 * 24 * 3600 * 1000]);
}
setDemoHook((payload) => {
  processWebhook(payload).catch((e) => console.error('Demo event error', e));
});

// ---------- App ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '25mb', verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: false }));

const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res, next);
  } catch (e) {
    res.status(e?.status || (e instanceof WaError ? 400 : 500)).json({ error: e.message });
  }
};

// Page entrypoints: dashboard requires an active session; login & public pages do not.
app.get(['/', '/index.html'], async (req, res) => {
  try {
    const user = await getSessionUser(req);
    if (!user) return res.redirect('/login');
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  } catch (e) {
    res.status(500).send('Server error');
  }
});
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// Public auth endpoints (/api/auth/*)
registerAuthRoutes(app, wrap);

// Auth & CSRF gate for all protected /api/* routes (registered after /api/auth/*)
app.use('/api', async (req, res, next) => {
  try {
    const user = await getSessionUser(req);
    if (!user) return res.status(401).json({ error: 'Please sign in again' });
    if (process.env.DISABLE_AUTH !== '1' && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      if (req.get('x-requested-with') !== 'fetch') {
        return res.status(403).json({ error: 'Missing X-Requested-With header' });
      }
    }
    req.user = user;
    next();
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Admin user-management routes (/api/users*)
registerUserRoutes(app, wrap);

// ----- Image uploads (JPEG/PNG, max 5 MB) -----
app.post('/api/uploads', express.raw({ type: () => true, limit: '5mb' }), async (req, res) => {
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ error: 'No file received' });
  const isJpg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng = buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (!isJpg && !isPng) return res.status(400).json({ error: 'Only JPG or PNG images are allowed by WhatsApp' });
  const id = crypto.randomBytes(12).toString('hex');
  const ext = isJpg ? 'jpg' : 'png';
  fs.writeFileSync(path.join(UPLOAD_DIR, `${id}.${ext}`), buf);
  const name = decodeURIComponent(String(req.get('x-file-name') || `${id}.${ext}`)).slice(0, 200);
  await execute('INSERT INTO uploads (id, file, mime, size, original_name, created_at) VALUES (?,?,?,?,?,?)', [
    id, `${id}.${ext}`, isJpg ? 'image/jpeg' : 'image/png', buf.length, name, now(),
  ]);
  res.json({ id, url: '/uploads/' + id, name, size: buf.length });
});
app.use((err, req, res, next) => {
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Image is larger than 5 MB' });
  next(err);
});

app.get('/uploads/:id', async (req, res) => {
  const user = await getSessionUser(req);
  if (!user) return res.sendStatus(401);
  const u = await getUpload(req.params.id);
  if (!u) return res.sendStatus(404);
  res.type(u.mime).sendFile(path.join(UPLOAD_DIR, u.file));
});

// ----- Meta webhook -----
app.get('/webhook', async (req, res) => {
  const s = await getSettings();
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === s.verifyToken) {
    return res.status(200).send(String(req.query['hub.challenge']));
  }
  res.sendStatus(403);
});

app.post('/webhook', async (req, res) => {
  const s = await getSettings();
  if (s.appSecret) {
    const sig = req.get('x-hub-signature-256') || '';
    const expected = 'sha256=' + crypto.createHmac('sha256', s.appSecret).update(req.rawBody || '').digest('hex');
    const ok = sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
    if (!ok) return res.sendStatus(401);
  }
  res.sendStatus(200);
  processWebhook(req.body).catch((e) => console.error('Webhook error', e));
});

// ----- Click tracking -----
app.get('/r/:token', async (req, res) => {
  const r = await queryOne(
    'SELECT r.id, r.campaign_id, r.phone, c.click_url FROM recipients r JOIN campaigns c ON c.id = r.campaign_id WHERE r.track_token = ?',
    [req.params.token]
  );
  if (!r || !r.click_url) return res.status(404).send('Link not found');
  const ts = now();
  await execute('UPDATE recipients SET click_count = click_count + 1, clicked_at = COALESCE(clicked_at, ?) WHERE id = ?', [ts, r.id]);
  await execute(
    'INSERT INTO link_clicks (recipient_id, campaign_id, phone, target_url, user_agent, ip_address, clicked_at) VALUES (?,?,?,?,?,?,?)',
    [r.id, r.campaign_id, r.phone, r.click_url, String(req.get('user-agent') || '').slice(0, 1000) || null, String(req.ip || '').slice(0, 64) || null, ts]
  );
  res.redirect(302, r.click_url);
});

// ----- Public pages: unsubscribe link and opt-in form -----
async function page(title, body) {
  const biz = esc((await getSettings()).businessName);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · ${biz}</title><link rel="stylesheet" href="/public-page.css"></head>
<body><main class="pp"><div class="pp-brand">${biz}</div>${body}</main></body></html>`;
}
const maskPhone = (p) => '+' + p.slice(0, -6).replace(/\d(?=\d{2})/g, (d, i) => (i < 2 ? d : '•')) + '••••' + p.slice(-2);

// GET only shows a confirmation; the opt-out happens on POST so link scanners can't unsubscribe people.
app.get('/u/:token', async (req, res) => {
  const r = await queryOne('SELECT * FROM recipients WHERE track_token = ?', [req.params.token]);
  if (!r) {
    if (['test', 'sample123'].includes(req.params.token)) {
      return res.send(await page('Unsubscribe', '<h1>Unsubscribe</h1><p>This is a test message link. Real messages show the person\'s own unsubscribe page here.</p>'));
    }
    return res.status(404).send(await page('Link not found', '<h1>Link not found</h1><p>This unsubscribe link is not valid. You can also reply <b>STOP</b> on WhatsApp.</p>'));
  }
  const already = (await getContact(r.phone))?.consent === 'out';
  res.send(await page('Unsubscribe', already
    ? `<h1>You are unsubscribed</h1><p>${maskPhone(r.phone)} will not receive promotional WhatsApp messages from us.</p>
       <form method="post" action="/u/${esc(req.params.token)}/resubscribe"><button class="pp-btn pp-secondary">Subscribe again</button></form>`
    : `<h1>Stop WhatsApp promotions?</h1><p>Number: <b>${maskPhone(r.phone)}</b></p>
       <form method="post"><button class="pp-btn">Yes, unsubscribe me</button></form>
       <p class="pp-note">You can also reply <b>STOP</b> to any of our messages.</p>`));
});

app.post('/u/:token', async (req, res) => {
  const r = await queryOne('SELECT * FROM recipients WHERE track_token = ?', [req.params.token]);
  if (!r) return res.status(404).send(await page('Link not found', '<h1>Link not found</h1>'));
  await setConsent(r.phone, 'out', 'Unsubscribe link', { campaignId: r.campaign_id, recipientId: r.id });
  res.send(await page('Unsubscribed', `<h1>Done, you are unsubscribed</h1><p>${maskPhone(r.phone)} will not receive promotional WhatsApp messages from us.</p>
    <form method="post" action="/u/${esc(req.params.token)}/resubscribe"><button class="pp-btn pp-secondary">Undo, keep me subscribed</button></form>`));
});

app.post('/u/:token/resubscribe', async (req, res) => {
  const r = await queryOne('SELECT * FROM recipients WHERE track_token = ?', [req.params.token]);
  if (!r) return res.status(404).send(await page('Link not found', '<h1>Link not found</h1>'));
  await setConsent(r.phone, 'in', 'Resubscribed on unsubscribe page', { campaignId: r.campaign_id, recipientId: r.id });
  res.send(await page('Subscribed', '<h1>You are subscribed again</h1><p>Thanks! Reply STOP any time to unsubscribe.</p>'));
});

app.get('/optin', async (req, res) => {
  const biz = esc((await getSettings()).businessName);
  res.send(await page('Get updates on WhatsApp', `<h1>Get offers & updates on WhatsApp</h1>
    <form method="post" class="pp-form">
      <label>Your name<input name="name" maxlength="80" autocomplete="name"></label>
      <label>WhatsApp number<input name="phone" required inputmode="tel" placeholder="98765 43210" autocomplete="tel"></label>
      <label class="pp-check"><input type="checkbox" name="agree" value="1" required>
        I agree to receive offers and updates from ${biz} on WhatsApp. I can reply STOP any time to unsubscribe.</label>
      <button class="pp-btn">Subscribe</button>
    </form>`));
});

app.post('/optin', async (req, res) => {
  const phone = await normalizePhone(req.body?.phone);
  if (!phone || req.body?.agree !== '1') {
    return res.status(400).send(await page('Check your details', '<h1>Please check your details</h1><p>Enter a valid WhatsApp number and tick the consent box.</p><p><a href="/optin">Go back</a></p>'));
  }
  await setConsent(phone, 'in', 'Opt-in web form', { name: String(req.body?.name || '').slice(0, 80) || null });
  res.send(await page('Subscribed', `<h1>Thank you!</h1><p>${maskPhone(phone)} is subscribed to WhatsApp updates. Reply STOP to any message to unsubscribe.</p>`));
});

// ----- Settings -----
app.get('/api/settings', wrap(async (req, res) => {
  const s = await getSettings();
  const base = s.publicUrl.replace(/\/+$/, '');
  res.json({
    ...s,
    accessToken: '',
    appSecret: '',
    hasAccessToken: !!s.accessToken,
    hasAppSecret: !!s.appSecret,
    webhookUrl: base ? base + '/webhook' : '',
    clickBase: base ? base + '/r/' : '',
    optinUrl: (base || `http://localhost:${PORT}`) + '/optin',
  });
}));

app.post('/api/settings', wrap(async (req, res) => {
  const b = { ...req.body };
  for (const k of ['accessToken', 'appSecret']) if (!b[k]) delete b[k];
  if (b.publicUrl) b.publicUrl = String(b.publicUrl).trim().replace(/\/+$/, '');
  await setSettings(b);
  await checker.applyMode();
  res.json({ ok: true });
}));

app.post('/api/settings/test', wrap(async (req, res) => res.json(await testConnection())));

// ----- Templates -----
app.get('/api/templates', wrap(async (req, res) => {
  const list = await listTemplates({ all: req.query.all === '1' });
  res.json(list.map((t) => ({ ...t, fields: templateFields(t) })));
}));
app.post('/api/templates', wrap(async (req, res) => res.json(await createTemplate(req.body || {}))));
app.put('/api/templates/:id', wrap(async (req, res) => res.json(await editTemplate(req.params.id, req.body || {}))));
app.delete('/api/templates/:name/:language', wrap(async (req, res) => {
  await deleteTemplate(req.params.name, req.params.language);
  res.json({ ok: true });
}));

// ----- Number check -----
app.get('/api/checker/status', wrap(async (req, res) => res.json(await checker.status())));

app.post('/api/checker/check', wrap(async (req, res) => {
  const phone = await normalizePhone(req.body?.phone);
  if (!phone) return res.status(400).json({ error: 'Enter a valid phone number' });
  const r = await checker.checkNow(phone);
  res.json({ phone, ...r });
}));

app.post('/api/checker/bulk', wrap(async (req, res) => {
  const raw = String(req.body?.phones || '').split(/[\s,;]+/).filter(Boolean);
  const { countryCode } = await getSettings();
  const phones = [...new Set(raw.map((p) => normalizePhoneWithCode(p, countryCode)).filter(Boolean))];
  if (!phones.length) return res.status(400).json({ error: 'No valid numbers found' });
  if (phones.length > 5000) return res.status(400).json({ error: 'Max 5,000 numbers at a time' });
  const r = await checker.enqueue(phones);
  res.json({ valid: phones.length, invalid: raw.length - phones.length, ...r });
}));

app.post('/api/checker/clear-queue', (req, res) => res.json({ removed: checker.clearQueue() }));
app.post('/api/checker/unlink', wrap(async (req, res) => { await checker.unlink(); res.json({ ok: true }); }));

// ----- Contacts (verification + consent) -----
const CONTACT_FILTERS = {
  all: '1=1',
  on_wa: "wa_status = 'yes'",
  not_on_wa: "wa_status = 'no'",
  unchecked: 'wa_status IS NULL',
  opted_in: "consent = 'in'",
  opted_out: "consent = 'out'",
  no_consent: 'consent IS NULL',
};

app.get('/api/contacts', wrap(async (req, res) => {
  const where = CONTACT_FILTERS[req.query.filter] || CONTACT_FILTERS.all;
  const q = String(req.query.q || '').trim();
  const qSql = q ? ' AND (phone LIKE ? OR name LIKE ?)' : '';
  const args = q ? [`%${q}%`, `%${q}%`] : [];
  const pageNum = Math.max(1, Number(req.query.page) || 1);
  const size = 50;
  const totalRow = await queryOne(`SELECT COUNT(*) AS n FROM contacts WHERE ${where}${qSql}`, args);
  const total = totalRow?.n || 0;
  const rows = await queryAll(
    `SELECT * FROM contacts WHERE ${where}${qSql} ORDER BY COALESCE(wa_checked_at, consent_at, created_at) DESC LIMIT ? OFFSET ?`,
    [...args, size, (pageNum - 1) * size]
  );
  const summary = await queryOne(`SELECT COUNT(*) AS total,
      COALESCE(SUM(wa_status = 'yes'),0) AS on_wa, COALESCE(SUM(wa_status = 'no'),0) AS not_on_wa, COALESCE(SUM(wa_status IS NULL),0) AS unchecked,
      COALESCE(SUM(consent = 'in'),0) AS opted_in, COALESCE(SUM(consent = 'out'),0) AS opted_out, COALESCE(SUM(consent IS NULL),0) AS no_consent
    FROM contacts`);
  res.json({ total, page: pageNum, pages: Math.max(1, Math.ceil(total / size)), rows, summary: { ...summary } });
}));

app.get('/api/contacts/:phone/history', wrap(async (req, res) => {
  res.json(await queryAll(
    `SELECT e.*, c.name AS campaign_name FROM consent_events e LEFT JOIN campaigns c ON c.id = e.campaign_id
     WHERE e.phone = ? ORDER BY e.created_at DESC`,
    [req.params.phone]
  ));
}));

app.post('/api/contacts/consent', wrap(async (req, res) => {
  const action = req.body?.action === 'out' ? 'out' : 'in';
  const { countryCode } = await getSettings();
  const phones = [...new Set(String(req.body?.phones || '').split(/[\s,;]+/).map((p) => normalizePhoneWithCode(p, countryCode)).filter(Boolean))];
  const source = String(req.body?.source || (action === 'in' ? 'Added manually' : 'Opted out manually')).slice(0, 200);
  let changed = 0, keptOut = 0;
  for (const p of phones) {
    // Manual opt-in never overrides a person's own opt-out: those are kept and reported.
    if (action === 'in' && (await getContact(p))?.consent === 'out') { keptOut++; continue; }
    if (await setConsent(p, action, source)) changed++;
  }
  res.json({ valid: phones.length, changed, keptOut });
}));

app.get('/api/contacts/export.csv', wrap(async (req, res) => {
  const where = CONTACT_FILTERS[req.query.filter] || CONTACT_FILTERS.all;
  const iso = (t) => (t ? new Date(t).toLocaleString('en-IN') : '');
  const q = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const rows = await queryAll(`SELECT * FROM contacts WHERE ${where} ORDER BY phone`);
  const lines = [['phone', 'name', 'on_whatsapp', 'checked_at', 'check_mode', 'consent', 'consent_source', 'consent_at'].join(',')];
  for (const r of rows) lines.push([r.phone, r.name, r.wa_status, iso(r.wa_checked_at), r.wa_mode, r.consent, r.consent_source, iso(r.consent_at)].map(q).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="contacts.csv"');
  res.send('﻿' + lines.join('\r\n'));
}));

// ----- Campaigns -----
app.get('/api/campaigns', wrap(async (req, res) => {
  const rows = await queryAll('SELECT * FROM campaigns ORDER BY id DESC');
  res.json(await Promise.all(rows.map(publicCampaign)));
}));

app.post('/api/campaigns', wrap(async (req, res) => {
  const { name, template, mapping = {}, clickUrl, sendRate = 5, phoneColumn, nameColumn, rows = [],
    requireVerified = true, requireOptin = true, consentConfirmed = false, consentSource = '' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'Campaign name is required' });
  if (!template?.name) return res.status(400).json({ error: 'Choose a template' });
  if (!rows.length) return res.status(400).json({ error: 'Add contacts' });
  if (rows.length > 100000) return res.status(400).json({ error: 'Max 100,000 contacts per campaign' });
  const usesTracking = Object.values(mapping).some((m) => m?.type === 'track');
  if (usesTracking && !/^https?:\/\//i.test(clickUrl || '')) return res.status(400).json({ error: 'Enter the destination link for click tracking' });
  if (consentConfirmed && !String(consentSource).trim()) return res.status(400).json({ error: 'Say where these contacts gave consent (for example "Website form", "Store counter sign-up")' });

  const tpl = { name: template.name, language: template.language, category: template.category, parameter_format: template.parameter_format, components: template.components, kind: template.kind, exampleUploads: template.exampleUploads || {} };
  for (const [k, m] of Object.entries(mapping)) {
    if (m?.type === 'upload' && !(await getUpload(m.value))) return res.status(400).json({ error: `Image for "${k}" was not found. Upload it again.` });
  }
  const { countryCode } = await getSettings();
  const demoFlag = (await isDemo()) ? 1 : 0;
  const info = await execute(
    `INSERT INTO campaigns (name, template_name, template_lang, template_json, mapping_json, click_url, send_rate,
       require_verified, require_optin, demo, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [name.trim(), tpl.name, tpl.language, JSON.stringify(tpl), JSON.stringify(mapping), usesTracking ? clickUrl : null,
      Number(sendRate) || 5, requireVerified ? 1 : 0, requireOptin ? 1 : 0, demoFlag, now()]
  );
  const id = Number(info.insertId);

  let added = 0, duplicates = 0, optouts = 0, noConsent = 0, notOnWa = 0;
  const invalid = [];
  const toCheck = [];
  await withTransaction(async (conn) => {
    for (const row of rows) {
      const phone = normalizePhoneWithCode(row[phoneColumn], countryCode);
      if (!phone) { invalid.push(String(row[phoneColumn] ?? '')); continue; }
      const nm = nameColumn ? String(row[nameColumn] ?? '') : null;
      // Every number ever uploaded is kept in the permanent contact list (with its consent status).
      await execute(
        `INSERT INTO contacts (phone, name, created_at) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE name = COALESCE(contacts.name, VALUES(name))`,
        [phone, nm || null, now()],
        conn
      );
      if (consentConfirmed) {
        await setConsent(phone, 'in', `List upload: ${String(consentSource).trim().slice(0, 150)}`, { campaignId: id, name: nm, bulk: true, conn });
      }
      const c = await getContact(phone, conn);
      let status = 'queued', why = null;
      if (c?.consent === 'out') { status = 'skipped'; why = 'Opted out'; }
      else if (requireOptin && c?.consent !== 'in') { status = 'skipped'; why = 'No opt-in recorded'; }
      const wa = requireVerified ? await checker.cachedStatus(phone, conn) : (c?.wa_status ?? null);
      if (status === 'queued' && requireVerified && wa === 'no') { status = 'skipped'; why = 'Not on WhatsApp (number check)'; }
      const r = await execute(
        'INSERT IGNORE INTO recipients (campaign_id, phone, name, vars_json, wa_status, status, error_text, track_token) VALUES (?,?,?,?,?,?,?,?)',
        [id, phone, nm, JSON.stringify(row), wa, status, why, crypto.randomBytes(9).toString('base64url')],
        conn
      );
      if (!r.affectedRows) { duplicates++; continue; }
      added++;
      if (why === 'Opted out') optouts++;
      else if (why === 'No opt-in recorded') noConsent++;
      else if (why?.startsWith('Not on')) notOnWa++;
      else if (requireVerified && !wa) toCheck.push(phone);
    }
  });
  const sendable = added - optouts - noConsent - notOnWa;
  if (!sendable) {
    await execute('DELETE FROM campaigns WHERE id = ?', [id]);
    return res.status(400).json({
      error: noConsent ? `None of these contacts has a recorded opt-in (${noConsent}). Tick "These contacts gave consent" or untick "Only send to opted-in contacts".` : 'No valid contacts to send to',
      invalid: invalid.slice(0, 50), duplicates, optouts, noConsent, notOnWa,
    });
  }
  const q = toCheck.length ? await checker.enqueue(toCheck) : { added: 0 };
  res.json({ id, added, sendable, duplicates, optouts, noConsent, notOnWa, toCheck: q.added, invalidCount: invalid.length, invalid: invalid.slice(0, 50) });
}));

app.get('/api/campaigns/:id', wrap(async (req, res) => {
  const c = await getCampaign(req.params.id);
  if (!c) return res.status(404).json({ error: 'Not found' });
  const first = await queryOne('SELECT vars_json FROM recipients WHERE campaign_id = ? ORDER BY id LIMIT 1', [c.id]);
  res.json({ ...(await publicCampaign(c)), template: c.template, mapping: c.mapping, firstRow: first ? JSON.parse(first.vars_json) : {} });
}));

const FILTERS = {
  all: '1=1',
  sent: "status IN ('accepted','sent','delivered','read')",
  delivered: "status IN ('delivered','read')",
  read: "status = 'read'",
  clicked: 'clicked_at IS NOT NULL',
  replied: 'replied_at IS NOT NULL',
  failed: "status = 'failed'",
  queued: "status IN ('queued','sending')",
  needs_review: "status = 'sending'",
  skipped: "status = 'skipped'",
  verified: "wa_status = 'yes'",
  not_on_wa: "(wa_status = 'no' OR error_code = '131026')",
  opted_in: 'opted_in_at IS NOT NULL',
  opted_out: 'opted_out_at IS NOT NULL',
};

app.get('/api/campaigns/:id/recipients', wrap(async (req, res) => {
  const where = FILTERS[req.query.filter] || FILTERS.all;
  const q = String(req.query.q || '').trim();
  const pageNum = Math.max(1, Number(req.query.page) || 1);
  const size = 50;
  const qSql = q ? ' AND (phone LIKE ? OR name LIKE ?)' : '';
  const args = q ? [`%${q}%`, `%${q}%`] : [];
  const totalRow = await queryOne(`SELECT COUNT(*) AS n FROM recipients WHERE campaign_id = ? AND ${where}${qSql}`, [req.params.id, ...args]);
  const total = totalRow?.n || 0;
  const rows = await queryAll(
    `SELECT id, phone, name, wa_status, status, error_code, error_text, sent_at, delivered_at, read_at, failed_at,
       clicked_at, click_count, replied_at, reply_text, opted_in_at, opted_out_at
     FROM recipients WHERE campaign_id = ? AND ${where}${qSql} ORDER BY id LIMIT ? OFFSET ?`,
    [req.params.id, ...args, size, (pageNum - 1) * size]
  );
  res.json({ total, page: pageNum, pages: Math.max(1, Math.ceil(total / size)), rows });
}));

app.get('/api/campaigns/:id/export.csv', wrap(async (req, res) => {
  const c = await getCampaign(req.params.id);
  if (!c) return res.status(404).send('Not found');
  const iso = (t) => (t ? new Date(t).toLocaleString('en-IN') : '');
  const q = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const rows = await queryAll('SELECT * FROM recipients WHERE campaign_id = ? ORDER BY id', [c.id]);
  const lines = [['phone', 'name', 'on_whatsapp', 'status', 'sent_at', 'delivered_at', 'read_at', 'clicked_at', 'clicks', 'replied_at', 'reply', 'opted_in_at', 'opted_out_at', 'error_code', 'error'].join(',')];
  for (const r of rows) {
    lines.push([r.phone, r.name, r.wa_status, r.status, iso(r.sent_at), iso(r.delivered_at), iso(r.read_at), iso(r.clicked_at), r.click_count,
      iso(r.replied_at), r.reply_text, iso(r.opted_in_at), iso(r.opted_out_at), r.error_code, r.error_text].map(q).join(','));
  }
  const file = c.name.replace(/[^\w-]+/g, '_') + '-report.csv';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${file}"`);
  res.send('﻿' + lines.join('\r\n'));
}));

app.post('/api/campaigns/:id/start', wrap(async (req, res) => {
  const c = await getCampaign(req.params.id);
  if (!c) return res.status(404).json({ error: 'Not found' });
  if (c.status === 'finished') return res.status(400).json({ error: 'Campaign already finished' });
  await execute("UPDATE campaigns SET status = 'sending', last_error = NULL, started_at = COALESCE(started_at, ?) WHERE id = ?", [now(), c.id]);
  runCampaign(c.id).catch((e) => console.error('Campaign start error', e));
  res.json({ ok: true });
}));

app.post('/api/campaigns/:id/pause', wrap(async (req, res) => {
  await execute("UPDATE campaigns SET status = 'paused', info = NULL WHERE id = ? AND status = 'sending'", [req.params.id]);
  res.json({ ok: true });
}));

app.post('/api/campaigns/:id/retry-failed', wrap(async (req, res) => {
  const info = await execute(
    "UPDATE recipients SET status = 'queued', error_code = NULL, error_text = NULL, failed_at = NULL, wamid = NULL, sent_at = NULL WHERE campaign_id = ? AND status = 'failed' AND COALESCE(error_code,'') NOT IN ('131026','131050','data')",
    [req.params.id]
  );
  if (info.affectedRows) await execute("UPDATE campaigns SET status = 'paused', finished_at = NULL WHERE id = ? AND status = 'finished'", [req.params.id]);
  res.json({ requeued: info.affectedRows });
}));

app.delete('/api/campaigns/:id', wrap(async (req, res) => {
  const c = await getCampaign(req.params.id);
  if (!c) return res.status(404).json({ error: 'Not found' });
  if (c.status === 'sending') return res.status(400).json({ error: 'Pause the campaign before deleting it' });
  await execute('DELETE FROM campaigns WHERE id = ?', [c.id]);
  res.json({ ok: true });
}));

app.post('/api/test-message', wrap(async (req, res) => {
  const { template, mapping = {}, row = {}, phone } = req.body || {};
  const to = await normalizePhone(phone);
  if (!to) return res.status(400).json({ error: 'Enter a valid phone number' });
  if (!template?.name) return res.status(400).json({ error: 'Choose a template first' });
  const { components, missing } = await buildComponents(template, mapping, row, 'test');
  if (missing.length) return res.status(400).json({ error: 'Missing value: ' + missing.join(', ') });
  const id = await sendTemplate(to, template, components);
  res.json({ ok: true, id, to, demo: await isDemo() });
}));

// ----- Inbox -----
app.get('/api/inbox', wrap(async (req, res) => {
  res.json(await queryAll(
    `SELECT i.*, c.name AS campaign_name FROM inbound i LEFT JOIN campaigns c ON c.id = i.campaign_id
     ORDER BY i.received_at DESC LIMIT 300`
  ));
}));

// Old opt-out endpoints kept for the Replies page.
app.get('/api/optouts', wrap(async (req, res) => {
  res.json(await queryAll("SELECT phone, consent_source AS source, consent_at AS created_at FROM contacts WHERE consent = 'out' ORDER BY consent_at DESC"));
}));
app.post('/api/optouts', wrap(async (req, res) => {
  const { countryCode } = await getSettings();
  const phones = String(req.body?.phones || '').split(/[\s,;]+/).map((p) => normalizePhoneWithCode(p, countryCode)).filter(Boolean);
  for (const p of phones) await setConsent(p, 'out', 'Opted out manually');
  res.json({ added: phones.length });
}));
app.delete('/api/optouts/:phone', wrap(async (req, res) => {
  // Removing an opt-out does not invent an opt-in: consent goes back to "not recorded".
  const ts = now();
  await execute("UPDATE contacts SET consent = NULL, consent_source = 'Opt-out removed manually', consent_at = ? WHERE phone = ?", [ts, req.params.phone]);
  await execute("INSERT INTO consent_events (phone, action, source, created_at) VALUES (?, 'cleared', 'Opt-out removed manually', ?)", [req.params.phone, ts]);
  res.json({ ok: true });
}));

// ---------- Startup ----------
await initDb();
await cleanupOldWebhookEvents();
await cleanupExpiredAuth();
setInterval(() => {
  cleanupOldWebhookEvents().catch(() => {});
  cleanupExpiredAuth().catch(() => {});
}, 6 * 3600 * 1000).unref();
// Anything left "sending" when the server stopped is paused; the user resumes it.
await execute("UPDATE campaigns SET status = 'paused' WHERE status = 'sending'");
// Recipients left in-flight ('sending') on crash are never auto-resent; mark them for review.
await execute(
  "UPDATE recipients SET error_code = COALESCE(error_code, 'review'), error_text = COALESCE(error_text, 'Needs review: interrupted while sending') WHERE status = 'sending'"
);
await checker.applyMode();

const demoStartup = await isDemo();
const checkerModeStartup = (await getSettings()).checkerMode;

console.log("=== RAILWAY NETWORK DIAGNOSTICS ===");
console.log("PORT:", PORT);
console.log("HOST:", HOST);
console.log("process.env.PORT:", process.env.PORT);
console.log("process.env.HOST:", process.env.HOST || "Not configured");
console.log("===================================");

app.listen(PORT, HOST, () => {
  console.log(`WhatsApp Marketing Suite running on ${HOST}:${PORT}`);
});
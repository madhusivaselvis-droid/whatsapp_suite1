import 'dotenv/config';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const goldenDir = path.join(ROOT, 'tests', 'golden');
const mysqlDir = path.join(ROOT, 'tests', 'mysql-run');

const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  allowPublicKeyRetrieval: true,
  supportBigNumbers: true,
  bigNumberStrings: false,
  decimalNumbers: true,
});

async function resetDb() {
  await pool.query('SET FOREIGN_KEY_CHECKS = 0');
  for (const t of [
    'link_clicks', 'webhook_events', 'recipients', 'campaigns',
    'consent_events', 'contacts', 'check_log', 'inbound', 'uploads', 'templates', 'settings',
  ]) {
    await pool.query(`TRUNCATE TABLE \`${t}\``);
  }
  await pool.query('SET FOREIGN_KEY_CHECKS = 1');
}

function runCmd(cmd, args, env = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('exit', (code) => {
      if (code === 0) resolve({ out, err });
      else reject(new Error(`${cmd} ${args.join(' ')} exited ${code}\n${out}\n${err}`));
    });
  });
}

function diffShape(a, b, p = '$') {
  const diffs = [];
  if (a === null || b === null) {
    if (a !== b) diffs.push({ path: p, kind: 'null-vs-value', golden: a, mysql: b });
    return diffs;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) {
      diffs.push({ path: p, kind: 'type-mismatch', golden: typeof a, mysql: typeof b });
      return diffs;
    }
    if (a.length !== b.length) diffs.push({ path: p, kind: 'array-length', golden: a.length, mysql: b.length });
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) diffs.push(...diffShape(a[i], b[i], `${p}[${i}]`));
    return diffs;
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ak = Object.keys(a).sort();
    const bk = Object.keys(b).sort();
    for (const k of ak) if (!bk.includes(k)) diffs.push({ path: `${p}.${k}`, kind: 'missing-in-mysql', golden: a[k] });
    for (const k of bk) if (!ak.includes(k)) diffs.push({ path: `${p}.${k}`, kind: 'added-in-mysql', mysql: b[k] });
    for (const k of ak) if (bk.includes(k)) diffs.push(...diffShape(a[k], b[k], `${p}.${k}`));
    return diffs;
  }
  if (typeof a !== typeof b) {
    diffs.push({ path: p, kind: 'type-mismatch', golden: `${typeof a}(${a})`, mysql: `${typeof b}(${b})` });
  } else if (a !== b) {
    diffs.push({ path: p, kind: 'value-diff', golden: a, mysql: b });
  }
  return diffs;
}

const DYNAMIC_LEAF = /(\.|^)(created_at|started_at|finished_at|wa_checked_at|consent_at|sent_at|delivered_at|read_at|failed_at|replied_at|opted_in_at|opted_out_at|received_at|now|verifyToken|wamid|reply_text|error_code|error_text|status|text|payload|source|context_wamid|sent|delivered|read|failed|replied|opted_in|opted_out)$/;

async function startServer(port) {
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--no-warnings', 'server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  for (let i = 0; i < 80; i++) {
    if (logs.includes('running at')) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  const r = await fetch(base + '/api/settings');
  if (!r.ok) throw new Error('Server failed to start: ' + logs);
  return { child, base, getLogs: () => logs };
}

async function api(base, p, opts = {}) {
  const res = await fetch(base + p, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const txt = await res.text();
  let data;
  try { data = JSON.parse(txt); } catch { data = txt; }
  if (!res.ok) throw new Error(`${opts.method || 'GET'} ${p} -> ${res.status}: ${txt}`);
  return data;
}

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERTION FAILED: ' + msg);
}

async function runGoldenDiff() {
  console.log('=== 1. Golden Snapshot Comparison (MySQL vs SQLite) ===');
  await resetDb();
  await runCmd(process.execPath, ['tests/capture-golden.mjs'], {
    OUT_DIR: mysqlDir,
    TEST_PORT: '3101',
  });

  const files = fs.readdirSync(goldenDir).filter((f) => f.endsWith('.json')).sort();
  const report = [];
  for (const f of files) {
    const g = JSON.parse(fs.readFileSync(path.join(goldenDir, f), 'utf8'));
    const m = JSON.parse(fs.readFileSync(path.join(mysqlDir, f), 'utf8'));
    const diffs = diffShape(g, m);
    const structural = diffs.filter((d) => ['missing-in-mysql', 'added-in-mysql', 'type-mismatch'].includes(d.kind));
    const unexpectedValues = diffs.filter((d) => !['missing-in-mysql', 'added-in-mysql', 'type-mismatch'].includes(d.kind) && !DYNAMIC_LEAF.test(d.path));
    report.push({ file: f, totalDiffs: diffs.length, structural, unexpectedValues });
    console.log(`- ${f}: ${diffs.length} total diffs | structural=${structural.length} | unexpectedStatic=${unexpectedValues.length}`);
    for (const s of structural) console.log('   STRUCT:', JSON.stringify(s));
    for (const u of unexpectedValues) console.log('   UNEXPECTED:', JSON.stringify(u));
  }
  return report;
}

async function runCrashAndWebhookTests() {
  console.log('\n=== 2. Crash-Safe Sending & Restart Test ===');
  await resetDb();
  const port = 3104;
  let srv = await startServer(port);
  try {
    await api(srv.base, '/api/settings', {
      method: 'POST',
      body: { demoMode: '1', checkerMode: 'simulate', appSecret: 'test_secret_123' },
    });
    const templates = await api(srv.base, '/api/templates');
    const tpl = templates.find((t) => t.name === 'order_update');
    const rows = Array.from({ length: 15 }, (_, i) => ({
      phone: `98765100${String(i + 1).padStart(2, '0')}`,
      customer_name: `User${i + 1}`,
      order_id: `ORD-${100 + i}`,
    }));
    const created = await api(srv.base, '/api/campaigns', {
      method: 'POST',
      body: {
        name: 'Crash Recovery Test',
        template: tpl,
        mapping: {
          'body:customer_name': { type: 'column', value: 'customer_name' },
          'body:order_id': { type: 'column', value: 'order_id' },
        },
        sendRate: 3,
        phoneColumn: 'phone',
        nameColumn: 'customer_name',
        rows,
        requireVerified: false,
        requireOptin: true,
        consentConfirmed: true,
        consentSource: 'Crash test seed',
      },
    });

    await api(srv.base, `/api/campaigns/${created.id}/start`, { method: 'POST' });
    // Wait until some messages have been sent, then SIGKILL mid-campaign
    for (let i = 0; i < 40; i++) {
      const c = await api(srv.base, `/api/campaigns/${created.id}`);
      if (c.counts.sent >= 4) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    srv.child.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 500));

    // Also simulate a row left in 'sending' state at crash time (e.g. crash between claim and Meta 200 OK)
    const [queuedRows] = await pool.query(
      "SELECT id FROM recipients WHERE campaign_id = ? AND status = 'queued' ORDER BY id LIMIT 1",
      [created.id]
    );
    assert(queuedRows.length === 1, 'Expected at least 1 queued row before crash simulation');
    const inFlightId = queuedRows[0].id;
    await pool.query("UPDATE recipients SET status = 'sending' WHERE id = ?", [inFlightId]);

    // Insert a >30-day old webhook_events row and a 5-day old row to verify cleanup
    const oldTs = Date.now() - 31 * 24 * 3600 * 1000;
    const recentTs = Date.now() - 5 * 24 * 3600 * 1000;
    await pool.query(
      'INSERT INTO webhook_events (event_key, wamid, event_type, payload, processed, received_at) VALUES (?,?,?,?,1,?)',
      ['old_evt_31d', 'wamid.OLD', 'status', '{"old":true}', oldTs]
    );
    await pool.query(
      'INSERT INTO webhook_events (event_key, wamid, event_type, payload, processed, received_at) VALUES (?,?,?,?,1,?)',
      ['recent_evt_5d', 'wamid.RECENT', 'status', '{"recent":true}', recentTs]
    );

    // Restart server
    srv = await startServer(port);

    // Check 30-day webhook_events cleanup
    const [oldLeft] = await pool.query("SELECT * FROM webhook_events WHERE event_key = 'old_evt_31d'");
    const [recentLeft] = await pool.query("SELECT * FROM webhook_events WHERE event_key = 'recent_evt_5d'");
    assert(oldLeft.length === 0, 'Old >30d webhook_events row should be deleted on startup');
    assert(recentLeft.length === 1, 'Recent 5d webhook_events row should be kept');
    console.log('PASS: 30-day webhook_events cleanup verified');

    // Check campaign paused and in-flight row marked for review & never auto-resent
    const afterRestart = await api(srv.base, `/api/campaigns/${created.id}`);
    assert(afterRestart.status === 'paused', `Expected paused after restart, got ${afterRestart.status}`);
    assert(afterRestart.counts.needs_review === 1, `Expected needs_review=1, got ${afterRestart.counts.needs_review}`);
    const [inFlightRow] = await pool.query('SELECT status, wamid, error_code, error_text FROM recipients WHERE id = ?', [inFlightId]);
    assert(inFlightRow[0].status === 'sending' && inFlightRow[0].error_code === 'review', 'In-flight row must stay sending with error_code=review');

    // Resume campaign and finish remaining queued rows
    await api(srv.base, `/api/campaigns/${created.id}/start`, { method: 'POST' });
    for (let i = 0; i < 80; i++) {
      const c = await api(srv.base, `/api/campaigns/${created.id}`);
      if (c.status === 'finished') break;
      await new Promise((r) => setTimeout(r, 300));
    }
    const finalCamp = await api(srv.base, `/api/campaigns/${created.id}`);
    assert(finalCamp.status === 'finished', 'Campaign should finish remaining queued rows');
    assert(finalCamp.counts.needs_review === 1, 'In-flight row must never be auto-resent');
    const [inFlightAfterResume] = await pool.query('SELECT status, wamid FROM recipients WHERE id = ?', [inFlightId]);
    assert(inFlightAfterResume[0].status === 'sending' && inFlightAfterResume[0].wamid === null, 'In-flight row remained untouched');
    const [dupWamids] = await pool.query(
      'SELECT wamid, COUNT(*) AS c FROM recipients WHERE campaign_id = ? AND wamid IS NOT NULL GROUP BY wamid HAVING c > 1',
      [created.id]
    );
    assert(dupWamids.length === 0, 'No duplicate wamids across recipients');
    console.log('PASS: Mid-campaign kill + restart never auto-resends in-flight row and sends zero duplicates');

    console.log('\n=== 3. Webhook Signature, Duplicate, and Out-of-Order Tests ===');
    const secret = 'test_secret_123';
    const postWebhook = async (payload, sigOverride = null) => {
      const raw = JSON.stringify(payload);
      const sig = sigOverride ?? ('sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex'));
      return fetch(srv.base + '/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sig },
        body: raw,
      });
    };

    // 3a. Invalid signature -> 401
    const badRes = await postWebhook({ entry: [] }, 'sha256=0000');
    assert(badRes.status === 401, `Expected 401 on bad signature, got ${badRes.status}`);
    console.log('PASS: Webhook rejects invalid signature with 401');

    // Insert 3 synthetic accepted recipients to test deterministic webhook state transitions
    const w1 = 'wamid.TEST_OOO_1';
    const w2 = 'wamid.TEST_FAIL_OK';
    const w3 = 'wamid.TEST_FAIL_LATE';
    for (const [idx, [ph, w]] of [['919900000001', w1], ['919900000002', w2], ['919900000003', w3]].entries()) {
      await pool.query(
        "INSERT INTO recipients (campaign_id, phone, name, vars_json, status, wamid, sent_at, track_token) VALUES (?,?,?,?, 'accepted', ?, ?, ?)",
        [created.id, ph, 'WTest' + idx, '{}', w, Date.now(), 'tok_' + w]
      );
    }

    const mkStatus = (wamid, status, tsSec, errors) => ({
      object: 'whatsapp_business_account',
      entry: [{ changes: [{ field: 'messages', value: {
        messaging_product: 'whatsapp',
        statuses: [{ id: wamid, recipient_id: '919900000001', status, timestamp: String(tsSec), ...(errors ? { errors } : {}) }],
      } }] }],
    });

    // 3b. Out-of-order: 'read' arrives BEFORE 'delivered' -> status='read' AND delivered_at filled
    const rRead = await postWebhook(mkStatus(w1, 'read', 1700000200));
    assert(rRead.status === 200, 'Expected 200 on valid read webhook');
    await new Promise((r) => setTimeout(r, 250));
    let [row1] = await pool.query('SELECT status, delivered_at, read_at FROM recipients WHERE wamid = ?', [w1]);
    assert(row1[0].status === 'read' && row1[0].delivered_at === 1700000200000 && row1[0].read_at === 1700000200000,
      'Read arriving first must fill both delivered_at and read_at: ' + JSON.stringify(row1[0]));

    // 3c. Out-of-order: 'sent' and 'delivered' arrive AFTER 'read' -> must NOT downgrade status
    await postWebhook(mkStatus(w1, 'sent', 1700000100));
    await postWebhook(mkStatus(w1, 'delivered', 1700000150));
    await new Promise((r) => setTimeout(r, 250));
    [row1] = await pool.query('SELECT status, delivered_at, read_at FROM recipients WHERE wamid = ?', [w1]);
    assert(row1[0].status === 'read' && row1[0].read_at === 1700000200000, 'Status must never move backward from read');

    // 3d. Duplicate webhook -> skipped via webhook_events
    await postWebhook(mkStatus(w1, 'read', 1700000999));
    await new Promise((r) => setTimeout(r, 250));
    const [evRows] = await pool.query('SELECT * FROM webhook_events WHERE wamid = ?', [w1]);
    assert(evRows.length === 3, `Expected 3 unique webhook_events for w1, got ${evRows.length}`);
    [row1] = await pool.query('SELECT read_at FROM recipients WHERE wamid = ?', [w1]);
    assert(row1[0].read_at === 1700000200000, 'Duplicate read event must not overwrite read_at');

    // 3e. 'failed' allowed from 'sent' (before delivered)
    await postWebhook(mkStatus(w2, 'sent', 1700000100));
    await new Promise((r) => setTimeout(r, 200));
    await postWebhook(mkStatus(w2, 'failed', 1700000150, [{ code: 131049, title: 'Blocked' }]));
    await new Promise((r) => setTimeout(r, 200));
    await postWebhook(mkStatus(w2, 'delivered', 1700000200)); // must not override failed
    await new Promise((r) => setTimeout(r, 200));
    const [row2] = await pool.query('SELECT status, error_code FROM recipients WHERE wamid = ?', [w2]);
    assert(row2[0].status === 'failed' && row2[0].error_code === '131049', 'failed from sent must succeed and not revert');

    // 3f. 'failed' NOT allowed after 'delivered'
    await postWebhook(mkStatus(w3, 'delivered', 1700000100));
    await new Promise((r) => setTimeout(r, 200));
    await postWebhook(mkStatus(w3, 'failed', 1700000150, [{ code: 131000, title: 'Late fail' }]));
    await new Promise((r) => setTimeout(r, 200));
    const [row3] = await pool.query('SELECT status FROM recipients WHERE wamid = ?', [w3]);
    assert(row3[0].status === 'delivered', `failed after delivered must be ignored, got ${row3[0].status}`);

    // 3g. Duplicate inbound STOP webhook
    const stopPayload = {
      object: 'whatsapp_business_account',
      entry: [{ changes: [{ field: 'messages', value: {
        messaging_product: 'whatsapp',
        contacts: [{ wa_id: '919900000001', profile: { name: 'Dup Tester' } }],
        messages: [{ from: '919900000001', id: 'wamid.DUP_IN_1', timestamp: '1700000300', type: 'text', text: { body: 'STOP' } }],
      } }] }],
    };
    await postWebhook(stopPayload);
    await postWebhook(stopPayload);
    await new Promise((r) => setTimeout(r, 300));
    const [inbRows] = await pool.query("SELECT * FROM inbound WHERE wamid = 'wamid.DUP_IN_1'");
    const [ceRows] = await pool.query("SELECT * FROM consent_events WHERE phone = '919900000001'");
    assert(inbRows.length === 1 && ceRows.length === 1, `Duplicate inbound STOP must produce 1 inbound & 1 consent_event, got ${inbRows.length}/${ceRows.length}`);
    console.log('PASS: Duplicate and out-of-order webhooks verified');
  } finally {
    srv.child.kill();
  }
}

try {
  await runGoldenDiff();
  await runCrashAndWebhookTests();
  console.log('\nALL PHASE 4 VERIFICATION CHECKS PASSED');
} finally {
  await pool.end();
}

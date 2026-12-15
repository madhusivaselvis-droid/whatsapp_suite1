// WhatsApp number verification.
// "live" mode: a WhatsApp account linked by QR code (like WhatsApp Web) looks numbers up.
//   This uses the unofficial Baileys library and is against WhatsApp's Terms; keep volumes low
//   and use a spare number, never the number registered on the Cloud API.
// "simulate" mode: fake results for trying the tool.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import pino from 'pino';
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers } from 'baileys';
import { queryAll, queryOne, execute, getSettings, DATA_DIR } from './db.js';

const AUTH_DIR = path.join(DATA_DIR, 'wa-auth');
const HOUR = 3600 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);

const listeners = [];
export const onCheckResult = (fn) => listeners.push(fn);

// ---------- Linked WhatsApp connection (live mode) ----------
let sock = null;
let conn = { state: 'off', qr: null, me: null, error: null }; // off | starting | qr | connected
let wanted = false;
let reconnectTimer = null;

async function connect() {
  if (!wanted) return;
  conn = { state: 'starting', qr: null, me: null, error: null };
  const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try { ({ version } = await fetchLatestBaileysVersion()); } catch { version = undefined; }
  const s = makeWASocket({ version, auth, logger: pino({ level: 'silent' }), browser: Browsers.windows('Desktop'), markOnlineOnConnect: false, syncFullHistory: false });
  sock = s;
  s.ev.on('creds.update', saveCreds);
  s.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (s !== sock) return;
    if (qr) conn = { state: 'qr', qr: await QRCode.toDataURL(qr), me: null, error: null };
    if (connection === 'open') {
      conn = { state: 'connected', qr: null, me: s.user?.id?.split(':')[0]?.split('@')[0] || null, error: null };
      console.log('Number check: linked to WhatsApp as +' + conn.me);
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      sock = null;
      if (code === DisconnectReason.loggedOut) {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        conn = { state: 'starting', qr: null, me: null, error: 'Logged out from the phone. Scan the new QR code to link again.' };
      } else {
        conn = { ...conn, state: 'starting', qr: null };
      }
      if (wanted) reconnectTimer = setTimeout(() => connect().catch(() => {}), 2000);
    }
  });
}

export async function applyMode() {
  const live = (await getSettings()).checkerMode === 'live';
  if (live && !wanted) {
    wanted = true;
    connect().catch((e) => { conn = { state: 'off', qr: null, me: null, error: e.message }; });
  } else if (!live && wanted) {
    wanted = false;
    clearTimeout(reconnectTimer);
    try { sock?.end?.(); } catch {}
    sock = null;
    conn = { state: 'off', qr: null, me: null, error: null };
  }
}

export async function unlink() {
  try { await sock?.logout(); } catch {}
  fs.rmSync(AUTH_DIR, { recursive: true, force: true });
}

// ---------- Limits ----------
async function limits() {
  const s = await getSettings();
  const n = (k) => Number(s[k]);
  return {
    mode: s.checkerMode,
    minDelay: n('checkMinDelay') * 1000, maxDelay: n('checkMaxDelay') * 1000,
    batch: n('checkBatch'), breakMin: n('checkBreakMin') * 60000, breakMax: n('checkBreakMax') * 60000,
    hourly: n('checkHourly'), daily: n('checkDaily'), freshDays: n('checkFreshDays'),
  };
}

async function usage() {
  const now = Date.now();
  const mode = (await getSettings()).checkerMode;
  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  const hourRows = await queryAll('SELECT ts FROM check_log WHERE ts > ? AND mode = ? ORDER BY ts', [now - HOUR, mode]);
  const todayRow = await queryOne('SELECT COUNT(*) AS n FROM check_log WHERE ts >= ? AND mode = ?', [midnight.getTime(), mode]);
  return {
    today: todayRow?.n || 0,
    hour: hourRows.length,
    oldestInHour: hourRows[0]?.ts || now,
  };
}

let lastCheckAt = 0;
let checksSinceBreak = 0;
let breakUntil = 0;
let nextGap = 0;

async function nextAllowed() {
  const L = await limits();
  const now = Date.now();
  const u = await usage();
  const sim = L.mode === 'simulate';
  if (u.today >= L.daily) { const d = new Date(); d.setHours(24, 0, 5, 0); return { at: d.getTime(), reason: 'daily' }; }
  if (u.hour >= L.hourly) return { at: u.oldestInHour + HOUR + 1000, reason: 'hourly' };
  if (sim) return { at: lastCheckAt + 400, reason: 'gap' };
  if (now - lastCheckAt > L.breakMin) checksSinceBreak = 0;
  if (checksSinceBreak >= L.batch) {
    if (breakUntil < lastCheckAt) breakUntil = lastCheckAt + rand(L.breakMin, L.breakMax);
    if (now < breakUntil) return { at: breakUntil, reason: 'break' };
    checksSinceBreak = 0;
  }
  return { at: lastCheckAt + nextGap, reason: 'gap' };
}

// ---------- One lookup ----------
function simulatedResult(phone) {
  // Stable fake answer per number: about 1 in 7 numbers is "not on WhatsApp".
  return crypto.createHash('md5').update(phone).digest()[0] % 7 !== 0;
}

async function lookup(phone) {
  const L = await limits();
  lastCheckAt = Date.now();
  checksSinceBreak++;
  nextGap = rand(L.minDelay, L.maxDelay);
  await execute('INSERT INTO check_log (ts, mode) VALUES (?, ?)', [Date.now(), L.mode]);
  if (L.mode === 'simulate') return simulatedResult(phone);
  if (conn.state !== 'connected' || !sock) throw Object.assign(new Error('WhatsApp account not linked'), { notLinked: true });
  const res = await sock.onWhatsApp(phone + '@s.whatsapp.net');
  return Array.isArray(res) && res.some((r) => r?.exists);
}

async function saveResult(phone, yes, mode) {
  const now = Date.now();
  const status = yes ? 'yes' : 'no';
  await execute(
    `INSERT INTO contacts (phone, wa_status, wa_mode, wa_checked_at, created_at) VALUES (?,?,?,?,?)
     ON DUPLICATE KEY UPDATE wa_status = VALUES(wa_status), wa_mode = VALUES(wa_mode), wa_checked_at = VALUES(wa_checked_at)`,
    [phone, status, mode, now, now]
  );
  await execute('UPDATE recipients SET wa_status = ? WHERE phone = ?', [status, phone]);
  if (!yes) {
    await execute("UPDATE recipients SET status = 'skipped', error_text = 'Not on WhatsApp (number check)' WHERE phone = ? AND status = 'queued'", [phone]);
  }
  for (const fn of listeners) { try { fn(phone, status); } catch {} }
}

/** A saved result that is still fresh (same mode, within N days), or null. */
export async function cachedStatus(phone, dbConn = null) {
  const L = await limits();
  const c = await queryOne('SELECT wa_status, wa_mode, wa_checked_at FROM contacts WHERE phone = ?', [phone], dbConn);
  if (!c?.wa_status || c.wa_mode !== L.mode) return null;
  return Date.now() - c.wa_checked_at < L.freshDays * 24 * HOUR ? c.wa_status : null;
}

// ---------- Queue ----------
const queue = [];          // phones waiting
const queued = new Set();
let phase = null, nextAt = null, running = false, lastError = null;

export async function enqueue(phones, { front = false } = {}) {
  let added = 0, cached = 0;
  for (const p of phones) {
    if (!p || queued.has(p)) continue;
    const cs = await cachedStatus(p);
    if (cs) {
      cached++;
      await execute('UPDATE recipients SET wa_status = ? WHERE phone = ? AND wa_status IS NULL', [cs, p]);
      continue;
    }
    queued.add(p);
    front ? queue.unshift(p) : queue.push(p);
    added++;
  }
  if (added) run().catch((e) => console.error('Checker worker error', e));
  return { added, cached };
}

export function clearQueue() {
  const n = queue.length;
  queue.length = 0;
  queued.clear();
  return n;
}

async function run() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const L = await limits();
      if (L.mode === 'live' && conn.state !== 'connected') {
        phase = 'not_linked'; nextAt = null;
        await sleep(2000);
        continue;
      }
      const a = await nextAllowed();
      if (a.at > Date.now()) {
        phase = a.reason; nextAt = a.at;
        await sleep(Math.min(1000, a.at - Date.now()));
        continue;
      }
      const phone = queue.shift();
      queued.delete(phone);
      phase = 'checking'; nextAt = null;
      try {
        const yes = await lookup(phone);
        await saveResult(phone, yes, L.mode);
        lastError = null;
      } catch (e) {
        if (e.notLinked) { queue.unshift(phone); queued.add(phone); continue; }
        lastError = `+${phone}: ${e.message}`;
        await sleep(5000);
      }
    }
  } finally {
    running = false;
    phase = null; nextAt = null;
  }
}

/** Check one number now (front of the queue) and wait for the answer. */
export async function checkNow(phone, timeoutMs = 45000) {
  const c = await cachedStatus(phone);
  if (c) return { status: c, cached: true };
  const L = await limits();
  if (L.mode === 'live' && conn.state !== 'connected') return { status: null, note: 'WhatsApp account not linked. Scan the QR code on this page first.' };
  const a = await nextAllowed();
  if (a.reason === 'daily' || a.reason === 'hourly' || a.reason === 'break') {
    const when = new Date(a.at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
    return { status: null, note: `${a.reason === 'break' ? 'Safety break' : a.reason === 'hourly' ? 'Hourly limit reached' : 'Daily limit reached'}. Try again after ${when}.` };
  }
  await enqueue([phone], { front: true });
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await sleep(300);
    const s = await cachedStatus(phone);
    if (s) return { status: s, cached: false };
  }
  return { status: null, note: 'Still waiting in the queue. The result will appear in the list below.' };
}

export async function status() {
  const L = await limits();
  const u = await usage();
  return {
    mode: L.mode, conn: conn.state, qr: conn.qr, me: conn.me, connError: conn.error,
    queue: queue.length, phase, nextAt, now: Date.now(), lastError,
    usedToday: u.today, usedHour: u.hour, limits: L,
  };
}

import 'dotenv/config';
import mysql from 'mysql2/promise';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = path.join(__dirname, 'data');
export const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });


const databaseUrl = process.env.DATABASE_URL;

const dbConfig = databaseUrl
  ? (() => {
      const url = new URL(databaseUrl);

      return {
        host: url.hostname,
        port: Number(url.port || 3306),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        database: decodeURIComponent(url.pathname.replace(/^\//, '')),
      };
    })()
  : {
      // Local development fallback
      host: process.env.DB_HOST || '127.0.0.1',
      port: Number(process.env.DB_PORT || 3306),
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
    };

export const pool = mysql.createPool({
  ...dbConfig,
  connectionLimit: Number(process.env.DB_CONNECTION_LIMIT || 10),
  waitForConnections: true,
  charset: 'utf8mb4',
  supportBigNumbers: true,
  bigNumberStrings: false,
  decimalNumbers: true,
});

export async function queryAll(sql, params = [], conn = null) {
  const [rows] = await (conn || pool).query(sql, params);
  return rows;
}

export async function queryOne(sql, params = [], conn = null) {
  const [rows] = await (conn || pool).query(sql, params);
  return rows[0] || null;
}

export async function execute(sql, params = [], conn = null) {
  const [res] = await (conn || pool).query(sql, params);
  return res;
}

export async function withTransaction(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const res = await fn(conn);
    await conn.commit();
    return res;
  } catch (err) {
    try { await conn.rollback(); } catch {}
    throw err;
  } finally {
    conn.release();
  }
}

export async function initDb() {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const raw = fs.readFileSync(schemaPath, 'utf8');
  const cleaned = raw
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');
  const statements = cleaned
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const stmt of statements) {
    await pool.query(stmt);
  }
  const [cols] = await pool.query(
    "SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'templates' AND COLUMN_NAME = 'updated_at'"
  );
  if (!cols.length) {
    await pool.query('ALTER TABLE templates ADD COLUMN updated_at BIGINT');
  }
}

// ---------- Settings ----------
const DEFAULTS = {
  businessName: 'Our business',
  accessToken: '',
  phoneNumberId: '',
  wabaId: '',
  appId: '',
  appSecret: '',
  verifyToken: '',
  apiVersion: 'v23.0',
  publicUrl: '',
  countryCode: '91',
  demoMode: '1',          // campaigns: simulate sending
  checkerMode: 'live',    // number check: live (linked WhatsApp) | simulate
  checkMinDelay: '8',     // seconds between checks
  checkMaxDelay: '15',
  checkBatch: '25',       // break after this many checks
  checkBreakMin: '3',     // break length in minutes
  checkBreakMax: '5',
  checkHourly: '100',
  checkDaily: '300',
  checkFreshDays: '30',   // reuse a check result for this many days
};

export async function getSettings() {
  const out = { ...DEFAULTS };
  const rows = await queryAll('SELECT `key`, value FROM settings');
  for (const r of rows) out[r.key] = r.value;
  if (!out.verifyToken) {
    out.verifyToken = crypto.randomBytes(12).toString('hex');
    await setSettings({ verifyToken: out.verifyToken });
  }
  return out;
}

export async function setSettings(obj) {
  for (const [k, v] of Object.entries(obj)) {
    if (k in DEFAULTS) {
      await execute(
        'INSERT INTO settings (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
        [k, String(v ?? '')]
      );
    }
  }
}

export const isDemo = async () => (await getSettings()).demoMode === '1';

export function normalizePhoneWithCode(raw, countryCode = '91') {
  let n = String(raw || '').replace(/[^\d]/g, '').replace(/^00/, '');
  if (n.length === 11 && n.startsWith('0')) n = n.slice(1);
  if (n.length === 10) n = String(countryCode || '91') + n;
  return n.length >= 8 && n.length <= 15 ? n : null;
}

export async function normalizePhone(raw) {
  const { countryCode } = await getSettings();
  return normalizePhoneWithCode(raw, countryCode);
}

// ---------- Consent ----------
/**
 * Records an opt-in or opt-out. Never silently overrides an opt-out with a bulk import:
 * pass { bulk: true } for imports, which skips numbers that opted out.
 */
export async function setConsent(
  phone,
  action,
  source,
  { campaignId = null, recipientId = null, name = null, bulk = false, conn = null } = {}
) {
  const now = Date.now();
  const cur = await queryOne('SELECT consent FROM contacts WHERE phone = ?', [phone], conn);
  if (bulk && cur?.consent === 'out') return false;
  if (cur?.consent === action && bulk) return false;
  await execute(
    `INSERT INTO contacts (phone, name, consent, consent_source, consent_at, created_at) VALUES (?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE consent = VALUES(consent), consent_source = VALUES(consent_source),
       consent_at = VALUES(consent_at), name = COALESCE(contacts.name, VALUES(name))`,
    [phone, name, action, source, now, now],
    conn
  );
  await execute(
    'INSERT INTO consent_events (phone, action, source, campaign_id, created_at) VALUES (?,?,?,?,?)',
    [phone, action, source, campaignId, now],
    conn
  );
  if (recipientId) {
    const col = action === 'in' ? 'opted_in_at' : 'opted_out_at';
    await execute(`UPDATE recipients SET ${col} = COALESCE(${col}, ?) WHERE id = ?`, [now, recipientId], conn);
  }
  if (action === 'out') {
    // Stop anything still waiting to be sent to this person.
    await execute("UPDATE recipients SET status = 'skipped', error_text = 'Opted out' WHERE phone = ? AND status = 'queued'", [phone], conn);
  }
  return true;
}

export async function getContact(phone, conn = null) {
  return queryOne('SELECT * FROM contacts WHERE phone = ?', [phone], conn);
}

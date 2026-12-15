import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { queryAll, queryOne, execute, withTransaction } from './db.js';

const COOKIE_NAME = 'wms_sid';
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_COOLDOWN_MS = 30 * 1000;
const MAX_OTP_ATTEMPTS = 5;
const SESSION_DAYS = Math.max(1, Number(process.env.SESSION_DAYS || 14));
const SESSION_TTL_MS = SESSION_DAYS * 24 * 3600 * 1000;

const now = () => Date.now();
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');

// Per-process secret fallback for OTP hashing (sessions use random 32-byte tokens stored hashed in DB).
const OTP_PEPPER = process.env.OTP_SECRET || crypto.randomBytes(32).toString('hex');
const hashOtp = (email, code) => crypto.createHmac('sha256', OTP_PEPPER).update(`${email}:${code}`).digest('hex');

export function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
    }
  }
  return out;
}

export function isLocalRequest(req) {
  const fwd = String(req.get('x-forwarded-for') || '').split(',')[0].trim();
  const ip = fwd || req.ip || req.socket?.remoteAddress || '';
  const cleanIp = ip.replace(/^::ffff:/, '');
  return cleanIp === '127.0.0.1' || cleanIp === '::1';
}

function setSessionCookie(res, req, token) {
  const secure = process.env.COOKIE_SECURE === '1' || req.secure || req.get('x-forwarded-proto') === 'https';
  const attrs = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (secure) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function clearSessionCookie(res, req) {
  const secure = process.env.COOKIE_SECURE === '1' || req.secure || req.get('x-forwarded-proto') === 'https';
  const attrs = [`${COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function sanitizeUser(u) {
  return {
    id: u.id,
    email: u.email,
    name: u.name || '',
    role: u.role,
    status: u.status,
    google: Boolean(u.google_sub),
  };
}

async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const ts = now();
  await execute(
    'INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?,?,?,?)',
    [sha256(token), userId, ts + SESSION_TTL_MS, ts]
  );
  return token;
}

export async function getSessionUser(req) {
  if (process.env.DISABLE_AUTH === '1') {
    return { id: 0, email: 'admin@local', name: 'Local Admin', role: 'admin', status: 'active', google: false };
  }
  const token = parseCookies(req)[COOKIE_NAME];
  if (!token) return null;
  const row = await queryOne(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
    [sha256(token), now()]
  );
  if (!row || row.status !== 'active') return null;
  return sanitizeUser(row);
}

export async function cleanupExpiredAuth() {
  const ts = now();
  await execute('DELETE FROM sessions WHERE expires_at <= ?', [ts]);
  await execute('DELETE FROM auth_otps WHERE expires_at <= ?', [ts]);
}

// Minimal zero-dependency SMTP sender (supports implicit TLS on 465 or plain/STARTTLS on 587/25).
async function sendSmtpMail({ host, port, user, pass, from, to, subject, text }) {
  const useTls = Number(port) === 465;
  const sock = await new Promise((resolve, reject) => {
    const s = useTls
      ? tls.connect({ host, port: Number(port) }, () => resolve(s))
      : net.connect({ host, port: Number(port) }, () => resolve(s));
    s.setTimeout(10000, () => s.destroy(new Error('SMTP timeout')));
    s.once('error', reject);
  });

  const readReply = () => new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/).filter(Boolean);
      const last = lines[lines.length - 1] || '';
      if (/^\d{3} /.test(last)) {
        sock.off('data', onData);
        sock.off('error', onErr);
        const code = Number(last.slice(0, 3));
        if (code >= 400) reject(new Error(`SMTP ${code}: ${last}`));
        else resolve(buf);
      }
    };
    const onErr = (err) => { sock.off('data', onData); reject(err); };
    sock.on('data', onData);
    sock.once('error', onErr);
  });

  const cmd = async (line) => {
    sock.write(line + '\r\n');
    return readReply();
  };

  try {
    await readReply();
    await cmd(`EHLO localhost`);
    if (user && pass) {
      await cmd('AUTH LOGIN');
      await cmd(Buffer.from(user).toString('base64'));
      await cmd(Buffer.from(pass).toString('base64'));
    }
    const envelopeFrom = (from.match(/<([^>]+)>/) || [null, from])[1].trim();
    await cmd(`MAIL FROM:<${envelopeFrom}>`);
    await cmd(`RCPT TO:<${to}>`);
    await cmd('DATA');
    const msg = [
      `From: ${from}`,
      `To: <${to}>`,
      `Subject: ${subject}`,
      'Content-Type: text/plain; charset=UTF-8',
      '',
      text,
      '.',
    ].join('\r\n');
    await cmd(msg);
    await cmd('QUIT').catch(() => {});
  } finally {
    sock.destroy();
  }
}

async function deliverOtp(email, code) {
  const host = process.env.SMTP_HOST?.trim();
  if (!host) {
    console.log(`\n[AUTH OTP] Sign-in code for ${email}: ${code} (expires in 10 min)\n`);
    return 'console';
  }
  const port = Number(process.env.SMTP_PORT || 465);
  const user = process.env.SMTP_USER?.trim() || '';
  const pass = process.env.SMTP_PASS || '';
  const from = process.env.SMTP_FROM?.trim() || user || 'no-reply@localhost';
  await sendSmtpMail({
    host,
    port,
    user,
    pass,
    from,
    to: email,
    subject: `${code} is your HigREV sign-in code`,
    text: `Your 6-digit verification code is: ${code}\n\nIt expires in 10 minutes. If you did not request this, you can ignore this email.`,
  });
  return 'email';
}

async function verifyGoogleCredential(credential) {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  if (!clientId) throw Object.assign(new Error('Google sign-in is not configured on the server.'), { status: 400 });
  if (!credential || typeof credential !== 'string') throw Object.assign(new Error('Missing Google credential.'), { status: 400 });
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
  if (!res.ok) throw Object.assign(new Error('Could not verify Google sign-in token.'), { status: 401 });
  const info = await res.json();
  if (info.aud !== clientId) throw Object.assign(new Error('Google token audience mismatch.'), { status: 401 });
  if (info.email_verified !== 'true' && info.email_verified !== true) {
    throw Object.assign(new Error('Your Google email address is not verified.'), { status: 401 });
  }
  if (Number(info.exp) * 1000 <= now()) throw Object.assign(new Error('Google sign-in token expired. Try again.'), { status: 401 });
  return {
    sub: String(info.sub),
    email: String(info.email).trim().toLowerCase(),
    name: String(info.name || info.email.split('@')[0]).slice(0, 255),
  };
}

export function registerAuthRoutes(app, wrap) {
  app.get('/api/auth/config', wrap(async (req, res) => {
    const counts = await queryOne(
      "SELECT COUNT(*) AS total, COALESCE(SUM(status = 'active'), 0) AS active FROM users"
    );
    res.json({
      firstUser: (counts?.total || 0) === 0,
      local: isLocalRequest(req) || process.env.ALLOW_REMOTE_BOOTSTRAP === '1',
      googleClientId: process.env.GOOGLE_CLIENT_ID?.trim() || '',
      activeUsers: Number(counts?.active || 0),
    });
  }));

  app.get('/api/auth/me', wrap(async (req, res) => {
    const user = await getSessionUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in' });
    res.json(user);
  }));

  app.post('/api/auth/otp/request', wrap(async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const mode = req.body?.mode === 'register' ? 'register' : 'login';
    const name = String(req.body?.name || '').trim().slice(0, 255);
    if (!/^\S+@\S+\.\S+$/.test(email) || email.length > 255) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }

    const countRow = await queryOne('SELECT COUNT(*) AS n FROM users');
    const isFirst = (countRow?.n || 0) === 0;
    const existing = await queryOne('SELECT * FROM users WHERE email = ?', [email]);

    if (isFirst) {
      if (!isLocalRequest(req) && process.env.ALLOW_REMOTE_BOOTSTRAP !== '1') {
        return res.status(403).json({
          error: 'The first (admin) account must be created on the computer running the app (http://localhost:3000).',
        });
      }
      if (mode === 'register' && !name) {
        return res.status(400).json({ error: 'Enter your name.' });
      }
    } else if (mode === 'login') {
      if (!existing) return res.status(404).json({ error: 'No account found for this email. Switch to Create account.' });
      if (existing.status === 'disabled') return res.status(403).json({ error: 'This account has been disabled by an admin.' });
    } else {
      if (existing) {
        if (existing.status === 'pending') {
          return res.status(409).json({ error: 'This account already exists and is waiting for admin approval.' });
        }
        return res.status(409).json({ error: 'An account with this email already exists. Switch to Sign in.' });
      }
      if (!name) return res.status(400).json({ error: 'Enter your name.' });
    }

    const prevOtp = await queryOne('SELECT last_sent_at FROM auth_otps WHERE email = ?', [email]);
    const ts = now();
    if (prevOtp && ts - prevOtp.last_sent_at < OTP_COOLDOWN_MS) {
      const waitSec = Math.ceil((OTP_COOLDOWN_MS - (ts - prevOtp.last_sent_at)) / 1000);
      return res.status(429).json({ error: `Please wait ${waitSec}s before requesting a new code.` });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    await execute(
      `INSERT INTO auth_otps (email, code_hash, name, mode, expires_at, attempts, last_sent_at)
       VALUES (?,?,?,?,?,0,?)
       ON DUPLICATE KEY UPDATE code_hash = VALUES(code_hash), name = VALUES(name), mode = VALUES(mode),
         expires_at = VALUES(expires_at), attempts = 0, last_sent_at = VALUES(last_sent_at)`,
      [email, hashOtp(email, code), name || existing?.name || null, mode, ts + OTP_TTL_MS, ts]
    );

    const via = await deliverOtp(email, code);
    res.json({ ok: true, via });
  }));

  app.post('/api/auth/otp/verify', wrap(async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();
    if (!/^\S+@\S+\.\S+$/.test(email) || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'Enter your email and the 6-digit code.' });
    }

    const otp = await queryOne('SELECT * FROM auth_otps WHERE email = ?', [email]);
    const ts = now();
    if (!otp || otp.expires_at <= ts) {
      await execute('DELETE FROM auth_otps WHERE email = ?', [email]);
      return res.status(400).json({ error: 'Code expired or not requested. Request a new code.' });
    }
    if (otp.attempts >= MAX_OTP_ATTEMPTS) {
      await execute('DELETE FROM auth_otps WHERE email = ?', [email]);
      return res.status(429).json({ error: 'Too many wrong attempts. Request a new code.' });
    }

    const expected = Buffer.from(otp.code_hash, 'hex');
    const actual = Buffer.from(hashOtp(email, code), 'hex');
    const match = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
    if (!match) {
      await execute('UPDATE auth_otps SET attempts = attempts + 1 WHERE email = ?', [email]);
      return res.status(400).json({ error: 'Incorrect code. Please check and try again.' });
    }

    await execute('DELETE FROM auth_otps WHERE email = ?', [email]);

    const user = await withTransaction(async (conn) => {
      let u = await queryOne('SELECT * FROM users WHERE email = ? FOR UPDATE', [email], conn);
      if (!u) {
        const cnt = await queryOne('SELECT COUNT(*) AS n FROM users FOR UPDATE', [], conn);
        const first = (cnt?.n || 0) === 0;
        if (first && !isLocalRequest(req) && process.env.ALLOW_REMOTE_BOOTSTRAP !== '1') {
          throw Object.assign(new Error('First admin account must be created from localhost.'), { status: 403 });
        }
        const role = first ? 'admin' : 'member';
        const status = first ? 'active' : 'pending';
        const ins = await execute(
          'INSERT INTO users (email, name, role, status, created_at, last_login_at) VALUES (?,?,?,?,?,?)',
          [email, otp.name || email.split('@')[0], role, status, ts, status === 'active' ? ts : null],
          conn
        );
        u = await queryOne('SELECT * FROM users WHERE id = ?', [ins.insertId], conn);
      } else if (u.status === 'active') {
        await execute('UPDATE users SET last_login_at = ? WHERE id = ?', [ts, u.id], conn);
        u = await queryOne('SELECT * FROM users WHERE id = ?', [u.id], conn);
      }
      return u;
    });

    if (user.status === 'disabled') {
      return res.status(403).json({ error: 'This account has been disabled by an admin.' });
    }
    if (user.status === 'pending') {
      return res.json({ status: 'pending' });
    }

    const token = await createSession(user.id);
    setSessionCookie(res, req, token);
    res.json({ status: 'active', user: sanitizeUser(user) });
  }));

  app.post('/api/auth/google', wrap(async (req, res) => {
    const profile = await verifyGoogleCredential(req.body?.credential);
    const ts = now();

    const user = await withTransaction(async (conn) => {
      let u = await queryOne('SELECT * FROM users WHERE google_sub = ? OR email = ? FOR UPDATE', [profile.sub, profile.email], conn);
      if (!u) {
        const cnt = await queryOne('SELECT COUNT(*) AS n FROM users FOR UPDATE', [], conn);
        const first = (cnt?.n || 0) === 0;
        if (first && !isLocalRequest(req) && process.env.ALLOW_REMOTE_BOOTSTRAP !== '1') {
          throw Object.assign(new Error('First admin account must be created from localhost.'), { status: 403 });
        }
        const role = first ? 'admin' : 'member';
        const status = first ? 'active' : 'pending';
        const ins = await execute(
          'INSERT INTO users (email, name, role, status, google_sub, created_at, last_login_at) VALUES (?,?,?,?,?,?,?)',
          [profile.email, profile.name, role, status, profile.sub, ts, status === 'active' ? ts : null],
          conn
        );
        u = await queryOne('SELECT * FROM users WHERE id = ?', [ins.insertId], conn);
      } else {
        await execute(
          'UPDATE users SET google_sub = COALESCE(google_sub, ?), name = COALESCE(NULLIF(name, ""), ?), last_login_at = CASE WHEN status = "active" THEN ? ELSE last_login_at END WHERE id = ?',
          [profile.sub, profile.name, ts, u.id],
          conn
        );
        u = await queryOne('SELECT * FROM users WHERE id = ?', [u.id], conn);
      }
      return u;
    });

    if (user.status === 'disabled') {
      return res.status(403).json({ error: 'This account has been disabled by an admin.' });
    }
    if (user.status === 'pending') {
      return res.json({ status: 'pending' });
    }

    const token = await createSession(user.id);
    setSessionCookie(res, req, token);
    res.json({ status: 'active', user: sanitizeUser(user) });
  }));

  app.post('/api/auth/logout', wrap(async (req, res) => {
    const token = parseCookies(req)[COOKIE_NAME];
    if (token) await execute('DELETE FROM sessions WHERE token_hash = ?', [sha256(token)]);
    clearSessionCookie(res, req);
    res.json({ ok: true });
  }));
}

export function registerUserRoutes(app, wrap) {
  const requireAdmin = (req, res, next) => {
    if (req.user?.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
    next();
  };

  app.get('/api/users', requireAdmin, wrap(async (req, res) => {
    const rows = await queryAll(
      `SELECT id, email, name, role, status, (google_sub IS NOT NULL) AS google, created_at, last_login_at
       FROM users
       ORDER BY FIELD(status, 'pending', 'active', 'disabled'), created_at ASC`
    );
    res.json(rows.map((r) => ({ ...r, google: Boolean(r.google) })));
  }));

  app.post('/api/users/:id', requireAdmin, wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid user ID' });
    const target = await queryOne('SELECT * FROM users WHERE id = ?', [id]);
    if (!target) return res.status(404).json({ error: 'User not found' });

    const { status, role } = req.body || {};
    if (status !== undefined) {
      if (!['active', 'disabled'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
      if (id === req.user.id && status !== 'active') return res.status(400).json({ error: 'You cannot disable your own account' });
      await execute('UPDATE users SET status = ? WHERE id = ?', [status, id]);
      if (status === 'disabled') await execute('DELETE FROM sessions WHERE user_id = ?', [id]);
    }
    if (role !== undefined) {
      if (!['admin', 'member'].includes(role)) return res.status(400).json({ error: 'Invalid role' });
      if (id === req.user.id && role !== 'admin') return res.status(400).json({ error: 'You cannot remove your own admin role' });
      await execute('UPDATE users SET role = ? WHERE id = ?', [role, id]);
    }
    res.json({ ok: true });
  }));

  app.delete('/api/users/:id', requireAdmin, wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid user ID' });
    if (id === req.user.id) return res.status(400).json({ error: 'You cannot delete your own account' });
    const resDel = await execute('DELETE FROM users WHERE id = ?', [id]);
    if (!resDel.affectedRows) return res.status(404).json({ error: 'User not found' });
    res.json({ ok: true });
  }));
}

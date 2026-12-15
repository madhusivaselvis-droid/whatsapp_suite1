import 'dotenv/config';
import { spawn } from 'node:child_process';
import mysql from 'mysql2/promise';

const port = 3107;
const base = `http://127.0.0.1:${port}`;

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
    'sessions', 'auth_otps', 'users',
    'link_clicks', 'webhook_events', 'recipients', 'campaigns',
    'consent_events', 'contacts', 'check_log', 'inbound', 'uploads', 'templates', 'settings',
  ]) {
    await pool.query(`TRUNCATE TABLE \`${t}\``);
  }
  await pool.query('SET FOREIGN_KEY_CHECKS = 1');
}

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERTION FAILED: ' + msg);
}

function extractCookie(res) {
  const setCookie = res.headers.getSetCookie?.() || [res.headers.get('set-cookie')].filter(Boolean);
  for (const line of setCookie) {
    const m = String(line).match(/wms_sid=([^;]+)/);
    if (m) return `wms_sid=${m[1]}`;
  }
  return '';
}

async function req(p, { method = 'GET', body, cookie, csrf = true } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (csrf) headers['X-Requested-With'] = 'fetch';
  if (cookie) headers['Cookie'] = cookie;
  const res = await fetch(base + p, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { ok: res.ok, status: res.status, headers: res.headers, data, cookie: extractCookie(res) };
}

await resetDb();

const childEnv = { ...process.env, PORT: String(port) };
delete childEnv.DISABLE_AUTH;
delete childEnv.SMTP_HOST;

const child = spawn(process.execPath, ['--no-warnings', 'server.js'], {
  env: childEnv,
  stdio: ['ignore', 'pipe', 'pipe'],
});

let logs = '';
child.stdout.on('data', (d) => { logs += d.toString(); });
child.stderr.on('data', (d) => { logs += d.toString(); });

function latestOtpFor(email) {
  const re = new RegExp(`\\[AUTH OTP\\] Sign-in code for ${email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: (\\d{6})`, 'g');
  let match;
  let last = null;
  while ((match = re.exec(logs)) !== null) last = match[1];
  return last;
}

try {
  for (let i = 0; i < 80; i++) {
    if (logs.includes('running at')) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert(logs.includes('running at'), 'Server did not start in time: ' + logs);

  // 1. Unauthenticated guards + login page & media assets
  const rootUnauth = await req('/', { csrf: false });
  assert(rootUnauth.status === 302 && rootUnauth.headers.get('location') === '/login', 'GET / should redirect to /login when unauthenticated');

  const apiUnauth = await req('/api/campaigns');
  assert(apiUnauth.status === 401, 'GET /api/campaigns should return 401 when unauthenticated');

  const loginPage = await req('/login', { csrf: false });
  assert(loginPage.status === 200, 'GET /login should return 200');
  for (const needle of ['higrev-logo.jpg', 'demo-walkthrough.mp4', 'demo-carousel.mp4', 'demoDialog', 'autocomplete="one-time-code"', 'spellcheck="false"']) {
    assert(String(loginPage.data).includes(needle), `login.html missing expected content: ${needle}`);
  }

  for (const mediaPath of ['/media/higrev-logo.jpg', '/media/demo-walkthrough.mp4', '/media/demo-carousel.mp4']) {
    const mRes = await fetch(base + mediaPath);
    assert(mRes.ok, `Media asset failed to load: ${mediaPath} (${mRes.status})`);
  }
  console.log('PASS: Unauthenticated redirects, login page markup, and media assets verified');

  // 2. First-user local admin bootstrap via console OTP
  const cfg1 = await req('/api/auth/config');
  assert(cfg1.ok && cfg1.data.firstUser === true && cfg1.data.local === true, 'Expected firstUser=true, local=true');

  const adminEmail = 'admin@higrev.test';
  const otpReq1 = await req('/api/auth/otp/request', {
    method: 'POST',
    body: { email: adminEmail, mode: 'register', name: 'Admin User' },
  });
  assert(otpReq1.ok && otpReq1.data.via === 'console', 'First-admin OTP request failed: ' + JSON.stringify(otpReq1.data));

  const adminCode = latestOtpFor(adminEmail);
  assert(adminCode && /^\d{6}$/.test(adminCode), 'Admin OTP code not found in console logs');

  const otpVer1 = await req('/api/auth/otp/verify', {
    method: 'POST',
    body: { email: adminEmail, code: adminCode },
  });
  assert(otpVer1.ok && otpVer1.data.status === 'active' && otpVer1.data.user.role === 'admin', 'Admin OTP verify failed');
  const adminCookie = otpVer1.cookie;
  assert(adminCookie.startsWith('wms_sid='), 'Expected wms_sid session cookie on admin login');

  // 3. CSRF enforcement & authenticated dashboard access
  const csrfFail = await req('/api/settings', {
    method: 'POST',
    cookie: adminCookie,
    csrf: false,
    body: { demoMode: '1' },
  });
  assert(csrfFail.status === 403, 'Expected 403 when X-Requested-With: fetch is missing');

  const rootAuth = await req('/', { cookie: adminCookie, csrf: false });
  assert(rootAuth.status === 200 && String(rootAuth.data).includes('HigREV'), 'Authenticated GET / should serve index.html');

  const setOk = await req('/api/settings', {
    method: 'POST',
    cookie: adminCookie,
    body: { demoMode: '1', checkerMode: 'simulate' },
  });
  assert(setOk.ok, 'Admin settings update failed');
  console.log('PASS: First-admin OTP bootstrap, session cookie, and CSRF protection verified');

  // 4. Second user signup -> pending -> admin approval -> login -> member permissions
  const memberEmail = 'member@higrev.test';
  const otpReq2 = await req('/api/auth/otp/request', {
    method: 'POST',
    body: { email: memberEmail, mode: 'register', name: 'Team Member' },
  });
  assert(otpReq2.ok, 'Member signup OTP request failed');
  const memberCode1 = latestOtpFor(memberEmail);
  assert(memberCode1, 'Member signup OTP not logged');

  const otpVer2 = await req('/api/auth/otp/verify', {
    method: 'POST',
    body: { email: memberEmail, code: memberCode1 },
  });
  assert(otpVer2.ok && otpVer2.data.status === 'pending' && !otpVer2.cookie, 'Second user should remain pending without session cookie');

  const usersList = await req('/api/users', { cookie: adminCookie });
  assert(usersList.ok && usersList.data.length === 2, 'Admin should see 2 users');
  const pendingUser = usersList.data.find((u) => u.email === memberEmail);
  assert(pendingUser && pendingUser.status === 'pending' && pendingUser.role === 'member', 'Pending member row mismatch');

  const approveRes = await req(`/api/users/${pendingUser.id}`, {
    method: 'POST',
    cookie: adminCookie,
    body: { status: 'active' },
  });
  assert(approveRes.ok, 'Admin approval failed');

  // Member signs in now that status is active
  const otpReq3 = await req('/api/auth/otp/request', {
    method: 'POST',
    body: { email: memberEmail, mode: 'login' },
  });
  assert(otpReq3.ok, 'Active member login OTP request failed');
  const memberCode2 = latestOtpFor(memberEmail);
  const otpVer3 = await req('/api/auth/otp/verify', {
    method: 'POST',
    body: { email: memberEmail, code: memberCode2 },
  });
  assert(otpVer3.ok && otpVer3.data.status === 'active' && otpVer3.data.user.role === 'member', 'Approved member login failed');
  const memberCookie = otpVer3.cookie;
  assert(memberCookie, 'Expected session cookie for approved member');

  const memberUsersForbidden = await req('/api/users', { cookie: memberCookie });
  assert(memberUsersForbidden.status === 403, 'Non-admin member must get 403 on /api/users');
  console.log('PASS: Pending signup, admin approval, member login, and role guard verified');

  // 5. Template edit & campaign creation as authenticated user
  const tplList = await req('/api/templates?all=1', { cookie: memberCookie });
  assert(tplList.ok && Array.isArray(tplList.data) && tplList.data.length > 0, 'Templates list failed');
  const targetTpl = tplList.data.find((t) => t.name === 'order_update') || tplList.data[0];

  const tplCreate = await req('/api/templates', {
    method: 'POST',
    cookie: memberCookie,
    body: {
      kind: 'text',
      name: 'auth_e2e_promo',
      language: 'en',
      category: 'MARKETING',
      headerText: 'HigREV Deal',
      body: 'Hi {{1}}, welcome to HigREV!',
      examples: { 1: 'Priya' },
      footer: 'Reply STOP to opt out',
      buttons: [{ type: 'URL', text: 'Shop now', url: 'https://example.com/deals' }],
      consent: { optout: true, optin: false, unsubLink: false },
    },
  });
  assert(tplCreate.ok, 'Authenticated template creation failed: ' + JSON.stringify(tplCreate.data));

  const tplListAfter = await req('/api/templates?all=1', { cookie: memberCookie });
  const createdTpl = tplListAfter.data.find((t) => t.name === 'auth_e2e_promo');
  assert(createdTpl?.id, 'Created template missing from list');

  const tplEdit = await req(`/api/templates/${encodeURIComponent(createdTpl.id)}`, {
    method: 'PUT',
    cookie: memberCookie,
    body: {
      headerText: 'HigREV Deal Updated',
      body: 'Hello {{1}}, check our new deals!',
      footer: 'Updated footer',
      buttons: [{ index: 0, text: 'Open store', url: 'https://example.com/new' }],
    },
  });
  assert(tplEdit.ok, 'Authenticated template edit failed');

  const campRes = await req('/api/campaigns', {
    method: 'POST',
    cookie: memberCookie,
    body: {
      name: 'Auth E2E Campaign',
      template: targetTpl,
      mapping: {
        'body:customer_name': { type: 'column', value: 'name' },
        'body:order_id': { type: 'column', value: 'order' },
      },
      sendRate: 50,
      phoneColumn: 'phone',
      nameColumn: 'name',
      rows: [{ phone: '9876543210', name: 'Priya', order: 'ORD-1' }],
      requireVerified: false,
      requireOptin: true,
      consentConfirmed: true,
      consentSource: 'Auth E2E test',
    },
  });
  assert(campRes.ok && campRes.data.id, 'Authenticated campaign creation failed: ' + JSON.stringify(campRes.data));
  console.log('PASS: Authenticated template create/edit & campaign creation verified');

  // 6. Disabling member revokes session; logout revokes admin session
  const disableRes = await req(`/api/users/${pendingUser.id}`, {
    method: 'POST',
    cookie: adminCookie,
    body: { status: 'disabled' },
  });
  assert(disableRes.ok, 'Admin disable user failed');

  const memberMeAfterDisable = await req('/api/auth/me', { cookie: memberCookie });
  assert(memberMeAfterDisable.status === 401, 'Disabled member session should be invalidated');

  const logoutRes = await req('/api/auth/logout', { method: 'POST', cookie: adminCookie });
  assert(logoutRes.ok, 'Admin logout failed');
  const adminMeAfterLogout = await req('/api/auth/me', { cookie: adminCookie });
  assert(adminMeAfterLogout.status === 401, 'Logged-out admin session should return 401');
  console.log('PASS: User disable session revocation and logout verified');

  console.log('\nALL AUTH & E2E CHECKS PASSED');
} finally {
  child.kill();
  await pool.end();
}

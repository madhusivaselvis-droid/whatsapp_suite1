import 'dotenv/config';
import { spawn } from 'node:child_process';
import mysql from 'mysql2/promise';

const port = 3106;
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
    'link_clicks', 'webhook_events', 'recipients', 'campaigns',
    'consent_events', 'contacts', 'check_log', 'inbound', 'uploads', 'templates', 'settings',
  ]) {
    await pool.query(`TRUNCATE TABLE \`${t}\``);
  }
  await pool.query('SET FOREIGN_KEY_CHECKS = 1');
}

async function api(p, opts = {}) {
  const res = await fetch(base + p, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const txt = await res.text();
  let data;
  try { data = JSON.parse(txt); } catch { data = txt; }
  return { ok: res.ok, status: res.status, data };
}

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERTION FAILED: ' + msg);
}

await resetDb();

const child = spawn(process.execPath, ['--no-warnings', 'server.js'], {
  env: { ...process.env, PORT: String(port) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
child.stdout.on('data', (d) => { logs += d; });
child.stderr.on('data', (d) => { logs += d; });

try {
  for (let i = 0; i < 80; i++) {
    if (logs.includes('running at')) break;
    await new Promise((r) => setTimeout(r, 250));
  }

  // Ensure demo mode + simulate checker
  const setRes = await api('/api/settings', { method: 'POST', body: { demoMode: '1', checkerMode: 'simulate' } });
  assert(setRes.ok, 'Settings update failed');

  // Verify static assets including new edit-template.css
  const idx = await fetch(base + '/');
  assert(idx.ok && (await idx.text()).includes('edit-template.css'), 'index.html should include edit-template.css');
  const css = await fetch(base + '/edit-template.css');
  assert(css.ok, 'edit-template.css should be served with 200');
  console.log('PASS: Static files and edit-template.css served');

  // 1. Create a template with header text, body var {{1}}, footer, URL, PHONE_NUMBER, and Stop quick reply
  const createTpl = await api('/api/templates', {
    method: 'POST',
    body: {
      kind: 'text',
      name: 'spring_promo_2026',
      language: 'en',
      category: 'MARKETING',
      headerText: 'Original Header',
      body: 'Hello {{1}}, check out our spring deals!',
      examples: { 1: 'Priya' },
      footer: 'Original footer',
      buttons: [
        { type: 'URL', text: 'Visit site', url: 'https://original.example.com/deals' },
        { type: 'PHONE_NUMBER', text: 'Call desk', phone: '+919876543210' },
      ],
      consent: { optout: true, optin: false, unsubLink: false },
    },
  });
  assert(createTpl.ok, 'Create template failed: ' + JSON.stringify(createTpl.data));

  const list1 = await api('/api/templates?all=1');
  const origTpl = list1.data.find((t) => t.name === 'spring_promo_2026');
  assert(origTpl && origTpl.id, 'Created template not found in /api/templates?all=1');

  // 2. Existing flows: send test message + create/run campaign with original template
  const testMsg = await api('/api/test-message', {
    method: 'POST',
    body: {
      template: origTpl,
      mapping: { 'body:1': { type: 'text', value: 'Priya' } },
      row: { name: 'Priya' },
      phone: '9876500001',
    },
  });
  assert(testMsg.ok && testMsg.data.ok && testMsg.data.demo === true, 'Test message failed: ' + JSON.stringify(testMsg.data));

  const campCreate = await api('/api/campaigns', {
    method: 'POST',
    body: {
      name: 'Before Edit Campaign',
      template: origTpl,
      mapping: { 'body:1': { type: 'column', value: 'name' } },
      sendRate: 50,
      phoneColumn: 'phone',
      nameColumn: 'name',
      rows: [
        { phone: '9876500001', name: 'Priya' },
        { phone: '9876500002', name: 'Arun' },
      ],
      requireVerified: false,
      requireOptin: true,
      consentConfirmed: true,
      consentSource: 'Phase 3 test',
    },
  });
  assert(campCreate.ok, 'Create campaign failed: ' + JSON.stringify(campCreate.data));
  const campId = campCreate.data.id;

  const startRes = await api(`/api/campaigns/${campId}/start`, { method: 'POST' });
  assert(startRes.ok, 'Start campaign failed');
  let campDetail;
  for (let i = 0; i < 40; i++) {
    campDetail = await api(`/api/campaigns/${campId}`);
    if (campDetail.data.status === 'finished') break;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert(campDetail.data.status === 'finished' && campDetail.data.counts.sent === 2, 'Campaign report did not finish cleanly');
  console.log('PASS: Existing flows (test message, create campaign, send, report) succeeded');

  // 3. Edit template URL, phone, body, header, footer
  const editRes = await api(`/api/templates/${encodeURIComponent(origTpl.id)}`, {
    method: 'PUT',
    body: {
      headerText: 'Updated Header',
      body: 'Hi {{1}}, enjoy our updated spring sale!',
      footer: 'Updated footer',
      buttons: [
        { index: 0, text: 'Shop updated', url: 'https://updated.example.com/sale' },
        { index: 1, text: 'Call support', phone_number: '+91 99887 76655' },
      ],
    },
  });
  assert(editRes.ok && editRes.data.demo === true && editRes.data.updated_at > 0, 'Edit template failed: ' + JSON.stringify(editRes.data));

  // Verify DB row directly
  const [dbRows] = await pool.query('SELECT * FROM templates WHERE id = ?', [origTpl.localId]);
  assert(dbRows.length === 1 && dbRows[0].updated_at === editRes.data.updated_at, 'DB updated_at mismatch');
  const dbMeta = JSON.parse(dbRows[0].meta_json);
  const dbBtns = dbMeta.components.find((c) => c.type === 'BUTTONS').buttons;
  assert(dbBtns[0].url === 'https://updated.example.com/sale' && dbBtns[0].text === 'Shop updated', 'DB URL button not updated');
  assert(dbBtns[1].phone_number === '+919988776655' && dbBtns[1].text === 'Call support', 'DB phone button not updated');
  assert(dbBtns[2].type === 'QUICK_REPLY' && dbBtns[2].text === 'Stop promotions', 'QUICK_REPLY button must be preserved');
  assert(dbMeta.components.find((c) => c.type === 'BODY').example.body_text[0][0] === 'Priya', 'Body example must be preserved');

  // Verify Templates list API returns new values for preview
  const list2 = await api('/api/templates?all=1');
  const updatedTpl = list2.data.find((t) => t.name === 'spring_promo_2026');
  const listBtns = updatedTpl.components.find((c) => c.type === 'BUTTONS').buttons;
  assert(listBtns[0].url === 'https://updated.example.com/sale' && listBtns[1].phone_number === '+919988776655', 'Templates list did not return updated values');
  assert(updatedTpl.components.find((c) => c.type === 'BODY').text === 'Hi {{1}}, enjoy our updated spring sale!', 'Templates list body not updated');
  console.log('PASS: DB row and Templates list reflect updated URL, phone, header, body, footer with quick replies preserved');

  // Verify dynamic {{1}} URL with example works
  const dynEdit = await api(`/api/templates/${encodeURIComponent(origTpl.id)}`, {
    method: 'PUT',
    body: {
      body: 'Hi {{1}}, enjoy our updated spring sale!',
      buttons: [
        { index: 0, text: 'Shop updated', url: 'https://updated.example.com/r/{{1}}', example: 'https://updated.example.com/r/sample123' },
      ],
    },
  });
  assert(dynEdit.ok, 'Dynamic {{1}} URL edit should succeed: ' + JSON.stringify(dynEdit.data));

  // Verify older campaign still shows original template snapshot
  const campAfter = await api(`/api/campaigns/${campId}`);
  const campBtns = campAfter.data.template.components.find((c) => c.type === 'BUTTONS').buttons;
  assert(campBtns[0].url === 'https://original.example.com/deals', 'Older campaign template URL must remain unchanged');
  assert(campBtns[1].phone_number === '+919876543210', 'Older campaign template phone must remain unchanged');
  assert(campAfter.data.template.components.find((c) => c.type === 'BODY').text === 'Hello {{1}}, check out our spring deals!', 'Older campaign body must remain unchanged');
  console.log('PASS: Existing campaign kept its original template snapshot');

  // 4. Negative validations
  const badCases = [
    ['name change', { name: 'renamed_tpl', body: 'Hi {{1}}!' }],
    ['language change', { language: 'hi', body: 'Hi {{1}}!' }],
    ['phone missing +', { body: 'Hi {{1}}!', buttons: [{ index: 1, text: 'Call', phone_number: '9876543210' }] }],
    ['phone too short', { body: 'Hi {{1}}!', buttons: [{ index: 1, text: 'Call', phone_number: '+1234' }] }],
    ['http non-https URL', { body: 'Hi {{1}}!', buttons: [{ index: 0, text: 'Link', url: 'http://example.com' }] }],
    ['URL missing example for {{1}}', { body: 'Hi {{1}}!', buttons: [{ index: 0, text: 'Link', url: 'https://example.com/{{1}}' }] }],
    ['button label > 25 chars', { body: 'Hi {{1}}!', buttons: [{ index: 0, text: 'A'.repeat(26), url: 'https://example.com' }] }],
    ['non-sequential body vars', { body: 'Hi {{2}}, check this!' }],
  ];
  for (const [label, body] of badCases) {
    const r = await api(`/api/templates/${encodeURIComponent(origTpl.id)}`, { method: 'PUT', body });
    assert(!r.ok && r.status === 400, `Expected 400 rejection for ${label}, got ${r.status}`);
  }
  console.log(`PASS: All ${badCases.length} validation rejections passed`);
} finally {
  child.kill();
  await pool.end();
}

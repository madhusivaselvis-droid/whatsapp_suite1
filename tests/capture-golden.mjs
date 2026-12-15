import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const outDir = process.env.OUT_DIR ? path.resolve(process.env.OUT_DIR) : path.join(ROOT, 'tests', 'golden');
const port = Number(process.env.TEST_PORT || 3101);
const baseUrl = `http://127.0.0.1:${port}`;

fs.mkdirSync(outDir, { recursive: true });

function parseCsv(text) {
  const lines = text.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  const headers = lines[0].split(',').map((s) => s.trim());
  return lines.slice(1).map((line) => {
    const vals = line.split(',');
    return Object.fromEntries(headers.map((h, i) => [h, (vals[i] ?? '').trim()]));
  });
}

async function api(p, opts = {}) {
  const res = await fetch(baseUrl + p, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) throw new Error(`${opts.method || 'GET'} ${p} -> ${res.status}: ${text}`);
  return data;
}

async function waitForServer(timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(baseUrl + '/api/settings');
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Server did not become ready in time');
}

const env = { ...process.env, PORT: String(port) };
const child = spawn(process.execPath, ['--no-warnings', 'server.js'], {
  cwd: ROOT,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});

let logs = '';
child.stdout.on('data', (d) => { logs += d.toString(); });
child.stderr.on('data', (d) => { logs += d.toString(); });

try {
  await waitForServer();

  // 1. Configure demo mode + checkerMode=simulate
  await api('/api/settings', {
    method: 'POST',
    body: {
      demoMode: '1',
      checkerMode: 'simulate',
      countryCode: '91',
      businessName: 'Our business',
    },
  });

  // 2. Load templates and sample-contacts.csv
  const templates = await api('/api/templates');
  const tpl = templates.find((t) => t.name === 'festive_offer');
  if (!tpl) throw new Error('festive_offer template not found');

  const csvText = fs.readFileSync(path.join(ROOT, 'public', 'sample-contacts.csv'), 'utf8');
  const rows = parseCsv(csvText);

  // 3. Create campaign seeded with public/sample-contacts.csv
  const created = await api('/api/campaigns', {
    method: 'POST',
    body: {
      name: 'Golden Demo Campaign',
      template: tpl,
      mapping: {
        'header:media': { type: 'text', value: 'https://example.com/banner.jpg' },
        'body:1': { type: 'column', value: 'name' },
        'body:2': { type: 'column', value: 'discount' },
        'body:3': { type: 'column', value: 'valid_till' },
        'button:0': { type: 'track' },
      },
      clickUrl: 'https://example.com/offer',
      sendRate: 50,
      phoneColumn: 'phone',
      nameColumn: 'name',
      rows,
      requireVerified: true,
      requireOptin: true,
      consentConfirmed: true,
      consentSource: 'Sample CSV seed',
    },
  });

  // 4. Start campaign and wait for completion + demo webhooks
  await api(`/api/campaigns/${created.id}/start`, { method: 'POST' });

  const t0 = Date.now();
  let campaign;
  while (Date.now() - t0 < 60000) {
    campaign = await api(`/api/campaigns/${created.id}`);
    if (campaign.status === 'finished') break;
    await new Promise((r) => setTimeout(r, 500));
  }
  if (campaign?.status !== 'finished') {
    throw new Error(`Campaign did not finish in time; status=${campaign?.status}`);
  }

  // Wait for simulated demoSend status/reply callbacks (max ~14s) to settle
  await new Promise((r) => setTimeout(r, 14000));

  // 5. Find a recipient that was sent, and send a fake STOP webhook for it
  const recPage = await api(`/api/campaigns/${created.id}/recipients?filter=all&page=1&q=`);
  const target = recPage.rows.find((r) => r.status !== 'skipped') || recPage.rows[0];
  if (!target) throw new Error('No recipient found for STOP webhook');

  const stopRes = await fetch(baseUrl + '/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        changes: [{
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            contacts: [{ wa_id: target.phone, profile: { name: target.name || 'Test User' } }],
            messages: [{
              from: target.phone,
              id: 'wamid.GOLDEN_STOP_' + target.phone,
              timestamp: String(Math.floor(Date.now() / 1000)),
              type: 'text',
              text: { body: 'STOP' },
            }],
          },
        }],
      }],
    }),
  });
  if (!stopRes.ok) throw new Error('STOP webhook failed: ' + stopRes.status);

  await new Promise((r) => setTimeout(r, 300));

  // 6. Capture every GET endpoint used by app.js
  const endpoints = [
    ['settings.json', '/api/settings'],
    ['templates.json', '/api/templates'],
    ['templates_all.json', '/api/templates?all=1'],
    ['checker_status.json', '/api/checker/status'],
    ['contacts.json', '/api/contacts?filter=all&page=1&q='],
    ['contact_history.json', `/api/contacts/${encodeURIComponent(target.phone)}/history`],
    ['campaigns.json', '/api/campaigns'],
    ['campaign_detail.json', `/api/campaigns/${created.id}`],
    ['campaign_recipients.json', `/api/campaigns/${created.id}/recipients?filter=all&page=1&q=`],
    ['inbox.json', '/api/inbox'],
    ['optouts.json', '/api/optouts'],
  ];

  for (const [file, endpoint] of endpoints) {
    const data = await api(endpoint);
    fs.writeFileSync(path.join(outDir, file), JSON.stringify(data, null, 2) + '\n');
  }

  console.log(JSON.stringify({
    ok: true,
    outDir,
    campaignId: created.id,
    stopPhone: target.phone,
    files: endpoints.map(([f]) => f),
  }, null, 2));
} finally {
  child.kill();
}

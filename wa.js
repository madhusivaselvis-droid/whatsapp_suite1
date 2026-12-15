// WhatsApp Cloud API client (plus a demo simulator that needs no Meta account).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { queryAll, queryOne, execute, getSettings, isDemo, UPLOAD_DIR } from './db.js';

const GRAPH = 'https://graph.facebook.com';

export class WaError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

function graphError(res, data) {
  const e = data.error || {};
  const details = e.error_user_msg || e.error_data?.details;
  return new WaError((e.message || `HTTP ${res.status}`) + (details ? ` (${details})` : ''), String(e.code ?? res.status));
}

async function graph(method, pathPart, body) {
  const s = await getSettings();
  if (!s.accessToken) throw new WaError('Access token is not set (Settings page)', 'config');
  const res = await fetch(`${GRAPH}/${s.apiVersion}/${pathPart}`, {
    method,
    headers: { Authorization: `Bearer ${s.accessToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw graphError(res, data);
  return data;
}

// ---------- Uploaded images ----------
export async function getUpload(id) {
  return id ? queryOne('SELECT * FROM uploads WHERE id = ?', [String(id)]) : null;
}
const uploadPath = (u) => path.join(UPLOAD_DIR, u.file);

/** Media object for sending: Meta media id (live) or a placeholder (demo). Cached ~25 days. */
async function mediaForSend(uploadId) {
  const u = await getUpload(uploadId);
  if (!u) throw new WaError('Uploaded image not found', 'data');
  if (await isDemo()) return { link: `https://example.com/demo-media/${u.id}` };
  if (u.meta_media_id && Date.now() - u.meta_media_at < 25 * 24 * 3600 * 1000) return { id: u.meta_media_id };
  const s = await getSettings();
  const fd = new FormData();
  fd.append('messaging_product', 'whatsapp');
  fd.append('type', u.mime);
  fd.append('file', new Blob([fs.readFileSync(uploadPath(u))], { type: u.mime }), u.original_name || u.file);
  const res = await fetch(`${GRAPH}/${s.apiVersion}/${s.phoneNumberId}/media`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${s.accessToken}` },
    body: fd,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw graphError(res, data);
  await execute('UPDATE uploads SET meta_media_id = ?, meta_media_at = ? WHERE id = ?', [data.id, Date.now(), u.id]);
  return { id: data.id };
}

/** Sample-image "handle" Meta needs when a template with an image is submitted for approval. */
async function headerHandle(uploadId) {
  const u = await getUpload(uploadId);
  if (!u) throw new WaError('Uploaded image not found', 'data');
  const s = await getSettings();
  if (!s.appId) throw new WaError('App ID is not set (Settings page). It is needed to submit templates with images.', 'config');
  const buf = fs.readFileSync(uploadPath(u));
  const q = new URLSearchParams({ file_name: u.original_name || u.file, file_length: String(buf.length), file_type: u.mime });
  let res = await fetch(`${GRAPH}/${s.apiVersion}/${s.appId}/uploads?${q}`, { method: 'POST', headers: { Authorization: `OAuth ${s.accessToken}` } });
  let data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw graphError(res, data);
  res = await fetch(`${GRAPH}/${s.apiVersion}/${data.id}`, {
    method: 'POST',
    headers: { Authorization: `OAuth ${s.accessToken}`, file_offset: '0' },
    body: buf,
  });
  data = await res.json().catch(() => ({}));
  if (!res.ok || data.error || !data.h) throw graphError(res, data);
  return data.h;
}

// ---------- Connection test ----------
export async function testConnection() {
  if (await isDemo()) return { ok: true, demo: true, display_phone_number: '+91 00000 00000', verified_name: 'Demo Business', quality_rating: 'GREEN' };
  const s = await getSettings();
  if (!s.phoneNumberId) throw new WaError('Phone number ID is not set', 'config');
  const d = await graph('GET', `${s.phoneNumberId}?fields=display_phone_number,verified_name,quality_rating,messaging_limit_tier`);
  return { ok: true, ...d };
}

// ---------- Templates ----------
const DEMO_TEMPLATES = [
  {
    name: 'festive_offer',
    language: 'en',
    status: 'APPROVED',
    category: 'MARKETING',
    parameter_format: 'POSITIONAL',
    components: [
      { type: 'HEADER', format: 'IMAGE' },
      { type: 'BODY', text: 'Hi {{1}}, our festive sale is live! 🎉\nGet *{{2}} off* on all services until {{3}}.' },
      { type: 'FOOTER', text: 'Reply STOP to unsubscribe' },
      {
        type: 'BUTTONS',
        buttons: [
          { type: 'URL', text: 'View offer', url: 'https://example.com/r/{{1}}' },
          { type: 'QUICK_REPLY', text: 'Interested' },
        ],
      },
    ],
  },
  {
    name: 'order_update',
    language: 'en',
    status: 'APPROVED',
    category: 'UTILITY',
    parameter_format: 'NAMED',
    components: [{ type: 'BODY', text: 'Hello {{customer_name}}, your order {{order_id}} has been shipped and will arrive soon.' }],
  },
];

function kindOf(t) {
  if ((t.components || []).some((c) => c.type === 'CAROUSEL')) return 'carousel';
  const h = (t.components || []).find((c) => c.type === 'HEADER');
  return h && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(h.format) ? 'image' : 'text';
}

async function localTemplates() {
  const rows = await queryAll('SELECT * FROM templates ORDER BY id DESC');
  return rows.map((r) => {
    const def = JSON.parse(r.def_json);
    return {
      ...JSON.parse(r.meta_json),
      id: r.meta_id || `local-${r.id}`,
      status: r.status,
      localId: r.id,
      exampleUploads: JSON.parse(r.uploads_json),
      columns: def.columns || {},   // {{n}} → contacts-file column name
      samples: def.examples || {},  // {{n}} → example value
      updatedAt: r.updated_at || null,
    };
  });
}

/** Templates with sample images attached. all=false → only APPROVED (usable for sending). */
export async function listTemplates({ all = false } = {}) {
  let list;
  if (await isDemo()) {
    list = [...(await localTemplates()), ...DEMO_TEMPLATES];
  } else {
    const s = await getSettings();
    if (!s.wabaId) throw new WaError('WhatsApp Business Account ID is not set', 'config');
    list = [];
    let url = `${s.wabaId}/message_templates?fields=id,name,language,status,category,components,parameter_format&limit=100`;
    for (let page = 0; page < 20 && url; page++) {
      const d = await graph('GET', url);
      list.push(...(d.data || []));
      const next = d.paging?.next;
      url = next ? next.replace(/^https:\/\/graph\.facebook\.com\/v[\d.]+\//, '') : null;
    }
    const local = new Map((await localTemplates()).map((t) => [`${t.name}|${t.language}`, t]));
    const updated = [];
    for (const t of list) {
      const l = local.get(`${t.name}|${t.language}`);
      if (l) await execute('UPDATE templates SET status = ?, meta_id = ? WHERE id = ?', [t.status, t.id, l.localId]);
      updated.push({ ...t, exampleUploads: l?.exampleUploads || {}, localId: l?.localId, columns: l?.columns || {}, samples: l?.samples || {} });
    }
    list = updated;
  }
  list = list.map((t) => ({ ...t, kind: kindOf(t), exampleUploads: t.exampleUploads || {}, columns: t.columns || {}, samples: t.samples || {} }));
  return all ? list : list.filter((t) => t.status === 'APPROVED');
}

// ---------- Template builder → Meta format ----------
const placeholderList = (text) => [...String(text || '').matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]);

// ---------- Consent (opt-in / opt-out) buttons ----------
export const OPTOUT_TEXT = 'Stop promotions';
export const OPTIN_TEXT = 'Yes, keep me updated';
/** Payload sent with each quick reply so replies can be recognised reliably. */
export function quickReplyPayload(text, i) {
  const t = String(text || '').trim();
  if (/^(stop|unsubscribe|opt[\s-]?out|stop promotions|no more messages)/i.test(t)) return 'OPTOUT';
  if (/^(yes,? keep me updated|subscribe|opt[\s-]?in|keep me updated|start)/i.test(t)) return 'OPTIN';
  return `QR_${i}`;
}

function checkButtons(buttons, where, { allowTracked, clickBase, publicBase }) {
  const out = [];
  const counts = { URL: 0, PHONE_NUMBER: 0, QUICK_REPLY: 0 };
  for (const b of buttons || []) {
    const text = String(b.text || '').trim();
    if (!text) throw new WaError(`${where}: every button needs text`);
    if (text.length > 25) throw new WaError(`${where}: button text "${text}" is longer than 25 characters`);
    counts[b.type] = (counts[b.type] || 0) + 1;
    if (b.type === 'URL' && b.unsub) {
      if (!publicBase) throw new WaError('Set your Public URL in Settings to add an unsubscribe link');
      out.push({ type: 'URL', text, url: publicBase + '/u/{{1}}', example: [publicBase + '/u/sample123'] });
    } else if (b.type === 'URL') {
      if (b.tracked) {
        if (!allowTracked) throw new WaError(`${where}: click tracking is not available here`);
        if (!clickBase) throw new WaError('Set your Public URL in Settings to use click tracking');
        out.push({ type: 'URL', text, url: clickBase + '{{1}}', example: [clickBase + 'sample123'] });
      } else {
        const url = String(b.url || '').trim();
        if (!/^https?:\/\/\S+\.\S+/i.test(url)) throw new WaError(`${where}: button "${text}" needs a full link starting with https://`);
        if (/\{\{/.test(url)) throw new WaError(`${where}: links cannot contain {{ }} (use click tracking instead)`);
        out.push({ type: 'URL', text, url });
      }
    } else if (b.type === 'PHONE_NUMBER') {
      const phone = '+' + String(b.phone || '').replace(/[^\d]/g, '');
      if (phone.length < 9) throw new WaError(`${where}: button "${text}" needs a phone number with country code`);
      out.push({ type: 'PHONE_NUMBER', text, phone_number: phone });
    } else if (b.type === 'QUICK_REPLY') {
      out.push({ type: 'QUICK_REPLY', text });
    } else throw new WaError(`${where}: unknown button type`);
  }
  if (counts.URL > 2) throw new WaError(`${where}: max 2 link buttons`);
  if (counts.PHONE_NUMBER > 1) throw new WaError(`${where}: max 1 call button`);
  if (out.length > 10) throw new WaError(`${where}: max 10 buttons`);
  // Meta requires quick replies and call-to-action buttons to be grouped.
  return [...out.filter((b) => b.type !== 'QUICK_REPLY'), ...out.filter((b) => b.type === 'QUICK_REPLY')];
}

function checkBody(text, examples, max, where) {
  const body = String(text || '').trim();
  if (!body) throw new WaError(`${where}: message text is required`);
  if (body.length > max) throw new WaError(`${where}: message text is ${body.length} characters (max ${max})`);
  const ps = placeholderList(body);
  const uniq = [...new Set(ps)];
  uniq.forEach((p, i) => {
    if (p !== String(i + 1)) throw new WaError(`${where}: variables must be numbered {{1}}, {{2}}, {{3}}… in order`);
  });
  if (/^\{\{/.test(body) || /\}\}$/.test(body)) throw new WaError(`${where}: the text cannot start or end with a variable. Add a word or punctuation around it`);
  const ex = uniq.map((p) => String(examples?.[p] ?? '').trim());
  if (ex.some((v) => !v)) throw new WaError(`${where}: give a sample value for every variable`);
  return { body, example: uniq.length ? { body_text: [ex] } : undefined };
}

/** Adds the consent buttons/line the user ticked in the builder. */
function withConsent(def) {
  const c = def.consent || {};
  const d = { ...def, buttons: [...(def.buttons || [])] };
  if (def.kind === 'carousel') {
    if (c.stopLine && !/reply stop/i.test(d.body || '')) d.body = String(d.body || '').trimEnd() + '\n\nReply STOP to unsubscribe.';
    return d;
  }
  const has = (t) => d.buttons.some((b) => b.type === 'QUICK_REPLY' && b.text.trim().toLowerCase() === t.toLowerCase());
  if (c.optin && !has(OPTIN_TEXT)) d.buttons.push({ type: 'QUICK_REPLY', text: OPTIN_TEXT });
  if (c.optout && !has(OPTOUT_TEXT)) d.buttons.push({ type: 'QUICK_REPLY', text: OPTOUT_TEXT });
  if (c.unsubLink && !d.buttons.some((b) => b.unsub)) d.buttons.push({ type: 'URL', text: 'Unsubscribe', unsub: true });
  return d;
}

export async function buildMetaTemplate(def0, clickBase, publicBase) {
  const def = withConsent(def0);
  const name = String(def.name || '').trim();
  if (!/^[a-z0-9_]{1,512}$/.test(name)) throw new WaError('Template name: use only lowercase letters, numbers and underscores (e.g. diwali_offer_2026)');
  const language = String(def.language || 'en').trim();
  const category = def.category === 'UTILITY' ? 'UTILITY' : 'MARKETING';
  const components = [];
  const uploads = {};
  const kind = ['text', 'image', 'carousel'].includes(def.kind) ? def.kind : 'text';

  if (kind === 'carousel') {
    const top = checkBody(def.body, def.examples, 1024, 'Main message');
    components.push({ type: 'BODY', text: top.body, ...(top.example ? { example: top.example } : {}) });
    const cards = def.cards || [];
    if (cards.length < 2 || cards.length > 10) throw new WaError('A carousel needs 2 to 10 cards');
    let layout = null;
    const outCards = [];
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      const where = `Card ${i + 1}`;
      if (!(await getUpload(c.upload))) throw new WaError(`${where}: upload an image`);
      const text = String(c.body || '').trim();
      if (!text) throw new WaError(`${where}: card text is required`);
      if (text.length > 160) throw new WaError(`${where}: card text is ${text.length} characters (max 160)`);
      if (/\{\{/.test(text)) throw new WaError(`${where}: card text cannot have variables`);
      const buttons = checkButtons(c.buttons, where, { allowTracked: false });
      if (buttons.length < 1 || buttons.length > 2) throw new WaError(`${where}: each card needs 1 or 2 buttons`);
      const sig = buttons.map((b) => b.type).join(',');
      if (layout === null) layout = sig;
      else if (sig !== layout) throw new WaError('All carousel cards must have the same buttons (same number and types)');
      uploads[`card:${i}:header`] = c.upload;
      outCards.push({ components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text }, { type: 'BUTTONS', buttons }] });
    }
    components.push({ type: 'CAROUSEL', cards: outCards });
    return { meta: { name, language, category, parameter_format: 'POSITIONAL', components }, uploads, kind };
  }

  if (kind === 'image') {
    if (!(await getUpload(def.headerUpload))) throw new WaError('Upload the image for this template');
    components.push({ type: 'HEADER', format: 'IMAGE' });
    uploads['header:media'] = def.headerUpload;
  } else if (String(def.headerText || '').trim()) {
    const ht = def.headerText.trim();
    if (ht.length > 60) throw new WaError('Header text: max 60 characters');
    if (/\{\{|[*_~`]|\n/.test(ht)) throw new WaError('Header text cannot have variables, formatting or line breaks');
    components.push({ type: 'HEADER', format: 'TEXT', text: ht });
  }
  const b = checkBody(def.body, def.examples, 1024, 'Message');
  components.push({ type: 'BODY', text: b.body, ...(b.example ? { example: b.example } : {}) });
  const footer = String(def.footer || '').trim();
  if (footer) {
    if (footer.length > 60) throw new WaError('Footer: max 60 characters');
    components.push({ type: 'FOOTER', text: footer });
  }
  const buttons = checkButtons(def.buttons, 'Buttons', { allowTracked: true, clickBase, publicBase });
  if (buttons.length) components.push({ type: 'BUTTONS', buttons });
  return { meta: { name, language, category, parameter_format: 'POSITIONAL', components }, uploads, kind };
}

/** Converts our stored template into the exact payload Meta's create endpoint expects. */
async function toCreatePayload(meta, uploads) {
  const comps = [];
  for (const c of meta.components) {
    if (c.type === 'HEADER' && c.format === 'IMAGE') {
      comps.push({ ...c, example: { header_handle: [await headerHandle(uploads['header:media'])] } });
    } else if (c.type === 'CAROUSEL') {
      const cards = [];
      for (let i = 0; i < c.cards.length; i++) {
        const h = await headerHandle(uploads[`card:${i}:header`]);
        cards.push({ components: c.cards[i].components.map((x) => (x.type === 'HEADER' ? { ...x, example: { header_handle: [h] } } : x)) });
      }
      comps.push({ type: 'CAROUSEL', cards });
    } else comps.push(c);
  }
  const { parameter_format, ...rest } = meta;
  return { ...rest, components: comps };
}

/**
 * Template the client ALREADY got approved by Meta: nothing is submitted again.
 * Live mode: looked up on the WhatsApp account by name + language and Meta's own copy is used.
 * Demo mode: saved as typed, so it can be previewed and tested.
 */
async function buildApprovedTemplate(def) {
  const name = String(def.name || '').trim();
  if (!/^[a-z0-9_]{1,512}$/.test(name)) throw new WaError('Template name: type the exact name from WhatsApp Manager (lowercase letters, numbers and _)');
  const language = String(def.language || 'en').trim();
  const kind = def.kind === 'image' ? 'image' : 'text';
  const body = String(def.body || '').trim();
  if (!body) throw new WaError('Paste the approved message text');
  const vars = [...new Set(placeholderList(body))];
  const named = vars.some((v) => !/^\d+$/.test(v));
  const components = [];
  const uploads = {};
  if (kind === 'image') {
    components.push({ type: 'HEADER', format: 'IMAGE' });
    if (def.headerUpload) {
      if (!(await getUpload(def.headerUpload))) throw new WaError('The image was not found. Upload it again.');
      uploads['header:media'] = def.headerUpload;
    }
  } else if (String(def.headerText || '').trim()) {
    components.push({ type: 'HEADER', format: 'TEXT', text: def.headerText.trim() });
  }
  components.push({ type: 'BODY', text: body });
  if (String(def.footer || '').trim()) components.push({ type: 'FOOTER', text: def.footer.trim() });
  const buttons = (def.buttons || []).filter((b) => String(b.text || '').trim()).map((b) =>
    b.type === 'URL' ? { type: 'URL', text: b.text.trim(), url: String(b.url || '').trim() }
      : b.type === 'PHONE_NUMBER' ? { type: 'PHONE_NUMBER', text: b.text.trim(), phone_number: '+' + String(b.phone || '').replace(/\D/g, '') }
        : { type: 'QUICK_REPLY', text: b.text.trim() });
  if (buttons.length) components.push({ type: 'BUTTONS', buttons });
  const category = def.category === 'UTILITY' ? 'UTILITY' : 'MARKETING';
  return { meta: { name, language, category, parameter_format: named ? 'NAMED' : 'POSITIONAL', components }, uploads, kind };
}

async function importApprovedTemplate(def) {
  const s = await getSettings();
  let { meta, uploads, kind } = await buildApprovedTemplate(def);
  if (await queryOne('SELECT 1 FROM templates WHERE name = ? AND language = ?', [meta.name, meta.language])) {
    throw new WaError(`"${meta.name}" (${meta.language}) is already in your templates list.`);
  }
  let status = 'APPROVED', metaId = null;
  if (!(await isDemo())) {
    if (!s.wabaId) throw new WaError('WhatsApp Business Account ID is not set', 'config');
    const d = await graph('GET', `${s.wabaId}/message_templates?name=${encodeURIComponent(meta.name)}&fields=id,name,language,status,category,components,parameter_format&limit=50`);
    const found = (d.data || []).find((t) => t.name === meta.name && t.language === meta.language);
    if (!found) {
      const langs = (d.data || []).filter((t) => t.name === meta.name).map((t) => t.language);
      throw new WaError(langs.length
        ? `"${meta.name}" exists on your WhatsApp account in language ${langs.join(', ')}, not "${meta.language}". Pick that language.`
        : `No template named "${meta.name}" on this WhatsApp account. Check the exact name in WhatsApp Manager → Message templates. (Templates approved on another business account cannot be used here.)`);
    }
    // Meta's copy is the truth; our pasted text was only to find it.
    meta = { name: found.name, language: found.language, category: found.category, parameter_format: found.parameter_format || 'POSITIONAL', components: found.components };
    kind = kindOf(meta);
    status = found.status;
    metaId = found.id;
  }
  await execute(
    'INSERT INTO templates (name, language, category, kind, status, meta_id, def_json, meta_json, uploads_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [meta.name, meta.language, meta.category, kind, status, metaId, JSON.stringify(def), JSON.stringify(meta), JSON.stringify(uploads), Date.now()]
  );
  return { name: meta.name, status, kind, imported: true };
}

export async function createTemplate(def) {
  if (def.alreadyApproved || def.approved) return importApprovedTemplate(def);
  const s = await getSettings();
  const publicBase = s.publicUrl ? s.publicUrl.replace(/\/+$/, '') : '';
  const clickBase = publicBase ? publicBase + '/r/' : '';
  const { meta, uploads, kind } = await buildMetaTemplate(def, clickBase, publicBase);
  if (await queryOne('SELECT 1 FROM templates WHERE name = ? AND language = ?', [meta.name, meta.language])) {
    throw new WaError(`A template named "${meta.name}" (${meta.language}) already exists. Use a different name.`);
  }
  let status = 'APPROVED', metaId = null;
  if (!(await isDemo())) {
    if (!s.wabaId) throw new WaError('WhatsApp Business Account ID is not set', 'config');
    const d = await graph('POST', `${s.wabaId}/message_templates`, await toCreatePayload(meta, uploads));
    status = d.status || 'PENDING';
    metaId = d.id || null;
    if (d.category) meta.category = d.category; // Meta may re-categorise
  }
  await execute(
    'INSERT INTO templates (name, language, category, kind, status, meta_id, def_json, meta_json, uploads_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [meta.name, meta.language, meta.category, kind, status, metaId, JSON.stringify(def), JSON.stringify(meta), JSON.stringify(uploads), Date.now()]
  );
  return { name: meta.name, status, kind };
}

function validateEditableUrl(rawUrl, rawExample, label) {
  const url = String(rawUrl || '').trim();
  if (!/^https:\/\/\S+\.\S+/i.test(url)) {
    throw new WaError(`Button "${label}": URL must start with https://`);
  }
  const vars = [...new Set(placeholderList(url))];
  if (!vars.length) return { url };
  if (vars.length > 1 || vars[0] !== '1') {
    throw new WaError(`Button "${label}": URL variables only support {{1}}`);
  }
  const ex = Array.isArray(rawExample) ? String(rawExample[0] ?? '').trim() : String(rawExample ?? '').trim();
  const prefix = url.split('{{1}}')[0];
  if (!/^https:\/\/\S+\.\S+/i.test(ex) || /\{\{/.test(ex) || !ex.startsWith(prefix)) {
    throw new WaError(`Button "${label}": provide a full https:// example URL matching ${prefix}...`);
  }
  return { url, example: [ex] };
}

function validateEditablePhone(rawPhone, label) {
  const trimmed = String(rawPhone || '').trim();
  if (!trimmed.startsWith('+')) {
    throw new WaError(`Button "${label}": phone number must start with + and country code (e.g. +919876543210)`);
  }
  const digits = trimmed.slice(1).replace(/[^\d]/g, '');
  if (digits.length < 8 || digits.length > 15) {
    throw new WaError(`Button "${label}": enter a valid international phone number (8–15 digits after +)`);
  }
  return '+' + digits;
}

async function findTemplateForEdit(id) {
  const raw = String(id || '').trim();
  const localMatch = raw.match(/^local-(\d+)$/);
  const numId = localMatch ? Number(localMatch[1]) : (/^\d+$/.test(raw) ? Number(raw) : null);
  const row = numId
    ? await queryOne('SELECT * FROM templates WHERE id = ? OR meta_id = ?', [numId, raw])
    : await queryOne('SELECT * FROM templates WHERE meta_id = ?', [raw]);
  if (row) return row;
  if (await isDemo()) throw new WaError('Template not found');

  // Live mode: if template exists on Meta and wasn't stored locally yet, fetch and store it.
  const d = await graph('GET', `${encodeURIComponent(raw)}?fields=id,name,language,status,category,components,parameter_format`);
  if (!d?.id || !d?.name) throw new WaError('Template not found');
  const meta = {
    name: d.name,
    language: d.language,
    category: d.category || 'MARKETING',
    parameter_format: d.parameter_format || 'POSITIONAL',
    components: d.components || [],
  };
  const kind = kindOf(meta);
  const ins = await execute(
    'INSERT INTO templates (name, language, category, kind, status, meta_id, def_json, meta_json, uploads_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [meta.name, meta.language, meta.category, kind, d.status || 'APPROVED', d.id, JSON.stringify({}), JSON.stringify(meta), JSON.stringify({}), Date.now()]
  );
  return queryOne('SELECT * FROM templates WHERE id = ?', [ins.insertId]);
}

export async function editTemplate(id, patch = {}) {
  const row = await findTemplateForEdit(id);
  if (!row) throw new WaError('Template not found');
  if (patch.name !== undefined && String(patch.name).trim() !== row.name) {
    throw new WaError('Template name cannot be edited');
  }
  if (patch.language !== undefined && String(patch.language).trim() !== row.language) {
    throw new WaError('Template language cannot be edited');
  }

  const meta = JSON.parse(row.meta_json);
  const def = JSON.parse(row.def_json || '{}');
  const uploads = JSON.parse(row.uploads_json || '{}');
  const comps = (meta.components || []).map((c) => JSON.parse(JSON.stringify(c)));

  // Preserve existing body examples (positional or named) merged with any provided examples.
  const existingBody = comps.find((c) => c.type === 'BODY');
  const mergedExamples = { ...(def.examples || {}), ...(patch.examples || {}) };
  if (existingBody?.example?.body_text?.[0]) {
    existingBody.example.body_text[0].forEach((val, idx) => {
      if (!mergedExamples[String(idx + 1)]) mergedExamples[String(idx + 1)] = val;
    });
  }
  if (existingBody?.example?.body_text_named_params) {
    for (const np of existingBody.example.body_text_named_params) {
      if (!mergedExamples[np.param_name]) mergedExamples[np.param_name] = np.example;
    }
  }

  // Validate & update BODY
  const nextBodyRaw = patch.body !== undefined ? patch.body : existingBody?.text;
  let newBodyComp;
  if (meta.parameter_format === 'NAMED') {
    const body = String(nextBodyRaw || '').trim();
    if (!body) throw new WaError('Message: message text is required');
    if (body.length > 1024) throw new WaError(`Message: message text is ${body.length} characters (max 1024)`);
    if (/^\{\{/.test(body) || /\}\}$/.test(body)) {
      throw new WaError('Message: the text cannot start or end with a variable. Add a word or punctuation around it');
    }
    const vars = [...new Set(placeholderList(body))];
    const namedEx = vars.map((p) => {
      const ex = String(mergedExamples[p] ?? '').trim();
      if (!ex) throw new WaError(`Message: give a sample value for {{${p}}}`);
      return { param_name: p, example: ex };
    });
    newBodyComp = { type: 'BODY', text: body, ...(namedEx.length ? { example: { body_text_named_params: namedEx } } : {}) };
  } else {
    const b = checkBody(nextBodyRaw, mergedExamples, 1024, 'Message');
    newBodyComp = { type: 'BODY', text: b.body, ...(b.example ? { example: b.example } : {}) };
  }

  // Validate & update HEADER (preserve media headers untouched)
  const existingHeader = comps.find((c) => c.type === 'HEADER');
  let newHeaderComp = existingHeader || null;
  if (patch.headerText !== undefined) {
    if (existingHeader && existingHeader.format !== 'TEXT') {
      throw new WaError('Header image/media cannot be replaced with header text here');
    }
    const ht = String(patch.headerText || '').trim();
    if (ht) {
      if (ht.length > 60) throw new WaError('Header text: max 60 characters');
      if (/\{\{|[*_~`]|\n/.test(ht)) throw new WaError('Header text cannot have variables, formatting or line breaks');
      newHeaderComp = { type: 'HEADER', format: 'TEXT', text: ht };
    } else {
      newHeaderComp = null;
    }
  }

  // Validate & update FOOTER (non-carousel)
  const existingFooter = comps.find((c) => c.type === 'FOOTER');
  let newFooterComp = existingFooter || null;
  if (patch.footer !== undefined && row.kind !== 'carousel') {
    const ft = String(patch.footer || '').trim();
    if (ft.length > 60) throw new WaError('Footer: max 60 characters');
    newFooterComp = ft ? { type: 'FOOTER', text: ft } : null;
  }

  // Validate & update BUTTONS (preserve QUICK_REPLY buttons exactly as stored)
  const existingButtonsComp = comps.find((c) => c.type === 'BUTTONS');
  let newButtonsComp = existingButtonsComp || null;
  if (Array.isArray(patch.buttons) && existingButtonsComp) {
    const existingBtns = existingButtonsComp.buttons || [];
    const editByIndex = new Map();
    patch.buttons.forEach((b, i) => {
      const idx = Number.isInteger(b?.index) ? b.index : i;
      editByIndex.set(idx, b);
    });
    const nextBtns = existingBtns.map((orig, idx) => {
      if (orig.type === 'QUICK_REPLY') return orig;
      const ed = editByIndex.get(idx);
      if (!ed) return orig;
      const text = String(ed.text !== undefined ? ed.text : orig.text || '').trim();
      if (!text) throw new WaError('Every button needs text');
      if (text.length > 25) throw new WaError(`Button text "${text}" is longer than 25 characters`);
      if (orig.type === 'URL') {
        const { url, example } = validateEditableUrl(
          ed.url !== undefined ? ed.url : orig.url,
          ed.example !== undefined ? ed.example : orig.example,
          text
        );
        return { type: 'URL', text, url, ...(example ? { example } : {}) };
      }
      if (orig.type === 'PHONE_NUMBER') {
        const phoneNumber = validateEditablePhone(
          ed.phone_number !== undefined ? ed.phone_number : (ed.phone !== undefined ? ed.phone : orig.phone_number),
          text
        );
        return { type: 'PHONE_NUMBER', text, phone_number: phoneNumber };
      }
      return orig;
    });
    newButtonsComp = { type: 'BUTTONS', buttons: nextBtns };
  }

  const otherComps = comps.filter((c) => !['HEADER', 'BODY', 'FOOTER', 'BUTTONS'].includes(c.type));
  const newComponents = [
    ...(newHeaderComp ? [newHeaderComp] : []),
    newBodyComp,
    ...(newFooterComp ? [newFooterComp] : []),
    ...(newButtonsComp ? [newButtonsComp] : []),
    ...otherComps,
  ];

  const nextMeta = { ...meta, components: newComponents };
  const nextDef = {
    ...def,
    body: newBodyComp.text,
    examples: mergedExamples,
    ...(newHeaderComp?.format === 'TEXT' ? { headerText: newHeaderComp.text } : patch.headerText !== undefined ? { headerText: '' } : {}),
    ...(row.kind !== 'carousel' ? { footer: newFooterComp?.text || '' } : {}),
    ...(newButtonsComp ? {
      buttons: newButtonsComp.buttons.map((b) =>
        b.type === 'PHONE_NUMBER' ? { type: b.type, text: b.text, phone: b.phone_number } : b
      ),
    } : {}),
  };

  const demoMode = await isDemo();
  let status = row.status;
  if (!demoMode) {
    if (!row.meta_id) throw new WaError('This template has no Meta template ID');
    const payloadComps = [];
    for (const c of newComponents) {
      if (c.type === 'HEADER' && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(c.format) && !c.example?.header_handle && uploads['header:media']) {
        payloadComps.push({ ...c, example: { header_handle: [await headerHandle(uploads['header:media'])] } });
      } else {
        payloadComps.push(c);
      }
    }
    const d = await graph('POST', row.meta_id, { components: payloadComps });
    status = d.status || 'PENDING';
  }

  const updatedAt = Date.now();
  await execute(
    'UPDATE templates SET status = ?, def_json = ?, meta_json = ?, updated_at = ? WHERE id = ?',
    [status, JSON.stringify(nextDef), JSON.stringify(nextMeta), updatedAt, row.id]
  );

  return {
    id: row.meta_id || `local-${row.id}`,
    localId: row.id,
    name: row.name,
    language: row.language,
    status,
    kind: row.kind,
    demo: demoMode,
    updated_at: updatedAt,
    message: demoMode
      ? 'Template updated locally (demo mode — no Meta API call made).'
      : `Template submitted to Meta for review (status: ${status}).`,
  };
}

export async function deleteTemplate(name, language) {
  if (!(await isDemo())) {
    const s = await getSettings();
    await graph('DELETE', `${s.wabaId}/message_templates?name=${encodeURIComponent(name)}`);
  }
  await execute('DELETE FROM templates WHERE name = ? AND language = ?', [name, language]);
}

// ---------- Template fields (what the user must fill per campaign) ----------
function placeholders(text) {
  const seen = [];
  for (const p of placeholderList(text)) if (!seen.includes(p)) seen.push(p);
  return seen;
}

export function templateFields(t) {
  const fields = [];
  for (const c of t.components || []) {
    if (c.type === 'HEADER') {
      if (c.format === 'TEXT') {
        for (const p of placeholders(c.text)) fields.push({ key: `header:${p}`, comp: 'header', param: p, label: `Header {{${p}}}` });
      } else if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(c.format)) {
        const media = c.format.toLowerCase();
        fields.push({ key: 'header:media', comp: 'header', media, label: `Header ${media}` });
      }
    }
    if (c.type === 'BODY') {
      for (const p of placeholders(c.text)) fields.push({ key: `body:${p}`, comp: 'body', param: p, label: `Message {{${p}}}` });
    }
    if (c.type === 'BUTTONS') {
      (c.buttons || []).forEach((b, i) => {
        if (b.type === 'URL' && /\/u\/\{\{/.test(b.url || '')) {
          fields.push({ key: `button:${i}`, comp: 'button', index: i, url: b.url, label: `Button "${b.text}" (unsubscribe link)`, optoutLink: true });
        } else if (b.type === 'URL' && /\{\{/.test(b.url || '')) {
          fields.push({ key: `button:${i}`, comp: 'button', index: i, url: b.url, label: `Button "${b.text}" link ending`, trackable: true });
        }
      });
    }
    if (c.type === 'CAROUSEL') {
      (c.cards || []).forEach((card, i) => {
        for (const cc of card.components || []) {
          if (cc.type === 'HEADER' && ['IMAGE', 'VIDEO'].includes(cc.format)) {
            fields.push({ key: `card:${i}:header`, comp: 'card', card: i, media: cc.format.toLowerCase(), label: `Card ${i + 1} ${cc.format.toLowerCase()}` });
          }
          if (cc.type === 'BUTTONS') {
            (cc.buttons || []).forEach((b, j) => {
              if (b.type === 'URL' && /\{\{/.test(b.url || '')) {
                fields.push({ key: `card:${i}:button:${j}`, comp: 'cardbutton', card: i, index: j, url: b.url, label: `Card ${i + 1} "${b.text}" link ending` });
              }
            });
          }
        }
      });
    }
  }
  return fields;
}

/**
 * Builds the API "components" for one recipient.
 * mapping[field.key] = { type: 'column'|'text'|'track'|'upload', value }
 * Media fields with no mapping fall back to the template's own sample image.
 */
export async function buildComponents(t, mapping, row, trackToken) {
  const fields = templateFields(t);
  const named = t.parameter_format === 'NAMED';
  const missing = [];
  const mapFor = (f) => f.optoutLink ? { type: 'track' }
    : mapping[f.key] || (f.media && t.exampleUploads?.[f.key] ? { type: 'upload', value: t.exampleUploads[f.key] } : {});
  const val = (f) => {
    const m = mapFor(f);
    let v = m.type === 'track' ? trackToken : m.type === 'column' ? row[m.value] : m.value;
    v = String(v ?? '').trim();
    if (!v) missing.push(f.label);
    return v;
  };
  const mediaParam = async (f) => {
    const m = mapFor(f);
    if (m.type === 'upload') {
      if (!(await getUpload(m.value))) { missing.push(f.label); return { type: f.media, [f.media]: { link: '' } }; }
      return { type: f.media, [f.media]: await mediaForSend(m.value) };
    }
    return { type: f.media, [f.media]: { link: val(f) } };
  };
  const textParam = (f) => ({ type: 'text', text: val(f), ...(named ? { parameter_name: f.param } : {}) });

  const components = [];
  const header = fields.filter((f) => f.comp === 'header');
  if (header.length) {
    components.push({ type: 'header', parameters: header[0].media ? [await mediaParam(header[0])] : header.map(textParam) });
  }
  const body = fields.filter((f) => f.comp === 'body');
  if (body.length) components.push({ type: 'body', parameters: body.map(textParam) });
  for (const f of fields.filter((x) => x.comp === 'button')) {
    components.push({ type: 'button', sub_type: 'url', index: String(f.index), parameters: [{ type: 'text', text: val(f) }] });
  }
  // Quick replies carry a payload so opt-in / opt-out taps are recognised exactly.
  const topButtons = (t.components || []).find((c) => c.type === 'BUTTONS')?.buttons || [];
  topButtons.forEach((b, i) => {
    if (b.type === 'QUICK_REPLY') {
      components.push({ type: 'button', sub_type: 'quick_reply', index: String(i), parameters: [{ type: 'payload', payload: quickReplyPayload(b.text, i) }] });
    }
  });
  const carousel = (t.components || []).find((c) => c.type === 'CAROUSEL');
  if (carousel) {
    const cards = [];
    for (let i = 0; i < carousel.cards.length; i++) {
      const comps = [];
      const hf = fields.find((f) => f.key === `card:${i}:header`);
      if (hf) comps.push({ type: 'header', parameters: [await mediaParam(hf)] });
      const btns = carousel.cards[i].components.find((c) => c.type === 'BUTTONS')?.buttons || [];
      btns.forEach((b, j) => {
        if (b.type === 'QUICK_REPLY') {
          const p = quickReplyPayload(b.text, j);
          comps.push({ type: 'button', sub_type: 'quick_reply', index: String(j), parameters: [{ type: 'payload', payload: p.startsWith('QR_') ? `card${i + 1}_${j}` : p }] });
        } else if (b.type === 'URL' && /\{\{/.test(b.url || '')) {
          const f = fields.find((x) => x.key === `card:${i}:button:${j}`);
          comps.push({ type: 'button', sub_type: 'url', index: String(j), parameters: [{ type: 'text', text: val(f) }] });
        }
      });
      cards.push({ card_index: i, components: comps });
    }
    components.push({ type: 'carousel', cards });
  }
  return { components, missing };
}

// ---------- Sending ----------
let demoHook = null; // set by server: receives fake webhook payloads
export function setDemoHook(fn) {
  demoHook = fn;
}

export async function sendTemplate(to, t, components) {
  if (await isDemo()) return demoSend(to, t);
  const s = await getSettings();
  if (!s.phoneNumberId) throw new WaError('Phone number ID is not set', 'config');
  const d = await graph('POST', `${s.phoneNumberId}/messages`, {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'template',
    template: { name: t.name, language: { code: t.language }, components },
  });
  const id = d.messages?.[0]?.id;
  if (!id) throw new WaError('No message id returned by WhatsApp', 'unknown');
  return id;
}

// ---------- Demo simulator ----------
// Fakes Meta's webhook events so the whole flow (reports, replies, failures) can be tried offline.
const rnd = (a, b) => a + Math.random() * (b - a);
const later = (ms, fn) => setTimeout(fn, ms);

function statusEvent(id, to, status, errors) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp',
      statuses: [{ id, recipient_id: to, status, timestamp: String(Math.floor(Date.now() / 1000)), ...(errors ? { errors } : {}) }],
    } }] }],
  };
}

function replyEvent(to, contextId, text, payload) {
  const msg = payload
    ? { type: 'button', button: { text, payload } }
    : { type: 'text', text: { body: text } };
  return {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp',
      contacts: [{ wa_id: to, profile: { name: 'Demo user' } }],
      messages: [{ from: to, id: 'wamid.DEMOIN_' + crypto.randomBytes(8).toString('hex'), timestamp: String(Math.floor(Date.now() / 1000)), ...msg, context: { id: contextId } }],
    } }] }],
  };
}

async function demoSend(to, tpl) {
  if (!/^\d{8,15}$/.test(to)) throw new WaError('(#100) Invalid parameter: phone number', '100');
  const id = 'wamid.DEMO_' + crypto.randomBytes(10).toString('hex');
  const fire = (p) => demoHook && demoHook(p);
  let t = rnd(800, 2000);
  later(t, () => fire(statusEvent(id, to, 'sent')));
  if (Math.random() < 0.08) {
    // Meta's usual failure for numbers that ARE on WhatsApp: marketing-message limit per person.
    later((t += rnd(1000, 3000)), () => fire(statusEvent(id, to, 'failed', [{ code: 131049, title: 'Not delivered to maintain healthy ecosystem engagement', error_data: { details: 'Meta limits how many marketing messages one person receives' } }])));
    return id;
  }
  later((t += rnd(1000, 3000)), () => fire(statusEvent(id, to, 'delivered')));
  if (Math.random() < 0.8) later((t += rnd(2000, 6000)), () => fire(statusEvent(id, to, 'read')));
  // Simulated replies: free text, or a tap on one of the template's quick-reply buttons.
  const qrs = ((tpl?.components || []).find((c) => c.type === 'BUTTONS')?.buttons || [])
    .map((b, i) => ({ b, i })).filter(({ b }) => b.type === 'QUICK_REPLY');
  const roll = Math.random();
  if (roll < 0.3) {
    const pickQr = qrs.length && Math.random() < 0.7;
    if (pickQr) {
      const { b, i } = qrs[Math.floor(Math.random() * qrs.length)];
      later((t += rnd(2000, 6000)), () => fire(replyEvent(to, id, b.text, quickReplyPayload(b.text, i))));
    } else {
      const replies = ['Yes, interested', 'Please share more details', 'Price?', 'STOP'];
      later((t += rnd(2000, 6000)), () => fire(replyEvent(to, id, replies[Math.floor(Math.random() * replies.length)])));
    }
  }
  return id;
}

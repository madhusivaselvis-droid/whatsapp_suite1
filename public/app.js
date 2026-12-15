// ================= Utilities =================
const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const h = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const view = $('#view');
let refreshTimer = null;
let settings = null;

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: { 'X-Requested-With': 'fetch', ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401) { location.href = '/login'; throw new Error('Please sign in again'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed'), { data });
  return data;
}

function toast(msg, isError) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (isError ? ' error' : '');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.add('hidden'), isError ? 7000 : 4000);
}

const fmtTime = (t) => (t ? new Date(t).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const pct = (n, total) => (total ? Math.round((n / total) * 100) : 0);
const hashQuery = () => new URLSearchParams(location.hash.split('?')[1] || '');

// ================= Image upload =================
async function uploadImage(file) {
  if (!/^image\/(jpeg|png)$/.test(file.type)) throw new Error(`"${file.name}" is not a JPG or PNG image. WhatsApp accepts only JPG and PNG.`);
  if (file.size > 5 * 1024 * 1024) throw new Error('Image must be 5 MB or smaller');
  const res = await fetch('/api/uploads', { method: 'POST', headers: { 'Content-Type': file.type, 'X-File-Name': encodeURIComponent(file.name), 'X-Requested-With': 'fetch' }, body: file });
  if (res.status === 401) { location.href = '/login'; throw new Error('Please sign in again'); }
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.error || 'Upload failed');
  return d;
}

/** Image picker with thumbnail, click or drag & drop. onChange(uploadId) */
function makeUploader(el, currentId, onChange) {
  const draw = (id) => {
    el.innerHTML = `<label class="uploader ${id ? 'has' : ''}">
      ${id ? `<img src="/uploads/${h(id)}" alt="Uploaded image">` : '<span>🖼️ Click or drop an image here<br><small>JPG or PNG, max 5 MB</small></span>'}
      <input type="file" accept="image/jpeg,image/png" hidden>
    </label>${id ? '<div class="row small" style="margin-top:4px"><span class="muted">Click the image to replace it</span></div>' : ''}`;
    const input = $('input', el), box = $('.uploader', el);
    const handle = async (file) => {
      if (!file) return;
      box.classList.add('busy');
      try {
        const u = await uploadImage(file);
        draw(u.id);
        onChange(u.id);
      } catch (e) { toast(e.message, true); box.classList.remove('busy'); }
    };
    input.onchange = () => handle(input.files[0]);
    box.ondragover = (e) => { e.preventDefault(); box.classList.add('over'); };
    box.ondragleave = () => box.classList.remove('over');
    box.ondrop = (e) => { e.preventDefault(); box.classList.remove('over'); handle(e.dataTransfer.files[0]); };
  };
  draw(currentId);
}

// ================= WhatsApp text formatting =================
/** Renders WhatsApp formatting (*bold* _italic_ ~strike~ ```mono``` `code`, lists, quotes, links, phones) as HTML. */
function fmtWA(s) {
  const links = [];
  let x = String(s ?? '').replace(/https?:\/\/[^\s]+/g, (u) => {
    const m = u.match(/^(.*?)([.,!?;:)\]]*)$/);
    links.push(m[1]);
    return `\u0000${links.length - 1}\u0000${m[2]}`;
  });
  x = h(x);
  const blocks = [];
  x = x.replace(/```([\s\S]+?)```/g, (_, c) => { blocks.push(c); return `\u0001${blocks.length - 1}\u0001`; });
  x = x.split('\n').map((line) => {
    if (/^&gt; /.test(line)) return `<span class="q">${line.slice(5)}</span>`;
    if (/^[-*] /.test(line)) return '• ' + line.slice(2);
    return line;
  }).join('\n');
  x = x.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  x = x.replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/gm, '$1<b>$2</b>');
  x = x.replace(/(^|[^\w_])_(?=\S)([^_\n]*?\S)_(?![\w_])/gm, '$1<i>$2</i>');
  x = x.replace(/(^|[^\w~])~(?=\S)([^~\n]*?\S)~(?![\w~])/gm, '$1<s>$2</s>');
  x = x.replace(/\+?\d[\d\s-]{8,}\d/g, (p) => (p.replace(/\D/g, '').length >= 10 ? `<span class="lnk">${p}</span>` : p));
  x = x.replace(/\u0001(\d+)\u0001/g, (_, i) => `<code class="block">${blocks[i]}</code>`);
  x = x.replace(/\u0000(\d+)\u0000/g, (_, i) => `<span class="lnk">${h(links[i])}</span>`);
  return x.replace(/\n/g, '<br>');
}

/** Converts pasted rich text (Word, Google Docs, websites, Canva) into WhatsApp formatting. */
function htmlToWA(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const wrap = (inner, m) => {
    const t = inner.trim();
    if (!t) return inner;
    const lead = inner.match(/^\s*/)[0], trail = inner.match(/\s*$/)[0];
    return lead + m + t + m + trail;
  };
  const walk = (n) => {
    if (n.nodeType === 3) return n.textContent.replace(/\s+/g, ' ');
    if (n.nodeType !== 1) return '';
    const tag = n.tagName.toLowerCase();
    if (['style', 'script', 'head', 'meta', 'title'].includes(tag)) return '';
    if (tag === 'br') return '\n';
    let inner = [...n.childNodes].map(walk).join('');
    const st = n.style || {};
    const bold = (['b', 'strong'].includes(tag) && st.fontWeight !== 'normal') || Number(st.fontWeight) >= 600 || st.fontWeight === 'bold' || /^h[1-6]$/.test(tag);
    const ital = ['i', 'em'].includes(tag) || st.fontStyle === 'italic';
    const strike = ['s', 'del', 'strike'].includes(tag) || /line-through/.test(st.textDecoration || '');
    if (tag === 'code' || tag === 'pre') inner = '```' + inner + '```';
    if (strike) inner = wrap(inner, '~');
    if (ital) inner = wrap(inner, '_');
    if (bold) inner = wrap(inner, '*');
    if (tag === 'a') {
      const href = n.getAttribute('href') || '';
      if (/^https?:/i.test(href) && !inner.includes(href)) inner = `${inner.trim()} ${href}`;
      if (/^tel:/i.test(href) && !/\d{6,}/.test(inner)) inner = `${inner.trim()} ${href.slice(4)}`;
    }
    if (tag === 'li') return '- ' + inner.trim() + '\n';
    if (['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'tr', 'blockquote'].includes(tag)) return inner.replace(/\s+$/, '') + '\n';
    return inner;
  };
  return cleanText(walk(doc.body));
}

/** Tidies text: Markdown → WhatsApp formatting, extra spaces and blank lines. */
function cleanText(t) {
  return String(t)
    .replace(/\r\n?/g, '\n')
    .replace(/ /g, ' ')
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/__(.+?)__/g, '_$1_')
    .replace(/~~(.+?)~~/g, '~$1~')
    .replace(/\*{2,}/g, '*')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ================= Message preview (shared by builder, campaign and report) =================
const exampleUrl = (c) => {
  const u = c?.example?.header_handle?.[0];
  return /^https?:/.test(u || '') ? u : null;
};
const BTN_ICON = { URL: '↗', PHONE_NUMBER: '📞', QUICK_REPLY: '↩' };
const btnHtml = (b) => `<div class="bbtn">${BTN_ICON[b.type] || ''} ${h(b.text || 'Button')}</div>`;
const mediaHtml = (src, format) =>
  src ? `<img class="mimg" src="${h(src)}" alt="">` : `<div class="media">${format === 'IMAGE' ? '🖼️ Image' : format === 'VIDEO' ? '🎬 Video' : '📄 ' + h(format || '')}</div>`;

/** t = template (Meta format). o.value(key) → text for a variable, o.media(key) → image src */
function renderMessage(t, o = {}) {
  const value = o.value || (() => '');
  const media = o.media || (() => null);
  const fill = (text, prefix) => String(text || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (all, p) => value(`${prefix}:${p}`) || all);
  let head = '', body = '', foot = '', buttons = [], cards = null;
  for (const c of t.components || []) {
    if (c.type === 'HEADER') head = c.format === 'TEXT' ? `<div class="hdr">${fmtWA(fill(c.text, 'header'))}</div>` : mediaHtml(media('header:media') || exampleUrl(c), c.format);
    if (c.type === 'BODY') body = fmtWA(fill(c.text, 'body'));
    if (c.type === 'FOOTER') foot = `<div class="ftr">${h(c.text)}</div>`;
    if (c.type === 'BUTTONS') buttons = c.buttons || [];
    if (c.type === 'CAROUSEL') {
      cards = (c.cards || []).map((card, i) => {
        const hc = card.components.find((x) => x.type === 'HEADER');
        const bc = card.components.find((x) => x.type === 'BODY');
        const bt = card.components.find((x) => x.type === 'BUTTONS')?.buttons || [];
        return `<div class="wcard">${mediaHtml(media(`card:${i}:header`) || exampleUrl(hc), hc?.format || 'IMAGE')}<div class="cbody">${fmtWA(bc?.text || '')}</div>${bt.map(btnHtml).join('')}</div>`;
      });
    }
  }
  let out = `<div class="bubble">${head}<div class="btext">${body || '<span class="muted">Your message…</span>'}</div>${foot}<div class="time">12:00 ✓✓</div></div>`;
  out += buttons.map(btnHtml).join('');
  if (cards) out += `<div class="cards">${cards.join('')}</div>`;
  return out;
}

// Full CSV parser (quoted fields, commas/semicolons/tabs, newlines in quotes)
function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  const first = text.split(/\r?\n/)[0] || '';
  const delim = [',', ';', '\t'].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows = [];
  let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); cur = '';
      if (row.some((c) => c.trim())) rows.push(row);
      row = [];
    } else cur += ch;
  }
  row.push(cur);
  if (row.some((c) => c.trim())) rows.push(row);
  if (!rows.length) return { headers: [], rows: [] };
  const headers = rows[0].map((x, i) => x.trim() || `column${i + 1}`);
  return { headers, rows: rows.slice(1).map((r) => Object.fromEntries(headers.map((k, i) => [k, (r[i] ?? '').trim()]))) };
}

// ================= Report icons =================
const ICONS = {
  all: '<svg class="ic" viewBox="0 0 16 16" fill="none" stroke="#344054" stroke-width="1.6"><rect x="2" y="2" width="12" height="12" rx="1.5"/><path d="M5 11V8M8 11V5M11 11V7"/></svg>',
  sent: '<svg class="ic" viewBox="0 0 16 16" fill="none" stroke="#475467" stroke-width="1.8"><path d="M3 8.5l3 3 7-7"/></svg>',
  delivered: '<svg class="ic" viewBox="0 0 16 16" fill="none" stroke="#475467" stroke-width="1.6"><path d="M1 8.5l3 3 7-7M7 11.5l7-7"/></svg>',
  read: '<svg class="ic" viewBox="0 0 16 16" fill="none" stroke="#16a34a" stroke-width="1.6"><path d="M1 8.5l3 3 7-7M7 11.5l7-7"/></svg>',
  clicked: '<svg class="ic" viewBox="0 0 16 16" fill="#8b5cf6"><path d="M6 1.5a1 1 0 0 1 1 1V8l1-.2V5.5a1 1 0 1 1 2 0V8l.9-.1a1 1 0 0 1 1.1 1v3.6A2.5 2.5 0 0 1 9.5 15H7.2a2 2 0 0 1-1.6-.8L3 10.8a1 1 0 0 1 1.5-1.3L5 10V2.5a1 1 0 0 1 1-1z"/></svg>',
  replied: '<svg class="ic" viewBox="0 0 16 16" fill="#0ea5e9"><path d="M6.5 3L1.5 8l5 5V9.8c4 0 6.3 1 8 3.7-.5-4.2-2.8-7.4-8-8V3z"/></svg>',
  failed: '<svg class="ic" viewBox="0 0 16 16"><path fill="#f97316" d="M2 3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6l-3 2.5V12H3a1 1 0 0 1-1-1z"/><path stroke="#fff" stroke-width="1.6" d="M8 4.5v3.5M8 9.5v.5"/></svg>',
  verified: '<svg class="ic" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.5" fill="#25d366"/><path d="M5 8.3l2 2 4-4.3" stroke="#fff" stroke-width="1.6" fill="none"/></svg>',
  not_on_wa: '<svg class="ic" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.5" fill="#98a2b3"/><path d="M5.5 5.5l5 5M10.5 5.5l-5 5" stroke="#fff" stroke-width="1.6"/></svg>',
  opted_in: '<svg class="ic" viewBox="0 0 16 16" fill="none" stroke="#16a34a" stroke-width="1.6"><path d="M8 2v9M4.5 7.5L8 11l3.5-3.5M3 14h10"/></svg>',
  opted_out: '<svg class="ic" viewBox="0 0 16 16" fill="none" stroke="#dc2626" stroke-width="1.6"><circle cx="8" cy="8" r="6"/><path d="M3.8 12.2l8.4-8.4"/></svg>',
};
const STAT_TABS = [['all', 'Overview'], ['sent', 'Sent'], ['delivered', 'Delivered'], ['read', 'Read'], ['clicked', 'Clicked'], ['replied', 'Replied'], ['failed', 'Failed']];
const CONSENT_TABS = [['verified', 'On WhatsApp'], ['not_on_wa', 'Not on WhatsApp'], ['opted_in', 'Opted in'], ['opted_out', 'Opted out']];
const WA_LABEL = { yes: '<span class="st-read">✔ Yes</span>', no: '<span class="st-failed">✖ No</span>' };
const STATUS_LABEL = { queued: 'Queued', sending: 'Queued', accepted: 'Sent', sent: 'Sent', delivered: 'Delivered', read: 'Read', failed: 'Failed', skipped: 'Skipped' };
const KIND_LABEL = { text: 'Text', image: 'Image', carousel: 'Carousel' };

// ================= Contacts file per template =================
const cleanCol = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
/** Sensible column name for a blank: {{name}} → name, {{1}} → name (first blank is usually the name). */
function defaultColumn(p) {
  if (!/^\d+$/.test(p)) return cleanCol(p);
  return p === '1' ? 'name' : '';
}
/** The columns a template's contacts file needs: phone, then one per blank. */
function templateColumns(t) {
  const metaEx = (t.components || []).find((c) => c.type === 'BODY')?.example?.body_text?.[0] || [];
  const metaNamed = Object.fromEntries(((t.components || []).find((c) => c.type === 'BODY')?.example?.body_text_named_params || []).map((x) => [x.param_name, x.example]));
  const out = [];
  for (const f of t.fields || []) {
    if (!f.param) continue;
    const col = (t.columns || {})[f.param] || defaultColumn(f.param) || `value${f.param}`;
    if (out.some((x) => x.col === col)) continue;
    out.push({ key: f.key, param: f.param, col, sample: (t.samples || {})[f.param] || metaNamed[f.param] || metaEx[Number(f.param) - 1] || '' });
  }
  return out;
}
function downloadContactsFile(t) {
  const cols = templateColumns(t);
  const q = (v) => (/[",\n]/.test(v) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v));
  const head = ['phone', ...(cols.some((c) => c.col === 'name') ? [] : ['name']), ...cols.map((c) => c.col)];
  const sample = { phone: '919876543210', name: 'Priya', ...Object.fromEntries(cols.map((c) => [c.col, c.sample || (c.col === 'name' ? 'Priya' : 'example')])) };
  const csv = '﻿' + [head.map(q).join(','), head.map((k) => q(sample[k] ?? '')).join(',')].join('\r\n') + '\r\n';
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })), download: `${t.name}-contacts.csv` });
  document.body.appendChild(a); a.click(); a.remove();
  toast(`Downloaded ${t.name}-contacts.csv. Replace the example row with your contacts and keep the column names.`);
}

// ================= Router & Navigation =================
const NAV_TITLES = {
  campaigns: 'Campaigns',
  new: 'New campaign',
  templates: 'Templates',
  check: 'Number check',
  contacts: 'Contacts & consent',
  inbox: 'Replies',
  settings: 'Settings',
  users: 'Users',
};

function setupMobileNav() {
  const toggle = $('#navToggle');
  const menu = $('#navMenu');
  if (!toggle || !menu || toggle.dataset.bound) return;
  toggle.dataset.bound = '1';
  toggle.onclick = () => {
    const open = menu.classList.toggle('is-open');
    toggle.setAttribute('aria-expanded', String(open));
  };
  menu.addEventListener('click', (e) => {
    if (e.target.closest('a') && menu.classList.contains('is-open')) {
      menu.classList.remove('is-open');
      toggle.setAttribute('aria-expanded', 'false');
    }
  });
}

async function route() {
  clearInterval(refreshTimer);
  setupMobileNav();
  const path = location.hash.split('?')[0];
  const [, page, id] = path.split('/');
  const nav = page === 'campaign' ? 'campaigns' : page || 'campaigns';
  $$('[data-nav]').forEach((a) => {
    const isCurrent = a.dataset.nav === nav;
    a.classList.toggle('active', isCurrent);
    if (isCurrent) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  document.title = `${NAV_TITLES[nav] || 'Dashboard'} · HigREV WhatsApp Suite`;
  await loadSettings();
  try {
    if (page === 'campaign' && id) return await campaignView(id);
    if (page === 'new') return await newCampaignView();
    if (page === 'templates' && id === 'new') return templateBuilderView();
    if (page === 'templates') return await templatesView();
    if (page === 'inbox') return await inboxView();
    if (page === 'check') return await checkView();
    if (page === 'contacts') return await contactsView();
    if (page === 'settings') return await settingsView();
    if (page === 'users') return await usersView();
    return await campaignsView();
  } catch (e) {
    view.innerHTML = `<div class="card"><b>Error:</b> ${h(e.message)}</div>`;
  }
}
window.addEventListener('hashchange', route);

// ================= Signed-in user & Users admin =================
let me = null;
async function loadMe() {
  if (me) return me;
  me = await api('/api/auth/me');
  const label = me.name ? `${me.name} (${me.email})` : me.email;
  $('#userEmail').textContent = label;
  $('#userEmail').title = label;
  const av = $('#userAvatar');
  if (av) av.textContent = (me.name || me.email || '?').trim().charAt(0).toUpperCase();
  const usersItem = $('#usersNavItem');
  if (usersItem) usersItem.classList.toggle('hidden', me.role !== 'admin');
  const logoutBtn = $('#logoutBtn');
  if (logoutBtn && !logoutBtn.dataset.bound) {
    logoutBtn.dataset.bound = '1';
    logoutBtn.onclick = async () => {
      await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
      location.href = '/login';
    };
  }
  return me;
}

async function usersView() {
  if (me?.role !== 'admin') { view.innerHTML = '<div class="card">Only an admin can manage users.</div>'; return; }
  const list = await api('/api/users');
  const pending = list.filter((u) => u.status === 'pending').length;
  const badge = { active: 'st-read', pending: 'st-queued', disabled: 'st-failed' };
  view.innerHTML = `
    <h1 style="margin-bottom:6px">Users</h1>
    <p class="muted small" style="margin-top:0">People sign up on the login page with Google or an emailed code. New accounts cannot open the dashboard until an admin approves them here.${pending ? ` <b>${pending} waiting for approval.</b>` : ''}</p>
    <div class="card" style="padding:0">
      <div class="table-wrap" tabindex="0" role="region" aria-label="Registered users">
        <table>
          <thead><tr><th scope="col">Name</th><th scope="col">Email</th><th scope="col">Role</th><th scope="col">Status</th><th scope="col">Last sign-in</th><th scope="col">Actions</th></tr></thead>
          <tbody>${list.map((u) => {
            const self = u.id === me.id;
            const acts = [];
            if (u.status !== 'active') acts.push(`<button class="small" data-u="${u.id}" data-status="active">${u.status === 'pending' ? 'Approve' : 'Enable'}</button>`);
            if (!self && u.status === 'active') acts.push(`<button class="secondary small" data-u="${u.id}" data-status="disabled">Disable</button>`);
            if (!self && u.status === 'active') acts.push(`<button class="secondary small" data-u="${u.id}" data-role="${u.role === 'admin' ? 'member' : 'admin'}">${u.role === 'admin' ? 'Make member' : 'Make admin'}</button>`);
            if (!self) acts.push(`<button class="danger small" data-del="${u.id}">${u.status === 'pending' ? 'Reject' : 'Delete'}</button>`);
            return `<tr>
              <td>${h(u.name || '')}${self ? ' <span class="muted small">(you)</span>' : ''}</td>
              <td>${h(u.email)}${u.google ? ' <span class="muted small">· Google</span>' : ''}</td>
              <td>${u.role === 'admin' ? 'Admin' : 'Member'}</td>
              <td><span class="${badge[u.status] || ''}"><b>${h(u.status)}</b></span></td>
              <td class="small">${u.last_login_at ? fmtTime(u.last_login_at) : '<span class="muted">never</span>'}</td>
              <td><div class="row" style="gap:6px;justify-content:flex-end">${acts.join('')}</div></td></tr>`;
          }).join('')}</tbody>
        </table>
      </div>
    </div>`;
  $$('[data-u]').forEach((b) => (b.onclick = async () => {
    const body = b.dataset.status ? { status: b.dataset.status } : { role: b.dataset.role };
    try { await api('/api/users/' + b.dataset.u, { method: 'POST', body }); usersView(); } catch (e) { toast(e.message, true); }
  }));
  $$('[data-del]').forEach((b) => (b.onclick = async () => {
    if (!confirm('Remove this account? They can sign up again, and will need approval again.')) return;
    try { await api('/api/users/' + b.dataset.del, { method: 'DELETE' }); usersView(); } catch (e) { toast(e.message, true); }
  }));
}

async function loadSettings() {
  await loadMe();
  settings = await api('/api/settings');
  const demo = settings.demoMode === '1';
  const pill = $('#modePill');
  pill.textContent = demo ? 'Demo mode' : 'Live';
  pill.classList.toggle('is-live', !demo);
  $('#demoBanner').classList.toggle('hidden', !demo);
}

// ================= Campaign list =================
async function campaignsView() {
  const list = await api('/api/campaigns');
  if (!list.length) {
    view.innerHTML = `<div class="card empty"><p>No campaigns yet.</p><div class="row" style="justify-content:center"><a class="btn secondary" href="#/templates">Create a template</a><a class="btn" href="#/new">Create a campaign</a></div></div>`;
    return;
  }
  const totals = list.reduce((acc, c) => {
    acc.contacts += c.counts.total || 0;
    acc.sent += c.counts.sent || 0;
    acc.delivered += c.counts.delivered || 0;
    acc.read += c.counts.read || 0;
    if (c.status === 'sending') acc.sending++;
    return acc;
  }, { contacts: 0, sent: 0, delivered: 0, read: 0, sending: 0 });
  view.innerHTML = `
    <div class="row between" style="margin-bottom:14px"><h1>Campaigns</h1><a class="btn" href="#/new">+ New campaign</a></div>
    <div class="kpi-strip">
      <div class="kpi-card"><div class="kpi-label">Total campaigns</div><div class="kpi-value">${list.length}</div><div class="kpi-sub">${totals.sending ? `${totals.sending} actively sending` : 'All idle or completed'}</div></div>
      <div class="kpi-card"><div class="kpi-label">Messages sent</div><div class="kpi-value">${totals.sent.toLocaleString('en-IN')}</div><div class="kpi-sub">of ${totals.contacts.toLocaleString('en-IN')} recipients</div></div>
      <div class="kpi-card"><div class="kpi-label">Delivery rate</div><div class="kpi-value">${pct(totals.delivered, totals.sent)}%</div><div class="kpi-sub">${totals.delivered.toLocaleString('en-IN')} delivered</div></div>
      <div class="kpi-card"><div class="kpi-label">Read rate</div><div class="kpi-value">${pct(totals.read, totals.delivered)}%</div><div class="kpi-sub">${totals.read.toLocaleString('en-IN')} opened</div></div>
    </div>
    <div class="card" style="padding:0">
      <div class="table-wrap" tabindex="0" role="region" aria-label="Campaigns list">
        <table>
          <thead><tr><th scope="col">Campaign</th><th scope="col">Status</th><th scope="col">Contacts</th><th scope="col">Sent</th><th scope="col">Delivered</th><th scope="col">Read</th><th scope="col">Clicked</th><th scope="col">Replied</th><th scope="col">Failed</th><th scope="col">Opted out</th><th scope="col">Created</th></tr></thead>
          <tbody>${list.map((c) => {
            const k = c.counts, t = k.total;
            const cell = (n) => `${pct(n, t)}% <span class="muted">(${n})</span>`;
            return `<tr class="click" data-id="${c.id}">
              <td><b>${h(c.name)}</b><div class="muted small">${h(c.template_name)}${c.demo ? ' · demo' : ''}</div></td>
              <td><span class="badge ${h(c.status)}">${h(c.status)}</span>${k.needs_review ? `<div class="muted small st-failed">${k.needs_review} need review</div>` : ''}</td>
              <td>${t}</td><td>${cell(k.sent)}</td><td>${cell(k.delivered)}</td><td>${cell(k.read)}</td><td>${cell(k.clicked)}</td><td>${cell(k.replied)}</td><td>${cell(k.failed)}</td><td>${cell(k.opted_out)}</td>
              <td class="muted small">${fmtTime(c.created_at)}</td></tr>`;
          }).join('')}</tbody>
        </table>
      </div>
    </div>`;
  $$('tr[data-id]').forEach((tr) => (tr.onclick = () => (location.hash = '#/campaign/' + tr.dataset.id)));
  if (list.some((c) => c.status === 'sending')) refreshTimer = setInterval(() => (location.hash.startsWith('#/campaigns') || location.hash === '' ? campaignsView() : null), 4000);
}

// ================= Campaign report =================
function mediaSrc(m, row) {
  if (!m) return null;
  if (m.type === 'upload') return m.value ? '/uploads/' + m.value : null;
  const v = m.type === 'column' ? row?.[m.value] : m.value;
  return /^https?:\/\//.test(v || '') ? v : null;
}

async function campaignView(id) {
  const state = { filter: 'all', page: 1, q: '' };
  view.innerHTML = `
    <div class="card">
      <div class="row between">
        <div><h1 id="cName"></h1><div class="muted" id="cMeta"></div></div>
        <div class="row" id="cActions"></div>
      </div>
      <div id="cError" class="banner hidden" style="margin-top:12px;border-radius:8px"></div>
      <div style="margin-top:16px" class="stats" id="stats"></div>
      <div class="muted small" style="margin:14px 0 6px"><b>Number check & consent</b></div>
      <div class="stats stats4" id="stats2"></div>
      <div class="row between" style="margin-top:16px">
        <input id="search" placeholder="Search phone or name" style="max-width:280px">
        <span class="muted small" id="tableInfo"></span>
      </div>
      <div style="overflow-x:auto;margin-top:8px">
        <table><thead><tr><th>Phone</th><th>Name</th><th>On WhatsApp</th><th>Status</th><th>Sent</th><th>Delivered</th><th>Read</th><th>Clicked</th><th>Reply</th><th>Consent</th><th>Error / reason</th></tr></thead><tbody id="rows"></tbody></table>
      </div>
      <div class="pager" id="pager"></div>
    </div>
    <div class="card"><h2>Message sent</h2><div class="phone" id="preview"></div></div>`;

  let previewDrawn = false;
  async function load() {
    const c = await api('/api/campaigns/' + id);
    const k = c.counts, t = k.total;
    $('#cName').textContent = c.name;
    $('#cMeta').innerHTML = `<span class="badge ${h(c.status)}">${h(c.status)}</span> &nbsp;Template <b>${h(c.template_name)}</b> (${h(c.template_lang)}) · ${t} contacts · ${h(c.send_rate)} msg/sec · created ${fmtTime(c.created_at)}`
      + (k.queued ? ` · <b>${k.queued}</b> waiting to send` : '') + (k.needs_review ? ` · <b class="st-failed">${k.needs_review}</b> need review` : '') + (k.skipped ? ` · ${k.skipped} skipped` : '')
      + `<br><span class="small">${c.require_verified ? '✔ Sends only to numbers verified on WhatsApp' : 'Number check off'} · ${c.require_optin ? '✔ Sends only to opted-in contacts' : 'Opt-in check off'}</span>`;
    const reviewNote = k.needs_review ? `${k.needs_review} contact${k.needs_review === 1 ? '' : 's'} left in-flight when sending stopped — marked for review and never auto-resent.` : '';
    const note = [c.last_error || (c.status === 'sending' ? c.info : ''), reviewNote].filter(Boolean).join(' · ');
    $('#cError').textContent = note || '';
    $('#cError').classList.toggle('hidden', !note);

    const acts = [];
    if (c.status === 'draft') acts.push(`<button data-act="start">Start sending</button>`);
    if (c.status === 'paused') acts.push(`<button data-act="start">Resume</button>`);
    if (c.status === 'sending') acts.push(`<button class="secondary" data-act="pause">Pause</button>`);
    if (k.failed && c.status !== 'sending') acts.push(`<button class="secondary" data-act="retry">Retry failed</button>`);
    acts.push(`<a class="btn secondary" href="/api/campaigns/${c.id}/export.csv">Download report</a>`);
    if (c.status !== 'sending') acts.push(`<button class="danger" data-act="delete">Delete</button>`);
    $('#cActions').innerHTML = acts.join('');
    $$('#cActions [data-act]').forEach((b) => (b.onclick = () => action(b.dataset.act)));

    const val = { all: t, sent: k.sent, delivered: k.delivered, read: k.read, clicked: k.clicked, replied: k.replied, failed: k.failed };
    $('#stats').innerHTML = STAT_TABS.map(([key, label]) => `
      <div class="stat ${state.filter === key ? 'active' : ''}" data-f="${key}">
        <div class="num">${key === 'all' ? 100 : pct(val[key], t)}% <span>(${val[key]})</span></div>
        <div class="lbl">${ICONS[key]} ${label}</div>
      </div>`).join('');
    const v2 = { verified: k.verified, not_on_wa: k.not_on_wa, opted_in: k.opted_in, opted_out: k.opted_out };
    $('#stats2').innerHTML = CONSENT_TABS.map(([key, label]) => `
      <div class="stat ${state.filter === key ? 'active' : ''}" data-f="${key}">
        <div class="num">${pct(v2[key], t)}% <span>(${v2[key]})</span></div>
        <div class="lbl">${ICONS[key]} ${label}</div>
      </div>`).join('');
    $$('#stats .stat, #stats2 .stat').forEach((el) => (el.onclick = () => { state.filter = el.dataset.f; state.page = 1; load(); }));

    if (!previewDrawn) {
      const tpl = c.template, row = c.firstRow, map = c.mapping || {};
      $('#preview').innerHTML = renderMessage(tpl, {
        value: (key) => { const m = map[key]; return m?.type === 'column' ? row[m.value] : m?.type === 'track' ? '' : m?.value; },
        media: (key) => mediaSrc(map[key] || (tpl.exampleUploads?.[key] ? { type: 'upload', value: tpl.exampleUploads[key] } : null), row),
      });
      previewDrawn = true;
    }

    await loadRows();
    clearInterval(refreshTimer);
    const live = c.status === 'sending' || (c.finished_at && Date.now() - c.finished_at < 10 * 60 * 1000) || c.demo;
    if (live) refreshTimer = setInterval(() => (location.hash === '#/campaign/' + id ? load().catch(() => {}) : clearInterval(refreshTimer)), 3000);
  }

  async function loadRows() {
    const d = await api(`/api/campaigns/${id}/recipients?filter=${state.filter}&page=${state.page}&q=${encodeURIComponent(state.q)}`);
    $('#tableInfo').textContent = `${d.total} contact${d.total === 1 ? '' : 's'}`;
    $('#rows').innerHTML = d.rows.length ? d.rows.map((r) => `<tr>
      <td>+${h(r.phone)}</td><td>${h(r.name)}</td>
      <td class="small">${WA_LABEL[r.wa_status] || (r.error_code === '131026' ? WA_LABEL.no : '<span class="muted">Not checked</span>')}</td>
      <td class="st-${h(r.status)}"><b>${h(STATUS_LABEL[r.status] || r.status)}</b></td>
      <td class="small">${fmtTime(r.sent_at)}</td><td class="small">${fmtTime(r.delivered_at)}</td><td class="small">${fmtTime(r.read_at)}</td>
      <td class="small">${r.clicked_at ? fmtTime(r.clicked_at) + (r.click_count > 1 ? ` (${r.click_count}×)` : '') : ''}</td>
      <td class="small">${h(r.reply_text)}</td>
      <td class="small">${r.opted_out_at ? `<span class="st-failed">Opted out</span><div class="muted">${fmtTime(r.opted_out_at)}</div>` : r.opted_in_at ? `<span class="st-read">Opted in</span><div class="muted">${fmtTime(r.opted_in_at)}</div>` : ''}</td>
      <td class="small ${r.status === 'skipped' ? 'muted' : 'st-failed'}">${r.error_text ? h(r.error_text) + (r.error_code && r.error_code !== 'data' ? ` <span class="muted">[${h(r.error_code)}]</span>` : '') : ''}</td></tr>`).join('')
      : `<tr><td colspan="11" class="empty">No contacts in this view</td></tr>`;
    $('#pager').innerHTML = d.pages > 1 ? `<button class="secondary" ${state.page <= 1 ? 'disabled' : ''} data-p="-1">Previous</button><span class="muted small">Page ${d.page} of ${d.pages}</span><button class="secondary" ${state.page >= d.pages ? 'disabled' : ''} data-p="1">Next</button>` : '';
    $$('#pager [data-p]').forEach((b) => (b.onclick = () => { state.page += Number(b.dataset.p); loadRows(); }));
  }

  let st;
  $('#search').oninput = (e) => { clearTimeout(st); st = setTimeout(() => { state.q = e.target.value; state.page = 1; loadRows(); }, 300); };

  async function action(a) {
    try {
      if (a === 'start') { await api(`/api/campaigns/${id}/start`, { method: 'POST' }); toast('Sending started'); }
      if (a === 'pause') { await api(`/api/campaigns/${id}/pause`, { method: 'POST' }); toast('Paused'); }
      if (a === 'retry') { const r = await api(`/api/campaigns/${id}/retry-failed`, { method: 'POST' }); toast(`${r.requeued} contacts queued again (numbers not on WhatsApp are not retried). Press Resume to send.`); }
      if (a === 'delete') {
        if (!confirm('Delete this campaign and its report? This cannot be undone.')) return;
        await api(`/api/campaigns/${id}`, { method: 'DELETE' });
        location.hash = '#/campaigns';
        return;
      }
      load();
    } catch (e) { toast(e.message, true); }
  }

  await load();
}

// ================= New campaign =================
async function newCampaignView() {
  const st = { templates: [], tpl: null, csv: { headers: [], rows: [] }, mapping: {} };
  view.innerHTML = `
    <h1 style="margin-bottom:14px">New campaign</h1>
    <div class="grid2">
      <div>
        <div class="card">
          <h2>1. Campaign & template</h2>
          <label>Campaign name</label><input id="name" placeholder="e.g. December offer – Chennai leads">
          <label>Approved template</label><select id="tpl"><option>Loading templates…</option></select>
          <div class="muted small" id="tplInfo" style="margin-top:6px"></div>
          <p class="small" style="margin-bottom:0">Need a new message, image or carousel? <a href="#/templates/new">Create a template</a></p>
        </div>
        <div class="card">
          <h2>2. Contacts</h2>
          <p class="muted small" style="margin-top:0">Upload a <b>CSV file</b> (not an image) with a phone column plus any columns you want in the message, e.g. name or offer. Excel users: File → Save As → CSV. Only add people who agreed to receive WhatsApp messages.</p>
          <div id="csvTplBox" class="hint small">Choose a template in step 1 to download its contacts file.</div>
          <input type="file" id="file" accept=".csv,.txt,text/csv">
          <label>…or paste CSV text</label>
          <textarea id="paste" placeholder="phone,name&#10;9876543210,Priya&#10;9123456780,Arun"></textarea>
          <div class="row" style="margin-top:8px"><button class="secondary" id="parseBtn">Use pasted text</button><span id="csvInfo" class="muted small"></span></div>
          <div class="grid2" id="colPick" style="gap:10px"></div>
        </div>
        <div class="card">
          <h2>3. Fill the template</h2>
          <div id="mapping" class="muted small">Choose a template first.</div>
        </div>
        <div class="card">
          <h2>4. Sending speed</h2>
          <label>Messages per second</label>
          <input id="rate" type="number" min="0.2" max="50" step="0.1" value="5">
          <p class="muted small">New numbers can only message 250 unique people per 24 hours until Meta raises the limit. Keep it slow for new numbers.</p>
        </div>
        <div class="card">
          <h2>5. Number check & consent</h2>
          <label class="chk"><input type="checkbox" id="reqVerified" checked> Check numbers on WhatsApp first, and send only to verified numbers</label>
          <p class="muted small" style="margin:2px 0 10px 24px">Numbers checked in the last ${h(settings.checkFreshDays)} days are reused. New numbers are checked slowly (see Number check page); sending starts with the verified ones while the rest are checked.</p>
          <label class="chk"><input type="checkbox" id="reqOptin" checked> Send only to contacts with a recorded opt-in</label>
          <label class="chk" style="margin-top:8px"><input type="checkbox" id="consentOk"> These contacts agreed to receive WhatsApp messages from us</label>
          <input id="consentSrc" class="hidden" placeholder="Where did they agree? e.g. Website enquiry form, Store sign-up sheet, Event registration" style="margin-top:6px">
          <p class="muted small">Ticking this records an opt-in for each number (with the source above) as proof of consent. People who opted out earlier stay opted out.</p>
        </div>
      </div>
      <div>
        <div class="card sticky">
          <h2>Preview</h2>
          <div class="phone" id="pv"><div class="muted small">Choose a template to see how the message will look.</div></div>
          <div id="missingNotice" style="margin-top:8px;font-size:13px"></div>
          <div class="testbox">
            <label style="margin-top:0">📱 Send a test to your own WhatsApp number</label>
            <div class="row"><input id="testPhone" placeholder="e.g. 98765 43210" style="flex:1"><button class="secondary" id="testBtn">Send test</button></div>
            <div id="testResult" class="small" style="margin-top:6px"></div>
          </div>
          <button id="createBtn" style="width:100%;margin-top:16px">Create campaign</button>
          <p class="muted small">The campaign is saved as a draft. You start sending from its report page.</p>
        </div>
      </div>
    </div>`;

  try {
    st.templates = await api('/api/templates');
    $('#tpl').innerHTML = `<option value="">Choose a template…</option>` + st.templates.map((t, i) => `<option value="${i}">${h(t.name)} · ${h(KIND_LABEL[t.kind] || '')} · ${h(t.language)} · ${h(t.category)}</option>`).join('');
    if (!st.templates.length) $('#tplInfo').innerHTML = 'No approved templates yet. <a href="#/templates/new">Create one</a>.';
    const want = hashQuery().get('tpl'), lang = hashQuery().get('lang');
    const idx = st.templates.findIndex((t) => t.name === want && (!lang || t.language === lang));
    if (idx >= 0) { $('#tpl').value = String(idx); chooseTemplate(); }
  } catch (e) {
    $('#tpl').innerHTML = '<option value="">Could not load templates</option>';
    $('#tplInfo').innerHTML = `<span class="st-failed">${h(e.message)}</span>. Check the Settings page.`;
  }

  function chooseTemplate() {
    st.tpl = st.templates[$('#tpl').value] || null;
    st.mapping = {};
    if (st.tpl) {
      const n = st.tpl.fields.length;
      $('#tplInfo').textContent = `${KIND_LABEL[st.tpl.kind]} template · ` + (n ? `${n} field${n > 1 ? 's' : ''} to fill` : 'no variables');
    }
    const cols = st.tpl ? templateColumns(st.tpl) : [];
    $('#csvTplBox').innerHTML = !st.tpl ? 'Choose a template in step 1 to download its contacts file.'
      : `<b>1.</b> <a href="#" id="csvTplDl">⬇ Download the contacts file for "${h(st.tpl.name)}"</a><br>
         <b>2.</b> Fill it in Excel (one row per contact), then save it as CSV.<br><b>3.</b> Upload it below.
         <div class="muted" style="margin-top:4px">Columns: <b>phone</b>${cols.map((c) => `, <b>${h(c.col)}</b> (fills {{${h(c.param)}}})`).join('')}. Phone numbers: 10 digits or with 91.</div>`;
    if ($('#csvTplDl')) $('#csvTplDl').onclick = (e) => { e.preventDefault(); downloadContactsFile(st.tpl); };
    renderMapping();
  }
  $('#tpl').onchange = chooseTemplate;
  $('#consentOk').onchange = (e) => $('#consentSrc').classList.toggle('hidden', !e.target.checked);

  // --- Contacts: only real CSV/TXT files ---
  const useCsv = (text) => {
    if (/[\u0000�]/.test(text.slice(0, 4000))) {
      toast('This does not look like a CSV text file. Upload images in step 3, and contacts as a .csv file.', true);
      return;
    }
    st.csv = parseCsv(text);
    const H = st.csv.headers;
    if (!st.csv.rows.length) { $('#csvInfo').textContent = 'No rows found'; $('#colPick').innerHTML = ''; return; }
    const guessPhone = H.find((x) => /phone|mobile|whatsapp|number|contact/i.test(x)) || H[0];
    const guessName = H.find((x) => /name/i.test(x)) || '';
    const missing = st.tpl ? templateColumns(st.tpl).filter((c) => !H.some((x) => cleanCol(x) === c.col)).map((c) => c.col) : [];
    $('#csvInfo').innerHTML = `${st.csv.rows.length} contacts · columns: ${h(H.join(', '))}` +
      (missing.length ? `<br><span class="st-failed">Missing column${missing.length > 1 ? 's' : ''} for this template: <b>${h(missing.join(', '))}</b>. Pick a column for each blank in step 3, or use the template's contacts file.</span>` : '');
    // A new file replaces earlier column choices so they match the new columns.
    for (const [k, m] of Object.entries(st.mapping)) if (m.type === 'column') delete st.mapping[k];
    $('#colPick').innerHTML = `
      <div><label>Phone column</label><select id="phoneCol">${H.map((x) => `<option ${x === guessPhone ? 'selected' : ''}>${h(x)}</option>`).join('')}</select></div>
      <div><label>Name column (optional)</label><select id="nameCol"><option value="">—</option>${H.map((x) => `<option ${x === guessName ? 'selected' : ''}>${h(x)}</option>`).join('')}</select></div>`;
    for (const [k, m] of Object.entries(st.mapping)) if (m.type === 'text' && !m.value) delete st.mapping[k];
    renderMapping();
  };
  $('#file').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    if (/^image\//.test(f.type) || /\.(jpe?g|png|gif|webp|heic|pdf|docx?|xlsx?|pptx?|zip)$/i.test(f.name)) {
      e.target.value = '';
      const excel = /\.xlsx?$/i.test(f.name);
      toast(excel ? 'Excel files are not supported. In Excel use File → Save As → CSV, then upload the .csv file.'
        : `"${f.name}" is not a contacts file. Contacts must be a .csv file. To add an image, use the image picker in step 3 (or in the template).`, true);
      return;
    }
    useCsv(await f.text());
  };
  $('#parseBtn').onclick = () => useCsv($('#paste').value);

  // --- Field mapping ---
  function defaultMapping(f, cols) {
    if (f.media) return st.tpl.exampleUploads?.[f.key] ? { type: 'upload', value: st.tpl.exampleUploads[f.key] } : { type: 'upload', value: '' };
    if (f.trackable) return { type: 'track', value: '' };
    if (f.comp === 'cardbutton' || f.copyCode) return { type: 'text', value: '' };
    return cols.length ? { type: 'column', value: guessCol(f, cols) } : { type: 'text', value: '' };
  }

  function renderMapping() {
    const el = $('#mapping');
    if (!st.tpl) { el.innerHTML = '<span class="muted small">Choose a template first.</span>'; renderPreview(); return; }
    const fields = st.tpl.fields.filter((f) => !f.optoutLink); // unsubscribe links are filled automatically
    const autoNote = st.tpl.fields.some((f) => f.optoutLink) ? '<div class="muted small" style="margin-top:8px">🔕 The Unsubscribe button gets a personal link for each contact automatically.</div>' : '';
    if (!fields.length) { el.innerHTML = '<span class="muted small">Nothing to fill. This template has no variables.</span>' + autoNote; renderPreview(); return; }

    const isVarField = (f) => !!(f.param && !f.media && !f.trackable && f.comp !== 'cardbutton' && !f.copyCode);
    const varFields = fields.filter(isVarField);
    const otherFields = fields.filter((f) => !isVarField(f));
    const cols = st.csv.headers;
    const tplCols = templateColumns(st.tpl);

    function buildFieldRow(f) {
      const m = st.mapping[f.key] || defaultMapping(f, cols);
      st.mapping[f.key] = m;
      const opts = [
        ...(f.media ? [`<option value="upload:" ${m.type === 'upload' ? 'selected' : ''}>Upload an image</option>`, `<option value="text:" ${m.type === 'text' ? 'selected' : ''}>Image link (https)</option>`] : []),
        ...(f.trackable ? [`<option value="track:" ${m.type === 'track' ? 'selected' : ''}>Track clicks (recommended)</option>`] : []),
        ...cols.map((c) => `<option value="column:${h(c)}" ${m.type === 'column' && m.value === c ? 'selected' : ''}>Column: ${h(c)}</option>`),
        ...(!f.media ? [`<option value="text:" ${m.type === 'text' ? 'selected' : ''}>Same text for everyone</option>`] : []),
      ];
      const ph = m.type === 'track' ? 'Destination link, e.g. https://yoursite.com/offer' : f.media ? 'https://…/image.jpg' : 'Text';
      return `<div class="map-row" data-key="${h(f.key)}">
        <div><b>${h(f.label)}</b>${f.url ? `<div class="muted small">${h(f.url)}</div>` : ''}<div class="small mex"></div></div>
        <select class="mtype">${opts.join('')}</select>
        <div class="mvalwrap">
          <input class="mval ${m.type === 'column' || m.type === 'upload' ? 'hidden' : ''}" value="${h(m.type === 'upload' ? '' : m.value || '')}" placeholder="${h(ph)}">
          <div class="mup ${m.type === 'upload' ? '' : 'hidden'}"></div>
        </div>
      </div>`;
    }

    function buildVarRow(f) {
      const guessed = guessCol(f, cols);
      const cur = st.mapping[f.key];
      const m = (cur && (cur.type === 'column' || cur.type === 'text')) ? cur : { type: 'column', value: guessed };
      st.mapping[f.key] = m;
      const opts = [
        ...cols.map((c) => `<option value="column:${h(c)}" ${m.type === 'column' && m.value === c ? 'selected' : ''}>Column: ${h(c)}</option>`),
        `<option value="text:" ${m.type === 'text' ? 'selected' : ''}>Same text for everyone</option>`,
      ];
      return `<div class="map-row" data-key="${h(f.key)}">
        <div><b>${h(f.label)}</b><div class="small mex"></div></div>
        <select class="mtype">${opts.join('')}</select>
        <div class="mvalwrap">
          <input class="mval ${m.type === 'column' ? 'hidden' : ''}" value="${h(m.type === 'text' ? m.value || '' : '')}" placeholder="Text">
          <div class="mup hidden"></div>
        </div>
      </div>`;
    }

    function bindRows() {
      $$('#mapping .map-row').forEach((row) => {
        const key = row.dataset.key, sel = $('.mtype', row), inp = $('.mval', row), up = $('.mup', row);
        if (st.mapping[key].type === 'upload') makeUploader(up, st.mapping[key].value, (id) => { st.mapping[key] = { type: 'upload', value: id }; renderPreview(); });
        const sync = () => {
          const [type, ...rest] = sel.value.split(':');
          const prev = st.mapping[key];
          const value = type === 'column' ? rest.join(':') : type === 'upload' ? (prev.type === 'upload' ? prev.value : '') : inp.value;
          st.mapping[key] = { type, value };
          inp.classList.toggle('hidden', type === 'column' || type === 'upload');
          up.classList.toggle('hidden', type !== 'upload');
          if (type === 'upload' && !up.innerHTML) makeUploader(up, value, (id) => { st.mapping[key] = { type: 'upload', value: id }; renderPreview(); });
          inp.placeholder = type === 'track' ? 'Destination link, e.g. https://yoursite.com/offer' : row.dataset.key.includes('header') ? 'https://…/image.jpg' : 'Text';
          trackHelp();
          renderPreview();
        };
        sel.onchange = sync;
        inp.oninput = sync;
      });
    }

    let html = otherFields.map(buildFieldRow).join('');

    if (varFields.length) {
      if (!cols.length) {
        html += `<div class="hint small" style="margin:12px 0 4px"><b>Upload your contacts sheet in step 2</b> to auto-map these template values: ${varFields.map((f) => `{{${h(f.param)}}}`).join(', ')}.</div>`;
        html += varFields.map(buildFieldRow).join('');
      } else {
        const hasGoodMatch = (f) => {
          const tc = tplCols.find((c) => c.key === f.key);
          const p = String(f.param || '');
          const isNum = /^\d+$/.test(p);
          return cols.some((c) => {
            const cc = cleanCol(c);
            return (tc && cc === tc.col) || cc === cleanCol(p) ||
              (isNum && (cc === 'var' + p || cc === 'param' + p || cc === 'value' + p));
          });
        };
        const badVars = varFields.filter((f) => !hasGoodMatch(f));
        if (badVars.length) {
          const needCols = badVars.map((f) => { const tc = tplCols.find((c) => c.key === f.key); return `<b>{{${h(tc?.param || f.param)}}}</b>`; }).join(' and ');
          html += `<div class="warn-box">
            ⚠ Your template needs ${varFields.length} value${varFields.length > 1 ? 's' : ''}. Add a column named ${needCols} to your contacts sheet and upload it again, or choose matching columns below.
            <br><a href="#" id="dlSample" style="margin-top:6px;display:inline-block">⬇ Download sample sheet</a>
          </div>`;
        } else {
          const blanks = varFields.map((f) => `{{${h(f.param)}}}`).join(', ');
          html += `<div class="hint small" style="margin-bottom:10px"><b>${blanks}</b> — auto-matched to your sheet columns. The value shown is what your first contact will get.</div>`;
        }
        html += varFields.map(buildVarRow).join('');
      }
    }

    html += `<div class="muted small" id="trackHelp" style="margin-top:10px"></div>` + autoNote;
    el.innerHTML = html;

    if ($('#dlSample')) $('#dlSample').onclick = (e) => { e.preventDefault(); downloadContactsFile(st.tpl); };
    bindRows();
    trackHelp();
    renderPreview();
  }

  function guessCol(f, cols) {
    const tplCol = templateColumns(st.tpl).find((c) => c.key === f.key);
    const want = tplCol?.col;
    const p = String(f.param || '');
    const pLow = p.toLowerCase();
    const isNum = /^\d+$/.test(p);
    if (want) { const exact = cols.find((c) => cleanCol(c) === want); if (exact) return exact; }
    const byParam = cols.find((c) => { const cc = cleanCol(c); return cc === pLow || (isNum && (cc === 'var' + pLow || cc === 'param' + pLow || cc === 'value' + pLow)); });
    if (byParam) return byParam;
    const other = cols.filter((c) => !/phone|mobile|whatsapp|number|contact/i.test(c));
    if (isNum) return other[Number(p) - 1] || other[0] || cols[0];
    return cols.find((c) => pLow && (c.toLowerCase().includes(pLow) || pLow.includes(c.toLowerCase()))) || other[0] || cols[0];
  }

  function trackHelp() {
    const el = $('#trackHelp');
    if (!el) return;
    const tracked = st.tpl?.fields.find((f) => st.mapping[f.key]?.type === 'track');
    if (!tracked) { el.textContent = ''; return; }
    const base = settings.clickBase || '<your public URL>/r/';
    el.innerHTML = `Click tracking works when the template button link is <code>${h(base)}{{1}}</code>. Each contact gets a unique code; the click is recorded and they are sent on to your destination link. ${settings.clickBase ? '' : '<b>Set your Public URL in Settings first.</b>'}` +
      (tracked.url && settings.clickBase && !tracked.url.startsWith(settings.clickBase) ? `<br><span class="st-failed">This template's button points to ${h(tracked.url)}, so clicks will not reach this tool.</span>` : '');
  }

  function firstRow() { return st.csv.rows[0] || {}; }
  function renderPreview() {
    if (!st.tpl) return;
    const row = firstRow();
    $$('#mapping .map-row').forEach((r) => {
      const m = st.mapping[r.dataset.key] || {};
      const v = m.type === 'column' ? row[m.value] : m.type === 'text' ? m.value : null;
      const out = $('.mex', r);
      if (!out) return;
      if (m.type === 'track') out.innerHTML = '<span class="muted">→ a personal tracking link per contact</span>';
      else if (m.type === 'upload') out.innerHTML = '';
      else out.innerHTML = v ? `<span class="st-read">→ “${h(v)}”</span>` : `<span class="st-failed">→ empty${m.type === 'column' && st.csv.rows.length ? ' in first row' : ''}</span>`;
    });
    $('#pv').innerHTML = renderMessage(st.tpl, {
      value: (key) => { const m = st.mapping[key] || {}; return m.type === 'column' ? row[m.value] : m.type === 'track' ? '' : m.value; },
      media: (key) => mediaSrc(st.mapping[key], row),
    });
    const notice = $('#missingNotice');
    if (notice) {
      const isVarField = (f) => !!(f.param && !f.media && !f.trackable && f.comp !== 'cardbutton' && !f.copyCode);
      const varFields = (st.tpl?.fields || []).filter((f) => !f.optoutLink && isVarField(f));
      if (varFields.length && st.csv.rows.length) {
        let missing = 0;
        for (const r of st.csv.rows) {
          if (varFields.some((f) => { const m = st.mapping[f.key]; return !m || (m.type === 'column' ? !r[m.value] : m.type === 'text' ? !m.value : false); })) missing++;
        }
        notice.innerHTML = missing
          ? `<span class="missing-warn">⚠ ${missing} of ${st.csv.rows.length} contact${st.csv.rows.length > 1 ? 's' : ''} ${missing === 1 ? 'is' : 'are'} missing at least one value — fix the column mapping below.</span>`
          : `<span class="missing-ok">✓ All ${st.csv.rows.length} contacts have values.</span>`;
      } else {
        notice.innerHTML = '';
      }
    }
  }

  function collect() {
    const mapping = { ...st.mapping };
    let clickUrl = '';
    for (const [k, m] of Object.entries(mapping)) if (m.type === 'track') { clickUrl = m.value; mapping[k] = { type: 'track' }; }
    return { mapping, clickUrl };
  }

  $('#testBtn').onclick = async () => {
    const out = $('#testResult');
    if (!st.tpl) return toast('Choose a template first', true);
    const { mapping } = collect();
    $('#testBtn').disabled = true;
    out.innerHTML = 'Sending…';
    try {
      const r = await api('/api/test-message', { method: 'POST', body: { template: st.tpl, mapping, row: firstRow(), phone: $('#testPhone').value } });
      out.innerHTML = r.demo
        ? `<span class="st-read">✔ Test accepted for +${h(r.to)}</span>. <span class="muted">Demo mode: nothing is really delivered. Switch to Live in Settings to receive it on your phone.</span>`
        : `<span class="st-read">✔ Sent to +${h(r.to)}</span>. Check your WhatsApp.`;
    } catch (e) { out.innerHTML = `<span class="st-failed">✖ ${h(e.message)}</span>`; }
    finally { $('#testBtn').disabled = false; }
  };

  $('#createBtn').onclick = async () => {
    const { mapping, clickUrl } = collect();
    if (st.tpl) {
      const noImg = st.tpl.fields.find((f) => f.media && mapping[f.key]?.type === 'upload' && !mapping[f.key].value);
      if (noImg) return toast(`Upload an image for "${noImg.label}"`, true);
      const isVarField = (f) => !!(f.param && !f.media && !f.trackable && f.comp !== 'cardbutton' && !f.copyCode);
      const varFields = st.tpl.fields.filter((f) => !f.optoutLink && isVarField(f));
      if (varFields.length && st.csv.rows.length) {
        const missingCount = st.csv.rows.filter((r) =>
          varFields.some((f) => { const m = mapping[f.key]; return !m || (m.type === 'column' ? !r[m.value] : m.type === 'text' ? !m.value : false); })
        ).length;
        if (missingCount) return toast(`${missingCount} contact${missingCount > 1 ? 's are' : ' is'} missing at least one value — fix the column mapping in step 3.`, true);
      }
    }
    try {
      $('#createBtn').disabled = true;
      const r = await api('/api/campaigns', { method: 'POST', body: {
        name: $('#name').value, template: st.tpl, mapping, clickUrl, sendRate: Number($('#rate').value),
        phoneColumn: $('#phoneCol')?.value, nameColumn: $('#nameCol')?.value || null, rows: st.csv.rows,
        requireVerified: $('#reqVerified').checked, requireOptin: $('#reqOptin').checked,
        consentConfirmed: $('#consentOk').checked, consentSource: $('#consentSrc').value,
      } });
      toast(`Campaign created: ${r.sendable} of ${r.added} contacts can be sent to` + (r.duplicates ? `, ${r.duplicates} duplicates removed` : '') + (r.invalidCount ? `, ${r.invalidCount} invalid numbers` : '')
        + (r.optouts ? `, ${r.optouts} opted out` : '') + (r.noConsent ? `, ${r.noConsent} without opt-in` : '') + (r.notOnWa ? `, ${r.notOnWa} not on WhatsApp` : '') + (r.toCheck ? `. ${r.toCheck} numbers queued for the WhatsApp check.` : ''));
      location.hash = '#/campaign/' + r.id;
    } catch (e) { toast(e.message, true); } finally { $('#createBtn').disabled = false; }
  };
}

// ================= Templates list =================
async function templatesView() {
  const list = await api('/api/templates?all=1');
  view.innerHTML = `
    <div class="row between" style="margin-bottom:14px"><h1>Templates</h1><a class="btn" href="#/templates/new">+ Create template</a></div>
    <p class="muted small" style="margin-top:-6px">WhatsApp only allows marketing messages from templates that Meta has approved. Create them here; ${settings.demoMode === '1' ? 'in demo mode they are approved instantly.' : 'approval usually takes a few minutes to a day.'}</p>
    ${list.length ? `<div class="tgrid">${list.map((t, i) => `
      <div class="card tcard">
        <div class="row between"><b>${h(t.name)}</b><span class="badge ${t.status === 'APPROVED' ? 'finished' : t.status === 'REJECTED' ? 'rej' : 'paused'}">${h(t.status)}</span></div>
        <div class="muted small">${h(KIND_LABEL[t.kind])} · ${h(t.category)} · ${h(t.language)}</div>
        <div class="phone mini">${renderMessage(t, {
          value: (key) => { const p = key.split(':')[1]; return templateColumns(t).find((c) => c.key === key)?.sample || t.samples?.[p] || ''; },
          media: (key) => (t.exampleUploads?.[key] ? '/uploads/' + t.exampleUploads[key] : null),
        })}</div>
        ${templateColumns(t).length ? `<div class="muted small">Contacts file columns: <b>phone</b>, ${templateColumns(t).map((c) => `<b>${h(c.col)}</b> → {{${h(c.param)}}}`).join(', ')}</div>` : ''}
        <div class="row">
          ${t.status === 'APPROVED' ? `<a class="btn" href="#/new?tpl=${encodeURIComponent(t.name)}&lang=${encodeURIComponent(t.language)}">Use in campaign</a>` : ''}
          <button class="secondary" data-csv="${i}">⬇ Contacts file</button>
          ${t.localId || settings.demoMode !== '1' ? `<button class="secondary" data-edit="${i}">Edit</button>` : ''}
          ${t.localId || settings.demoMode !== '1' ? `<button class="danger" data-del="${i}">Delete</button>` : ''}
        </div>
      </div>`).join('')}</div>` : `<div class="card empty">No templates yet. <a href="#/templates/new">Create your first template</a></div>`}`;
  $$('[data-csv]').forEach((b) => (b.onclick = () => downloadContactsFile(list[b.dataset.csv])));
  $$('[data-edit]').forEach((b) => (b.onclick = () => openEditTemplateModal(list[b.dataset.edit], templatesView)));
  $$('[data-del]').forEach((b) => (b.onclick = async () => {
    const t = list[b.dataset.del];
    if (!confirm(`Delete template "${t.name}"?${settings.demoMode === '1' ? '' : ' It will also be deleted from your WhatsApp account and cannot be undone.'}`)) return;
    try { await api(`/api/templates/${encodeURIComponent(t.name)}/${encodeURIComponent(t.language)}`, { method: 'DELETE' }); templatesView(); }
    catch (e) { toast(e.message, true); }
  }));
}

function openEditTemplateModal(t, onSaved) {
  const comps = t.components || [];
  const hdrComp = comps.find((c) => c.type === 'HEADER');
  const hasMediaHeader = hdrComp && hdrComp.format !== 'TEXT';
  const bodyComp = comps.find((c) => c.type === 'BODY');
  const footerComp = comps.find((c) => c.type === 'FOOTER');
  const editBtns = (comps.find((c) => c.type === 'BUTTONS')?.buttons || [])
    .map((b, idx) => ({ ...b, index: idx }))
    .filter((b) => b.type === 'URL' || b.type === 'PHONE_NUMBER');

  const dialog = document.createElement('dialog');
  dialog.className = 'et-dialog';
  dialog.setAttribute('closedby', 'any');
  dialog.setAttribute('aria-labelledby', 'etTitle');
  dialog.innerHTML = `
    <div class="et-modal-body">
      <div class="et-modal-head">
        <h1 id="etTitle">Edit ${h(t.name)} <span class="muted small">(${h(t.language)})</span></h1>
        <button type="button" class="secondary et-close-btn" id="etClose" aria-label="Close edit modal">✕</button>
      </div>
      <div class="hint small" style="margin-top:12px">Meta re-reviews edited templates; you can edit about once per 24 hours.</div>
      ${!hasMediaHeader && t.kind !== 'carousel' ? `<label for="etHeader">Header text <span class="muted small">(optional)</span></label><input id="etHeader" maxlength="60" value="${h(hdrComp?.text || '')}">` : ''}
      <label for="etBody">Message text</label>
      <textarea id="etBody" autofocus>${h(bodyComp?.text || '')}</textarea>
      ${t.kind !== 'carousel' ? `<label for="etFooter">Footer <span class="muted small">(optional)</span></label><input id="etFooter" maxlength="60" value="${h(footerComp?.text || '')}">` : ''}
      ${editBtns.map((b, n) => `
        <label for="etBtnText${b.index}">Button ${n + 1} (${b.type === 'URL' ? 'Website URL' : 'Phone number'})</label>
        <div class="et-btn-group">
          <input id="etBtnText${b.index}" class="et-btn-text" data-idx="${b.index}" maxlength="25" value="${h(b.text || '')}" placeholder="Button label">
          ${b.type === 'URL' ? `
            <input class="et-btn-url" data-idx="${b.index}" value="${h(b.url || '')}" placeholder="https://..." aria-label="Button ${n + 1} URL">
            <input class="et-btn-ex ${/\{\{1\}\}/.test(b.url || '') ? '' : 'hidden'}" data-idx="${b.index}" value="${h(b.example?.[0] || '')}" placeholder="Example URL for {{1}}, e.g. https://yoursite.com/sample" aria-label="Button ${n + 1} example URL">
          ` : `<input class="et-btn-phone" data-idx="${b.index}" value="${h(b.phone_number || '')}" placeholder="+919876543210" aria-label="Button ${n + 1} phone number">`}
        </div>`).join('')}
      <div id="etErr" class="st-failed small" role="alert" style="margin-top:10px"></div>
      <div class="row" style="margin-top:14px;justify-content:flex-end">
        <button type="button" class="secondary" id="etCancel">Cancel</button>
        <button type="button" id="etSave">Save</button>
      </div>
    </div>`;
  document.body.appendChild(dialog);
  dialog.showModal();

  // Fallback for browsers without native closedby="any" light-dismiss
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    let pressedOutside = false;
    const isOutside = (e) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    dialog.addEventListener('pointerdown', (e) => { pressedOutside = isOutside(e); });
    dialog.addEventListener('pointerup', (e) => { if (pressedOutside && isOutside(e)) dialog.close(); });
  }

  dialog.addEventListener('close', () => {
    dialog.returnValue = '';
    dialog.remove();
  });
  $('#etClose', dialog).onclick = () => dialog.close();
  $('#etCancel', dialog).onclick = () => dialog.close();
  $$('.et-btn-url', dialog).forEach((inp) => {
    inp.oninput = () => {
      const ex = $(`.et-btn-ex[data-idx="${inp.dataset.idx}"]`, dialog);
      if (ex) ex.classList.toggle('hidden', !/\{\{1\}\}/.test(inp.value));
    };
  });

  $('#etSave', dialog).onclick = async () => {
    const payload = { body: $('#etBody', dialog).value };
    if ($('#etHeader', dialog)) payload.headerText = $('#etHeader', dialog).value;
    if ($('#etFooter', dialog)) payload.footer = $('#etFooter', dialog).value;
    if (editBtns.length) {
      payload.buttons = editBtns.map((b) => {
        const item = { index: b.index, text: $(`.et-btn-text[data-idx="${b.index}"]`, dialog).value };
        if (b.type === 'URL') {
          item.url = $(`.et-btn-url[data-idx="${b.index}"]`, dialog).value;
          if (/\{\{1\}\}/.test(item.url)) item.example = $(`.et-btn-ex[data-idx="${b.index}"]`, dialog).value;
        } else {
          item.phone_number = $(`.et-btn-phone[data-idx="${b.index}"]`, dialog).value;
        }
        return item;
      });
    }
    $('#etSave', dialog).disabled = true;
    $('#etErr', dialog).textContent = '';
    try {
      const r = await api(`/api/templates/${encodeURIComponent(t.id)}`, { method: 'PUT', body: payload });
      dialog.close();
      toast(r.message || `Saved (status: ${r.status})`);
      onSaved();
    } catch (e) {
      $('#etErr', dialog).textContent = '✖ ' + e.message;
      $('#etSave', dialog).disabled = false;
    }
  };
}

// ================= Template builder =================
const LANGS = [['en', 'English'], ['en_US', 'English (US)'], ['en_GB', 'English (UK)'], ['hi', 'Hindi'], ['ta', 'Tamil'], ['te', 'Telugu'], ['kn', 'Kannada'], ['ml', 'Malayalam'], ['mr', 'Marathi'], ['bn', 'Bengali'], ['gu', 'Gujarati'], ['pa', 'Punjabi']];
const EMOJIS = '🎉 🔥 ✅ 👉 🎁 💰 ⭐ 📢 🛍️ ⏰ 📍 📞 💬 ❤️ 🙏 😊 🚀 💯 ✨ 🎊 🪔 📸 👍 ▶️ 💼 🌐 🏷️ 🆕 ⚡ 🤝'.split(' ');
const SOCIAL = [
  ['Instagram', '📸', 'https://instagram.com/yourbrand'], ['Facebook', '👍', 'https://facebook.com/yourbrand'],
  ['YouTube', '▶️', 'https://youtube.com/@yourbrand'], ['LinkedIn', '💼', 'https://linkedin.com/company/yourbrand'],
  ['X (Twitter)', '✖️', 'https://x.com/yourbrand'], ['WhatsApp channel', '💬', 'https://whatsapp.com/channel/...'],
  ['Google reviews', '⭐', 'https://g.page/r/...'], ['Website', '🌐', 'https://yourwebsite.com'],
];
const LAYOUTS = {
  'URL,QUICK_REPLY': 'Link + Quick reply',
  'QUICK_REPLY,QUICK_REPLY': '2 Quick replies',
  'URL,PHONE_NUMBER': 'Link + Call',
  URL: 'Link only',
  QUICK_REPLY: 'Quick reply only',
};

function blankTemplate(kind = 'text') {
  return {
    kind, name: '', language: 'en', category: 'MARKETING', headerText: '', headerUpload: null,
    body: '', examples: {}, footer: 'Reply STOP to unsubscribe', buttons: [],
    consent: { optout: true, optin: false, unsubLink: false, stopLine: true }, columns: {},
    cards: kind === 'carousel' ? [newCard(['URL', 'QUICK_REPLY']), newCard(['URL', 'QUICK_REPLY'])] : [],
  };
}
function newCard(layout) {
  return { upload: null, body: '', buttons: layout.map((type) => ({ type, text: type === 'URL' ? 'Buy now' : type === 'PHONE_NUMBER' ? 'Call us' : 'More info', url: '', phone: '' })) };
}

function templateBuilderView() {
  let tb = blankTemplate('text');
  let presetKind = 'text';

  view.innerHTML = `
    <div class="row between" style="margin-bottom:14px"><h1>Create template</h1><a class="btn secondary" href="#/templates">← All templates</a></div>
    <div class="card">
      <h2>Start from a ready-made template</h2>
      <div class="seg" id="presetTabs">${['text', 'image', 'carousel'].map((k) => `<button data-k="${k}">${KIND_LABEL[k]} message</button>`).join('')}</div>
      <div class="pgrid" id="presets"></div>
    </div>
    <div class="grid2">
      <div id="editor"></div>
      <div>
        <div class="card sticky">
          <h2>Preview</h2>
          <div class="phone" id="tpv"></div>
          <div id="tErr" class="st-failed small" style="margin-top:10px"></div>
          <button id="submitT" style="width:100%;margin-top:12px">${settings.demoMode === '1' ? 'Save template (demo: approved instantly)' : 'Submit to Meta for approval'}</button>
          <p class="muted small" id="submitNote">${settings.demoMode === '1' ? 'In live mode, templates are sent to Meta for review.' : 'Meta reviews templates, usually within minutes. Track the status on the Templates page.'}</p>
        </div>
      </div>
    </div>`;

  function drawPresets() {
    $$('#presetTabs button').forEach((b) => b.classList.toggle('on', b.dataset.k === presetKind));
    $('#presets').innerHTML = `<div class="ptile blank" data-blank="1"><b>＋ Blank ${KIND_LABEL[presetKind].toLowerCase()}</b><span class="muted small">Start from scratch</span></div>` +
      PRESETS.map((p, i) => (p.kind === presetKind ? `<div class="ptile" data-p="${i}"><b>${h(p.title)}</b><span class="muted small">${h(p.desc)}</span></div>` : '')).join('');
    $$('#presets .ptile').forEach((el) => (el.onclick = () => {
      if (tb.body && !confirm('Replace what you have written with this template?')) return;
      if (el.dataset.blank) tb = blankTemplate(presetKind);
      else {
        const p = PRESETS[el.dataset.p];
        const d = JSON.parse(JSON.stringify(p.def));
        tb = { ...blankTemplate(p.kind), ...d, kind: p.kind, headerUpload: null };
        // Presets may already have their own STOP quick reply; don't add a second one.
        if ((d.buttons || []).some((b) => b.type === 'QUICK_REPLY' && /stop|unsubscribe/i.test(b.text))) tb.consent = { ...tb.consent, optout: false };
        if (p.kind === 'carousel') tb.cards = d.cards.map((c) => ({ upload: null, body: c.body, buttons: c.buttons.map((b) => ({ url: '', phone: '', ...b })) }));
      }
      drawEditor();
      $('#editor').scrollIntoView({ behavior: 'smooth' });
    }));
  }
  $$('#presetTabs button').forEach((b) => (b.onclick = () => { presetKind = b.dataset.k; drawPresets(); }));

  // ---------- Editor ----------
  function drawEditor() {
    const isCar = tb.kind === 'carousel';
    $('#editor').innerHTML = `
      <div class="card">
        <h2>Details</h2>
        <div class="seg" id="modeSeg">
          <button data-m="new" class="${tb.approved ? '' : 'on'}">✏️ New template (send to Meta for approval)</button>
          <button data-m="approved" class="${tb.approved ? 'on' : ''}">✅ Already approved by Meta (paste it)</button>
        </div>
        ${tb.approved ? `<div class="hint small">Paste the client's approved template <b>exactly as approved</b>: same name, language, text and buttons. Nothing is sent to Meta again.
          ${settings.demoMode === '1' ? 'In demo mode it is saved as you typed it, so you can preview and test it.' : 'The app finds it on your WhatsApp account by name and language and uses Meta\'s copy. (In live mode, approved templates on your account also appear in New campaign automatically. Import one here only to attach a default image.)'}</div>` : ''}
        <label>Template name</label>
        <input id="tName" value="${h(tb.name)}" placeholder="${tb.approved ? 'Exact name from WhatsApp Manager, e.g. diwali_offer_2026' : 'e.g. diwali_offer_2026'}">
        <div class="muted small">Lowercase letters, numbers and _ only.</div>
        <div class="grid2" style="gap:10px">
          <div><label>Category</label><select id="tCat"><option value="MARKETING">Marketing (offers, promotions)</option><option value="UTILITY">Utility (orders, updates)</option></select></div>
          <div><label>Language</label><select id="tLang">${LANGS.map(([c, n]) => `<option value="${c}">${n}</option>`).join('')}</select></div>
        </div>
        <label>Message type</label>
        <div class="seg" id="kindSeg">${(tb.approved ? ['text', 'image'] : ['text', 'image', 'carousel']).map((k) => `<button data-k="${k}" class="${tb.kind === k ? 'on' : ''}">${k === 'text' ? '💬 Text' : k === 'image' ? '🖼️ Image' : '🎠 Carousel'}</button>`).join('')}</div>
      </div>

      ${tb.kind === 'image' ? `<div class="card"><h2>Image${tb.approved ? ' <span class="muted small">(optional)</span>' : ''}</h2><div id="hdrUp"></div><p class="muted small">${tb.approved
        ? 'Default image for campaigns. You can also choose the image when you create each campaign.'
        : 'This image is the sample Meta reviews, and the default image for campaigns. You can still choose a different image per campaign.'}</p></div>` : ''}
      ${tb.kind === 'text' ? `<div class="card"><h2>Header <span class="muted small">(optional)</span></h2><input id="tHead" maxlength="60" value="${h(tb.headerText)}" placeholder="Bold title shown above the message, e.g. You're invited! 🎟️"></div>` : ''}

      <div class="card">
        <h2>${isCar ? 'Main message (above the cards)' : 'Message / caption'}</h2>
        ${toolbarHtml('main')}
        <div id="insertPanel"></div>
        <textarea id="tBody" class="editor" placeholder="Type or paste your caption here. Formatting from Word, Google Docs or websites is kept.">${h(tb.body)}</textarea>
        <div class="row between small"><span class="muted">*bold* · _italic_ · ~strike~ · \`\`\`mono\`\`\` · - list · &gt; quote</span><span id="bodyCount" class="muted"></span></div>
        <div id="examples"></div>
      </div>

      ${!isCar ? `
      <div class="card">
        <h2>Footer <span class="muted small">(optional)</span></h2>
        <input id="tFoot" maxlength="60" value="${h(tb.footer)}" placeholder="e.g. Reply STOP to unsubscribe">
      </div>
      <div class="card">
        <h2>Buttons <span class="muted small">(optional)</span></h2>
        <div id="btns"></div>
        <div class="row" style="margin-top:10px">
          <button class="secondary" data-add="URL">+ Website / social link</button>
          <button class="secondary" data-add="PHONE_NUMBER">+ Call button</button>
          <button class="secondary" data-add="QUICK_REPLY">+ Quick reply</button>
        </div>
        <p class="muted small">Up to 2 link buttons, 1 call button, and up to 10 buttons in total.</p>
      </div>
      ${tb.approved ? `<div class="card"><h2>Opt-in / opt-out</h2><p class="muted small" style="margin:0">An approved template can't be changed, so no buttons are added. If it has a quick-reply button like "Stop" or "Unsubscribe", taps are recorded as opt-outs. Replies such as STOP are always recorded.</p></div>` : `<div class="card">
        <h2>Opt-in / opt-out</h2>
        <label class="chk"><input type="checkbox" data-c="optout" ${tb.consent.optout ? 'checked' : ''}> <b>"Stop promotions"</b> button (one tap opt-out)</label>
        <label class="chk"><input type="checkbox" data-c="optin" ${tb.consent.optin ? 'checked' : ''}> <b>"Yes, keep me updated"</b> button (records an opt-in)</label>
        <label class="chk"><input type="checkbox" data-c="unsubLink" ${tb.consent.unsubLink ? 'checked' : ''}> <b>Unsubscribe</b> link button (personal link per contact)</label>
        <p class="muted small">Taps and replies like STOP / START are recorded automatically and shown in the campaign report and on the Contacts &amp; consent page. Opted-out contacts are never messaged again.${settings.publicUrl ? '' : ' The unsubscribe link needs your Public URL in Settings.'}</p>
      </div>`}` : `
      <div class="card">
        <h2>Opt-out</h2>
        <label class="chk"><input type="checkbox" data-c="stopLine" ${tb.consent.stopLine ? 'checked' : ''}> Add "Reply STOP to unsubscribe." to the main message</label>
        <p class="muted small">Carousel cards must all have the same buttons, so opt-out is done with a STOP reply. Replies are recorded automatically.</p>
      </div>`}
      ${isCar ? `
      <div class="card">
        <div class="row between"><h2 style="margin:0">Cards (${tb.cards.length}/10)</h2>
          <div class="row"><span class="small muted">Buttons on every card:</span><select id="layout" style="width:auto">${Object.entries(LAYOUTS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></div></div>
        <p class="muted small">Each card has an image, short text (max 160 characters) and the same buttons. 2 to 10 cards.</p>
        <div id="cards" class="cardsEdit"></div>
        <button class="secondary" id="addCard" style="margin-top:10px" ${tb.cards.length >= 10 ? 'disabled' : ''}>+ Add card</button>
      </div>` : ''}`;
    $$('[data-c]').forEach((c) => (c.onchange = () => {
      if (c.dataset.c === 'unsubLink' && c.checked && !settings.publicUrl) { c.checked = false; return toast('Set your Public URL in Settings first to use an unsubscribe link', true); }
      tb.consent[c.dataset.c] = c.checked;
      preview();
    }));

    $$('#modeSeg button').forEach((b) => (b.onclick = () => {
      tb.approved = b.dataset.m === 'approved';
      if (tb.approved && tb.kind === 'carousel') tb.kind = 'image';
      if (tb.approved && tb.footer === 'Reply STOP to unsubscribe') tb.footer = '';
      drawEditor();
    }));
    $('#submitT').textContent = tb.approved ? 'Add approved template' : settings.demoMode === '1' ? 'Save template (demo: approved instantly)' : 'Submit to Meta for approval';
    $('#submitNote').textContent = tb.approved ? 'Nothing is submitted to Meta. The template is added to your list for campaigns.'
      : settings.demoMode === '1' ? 'In live mode, templates are sent to Meta for review.' : 'Meta reviews templates, usually within minutes. Track the status on the Templates page.';
    $('#tCat').value = tb.category;
    $('#tLang').value = tb.language;
    $('#tName').oninput = (e) => { tb.name = e.target.value.toLowerCase().replace(/[\s-]+/g, '_').replace(/[^a-z0-9_]/g, ''); if (e.target.value !== tb.name) e.target.value = tb.name; };
    $('#tCat').onchange = (e) => (tb.category = e.target.value);
    $('#tLang').onchange = (e) => (tb.language = e.target.value);
    $$('#kindSeg button').forEach((b) => (b.onclick = () => {
      const k = b.dataset.k;
      if (k === tb.kind) return;
      tb.kind = k;
      if (k === 'carousel' && tb.cards.length < 2) tb.cards = [newCard(['URL', 'QUICK_REPLY']), newCard(['URL', 'QUICK_REPLY'])];
      drawEditor();
    }));
    if ($('#hdrUp')) makeUploader($('#hdrUp'), tb.headerUpload, (id) => { tb.headerUpload = id; preview(); });
    if ($('#tHead')) $('#tHead').oninput = (e) => { tb.headerText = e.target.value; preview(); };
    if ($('#tFoot')) $('#tFoot').oninput = (e) => { tb.footer = e.target.value; preview(); };

    const body = $('#tBody');
    bindEditor(body, 'main', (v) => { tb.body = v; drawExamples(); preview(); }, 1024);

    if (!isCar) {
      drawButtons();
      $$('[data-add]').forEach((b) => (b.onclick = () => {
        const type = b.dataset.add;
        const n = (t) => tb.buttons.filter((x) => x.type === t).length;
        if (tb.buttons.length >= 10) return toast('Max 10 buttons', true);
        if (type === 'URL' && n('URL') >= 2) return toast('Max 2 link buttons', true);
        if (type === 'PHONE_NUMBER' && n('PHONE_NUMBER') >= 1) return toast('Max 1 call button', true);
        tb.buttons.push({ type, text: type === 'URL' ? 'Visit website' : type === 'PHONE_NUMBER' ? 'Call us' : 'Interested', url: '', phone: '' });
        drawButtons();
        preview();
      }));
    } else {
      const sig = tb.cards[0]?.buttons.map((b) => b.type).join(',');
      if (LAYOUTS[sig]) $('#layout').value = sig;
      $('#layout').onchange = (e) => {
        const types = e.target.value.split(',');
        tb.cards.forEach((c) => {
          c.buttons = types.map((type, j) => (c.buttons[j]?.type === type ? c.buttons[j] : newCard([type]).buttons[0]));
        });
        drawCards();
        preview();
      };
      $('#addCard').onclick = () => {
        if (tb.cards.length >= 10) return;
        tb.cards.push(newCard(tb.cards[0].buttons.map((b) => b.type)));
        drawEditor();
      };
      drawCards();
    }
    drawExamples();
    preview();
  }

  function toolbarHtml(id) {
    return `<div class="toolbar" data-tb="${id}">
      <button type="button" data-w="*" title="Bold"><b>B</b></button>
      <button type="button" data-w="_" title="Italic"><i>I</i></button>
      <button type="button" data-w="~" title="Strikethrough"><s>S</s></button>
      <button type="button" data-w="\`\`\`" title="Monospace"><code>Mono</code></button>
      <button type="button" data-l="- " title="Bullet list">• List</button>
      <button type="button" data-l="num" title="Numbered list">1. List</button>
      <button type="button" data-l="> " title="Quote">❝ Quote</button>
      ${id === 'main' ? `<button type="button" data-a="var" title="Insert a personalised value from your contacts list">{{ }} Variable</button>
      <button type="button" data-a="link">🔗 Link</button>
      <button type="button" data-a="phone">📞 Phone</button>
      <button type="button" data-a="social">📱 Social</button>` : ''}
      <button type="button" data-a="emoji">😊</button>
      ${id === 'main' ? `<button type="button" data-a="clean" title="Convert **bold** etc. and remove extra blank lines">✨ Tidy text</button>` : ''}
    </div>`;
  }

  /** Toolbar, paste handling and counter for a textarea. */
  function bindEditor(ta, id, onChange, max) {
    const bar = ta.parentElement.querySelector(`.toolbar[data-tb="${id}"]`);
    const counter = id === 'main' ? $('#bodyCount') : ta.parentElement.querySelector('.ccount');
    const changed = () => {
      if (counter) { counter.textContent = `${ta.value.length}/${max}`; counter.classList.toggle('st-failed', ta.value.length > max); }
      onChange(ta.value);
    };
    const insert = (text) => {
      const s = ta.selectionStart, e = ta.selectionEnd;
      ta.setRangeText(text, s, e, 'end');
      ta.focus();
      changed();
    };
    ta.oninput = changed;
    ta.onpaste = (ev) => {
      const html = ev.clipboardData?.getData('text/html');
      if (html && /<(b|strong|i|em|s|del|a|li|p|span|br|h\d)[\s>]/i.test(html)) {
        ev.preventDefault();
        insert(htmlToWA(html));
      }
    };
    bar.onclick = (ev) => {
      const b = ev.target.closest('button');
      if (!b) return;
      const s = ta.selectionStart, e = ta.selectionEnd, sel = ta.value.slice(s, e);
      if (b.dataset.w) {
        const w = b.dataset.w;
        const word = sel || 'text';
        ta.setRangeText(w + word.trim() + w + (sel.endsWith(' ') ? ' ' : ''), s, e, 'select');
        if (!sel) ta.setSelectionRange(s + w.length, s + w.length + word.length);
        ta.focus();
        changed();
      } else if (b.dataset.l) {
        const ls = ta.value.lastIndexOf('\n', s - 1) + 1;
        let le = ta.value.indexOf('\n', e); if (le < 0) le = ta.value.length;
        const lines = ta.value.slice(ls, le).split('\n');
        const out = lines.map((l, i) => (b.dataset.l === 'num' ? `${i + 1}. ` : b.dataset.l) + l.replace(/^([-*] |\d+\. |> )/, '')).join('\n');
        ta.setRangeText(out, ls, le, 'end');
        ta.focus();
        changed();
      } else if (b.dataset.a === 'var') {
        const nums = (ta.value.match(/\{\{\s*(\d+)\s*\}\}/g) || []).map((m) => Number(m.replace(/\D/g, '')));
        insert(`{{${(nums.length ? Math.max(...nums) : 0) + 1}}}`);
      } else if (b.dataset.a === 'clean') {
        ta.value = cleanText(ta.value);
        changed();
        toast('Text tidied');
      } else if (b.dataset.a === 'emoji') {
        showPanel(ta, id, `<div class="emojis">${EMOJIS.map((x) => `<button type="button" data-e="${x}">${x}</button>`).join('')}</div>`, (panel) => {
          $$('[data-e]', panel).forEach((x) => (x.onclick = () => insert(x.dataset.e)));
        });
      } else if (b.dataset.a === 'link') {
        showPanel(ta, id, `<div class="row"><input id="pLabel" placeholder="Label (optional), e.g. Shop online" style="flex:1"><input id="pUrl" placeholder="https://yourwebsite.com" style="flex:1.4"><button type="button" id="pGo">Insert</button></div>`, (panel) => {
          $('#pGo', panel).onclick = () => {
            const url = $('#pUrl', panel).value.trim();
            if (!/^https?:\/\/\S+\.\S+/.test(url)) return toast('Enter a full link starting with https://', true);
            const label = $('#pLabel', panel).value.trim();
            insert((label ? `🌐 ${label}: ` : '') + url);
            panel.innerHTML = '';
          };
        });
      } else if (b.dataset.a === 'phone') {
        showPanel(ta, id, `<div class="row"><input id="pLabel" value="Call us" style="flex:1"><input id="pPhone" placeholder="+91 98765 43210" style="flex:1.4"><button type="button" id="pGo">Insert</button></div>`, (panel) => {
          $('#pGo', panel).onclick = () => {
            const p = $('#pPhone', panel).value.trim();
            if (p.replace(/\D/g, '').length < 10) return toast('Enter the phone number with country code', true);
            const label = $('#pLabel', panel).value.trim();
            insert(`📞 ${label ? label + ': ' : ''}${p}`);
            panel.innerHTML = '';
          };
        });
      } else if (b.dataset.a === 'social') {
        showPanel(ta, id, `<div class="social">${SOCIAL.map(([n, ic, ph], i) => `<div class="row"><span style="width:150px">${ic} ${n}</span><input data-s="${i}" placeholder="${h(ph)}" style="flex:1"></div>`).join('')}<button type="button" id="pGo" style="margin-top:8px">Insert filled links</button></div>`, (panel) => {
          $('#pGo', panel).onclick = () => {
            const lines = SOCIAL.map(([n, ic], i) => [n, ic, $(`[data-s="${i}"]`, panel).value.trim()]).filter(([, , u]) => u);
            if (!lines.length) return toast('Fill at least one link', true);
            if (lines.some(([, , u]) => !/^https?:\/\//.test(u))) return toast('Links must start with https://', true);
            insert((ta.value && !ta.value.endsWith('\n') ? '\n' : '') + lines.map(([n, ic, u]) => `${ic} ${n}: ${u}`).join('\n'));
            panel.innerHTML = '';
          };
        });
      }
    };
    changed();
  }

  function showPanel(ta, id, html, bind) {
    const panel = id === 'main' ? $('#insertPanel') : ta.parentElement.querySelector('.cpanel');
    if (panel.dataset.open === html.slice(0, 40) && panel.innerHTML) { panel.innerHTML = ''; panel.dataset.open = ''; return; }
    panel.innerHTML = `<div class="ipanel">${html}</div>`;
    panel.dataset.open = html.slice(0, 40);
    bind(panel);
  }

  function drawExamples() {
    const nums = [...new Set((tb.body.match(/\{\{\s*(\w+)\s*\}\}/g) || []).map((m) => m.replace(/[{}\s]/g, '')))];
    const el = $('#examples');
    if (!nums.length) { el.innerHTML = ''; return; }
    el.innerHTML = `<div class="hint small" style="margin-top:10px"><b>What are ${nums.map((n) => `{{${h(n)}}}`).join(', ')}?</b> Blanks that change for each person. You don't type them here:
      when you create a campaign, you choose which <b>column of your contacts CSV</b> fills each one (e.g. {{1}} ← name, {{2}} ← discount, {{3}} ← valid_till).</div>
      <label>Contacts file columns <span class="muted small">(name a column for each blank; your contacts file will have these columns)</span></label>
      <div class="row small muted" style="margin-bottom:4px"><span style="width:52px"></span><span style="flex:1">Column name in contacts file</span><span style="flex:1">${tb.approved ? 'Example value (for the preview)' : 'Example value (Meta needs this to review)'}</span></div>` +
      nums.map((n) => `<div class="row" style="margin-bottom:6px"><code style="width:52px;text-align:center">{{${h(n)}}}</code>
        <input data-col="${h(n)}" value="${h(tb.columns[n] ?? defaultColumn(n))}" placeholder="e.g. ${h(defaultColumn(n) || 'discount')}" style="flex:1">
        <input data-ex="${h(n)}" value="${h(tb.examples[n] || '')}" placeholder="e.g. ${n === '1' ? 'Priya' : 'sample value'}" style="flex:1"></div>`).join('');
    $$('[data-ex]', el).forEach((i) => (i.oninput = () => { tb.examples[i.dataset.ex] = i.value; preview(); }));
    $$('[data-col]', el).forEach((i) => (i.oninput = () => { tb.columns[i.dataset.col] = cleanCol(i.value); }));
  }

  function drawButtons() {
    const el = $('#btns');
    el.innerHTML = tb.buttons.length ? tb.buttons.map((b, i) => `
      <div class="brow" data-i="${i}">
        <span class="btype">${b.type === 'URL' ? '🔗 Link' : b.type === 'PHONE_NUMBER' ? '📞 Call' : '↩ Reply'}</span>
        <input class="bt" maxlength="25" value="${h(b.text)}" placeholder="Button text">
        ${b.type === 'URL' ? `<input class="bu" value="${h(b.url)}" placeholder="${tb.approved ? 'Link as approved, e.g. https://site.com/offer or https://site.com/{{1}}' : 'https://… (website, Instagram, etc.)'}" ${b.tracked ? 'disabled' : ''}>
          ${tb.approved ? '' : `<label class="chk small"><input type="checkbox" class="btrack" ${b.tracked ? 'checked' : ''}> Track clicks</label>`}` : ''}
        ${b.type === 'PHONE_NUMBER' ? `<input class="bp" value="${h(b.phone)}" placeholder="+91 98765 43210">` : ''}
        <button type="button" class="danger bx" title="Remove">✕</button>
      </div>`).join('') : '<div class="muted small">No buttons yet.</div>';
    $$('.brow', el).forEach((row) => {
      const b = tb.buttons[row.dataset.i];
      $('.bt', row).oninput = (e) => { b.text = e.target.value; preview(); };
      if ($('.bu', row)) $('.bu', row).oninput = (e) => { b.url = e.target.value.trim(); };
      if ($('.bp', row)) $('.bp', row).oninput = (e) => { b.phone = e.target.value; };
      if ($('.btrack', row)) $('.btrack', row).onchange = (e) => {
        if (e.target.checked && !settings.clickBase) { e.target.checked = false; return toast('Set your Public URL in Settings first to track clicks', true); }
        if (e.target.checked && tb.buttons.some((x) => x !== b && x.tracked)) { e.target.checked = false; return toast('Only one link button can be tracked', true); }
        b.tracked = e.target.checked;
        drawButtons();
      };
      $('.bx', row).onclick = () => { tb.buttons.splice(row.dataset.i, 1); drawButtons(); preview(); };
    });
  }

  function drawCards() {
    const el = $('#cards');
    el.innerHTML = tb.cards.map((c, i) => `
      <div class="cedit" data-i="${i}">
        <div class="row between"><b>Card ${i + 1}</b>${tb.cards.length > 2 ? `<button type="button" class="danger cx">Remove</button>` : ''}</div>
        <div class="cup"></div>
        ${toolbarHtml('c' + i)}
        <div class="cpanel"></div>
        <textarea class="cbody" maxlength="160" placeholder="Short text, e.g. *Product name*&#10;Price ₹999">${h(c.body)}</textarea>
        <div class="small muted ccount" style="text-align:right"></div>
        ${c.buttons.map((b, j) => `<div class="row cbtn" data-j="${j}" style="margin-top:6px">
          <span class="btype">${b.type === 'URL' ? '🔗' : b.type === 'PHONE_NUMBER' ? '📞' : '↩'}</span>
          <input class="bt" maxlength="25" value="${h(b.text)}" placeholder="Button text" style="flex:1">
          ${b.type === 'URL' ? `<input class="bu" value="${h(b.url)}" placeholder="https://…" style="flex:1.5">` : ''}
          ${b.type === 'PHONE_NUMBER' ? `<input class="bp" value="${h(b.phone)}" placeholder="+91…" style="flex:1.5">` : ''}
        </div>`).join('')}
      </div>`).join('');
    $$('.cedit', el).forEach((box) => {
      const c = tb.cards[box.dataset.i];
      makeUploader($('.cup', box), c.upload, (id) => { c.upload = id; preview(); });
      bindEditor($('.cbody', box), 'c' + box.dataset.i, (v) => { c.body = v; preview(); }, 160);
      $$('.cbtn', box).forEach((r) => {
        const b = c.buttons[r.dataset.j];
        $('.bt', r).oninput = (e) => { b.text = e.target.value; preview(); };
        if ($('.bu', r)) $('.bu', r).oninput = (e) => (b.url = e.target.value.trim());
        if ($('.bp', r)) $('.bp', r).oninput = (e) => (b.phone = e.target.value);
      });
      if ($('.cx', box)) $('.cx', box).onclick = () => { tb.cards.splice(box.dataset.i, 1); drawEditor(); };
    });
  }

  /** Builds a Meta-format template from the editor state, for the preview. */
  function previewTemplate() {
    const comps = [];
    const btn = (b) => ({ type: b.type, text: b.text });
    if (tb.kind === 'carousel') {
      comps.push({ type: 'BODY', text: tb.body + (tb.consent.stopLine && !/reply stop/i.test(tb.body) ? '\n\nReply STOP to unsubscribe.' : '') });
      comps.push({ type: 'CAROUSEL', cards: tb.cards.map((c) => ({ components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: c.body || 'Card text' }, { type: 'BUTTONS', buttons: c.buttons.map(btn) }] })) });
    } else {
      if (tb.kind === 'image') comps.push({ type: 'HEADER', format: 'IMAGE' });
      else if (tb.headerText.trim()) comps.push({ type: 'HEADER', format: 'TEXT', text: tb.headerText });
      comps.push({ type: 'BODY', text: tb.body });
      if (tb.footer.trim()) comps.push({ type: 'FOOTER', text: tb.footer });
      const all = [...tb.buttons];
      if (!tb.approved && tb.consent.optin) all.push({ type: 'QUICK_REPLY', text: 'Yes, keep me updated' });
      if (!tb.approved && tb.consent.optout) all.push({ type: 'QUICK_REPLY', text: 'Stop promotions' });
      if (!tb.approved && tb.consent.unsubLink) all.push({ type: 'URL', text: 'Unsubscribe' });
      if (all.length) comps.push({ type: 'BUTTONS', buttons: [...all.filter((b) => b.type !== 'QUICK_REPLY'), ...all.filter((b) => b.type === 'QUICK_REPLY')].map(btn) });
    }
    return { components: comps };
  }

  function preview() {
    $('#tpv').innerHTML = renderMessage(previewTemplate(), {
      value: (key) => tb.examples[key.split(':')[1]] || '',
      media: (key) => {
        if (key === 'header:media') return tb.headerUpload ? '/uploads/' + tb.headerUpload : null;
        const m = key.match(/^card:(\d+):header$/);
        return m && tb.cards[m[1]]?.upload ? '/uploads/' + tb.cards[m[1]].upload : null;
      },
    });
    $('#tErr').textContent = '';
  }

  $('#submitT').onclick = async () => {
    const vars = [...new Set((tb.body.match(/\{\{\s*(\w+)\s*\}\}/g) || []).map((m) => m.replace(/[{}\s]/g, '')))];
    tb.columns = Object.fromEntries(vars.map((n) => [n, cleanCol(tb.columns[n]) || defaultColumn(n) || `value${n}`]));
    const dup = vars.map((n) => tb.columns[n]).find((c, i, a) => a.indexOf(c) !== i);
    if (dup) return ($('#tErr').textContent = `✖ Two blanks use the same column "${dup}". Give each blank its own column name.`);
    const def = JSON.parse(JSON.stringify(tb));
    if (def.kind === 'carousel') { delete def.buttons; delete def.footer; delete def.headerText; } else delete def.cards;
    $('#submitT').disabled = true;
    $('#tErr').textContent = '';
    try {
      const r = await api('/api/templates', { method: 'POST', body: def });
      toast(`Template "${r.name}" ${r.status === 'APPROVED' ? 'is approved and ready to use' : 'was submitted. Status: ' + r.status}`);
      location.hash = '#/templates';
    } catch (e) {
      $('#tErr').textContent = '✖ ' + e.message;
    } finally { $('#submitT').disabled = false; }
  };

  drawPresets();
  drawEditor();
}

// ================= Replies inbox =================
async function inboxView() {
  const [rows, opt] = await Promise.all([api('/api/inbox'), api('/api/optouts')]);
  view.innerHTML = `
    <h1 style="margin-bottom:14px">Replies</h1>
    <div class="card" style="padding:0;overflow-x:auto">
      <table><thead><tr><th>Received</th><th>From</th><th>Message</th><th>Campaign</th></tr></thead>
      <tbody>${rows.length ? rows.map((r) => `<tr><td class="small">${fmtTime(r.received_at)}</td><td>+${h(r.phone)}<div class="muted small">${h(r.profile_name)}</div></td><td>${h(r.text)}</td><td class="small">${r.campaign_id ? `<a href="#/campaign/${r.campaign_id}">${h(r.campaign_name)}</a>` : '—'}</td></tr>`).join('') : '<tr><td colspan="4" class="empty">No replies yet</td></tr>'}</tbody></table>
    </div>
    <div class="card">
      <h2>Opt-out list (${opt.length})</h2>
      <p class="muted small" style="margin-top:0">People who tap "Stop promotions", use the unsubscribe link, or reply STOP / UNSUBSCRIBE are added automatically and are never messaged again. Full history is on <a href="#/contacts">Contacts &amp; consent</a>.</p>
      <div class="row"><input id="optAdd" placeholder="Add numbers, separated by commas" style="flex:1"><button class="secondary" id="optBtn">Add</button></div>
      <table style="margin-top:12px"><tbody>${opt.map((o) => `<tr><td>+${h(o.phone)}</td><td class="muted small">${h(o.source)}</td><td class="small">${fmtTime(o.created_at)}</td><td><button class="secondary" data-rm="${h(o.phone)}">Remove</button></td></tr>`).join('')}</tbody></table>
    </div>`;
  $('#optBtn').onclick = async () => { await api('/api/optouts', { method: 'POST', body: { phones: $('#optAdd').value } }); inboxView(); };
  $$('[data-rm]').forEach((b) => (b.onclick = async () => {
    if (!confirm('Remove +' + b.dataset.rm + ' from the opt-out list? Only do this if they asked to receive messages again.')) return;
    await api('/api/optouts/' + b.dataset.rm, { method: 'DELETE' });
    inboxView();
  }));
}

// ================= Settings =================
async function settingsView() {
  const s = settings;
  view.innerHTML = `
    <h1 style="margin-bottom:14px">Settings</h1>
    <div class="grid2">
      <div class="card">
        <h2>WhatsApp Cloud API</h2>
        <label><input type="checkbox" id="demoMode" style="width:auto" ${s.demoMode === '1' ? 'checked' : ''}> Demo mode (simulate sending, no Meta account needed)</label>
        <label>Access token ${s.hasAccessToken ? '<span class="muted small">(saved, leave blank to keep)</span>' : ''}</label>
        <input id="accessToken" type="password" placeholder="Permanent System User token">
        <label>Phone number ID</label><input id="phoneNumberId" value="${h(s.phoneNumberId)}">
        <label>WhatsApp Business Account ID</label><input id="wabaId" value="${h(s.wabaId)}">
        <label>App ID <span class="muted small">(needed to submit templates with images)</span></label><input id="appId" value="${h(s.appId)}">
        <label>App secret ${s.hasAppSecret ? '<span class="muted small">(saved, leave blank to keep)</span>' : ''}</label>
        <input id="appSecret" type="password" placeholder="Used to verify webhook signatures">
        <div class="grid2" style="gap:10px">
          <div><label>Graph API version</label><input id="apiVersion" value="${h(s.apiVersion)}"></div>
          <div><label>Default country code</label><input id="countryCode" value="${h(s.countryCode)}"></div>
        </div>
        <label>Public URL (ngrok)</label><input id="publicUrl" value="${h(s.publicUrl)}" placeholder="https://your-name.ngrok-free.app">
        <label>Business name <span class="muted small">(shown on the opt-in and unsubscribe pages)</span></label><input id="businessName" value="${h(s.businessName)}">
        <div class="row" style="margin-top:16px"><button id="saveBtn">Save</button><button class="secondary" id="testConn">Test connection</button></div>
        <div id="connInfo" class="small" style="margin-top:10px"></div>
      </div>
      <div class="card">
        <h2>Number check</h2>
        <label>Mode</label>
        <select id="checkerMode">
          <option value="live" ${s.checkerMode === 'live' ? 'selected' : ''}>Live: linked WhatsApp account (QR code)</option>
          <option value="simulate" ${s.checkerMode === 'simulate' ? 'selected' : ''}>Simulate: fake results for testing</option>
        </select>
        <div class="grid2" style="gap:10px">
          <div><label>Gap between checks (sec)</label><div class="row"><input id="checkMinDelay" type="number" min="3" value="${h(s.checkMinDelay)}"> – <input id="checkMaxDelay" type="number" min="3" value="${h(s.checkMaxDelay)}"></div></div>
          <div><label>Break after this many checks</label><input id="checkBatch" type="number" min="5" value="${h(s.checkBatch)}"></div>
          <div><label>Break length (min)</label><div class="row"><input id="checkBreakMin" type="number" min="1" value="${h(s.checkBreakMin)}"> – <input id="checkBreakMax" type="number" min="1" value="${h(s.checkBreakMax)}"></div></div>
          <div><label>Reuse results for (days)</label><input id="checkFreshDays" type="number" min="1" value="${h(s.checkFreshDays)}"></div>
          <div><label>Max per hour</label><input id="checkHourly" type="number" min="1" value="${h(s.checkHourly)}"></div>
          <div><label>Max per day</label><input id="checkDaily" type="number" min="1" value="${h(s.checkDaily)}"></div>
        </div>
        <p class="muted small">Live checking uses an unofficial WhatsApp Web connection. It is against WhatsApp's Terms and the linked number can be banned, so use a spare number (never your Cloud API number) and keep these limits low.</p>
      </div>
      <div class="card">
        <h2>Opt-in page</h2>
        <p class="small" style="margin-top:0">Share this link (website, Instagram bio, QR code at the counter) so people can subscribe themselves. Each sign-up is recorded as an opt-in with date and source.</p>
        <p><a href="${h(s.optinUrl)}" target="_blank"><code>${h(s.optinUrl)}</code></a></p>
        ${s.publicUrl ? '' : '<p class="muted small">This is a local link. Set your Public URL to get a link other people can open.</p>'}
      </div>
      <div class="card">
        <h2>Webhook setup (for delivery reports)</h2>
        <ol class="steps">
          <li>Install ngrok and run <code>ngrok http 3000</code>. Use your free static domain so the URL never changes.</li>
          <li>Paste the https URL into <b>Public URL</b> and save.</li>
          <li>In Meta for Developers → your app → WhatsApp → Configuration, set:<br>
            Callback URL: <code>${h(s.webhookUrl || '<public URL>/webhook')}</code><br>
            Verify token: <code>${h(s.verifyToken)}</code></li>
          <li>Under Webhook fields, subscribe to <b>messages</b>.</li>
          <li>Click tracking: in the template builder, tick <b>Track clicks</b> on a link button.</li>
        </ol>
        <p class="muted small">Without the webhook, messages still send, but reports only show "Sent". Delivered, read, replied and failed come from the webhook.</p>
      </div>
    </div>`;
  $('#saveBtn').onclick = async () => {
    const body = { demoMode: $('#demoMode').checked ? '1' : '0' };
    for (const k of ['accessToken', 'phoneNumberId', 'wabaId', 'appId', 'appSecret', 'apiVersion', 'countryCode', 'publicUrl', 'businessName', 'checkerMode',
      'checkMinDelay', 'checkMaxDelay', 'checkBatch', 'checkBreakMin', 'checkBreakMax', 'checkFreshDays', 'checkHourly', 'checkDaily']) body[k] = $('#' + k).value.trim();
    if (Number(body.checkMaxDelay) < Number(body.checkMinDelay)) body.checkMaxDelay = body.checkMinDelay;
    if (Number(body.checkBreakMax) < Number(body.checkBreakMin)) body.checkBreakMax = body.checkBreakMin;
    await api('/api/settings', { method: 'POST', body });
    toast('Settings saved');
    route();
  };
  $('#testConn').onclick = async () => {
    $('#connInfo').textContent = 'Testing…';
    try {
      const r = await api('/api/settings/test', { method: 'POST' });
      $('#connInfo').innerHTML = `<span class="st-read">✔ Connected</span>: ${h(r.verified_name)} · ${h(r.display_phone_number)} · quality ${h(r.quality_rating)}${r.messaging_limit_tier ? ' · limit ' + h(r.messaging_limit_tier) : ''}${r.demo ? ' (demo)' : ''}`;
    } catch (e) { $('#connInfo').innerHTML = `<span class="st-failed">✖ ${h(e.message)}</span>`; }
  };
}

// ================= Number check =================
const PHASE_LABEL = {
  gap: 'Waiting between checks', break: 'Safety break', hourly: 'Hourly limit reached', daily: 'Daily limit reached',
  not_linked: 'Paused: WhatsApp account not linked', checking: 'Checking…',
};

async function checkView() {
  view.innerHTML = `
    <h1 style="margin-bottom:14px">Number check</h1>
    <div class="grid2">
      <div>
        <div class="card" id="linkCard"></div>
        <div class="card">
          <h2>Check one number</h2>
          <div class="row"><input id="one" placeholder="e.g. 98765 43210" style="flex:1"><button id="oneBtn">Check</button></div>
          <div id="oneRes" style="margin-top:10px"></div>
        </div>
        <div class="card">
          <h2>Check a list</h2>
          <textarea id="many" placeholder="One number per line, or separated by commas"></textarea>
          <div class="row" style="margin-top:8px"><button id="manyBtn">Add to check queue</button><button class="secondary" id="clearQ">Clear queue</button></div>
          <p class="muted small">Numbers checked in the last ${h(settings.checkFreshDays)} days are not checked again. Results appear on <a href="#/contacts">Contacts &amp; consent</a>. Campaigns add their own numbers to this queue automatically.</p>
        </div>
      </div>
      <div><div class="card sticky" id="qCard"></div></div>
    </div>`;

  let lastQr = null;
  async function load() {
    const s = await api('/api/checker/status');
    const L = s.limits;
    if (s.mode === 'simulate') {
      $('#linkCard').innerHTML = `<h2>Mode: Simulate</h2><p class="small">Results are made up, for trying the tool. Switch to Live in <a href="#/settings">Settings</a> to check real numbers.</p>`;
    } else if (s.conn === 'connected') {
      $('#linkCard').innerHTML = `<h2>✔ Linked WhatsApp account</h2><p class="small">Checking with <b>+${h(s.me)}</b>.</p>
        <button class="secondary" id="unlink">Unlink this account</button>`;
      $('#unlink').onclick = async () => { if (!confirm('Unlink this WhatsApp account? You will need to scan a QR code again.')) return; await api('/api/checker/unlink', { method: 'POST' }); load(); };
      lastQr = null;
    } else if (s.conn === 'qr') {
      if (lastQr !== s.qr) {
        $('#linkCard').innerHTML = `<h2>Link a WhatsApp account</h2>
          <div class="row" style="align-items:flex-start;gap:16px"><img src="${s.qr}" alt="QR code" style="width:220px;height:220px;border:1px solid #eee;border-radius:8px">
          <ol class="steps small"><li>Use a <b>spare</b> WhatsApp or WhatsApp Business number, not your Cloud API number.</li>
          <li>On that phone: WhatsApp → ⋮ / Settings → <b>Linked devices</b> → <b>Link a device</b>.</li><li>Scan this code. It refreshes every ~20 seconds.</li></ol></div>
          ${s.connError ? `<p class="st-failed small">${h(s.connError)}</p>` : ''}`;
        lastQr = s.qr;
      }
    } else {
      $('#linkCard').innerHTML = `<h2>Connecting to WhatsApp…</h2><p class="muted small">Waiting for a QR code.</p>${s.connError ? `<p class="st-failed small">${h(s.connError)}</p>` : ''}`;
      lastQr = null;
    }
    const wait = s.nextAt ? Math.max(0, Math.round((s.nextAt - s.now) / 1000)) : null;
    const per = s.mode === 'simulate' ? 0.5 : (L.minDelay + L.maxDelay) / 2000;
    const estMin = Math.round((s.queue * per + Math.floor(s.queue / L.batch) * (L.breakMin + L.breakMax) / 2000) / 60);
    $('#qCard').innerHTML = `<h2>Queue</h2>
      <div class="kv"><span>Waiting to check</span><b>${s.queue}</b></div>
      <div class="kv"><span>Status</span><b>${s.phase ? h(PHASE_LABEL[s.phase] || s.phase) + (wait ? ` (${wait >= 60 ? Math.floor(wait / 60) + 'm ' : ''}${wait % 60}s)` : '') : 'Idle'}</b></div>
      ${s.queue ? `<div class="kv"><span>Estimated time</span><b>~${estMin < 1 ? '<1' : estMin} min</b></div>` : ''}
      <div class="kv"><span>Checked this hour</span><b>${s.usedHour} / ${L.hourly}</b></div>
      <div class="kv"><span>Checked today</span><b>${s.usedToday} / ${L.daily}</b></div>
      ${s.lastError ? `<p class="st-failed small">${h(s.lastError)}</p>` : ''}
      <p class="muted small">${s.mode === 'simulate' ? 'Simulate mode runs fast.' : `Live mode: ${L.minDelay / 1000}–${L.maxDelay / 1000}s between checks, a ${L.breakMin / 60000}–${L.breakMax / 60000} min break every ${L.batch} checks.`}</p>`;
    $('#clearQ').disabled = !s.queue;
  }

  $('#oneBtn').onclick = async () => {
    const out = $('#oneRes');
    out.innerHTML = '<span class="muted">Checking… (can take a few seconds)</span>';
    $('#oneBtn').disabled = true;
    try {
      const r = await api('/api/checker/check', { method: 'POST', body: { phone: $('#one').value } });
      out.innerHTML = r.status === 'yes' ? `<span class="st-read"><b>✔ +${h(r.phone)} is on WhatsApp</b></span>${r.cached ? ' <span class="muted small">(saved result)</span>' : ''}`
        : r.status === 'no' ? `<span class="st-failed"><b>✖ +${h(r.phone)} is not on WhatsApp</b></span>${r.cached ? ' <span class="muted small">(saved result)</span>' : ''}`
        : `<span class="muted">${h(r.note)}</span>`;
    } catch (e) { out.innerHTML = `<span class="st-failed">${h(e.message)}</span>`; }
    finally { $('#oneBtn').disabled = false; load(); }
  };
  $('#manyBtn').onclick = async () => {
    try {
      const r = await api('/api/checker/bulk', { method: 'POST', body: { phones: $('#many').value } });
      toast(`${r.added} numbers queued` + (r.cached ? `, ${r.cached} already checked` : '') + (r.invalid ? `, ${r.invalid} invalid` : ''));
      $('#many').value = '';
      load();
    } catch (e) { toast(e.message, true); }
  };
  $('#clearQ').onclick = async () => { const r = await api('/api/checker/clear-queue', { method: 'POST' }); toast(`${r.removed} numbers removed from the queue`); load(); };

  await load();
  refreshTimer = setInterval(() => (location.hash.startsWith('#/check') ? load().catch(() => {}) : clearInterval(refreshTimer)), 2000);
}

// ================= Contacts & consent =================
async function contactsView() {
  const state = { filter: 'all', page: 1, q: '' };
  view.innerHTML = `
    <div class="row between" style="margin-bottom:14px"><h1>Contacts &amp; consent</h1><a class="btn secondary" id="exp" href="/api/contacts/export.csv">Download CSV</a></div>
    <div class="card">
      <div class="stats" id="cstats"></div>
      <div class="row between" style="margin-top:16px">
        <input id="csearch" placeholder="Search phone or name" style="max-width:280px">
        <span class="muted small" id="cinfo"></span>
      </div>
      <div style="overflow-x:auto;margin-top:8px">
        <table><thead><tr><th>Phone</th><th>Name</th><th>On WhatsApp</th><th>Checked</th><th>Consent</th><th>Source</th><th>When</th><th></th></tr></thead><tbody id="crows"></tbody></table>
      </div>
      <div class="pager" id="cpager"></div>
    </div>
    <div class="grid2">
      <div class="card">
        <h2>Record opt-ins</h2>
        <textarea id="inPhones" placeholder="Numbers that agreed to receive messages"></textarea>
        <input id="inSrc" placeholder="Where did they agree? e.g. Website form, Store sign-up sheet" style="margin-top:6px">
        <button id="inBtn" style="margin-top:8px">Record opt-in</button>
        <p class="muted small">Numbers that opted out themselves are not changed.</p>
      </div>
      <div class="card">
        <h2>Record opt-outs</h2>
        <textarea id="outPhones" placeholder="Numbers that asked not to be messaged"></textarea>
        <button class="secondary" id="outBtn" style="margin-top:8px">Record opt-out</button>
        <p class="muted small">Self-service opt-in page: <a href="${h(settings.optinUrl)}" target="_blank">${h(settings.optinUrl)}</a></p>
      </div>
    </div>`;

  const TABS = [['all', 'All contacts', 'total'], ['on_wa', 'On WhatsApp', 'on_wa'], ['not_on_wa', 'Not on WhatsApp', 'not_on_wa'], ['unchecked', 'Not checked', 'unchecked'],
    ['opted_in', 'Opted in', 'opted_in'], ['opted_out', 'Opted out', 'opted_out'], ['no_consent', 'No consent recorded', 'no_consent']];

  async function load() {
    const d = await api(`/api/contacts?filter=${state.filter}&page=${state.page}&q=${encodeURIComponent(state.q)}`);
    const s = d.summary;
    $('#cstats').innerHTML = TABS.map(([k, label, f]) => `<div class="stat ${state.filter === k ? 'active' : ''}" data-f="${k}">
      <div class="num">${s[f]}</div><div class="lbl">${label}</div></div>`).join('');
    $$('#cstats .stat').forEach((el) => (el.onclick = () => { state.filter = el.dataset.f; state.page = 1; load(); }));
    $('#exp').href = '/api/contacts/export.csv?filter=' + state.filter;
    $('#cinfo').textContent = `${d.total} contact${d.total === 1 ? '' : 's'}`;
    $('#crows').innerHTML = d.rows.length ? d.rows.map((r) => `<tr>
      <td>+${h(r.phone)}</td><td>${h(r.name)}</td>
      <td class="small">${WA_LABEL[r.wa_status] || '<span class="muted">Not checked</span>'}${r.wa_mode === 'simulate' ? ' <span class="muted">(simulated)</span>' : ''}</td>
      <td class="small">${fmtTime(r.wa_checked_at)}</td>
      <td class="small">${r.consent === 'in' ? '<span class="st-read"><b>Opted in</b></span>' : r.consent === 'out' ? '<span class="st-failed"><b>Opted out</b></span>' : '<span class="muted">—</span>'}</td>
      <td class="small">${h(r.consent_source)}</td><td class="small">${fmtTime(r.consent_at)}</td>
      <td><button class="secondary small" data-hist="${h(r.phone)}">History</button></td></tr>
      <tr class="hidden" data-hrow="${h(r.phone)}"><td colspan="8"></td></tr>`).join('')
      : '<tr><td colspan="8" class="empty">No contacts in this view</td></tr>';
    $$('[data-hist]').forEach((b) => (b.onclick = async () => {
      const row = $(`[data-hrow="${b.dataset.hist}"]`);
      if (!row.classList.contains('hidden')) return row.classList.add('hidden');
      const ev = await api(`/api/contacts/${b.dataset.hist}/history`);
      row.firstElementChild.innerHTML = ev.length ? `<ul class="small" style="margin:4px 0">${ev.map((e) => `<li>${fmtTime(e.created_at)} · <b>${e.action === 'in' ? 'Opted in' : e.action === 'out' ? 'Opted out' : 'Cleared'}</b> · ${h(e.source)}${e.campaign_name ? ` · campaign <a href="#/campaign/${e.campaign_id}">${h(e.campaign_name)}</a>` : ''}</li>`).join('')}</ul>` : '<span class="muted small">No consent history.</span>';
      row.classList.remove('hidden');
    }));
    $('#cpager').innerHTML = d.pages > 1 ? `<button class="secondary" ${state.page <= 1 ? 'disabled' : ''} data-p="-1">Previous</button><span class="muted small">Page ${d.page} of ${d.pages}</span><button class="secondary" ${state.page >= d.pages ? 'disabled' : ''} data-p="1">Next</button>` : '';
    $$('#cpager [data-p]').forEach((b) => (b.onclick = () => { state.page += Number(b.dataset.p); load(); }));
  }
  let t;
  $('#csearch').oninput = (e) => { clearTimeout(t); t = setTimeout(() => { state.q = e.target.value; state.page = 1; load(); }, 300); };
  $('#inBtn').onclick = async () => {
    if (!$('#inSrc').value.trim()) return toast('Say where these people agreed (needed as proof of consent)', true);
    const r = await api('/api/contacts/consent', { method: 'POST', body: { action: 'in', phones: $('#inPhones').value, source: $('#inSrc').value.trim() } });
    toast(`${r.changed} opt-ins recorded` + (r.keptOut ? `, ${r.keptOut} kept as opted out (they unsubscribed themselves)` : ''));
    $('#inPhones').value = '';
    load();
  };
  $('#outBtn').onclick = async () => {
    const r = await api('/api/contacts/consent', { method: 'POST', body: { action: 'out', phones: $('#outPhones').value } });
    toast(`${r.changed} opt-outs recorded`);
    $('#outPhones').value = '';
    load();
  };
  await load();
}

route();

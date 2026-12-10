'use strict';
/* Importer screen: pick a source → guide + wait → preview → "What I know about you" → import → done; undo per import.
 * Every action goes to this app's own API (app/server.py), which relays to the agent's bring-data engine.
 * Owner and export text is always set with textContent. */
const G = window.ImporterGuides;
const $ = id => document.getElementById(id);
const screen = $('screen');
const WA = window.WizardApp && window.WizardApp.version === 1 ? window.WizardApp : null;
const WAIT_KEY = 'importer.waiting.v1';
// Inside an onboarding step (the Welcome's or Mac setup's "Bring what your old AI knows", issue 23): ?embedded=1.
const EMBEDDED = new URLSearchParams(location.search).get('embedded') === '1';
// One short preview (switch short-preview, issue 23): facts chosen in a sheet like skills, Bring it in always in sight.
// Always on inside an onboarding step; standalone only when the owner's switch is on.
const shortPreview = () => EMBEDDED || !!(S.status && S.status.short_preview);
const POLL_MS = 5000, MAIL_MS = 60000;

const S = {
  view: 'home',            // home | guide | into | scanning | preview | importing | done | error
  dest: '',                // '' = the agent this app is connected to, else an agent id from sources.into
  scanArgs: null, lastBody: null,
  status: null, sources: null, imports: [],
  source: null,            // guide id
  waiting: null,           // {source, since}
  scan: null, choice: null, result: null, error: '', links: null,
  uploads: [],             // [{name, pct, path, error}]
  mail: { state: 'unknown', hits: [] },
  seen: new Set(),         // Files entries already there (only a new arrival continues by itself)
  scanId: null, prog: null, scanStart: 0, moved: 0,  // the running scan: engine progress, when it last moved
  // On this Mac (WizardOS Desktop): what the Mac has, what the owner ticked, the packed zips still to open, one by one.
  mac: null, macTicked: new Set(), macPreticked: false, macOpen: new Set(), macQueue: [], macPacked: false, macText: '',
  // Ask for every export in one pass (switch export-pass, issue 28): what is ticked on Home, the walk Next starts, the
  // guide shown inside it (walk | exports), the Exports screen's rows and the export an upload there is for.
  pass: { ticked: new Set(), decided: new Set(), rows: null }, walk: null, passGuide: '', exportFor: '',
};

/* ---------------- small DOM helpers ---------------- */
function h(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false && kid !== '' && kid !== 0) n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return n;
}
function svg(d) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 24 24');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('d', d); s.append(p); return s;
}
const say = (text, visible = false) => { const s = $('status'); s.classList.toggle('wz-sr', !visible); s.textContent = text; };
const fmt = n => Number(n || 0).toLocaleString();
const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : (many || one + 's')}`;
const bytes = n => n > 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB';
const mark = g => g && g.mark
  ? h('span', { class: 'wz-tile imp-mark' + (g.mono ? ' mono' : ''), 'aria-hidden': 'true' }, h('img', { src: g.mark, alt: '' }), g.glyph ? h('i', { text: g.glyph }) : null)
  : h('span', { class: 'wz-tile imp-mark', 'aria-hidden': 'true', text: (g && g.glyph) || '•' });
const check = () => h('span', { class: 'wz-check', 'aria-hidden': 'true' }, h('i', {}, svg('M5 12.5l4.5 4.5L19 7.5')));
const KIND_NAME = { chatgpt: 'ChatGPT', claude: 'Claude', 'claude-code': 'Claude Code', hermes: 'Hermes', 'claude-links': 'Claude download links' };
/* Owner-facing reason: never a raw errno or host path (older engines sent them through as-is). */
function plainError(text) {
  const t = String(text || '');
  if (/Errno 13|Permission denied/i.test(t)) return /\/Imported|media/.test(t)
    ? 'Your agent isn’t allowed to write in Files › Imported. Fix: in Files, create the folder Imported at the top level, then tap Try again.'
    : 'Your agent isn’t allowed to write there. Ask your Wizard to fix the folder’s permissions, then tap Try again.';
  if (/\[Errno \d+\]/.test(t)) return 'Saving failed (the disk may be full or busy). Tap Try again.';
  return t;
}
const PART_NAME = { chats: 'Chats', skills: 'Skills', about: 'What I know about you', personality: 'Personality', facts: 'Fact store', schedules: 'Scheduled jobs' };
const intoList = () => S.sources?.into || [];
const destLabel = id => !id || id === 'here' ? (S.sources?.here || 'this agent') : (intoList().find(d => d.id === id)?.label || id);
/* A Hermes source row says plainly which agent it is. */
function localTitle(s) {
  if (s.kind !== 'hermes') return s.label || KIND_NAME[s.kind];
  if (s.self) return 'Move into Wizard OS';
  const m = String(s.path || '').match(/\/profiles\/([^/]+)\/?$/);
  if (m) return `Hermes profile ${m[1]}`;
  return /^Hermes on this box$/.test(s.label || '') ? 'This box’s main agent' : (s.label || 'Hermes');
}
const ext = (url, text, cls) => h('a', { class: cls, href: url, target: '_blank', rel: 'noopener noreferrer', text });

/* ---------------- API ---------------- */
async function api(path, body) {
  const init = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Wizard-Request': 'importer' }, body: JSON.stringify(body) };
  const r = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...init });
  let data = {};
  try { data = await r.json(); } catch (e) { /* empty body */ }
  if (!r.ok) throw Object.assign(new Error(data.error || 'That didn’t work. Try again.'), { reason: data.reason });
  return data;
}
function upload(file, onPct) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('PUT', 'api/upload?name=' + encodeURIComponent(file.name));
    x.setRequestHeader('X-Wizard-Request', 'importer');
    x.upload.onprogress = e => { if (e.lengthComputable) onPct(Math.round(100 * e.loaded / e.total)); };
    x.onload = () => {
      let d = {}; try { d = JSON.parse(x.responseText); } catch (e) { /* empty body */ }
      if (x.status === 200 && d.path) resolve(d); else reject(new Error(d.error || 'The upload didn’t finish. Try again.'));
    };
    x.onerror = () => reject(new Error('The upload didn’t finish. Check your connection and try again.'));
    x.send(file);
  });
}

/* ---------------- navigation + Back ---------------- */
let hold = null;
function go(view) {
  if (view !== S.view && view !== 'scanning') say('');
  S.view = view;
  // An unfinished choice or a running import holds a shell update (it never reloads under the owner).
  const busy = view === 'preview' || view === 'importing' || view === 'macpack';
  if (busy && !hold && WA) hold = WA.update.hold('Import not finished');
  if (!busy && hold) { hold.release(); hold = null; }
  render(); screen.scrollTop = 0;
}
function fit(area) { area.style.height = 'auto'; area.style.height = (area.scrollHeight + 2) + 'px'; }
function back() {
  if (S.view === 'guide' && S.passGuide === 'exports' && !S.links) { S.passGuide = ''; go('exports'); loadPass(); return true; }
  if (S.view === 'exports') { S.walk = null; S.passGuide = ''; go('home'); refresh(); return true; }
  if (S.view === 'scanning') { cancelScan(); return true; } // Back stops the reading
  if (S.view === 'importing') return true; // stays until the step answers
  if (S.view === 'preview') { const to = S.from === 'guide' ? 'guide' : S.from === 'into' ? 'into' : S.from === 'exports' ? 'exports' : 'home'; if (to === 'home') { S.dest = ''; S.selfPath = null; S.walk = null; } go(to); if (S.view === 'guide') poll(); else refresh(); return true; }
  if (S.view === 'guide') { S.waiting = null; saveWaiting(); clearTimeout(pollT); clearTimeout(mailT); } // leaving the guide cancels the wait
  if (S.view === 'guide' || S.view === 'error' || S.view === 'done' || S.view === 'into') { S.scan = null; S.links = null; S.dest = ''; S.selfPath = null; S.walk = null; S.passGuide = ''; S.exportFor = ''; go('home'); refresh(); return true; }
  return false;
}
function finish() {
  // Brought in from the Mac: the next one the owner ticked opens straight at its preview; after the last, the zips the
  // Mac made go away (they hold unscrubbed chats).
  if (S.macQueue.length) { macNext(); return; }
  if (S.macPacked) { S.macPacked = false; api('api/mac/clean', {}).catch(() => { /* they stay in Inbox */ }); }
  if (S.walk) { S.scan = S.result = null; walkNext(); return; }
  if (S.exportFor) { S.exportFor = ''; S.scan = S.result = null; S.dest = ''; go('exports'); loadPass(); return; }
  leave();
}
function leave() {
  // Done leaves the screen (Wizard rule): back to where the owner came from (Setup, Home).
  S.scan = S.result = null; S.view = 'home'; S.dest = ''; S.selfPath = null;
  const left = !!(WA && WA.nav && typeof WA.nav.back === 'function' && WA.nav.back());
  if (!left) render();
  refresh();
}

/* ---------------- data ---------------- */
const key = f => f.path + '|' + f.modified;
async function refresh() {
  try {
    const [sources, imports] = await Promise.all([api('api/sources'), api('api/imports')]);
    if (!S.sources) for (const f of sources.files || []) S.seen.add(key(f));
    const elsewhere = await Promise.all((sources.into || []).map(d => api('api/imports?dest=' + encodeURIComponent(d.id))
      .then(r => (r.imports || []).map(i => ({ ...i, dest: d.id, into: d.label }))).catch(() => [])));
    S.sources = sources; S.imports = [...(imports.imports || []), ...elsewhere.flat()];
    S.status = { connected: true, read_only: !!sources.read_only, short_preview: sources.short_preview === true, export_pass: sources.export_pass === true };
    if (S.status.export_pass) loadPass();
  } catch (e) {
    S.status = { connected: false, message: e.message, reason: e.reason };
  }
  if (S.view === 'home' || S.view === 'guide') render();
}
const passOn = () => !!(S.status && S.status.export_pass);
function saveWaiting() {
  try { if (S.waiting) localStorage.setItem(WAIT_KEY, JSON.stringify(S.waiting)); else localStorage.removeItem(WAIT_KEY); } catch (e) { /* storage off */ }
}
function loadWaiting() { try { return JSON.parse(localStorage.getItem(WAIT_KEY) || 'null'); } catch (e) { return null; } }

/* A new export landed in Files while we wait: carry on by itself. */
let pollT = 0, mailT = 0;
async function poll() {
  clearTimeout(pollT);
  if (S.view !== 'guide' || S.passGuide) return;
  if (!document.hidden) {
    await refresh();
    const want = S.source;
    const fresh = (S.sources?.files || []).filter(f => !S.seen.has(key(f))
      && (f.kind === want || (want === 'claude' && f.kind === 'claude-links') || (want === 'other' && f.kind)));
    for (const f of fresh) S.seen.add(key(f));
    if (fresh.length && S.view === 'guide') {
      const f = fresh[0];
      if (f.kind === 'claude-links') { S.links = f; render(); }
      else { say(`${f.name} arrived. Reading it…`, true); startScan({ path: f.path }); return; }
    }
  }
  pollT = setTimeout(poll, POLL_MS);
}

/* ---------------- Mail: spot the export email (only when the Mail app is connected) ---------------- */
const MAIL = '/wizard-mail/';
async function mailFetch(path) {
  const r = await fetch(MAIL + path, { credentials: 'same-origin', cache: 'no-store', headers: { 'X-Wizard-Request': 'mail' } });
  if (!r.ok) throw new Error('mail ' + r.status);
  return r.json();
}
async function mailProbe() {
  if (S.mail.state !== 'unknown') return;
  try { const a = await mailFetch('api/accounts'); S.mail.state = (Array.isArray(a) ? a : a.accounts || []).length ? 'ready' : 'none'; }
  catch (e) { S.mail.state = 'none'; }
  if (S.view === 'guide') render();
}
async function mailLook(auto) {
  const g = G[S.source];
  clearTimeout(mailT);
  if (!g || !g.mail || S.mail.state !== 'ready' || S.mail.busy || S.view !== 'guide') return;
  S.mail.busy = true; if (!auto) render();
  try {
    const list = await mailFetch('api/messages?folder=inbox&q=' + encodeURIComponent('data export'));
    const rows = (list.messages || []).filter(m => g.mail.test(`${m.from || ''} ${m.from_name || ''} ${m.subject || ''}`)).slice(0, 3);
    const hits = [];
    for (const m of rows) {
      let links = [];
      try {
        const full = await mailFetch(`api/message?account=${encodeURIComponent(m.account)}&id=${encodeURIComponent(m.id)}`);
        const text = `${full.html || ''} ${full.message?.body_text || full.message?.text || full.message?.body || ''}`;
        links = [...new Set((text.match(/https:\/\/[^\s"'<>)]+/g) || []).map(u => u.replace(/&amp;/g, '&')))]
          .filter(u => /download|export/i.test(u) && /openai|chatgpt|anthropic|claude/i.test(u)).slice(0, 4);
      } catch (e) { /* the subject alone still tells the owner it came */ }
      hits.push({ subject: m.subject || 'Export email', links });
    }
    S.mail.hits = hits;
  } catch (e) { S.mail.hits = []; }
  S.mail.looked = true; S.mail.busy = false;
  if (S.view === 'guide') render();
  if (S.view === 'guide' && !S.mail.hits.some(x => x.links.length)) mailT = setTimeout(() => mailLook(true), MAIL_MS);
}

/* ---------------- actions ---------------- */
function openGuide(id) {
  S.source = id; S.links = null; S.uploads = []; S.mail.hits = []; S.mail.looked = false;
  if (!['claude-code', 'hermes', 'other'].includes(id)) { S.waiting = { source: id, since: Date.now() }; saveWaiting(); }
  go('guide'); poll(); mailProbe().then(() => mailLook(true));
}
function startSelf(s) {
  // Move this agent into Wizard OS: the destination is another agent (one tap when there is only one).
  const into = intoList();
  if (!into.length) return;
  S.selfPath = s.path;
  if (into.length === 1) { S.dest = into[0].id; startScan({ path: s.path }, 'hermes'); return; }
  S.from = 'home'; go('into');
}
async function startScan(args, source) {
  clearTimeout(pollT); clearTimeout(mailT);
  if (source) S.source = source;
  if (S.view !== 'scanning' && S.view !== 'preview') S.from = S.view;
  const id = 's' + Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('');
  S.error = ''; S.scanArgs = args; S.scanId = id; S.prog = null; S.scanStart = S.moved = Date.now();
  go('scanning'); watchScan(id);
  try {
    const history = historyScan(S.source) ? { history: true } : {};
    const scan = await api('api/scan', { ...(S.dest ? { ...args, dest: S.dest } : args), ...history, scan_id: id });
    if (S.scanId !== id) return; // cancelled (or replaced by a newer scan) while it was reading
    S.scanId = null;
    S.scan = scan; S.waiting = null; saveWaiting();
    const here = scan.personality && scan.personality.here;
    const blocked = scan.blocked || {};
    S.choice = {
      chats: (scan.counts.chats > 0 || scan.counts.projects > 0) && !blocked.chats,
      about: (scan.draft_facts || []).length > 0 && !blocked.about,
      store: (scan.counts.facts || 0) > 0,
      skills: scan.new_skill_count > 0,
      skillNames: new Set((scan.new_skills || []).map(s => s.name)), allSkills: true,
      personality: !scan.history && !!(scan.personality && scan.personality.found) && here !== 'custom',
      schedules: new Set(),  // Bring your Wizard: nothing becomes a schedule unless the owner ticks it
      facts: (scan.draft_facts || []).flatMap(f => String(f).split(/\n+/)).map(x => x.replace(/^[-*•]\s*/, '').trim()).filter(Boolean).map(text => ({ text, on: true })),
    };
    go('preview');
  } catch (e) {
    if (S.scanId !== id) return;
    S.scanId = null; S.error = plainError(e.message); go('error');
  }
}
/* Progress while a scan reads: the engine's step and N of M every 1.5 s, and a heartbeat every second. */
let beatT = 0;
async function watchScan(id) {
  clearInterval(beatT);
  beatT = setInterval(() => { if (S.scanId !== id) clearInterval(beatT); else paintScan(); }, 1000);
  while (S.scanId === id) {
    try {
      const p = await api('api/progress?scan_id=' + id);
      if (S.scanId !== id) break;
      if (p.state === 'running') {
        if (!S.prog || p.step !== S.prog.step || p.done !== S.prog.done) S.moved = Date.now();
        S.prog = p; paintScan();
      }
    } catch (e) { /* an agent without progress: the heartbeat still runs */ }
    await new Promise(r => setTimeout(r, 1500));
  }
}
function cancelScan() {
  const id = S.scanId;
  if (!id) return;
  S.scanId = null; clearInterval(beatT);
  api('api/cancel', { scan_id: id }).catch(() => { /* it stops anyway; its answer is ignored */ });
  say('Stopped reading. Nothing was saved.', true);
  const to = S.from === 'guide' ? 'guide' : S.from === 'into' ? 'into' : S.from === 'exports' ? 'exports' : 'home';
  if (to === 'home') { S.dest = ''; S.selfPath = null; S.walk = null; }
  go(to); if (to === 'guide') poll(); else refresh();
}
const STEP_TEXT = { opening: 'Opening it', reading: 'Opening the export', chats: 'Reading chats', skills: 'Reading skills',
  facts: 'Reading its fact store', checking: 'Almost done' };
/* What the reading screen says: pure, from the engine's progress (or null) and seconds since start / last move. */
function scanText(p, elapsed, still) {
  const clock = `${Math.floor(elapsed / 60)}:${String(Math.floor(elapsed % 60)).padStart(2, '0')}`;
  const out = { line: 'Opening it', left: '', pct: null, beat: `Still working · ${clock}`, slow: false };
  if (p) {
    out.line = STEP_TEXT[p.step] || 'Reading';
    if (p.step === 'chats' && p.total) out.line += ` · ${fmt(p.done)} of ${fmt(p.total)}`;
    const weight = { opening: 2, reading: 4, skills: 92, facts: 95, checking: 98 }[p.step];
    const part = typeof p.fraction === 'number' ? p.fraction : p.total ? p.done / p.total : 0; // work done, not chats
    out.pct = p.step === 'chats' ? 5 + Math.round(85 * part) : weight ?? null;
    const s = p.seconds_left;
    if (typeof s === 'number') out.left = s < 45 ? 'less than a minute left' : s < 90 ? 'about 1 minute left' : `about ${Math.round(s / 60)} minutes left`;
  }
  // No movement for a minute (or no progress at all from an older agent for 90 s): say so, offer Cancel.
  out.slow = p ? still >= 60 : elapsed >= 90;
  return out;
}
function paintScan() {
  if (S.view !== 'scanning') return;
  const now = Date.now();
  const t = scanText(S.prog, (now - S.scanStart) / 1000, Math.max((now - S.moved) / 1000, (S.prog && S.prog.idle) || 0));
  const set = (id, text) => { const n = $(id); if (n && n.textContent !== text) n.textContent = text; };
  set('scan-line', t.line); set('scan-left', t.left); set('scan-beat', t.beat);
  const bar = $('scan-bar');
  if (bar) { bar.hidden = t.pct === null; bar.style.setProperty('--v', (t.pct || 0) + '%'); bar.setAttribute('aria-valuenow', String(t.pct || 0)); }
  const slow = $('scan-slow'); if (slow) slow.hidden = !t.slow;
}
function scanView() {
  const view = h('div', { class: 'imp-center-col' }, h('span', { class: 'imp-spin big', 'aria-hidden': 'true' }),
    h('h1', { class: 'imp-h1', text: 'Reading your export…' }), h('p', { class: 'imp-sub', text: 'Nothing is saved yet.' }),
    h('div', { class: 'wz-meter imp-scan-meter' }, h('i', { id: 'scan-bar', role: 'progressbar', 'aria-label': 'Reading', 'aria-valuemin': '0', 'aria-valuemax': '100', hidden: true }, h('b'))),
    h('p', { class: 'imp-scan-line', id: 'scan-line', 'aria-live': 'polite' }), h('p', { class: 'imp-muted', id: 'scan-left' }),
    h('p', { class: 'imp-muted imp-scan-beat', id: 'scan-beat' }),
    h('p', { class: 'imp-scan-slow', id: 'scan-slow', hidden: true, text: 'This is taking longer than usual. You can wait, or cancel and try again later.' }),
    h('button', { class: 'imp-link', type: 'button', 'data-cancel-scan': '1', onclick: cancelScan, text: 'Cancel' }));
  queueMicrotask(paintScan);
  return view;
}
async function runImport() {
  const c = S.choice, sc = S.scan;
  const facts = c.about ? c.facts.filter(f => f.on).map(f => f.text.replace(/\s+/g, ' ').trim()).filter(Boolean) : [];
  const body = {
    import_id: sc.import_id, chats: c.chats, personality: c.personality, skills: !c.skills ? [] : c.allSkills ? 'all' : [...c.skillNames],
    facts: !!c.store || undefined,
    schedules: sc.history && c.schedules.size ? [...c.schedules] : undefined,
    about: facts.length ? { facts, text: '# About me\n\n' + facts.map(f => '- ' + f).join('\n') + `\n\n*From ${sc.source}, approved by you in the Importer.*` } : undefined,
  };
  if (S.dest) body.dest = S.dest;
  if (!body.chats && !body.personality && !body.skills.length && !body.about && !body.facts && !body.schedules && body.skills !== 'all') { say('Choose at least one thing to bring in.', true); return; }
  await sendImport(body);
}
async function sendImport(body) {
  S.lastBody = body;
  go('importing');
  try { S.result = await api('api/import', body); markBroughtIn(); go('done'); }
  catch (e) { S.error = plainError(e.message); go('error'); }
}
function retryFailed() {
  // Again with only the parts that failed: chats overwrite the same files, skills and memories already in are skipped.
  const failed = Object.keys(S.result?.errors || {}), b = S.lastBody || {};
  const body = { import_id: b.import_id, chats: failed.includes('chats') && b.chats, personality: failed.includes('personality') && b.personality,
    skills: failed.includes('skills') ? b.skills : [], facts: (failed.includes('facts') && b.facts) || undefined, about: failed.includes('about') ? b.about : undefined,
    schedules: failed.includes('schedules') ? b.schedules : undefined };
  if (b.dest) body.dest = b.dest;
  sendImport(body);
}
function pickDest() {
  const rows = [{ id: '', label: S.sources?.here || 'This agent', where: 'The agent this Importer is connected to' }, ...intoList()]
    .filter(d => !(S.scanArgs && S.selfPath && S.scanArgs.path === S.selfPath && !d.id));
  openSheet(() => [h('h2', { id: 'sheet-h', text: 'Bring into' }), h('ul', { class: 'wz-list' }, rows.map(d => h('li', {}, h('button', { class: 'wz-row', type: 'button',
    'aria-pressed': String((S.dest || '') === d.id), onclick: () => { closeSheet(); if ((S.dest || '') !== d.id) { S.dest = d.id; startScan(S.scanArgs); } } },
    check(), h('span', { class: 'wz-main' }, h('b', { text: d.label }), h('small', { text: d.where || '' }))))))]);
}
async function undo(entry) {
  closeSheet();
  say('Undoing…', true);
  try {
    const r = await api('api/undo', entry.dest ? { import_id: entry.import_id, dest: entry.dest } : { import_id: entry.import_id });
    const parts = [r.removed_files && plural(r.removed_files, 'file'), r.removed_skills && r.removed_skills.length && plural(r.removed_skills.length, 'skill'),
      r.removed_facts && plural(r.removed_facts, 'fact'),
      r.removed_memories && plural(r.removed_memories, 'memory', 'memories'), r.personality && 'personality ' + r.personality].filter(Boolean);
    say(`Undone: ${parts.join(', ') || 'nothing was left to remove'}.`, true);
    if (S.view === 'done') { S.result = null; go('home'); }
  } catch (e) { say(e.message, true); }
  refresh();
}
async function addFiles(files) {
  const list = [...files].filter(f => /\.(zip|json)$/i.test(f.name));
  if (!list.length) { say('Use the export .zip exactly as you downloaded it.', true); return; }
  S.uploads = list.map(f => ({ name: f.name, pct: 0 })); renderUploads();
  const paths = [];
  for (let i = 0; i < list.length; i++) {
    try {
      const r = await upload(list[i], pct => { S.uploads[i].pct = pct; renderUploads(); });
      S.uploads[i].path = r.path; paths.push(r.path); renderUploads();
    } catch (e) { S.uploads[i].error = e.message; renderUploads(); }
  }
  if (!paths.length) return;
  await refresh();
  for (const f of S.sources?.files || []) if (paths.includes(f.path)) S.seen.add(key(f));
  const zips = paths.filter(p => /\.zip$/i.test(p)), json = paths.find(p => /\.json$/i.test(p));
  if (json && !zips.length) {
    S.links = (S.sources?.files || []).find(f => f.path === json) || null;
    if (!S.links) say('That .json has no download links. Drop the export .zip instead.', true);
    if (S.links && S.view === 'exports') { go('guide'); return; }
    render(); return;
  }
  startScan(zips.length === 1 ? { path: zips[0] } : { paths: zips });
}

/* ---------------- sheet (kit WzSheet; Back closes it) ---------------- */
let sheetBack = null;
function openSheet(build) {
  const d = $('sheet');
  d.replaceChildren(h('div', { class: 'wz-sheet-grip' }), h('button', { class: 'wz-sheet-x', type: 'button', 'aria-label': 'Close', onclick: closeSheet, text: '×' }), ...build().filter(Boolean));
  window.WzSheet.open(d);
  if (WA && !sheetBack) sheetBack = WA.back.push(() => { closeSheet(); return true; });
}
function closeSheet() { const d = $('sheet'); if (d.open) window.WzSheet.close(d); }
$('sheet').addEventListener('close', () => { if (sheetBack) { sheetBack.release(); sheetBack = null; } if (S.view === 'preview') render(); });
function confirmUndo(entry) {
  if (didntFinish(entry) && !leftSomething(entry)) return openSheet(() => [
    h('h2', { id: 'sheet-h', text: 'Remove this import from the list?' }),
    h('p', { class: 'imp-muted', text: 'It didn’t finish and nothing of it came in, so nothing else changes.' }),
    h('div', { class: 'wz-actions' },
      h('button', { class: 'wz-button destructive', type: 'button', onclick: () => undo(entry), text: 'Remove' }),
      h('button', { class: 'wz-button secondary', type: 'button', onclick: closeSheet, text: 'Keep it' })),
  ]);
  openSheet(() => [
    h('h2', { id: 'sheet-h', text: `Undo the ${entry.label || 'last'} import?` }),
    h('p', { class: 'imp-muted', text: 'Removes the chats, skills, memories and personality this import added. Anything you changed since stays as you left it.' }),
    h('div', { class: 'wz-actions' },
      h('button', { class: 'wz-button destructive', type: 'button', onclick: () => undo(entry), text: 'Undo import' }),
      h('button', { class: 'wz-button secondary', type: 'button', onclick: closeSheet, text: 'Keep it' })),
  ]);
}

/* Bring your Wizard (wizard-agent-service issue 544): another Hermes agent comes in as read-only History. Never the
 * "Move this agent into Wizard OS" flow, which moves the agent itself. */
function historyScan(source) { return source === 'hermes' && !S.selfPath; }
function tileName(id) { return id === 'hermes' ? 'Another Hermes agent' : G[id].name; }

/* ---------------- On this Mac (WizardOS Desktop) ---------------- */
// The Mac app finds Hermes (~/.hermes) and Claude Code (~/.claude) and packs what the owner ticks (chats, memories,
// instructions, skills; never sign-ins or keys) into Files › Inbox; each zip then opens at its preview. The ChatGPT and
// Claude apps keep chats in the account: their row opens the export page and this app's steps. No Mac bridge (a Linux
// box, an older Mac app): the section is not shown.
const MAC_SUB = { hermes: 'Hermes', 'claude-code': 'Claude Code' };
async function loadMac(fresh) {
  try {
    S.mac = await api('api/mac' + (fresh ? '?fresh=1' : ''));
    if (!S.macPreticked && S.mac.available) { S.macPreticked = true; for (const f of S.mac.found || []) if (macWorth(f)) S.macTicked.add(f.id); }
  } catch (e) { S.mac = { available: false }; }
  if (S.view === 'home') render();
}
// Worth bringing: the Mac says so (3+ chats, a memory, SOUL.md, CLAUDE.md or a skill the owner made).
const macWorth = f => !f.app && (typeof f.worth === 'boolean' ? f.worth : (f.chats || 0) >= 3 || (f.memories || 0) > 0 || (f.skills || 0) > 0);
const macDate = sec => { const d = new Date(sec * 1000); return d.toLocaleDateString(undefined, d.getFullYear() === new Date().getFullYear() ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' }); };
function macLine(f) {
  if (f.builtIn && !f.chats && !f.skills && !f.memories) return 'Only Hermes’ built-in skills, nothing of yours';
  const parts = [];
  if (f.chats) parts.push(plural(f.chats, 'chat'));
  if (f.id === 'claude-code' && f.projects) parts.push(plural(f.projects, 'project'));
  if (f.skills) parts.push(plural(f.skills, 'skill'));
  if (f.memories) parts.push(f.id === 'claude-code' ? 'its instructions and notes' : 'its memories');
  return parts.join(' · ') || 'Nothing of yours to bring';
}
const macWhere = f => [f.folder, f.lastUsed ? `last used ${macDate(f.lastUsed)}` : ''].filter(Boolean).join(' · ');
function macItems(f) {
  const items = f.items || [], out = [];
  const groups = [['memory', f.id === 'claude-code' ? 'Instructions and notes' : 'Memories'], ['skill', 'Skills you made'], ['chat', 'Chats']];
  for (const [kind, head] of groups) {
    const these = items.filter(i => i.kind === kind);
    if (!these.length) continue;
    out.push(h('li', { class: 'imp-mac-h', text: head }), ...these.map(i => h('li', { title: i.name, text: i.date ? `${i.name} · ${macDate(i.date)}` : i.name })));
    if (kind === 'chat' && f.more) out.push(h('li', { text: `and ${plural(f.more, 'more chat')}` }));
  }
  return out.length ? h('ul', { class: 'imp-mac-items', id: `mac-items-${f.id}` }, out) : null;
}
function macSection() {
  const m = S.mac;
  if (!m || !m.available || !(m.found || []).length) return null;
  const apps = m.found.filter(f => f.app), packable = m.found.filter(f => !f.app);
  const rows = [...apps.map(f => h('button', { class: 'imp-src', type: 'button', 'data-mac-app': f.id, onclick: () => {
    window.open(f.url, '_blank', 'noopener,noreferrer'); openGuide(f.id);
  } }, mark(G[f.id]), h('span', { class: 'imp-src-t' }, h('b', { text: f.label }), h('small', { text: `Your chats are in your ${f.label} account. Ask for the export; it arrives by email.` })),
    h('span', { class: 'imp-chev', 'aria-hidden': 'true' }, svg('M9 5l7 7-7 7')))),
  ...packable.map(f => {
    const on = S.macTicked.has(f.id), open = S.macOpen.has(f.id), list = open ? macItems(f) : null;
    return h('div', { class: 'imp-mac-row' + (on ? ' on' : ''), 'data-mac': f.id },
      h('div', { class: 'imp-mac-head' },
        h('button', { class: 'imp-src imp-mac-open', type: 'button', 'aria-expanded': String(open), 'aria-controls': `mac-items-${f.id}`,
          onclick: () => { if (open) S.macOpen.delete(f.id); else S.macOpen.add(f.id); render(); } },
          mark(G[f.id]), h('span', { class: 'imp-src-t' }, h('b', { text: f.label || MAC_SUB[f.id] }), h('small', { text: macLine(f) }),
            macWhere(f) ? h('small', { class: 'imp-mac-where', text: macWhere(f) }) : null)),
        h('button', { class: 'wz-check imp-mac-tick', type: 'button', 'data-mac-tick': f.id, 'aria-pressed': String(on), 'aria-label': `Bring ${f.label || MAC_SUB[f.id]}`,
          onclick: () => { if (on) S.macTicked.delete(f.id); else S.macTicked.add(f.id); render(); } }, h('i', {}, svg('M5 12.5l4.5 4.5L19 7.5')))),
      list);
  })];
  const ids = packable.filter(f => S.macTicked.has(f.id)).map(f => f.id);
  return h('section', { class: 'imp-mac', 'aria-labelledby': 'mac-h' }, h('h2', { class: 'imp-mac-title', id: 'mac-h', text: 'On this Mac' }),
    h('div', { class: 'imp-list' }, rows),
    packable.length ? h('button', { class: 'wz-button imp-primary', type: 'button', id: 'mac-bring', disabled: !ids.length || undefined,
      onclick: () => macBring(ids), text: ids.length === 1 ? 'Bring it in' : 'Bring them in' }) : null,
    packable.length ? h('p', { class: 'imp-fine', text: 'Chats, memories, instructions and skills. Sign-ins and keys stay on your Mac.' }) : null);
}
const pause = ms => new Promise(r => setTimeout(r, ms));
async function macBring(ids) {
  if (!ids.length) return;
  const names = ids.map(i => (S.mac.found.find(f => f.id === i) || {}).label || MAC_SUB[i]).join(' and ');
  S.macText = `Getting ${names} from your Mac…`; S.from = 'home'; go('macpack');
  try {
    let st = await api('api/mac/pack', { ids });
    for (let i = 0; st.state === 'packing' && i < 1800; i++) {
      await pause(1500);
      try { st = await api('api/mac/status'); } catch (e) { if (i > 20 && !(st.done || []).length) throw e; }
    }
    if (st.state === 'failed') throw new Error(st.error || 'Copying from your Mac didn’t work. Try again.');
    S.macPacked = true;
    // The Mac wrote the zips into its Wizard folder: wait until this Wizard sees them in Files › Inbox too.
    const want = st.paths || [], found = () => want.map(p => (S.sources?.files || []).find(f => f.path === p || String(f.path).endsWith('/' + p))).filter(Boolean);
    S.macText = 'Almost there…'; paintMac();
    for (let i = 0; i < 30 && found().length < want.length; i++) { await refresh(); if (found().length < want.length) await pause(2000); }
    const ready = found();
    if (!ready.length) throw new Error('Wizard can’t see your Mac’s Wizard folder right now, so it can’t read what was copied. Quit WizardOS Desktop and open it again, then try again.');
    for (const f of ready) S.seen.add(key(f));
    S.macQueue = ready.filter(f => f.kind);
    if (!S.macQueue.length) throw new Error('Your Mac copied it, but there was nothing to read. Try again.');
    macNext();
  } catch (e) { S.error = plainError(e.message); go('error'); }
}
function paintMac() { const n = $('mac-line'); if (n) n.textContent = S.macText; }
function macNext() {
  const f = S.macQueue.shift();
  if (!f) { if (S.walk) { walkNext(); return; } go('home'); refresh(); return; }
  S.dest = ''; S.selfPath = null; S.scan = S.result = null;
  startScan({ path: f.path }, f.kind);
}
function macPackView() {
  return h('div', { class: 'imp-center-col' }, h('span', { class: 'imp-spin big', 'aria-hidden': 'true' }),
    h('h1', { class: 'imp-h1', id: 'mac-line', text: S.macText || 'Getting it from your Mac…' }),
    h('p', { class: 'imp-sub', text: 'Only chats, memories, instructions and skills. Sign-ins and keys stay on your Mac.' }));
}

/* ---------------- Ask for every export in one pass (switch export-pass, issue 28) ---------------- */
// ChatGPT and Claude email their export to the owner, minutes to days later. Home is one tick list; Next walks the
// ticked account sources (Requested, next or Later; nothing waits on email), then brings in what is on this Mac and on
// this box through the usual preview, one after the other. What was asked for or put off is kept on the box and shows
// as one thread in the Inbox (this app's inbox feed), which opens the Exports screen: one row per export, with Upload.
const PASS_ACCOUNTS = ['chatgpt', 'claude'];
const PASS_STATE_TEXT = { requested: 'Requested', later: 'Put off', in: 'Brought in' };
/* Home's rows: what is on this Mac and on this box (they start ticked), ChatGPT and Claude, then Hermes and Claude Code
 * when they are found nowhere (Next opens their guide). */
function passCandidates() {
  const out = [];
  for (const f of S.mac && S.mac.available ? (S.mac.found || []).filter(x => !x.app) : []) {
    out.push({ id: 'mac:' + f.id, t: 'mac', src: f.id, g: G[f.id], title: f.label || MAC_SUB[f.id], sub: macLine(f), where: macWhere(f), on: macWorth(f), mac: f });
  }
  for (const s of (S.sources?.local || []).filter(x => !x.self)) {
    const hit = broughtIn(s.path, false);
    out.push({ id: 'local:' + s.path, t: 'local', src: s.kind, path: s.path, g: G[s.kind] || G.other, title: localTitle(s), on: !hit,
      sub: hit ? doneSub(hit) : (s.kind === 'hermes' ? 'Another agent on this box · no export needed' : 'On this Wizard · no export needed') + estText(s.estimate_seconds) });
  }
  for (const id of PASS_ACCOUNTS) out.push({ id: 'acct:' + id, t: 'acct', src: id, g: G[id], title: G[id].name, sub: G[id].tile, on: false });
  for (const id of ['hermes', 'claude-code']) if (!out.some(c => c.src === id)) out.push({ id: 'guide:' + id, t: 'guide', src: id, g: G[id], title: tileName(id), sub: G[id].tile, on: false });
  return out;
}
/* The walk Next starts, from what is ticked: ChatGPT, then Claude, then one copy from the Mac, then each agent on this
 * box, then the guide of one found nowhere. Pure: tests run it. */
function walkSteps(cands, ticked) {
  const on = cands.filter(c => ticked.has(c.id));
  const steps = PASS_ACCOUNTS.filter(id => on.some(c => c.t === 'acct' && c.src === id)).map(id => ({ t: 'acct', id }));
  const mac = on.filter(c => c.t === 'mac').map(c => c.src);
  if (mac.length) steps.push({ t: 'mac', ids: mac });
  for (const c of on.filter(x => x.t === 'local')) steps.push({ t: 'local', path: c.path, kind: c.src });
  for (const c of on.filter(x => x.t === 'guide')) steps.push({ t: 'guide', id: c.src });
  return steps;
}
function passHomeView() {
  const cands = passCandidates();
  // Each row is decided once, when it first shows (the Mac answers after this box): the found ones start ticked.
  for (const c of cands) if (!S.pass.decided.has(c.id)) { S.pass.decided.add(c.id); if (c.on) S.pass.ticked.add(c.id); }
  const toggle = id => { if (S.pass.ticked.has(id)) S.pass.ticked.delete(id); else S.pass.ticked.add(id); render(); };
  const rows = cands.map(c => {
    const on = S.pass.ticked.has(c.id), open = !!c.mac && S.macOpen.has(c.src);
    // A Mac row's name opens what is inside (as before); every other row's name ticks it.
    const main = c.mac ? { 'aria-expanded': String(open), onclick: () => { if (open) S.macOpen.delete(c.src); else S.macOpen.add(c.src); render(); } }
      : { onclick: () => toggle(c.id) };
    return h('div', { class: 'imp-mac-row' + (on ? ' on' : ''), 'data-pass': c.id },
      h('div', { class: 'imp-mac-head' },
        h('button', { class: 'imp-src imp-mac-open', type: 'button', ...main }, mark(c.g),
          h('span', { class: 'imp-src-t' }, h('b', { text: c.title }), c.sub ? h('small', { text: c.sub }) : null, c.where ? h('small', { class: 'imp-mac-where', text: c.where }) : null)),
        h('button', { class: 'wz-check imp-mac-tick', type: 'button', 'data-pass-tick': c.id, 'aria-pressed': String(on), 'aria-label': `Bring ${c.title}`, onclick: () => toggle(c.id) },
          h('i', {}, svg('M5 12.5l4.5 4.5L19 7.5')))),
      open ? macItems(c.mac) : null);
  });
  const ticked = cands.filter(c => S.pass.ticked.has(c.id)).length;
  // The rest of Home is as before: exports already in Files and Move into Wizard OS stay one-tap rows.
  const others = readyRows().filter(r => !r.dataset.local || r.dataset.local === 'self');
  return [h('h1', { class: 'imp-h1', text: 'Bring your AI' }), h('p', { class: 'imp-sub', text: 'Where have you been using AI?' }), banner(),
    h('div', { class: 'imp-list' }, ...rows, ...others),
    h('button', { class: 'wz-button imp-primary', type: 'button', id: 'pass-next', disabled: !ticked || undefined, onclick: passStart, text: 'Next' }),
    h('button', { class: 'imp-link', type: 'button', 'data-source': 'other', onclick: () => openGuide('other'), text: 'Something else' }),
    h('p', { class: 'imp-fine', text: 'Nothing is saved until you approve it.' }), pastButton()];
}
function passStart() {
  const steps = walkSteps(passCandidates(), S.pass.ticked);
  if (!steps.length) return;
  S.walk = { steps, i: -1, asked: 0 };
  walkNext();
}
function walkNext() {
  const w = S.walk;
  if (!w) return;
  const st = w.steps[++w.i];
  S.passGuide = ''; S.links = null; S.uploads = []; S.dest = ''; S.selfPath = null; S.scan = S.result = null;
  if (!st) {
    S.walk = null;
    if (w.asked) say('Your exports wait in one thread in your Inbox: upload each zip there once its email has come.', true);
    leave(); return;
  }
  if (st.t === 'acct' || st.t === 'guide') { S.source = st.id; S.passGuide = st.t === 'acct' ? 'walk' : ''; go('guide'); return; }
  S.view = 'home'; // Back from what comes next goes Home (and ends the walk)
  if (st.t === 'mac') { macBring(st.ids); return; }
  startScan({ path: st.path }, st.kind);
}
/* The guide inside the pass: the link, what is left to do after it, Requested, next or Later. No wait, no Mail. */
function passGuideView() {
  const g = G[S.source], walk = S.passGuide === 'walk';
  const out = [h('div', { class: 'imp-hero' }, mark(g)), h('h1', { class: 'imp-h1', text: `From ${g.name}` }), banner(),
    h('p', { class: 'imp-sub', text: `${g.name} emails you a download link, often within minutes, sometimes days later. You don’t need to wait for it.` })];
  if (g.link) out.push(ext(g.link.url, g.link.label, 'wz-button secondary imp-wide imp-open'));
  if ((g.left || []).length) out.push(h('ol', { class: 'imp-num' }, g.left.map(s => h('li', { text: s }))));
  out.push(h('button', { class: 'wz-button imp-primary', type: 'button', 'data-pass-requested': '1', onclick: () => passMark('requested'), text: walk ? 'Requested, next' : 'Requested' }),
    h('button', { class: 'imp-link', type: 'button', 'data-pass-later': '1', onclick: () => passMark('later'), text: 'Later' }));
  const more = [g.phone, ...g.expect, ...g.notes].filter(Boolean);
  if (more.length || g.help) out.push(h('details', { class: 'imp-help' }, h('summary', { text: 'Need help?' }), h('ul', { class: 'imp-expect' }, more.map(x => h('li', { text: x }))),
    g.portal ? ext(g.portal.url, g.portal.label) : null, g.help ? h('p', { class: 'imp-muted' }, ext(g.help, g.helpName || `${g.name} help page`)) : null));
  return out;
}
async function passMark(state) {
  try { S.pass.rows = (await api('api/exports', { source: S.source, state })).sources || []; } catch (e) { say(e.message, true); return; }
  if (S.passGuide === 'walk' && S.walk) { S.walk.asked++; walkNext(); return; }
  S.passGuide = ''; go('exports');
}
async function loadPass() {
  try { S.pass.rows = (await api('api/exports')).sources || []; } catch (e) { S.pass.rows = S.pass.rows || []; }
  if (S.view === 'exports') render();
}
/* An export that came in marks its row brought in (only a row the pass already has). */
function markBroughtIn() {
  const kind = PASS_ACCOUNTS.includes(S.scan && S.scan.kind) ? S.scan.kind : S.exportFor;
  if (!passOn() || !PASS_ACCOUNTS.includes(kind) || !Object.keys((S.result && S.result.done) || {}).length) return;
  if (!(S.pass.rows || []).some(r => r.id === kind)) return;
  api('api/exports', { source: kind, state: 'in' }).then(d => { S.pass.rows = d.sources || []; }, () => { /* the row stays as it was */ });
}
/* The Inbox thread opens here: one row per export with its state and Upload (the usual upload, preview and import). */
function exportsView() {
  const rows = S.pass.rows;
  const out = [h('h1', { class: 'imp-h1', text: 'Your exports' }),
    h('p', { class: 'imp-sub', text: 'When an export’s email comes, download the zip, then upload it here. It opens at its preview.' }), banner()];
  if (!rows) return [...out, h('span', { class: 'imp-spin big', 'aria-hidden': 'true' })];
  if (!rows.length) return [...out, h('p', { class: 'imp-muted', text: 'Nothing waits here.' })];
  const upload = r => { S.exportFor = r.id; S.source = r.id; S.links = null; $('file').click(); };
  out.push(h('ul', { class: 'wz-list imp-exports' }, rows.map(r => h('li', { 'data-export': r.id, 'data-state': r.state },
    h('div', { class: 'wz-row' }, mark(G[r.id]),
      h('span', { class: 'wz-main' }, h('b', { text: r.name }), h('small', { text: PASS_STATE_TEXT[r.state] + (r.at ? ' ' + whenText(r.at) : '') })),
      h('button', { class: 'wz-button secondary imp-small', type: 'button', 'data-upload': r.id, onclick: () => upload(r), text: 'Upload' })),
    r.state === 'later' ? h('button', { class: 'imp-link imp-steps', type: 'button', 'data-steps': r.id,
      onclick: () => { S.source = r.id; S.links = null; S.passGuide = 'exports'; go('guide'); }, text: `Ask ${r.name} for it` }) : null))),
  h('ul', { class: 'wz-list', id: 'uploads' }));
  return out;
}

/* ---------------- render ---------------- */
function render() {
  const v = S.view;
  const body = v === 'home' ? homeView() : v === 'guide' ? guideView() : v === 'into' ? intoView()
    : v === 'scanning' ? scanView() : v === 'macpack' ? macPackView() : v === 'exports' ? exportsView()
    : v === 'preview' ? previewView() : v === 'importing' ? busyView('Bringing it in…', 'This takes a moment.')
    : v === 'done' ? doneView() : errorView();
  screen.dataset.view = v;
  const step = { home: 1, guide: 2, into: 2, scanning: 2, macpack: 2, preview: 3, importing: 3, done: 4 }[v] || 0;
  const canBack = ['guide', 'into', 'scanning', 'preview', 'error', 'exports'].includes(v);
  const top = h('div', { class: 'imp-top' },
    canBack ? h('button', { class: 'imp-back', type: 'button', 'data-back': '1', 'aria-label': 'Back', onclick: () => back() }, svg('M15 5l-7 7 7 7')) : h('span', { class: 'imp-back-sp' }),
    step ? h('div', { class: 'imp-dots', 'aria-label': `Step ${step} of 4` }, [1, 2, 3, 4].map(i => h('i', { class: i === step ? 'on' : i < step ? 'past' : '' }))) : h('span'),
    h('span', { class: 'imp-back-sp' }));
  screen.replaceChildren(h('div', { class: 'imp-stage' }, top, ...[].concat(body).filter(Boolean)));
  if (v === 'guide' || v === 'exports') renderUploads();
  if (typeof tellHost === 'function') tellHost();
}
function banner() {
  const st = S.status;
  if (!st) return null;
  if (!st.connected) return h('div', { class: 'wz-card imp-banner' }, h('span', { class: 'wz-pill warn', text: st.reason === 'no_engine' ? 'Update needed' : 'Not connected' }), h('p', { text: st.message || 'Can’t reach your agent.' }));
  if (st.read_only) return h('div', { class: 'wz-card imp-banner' }, h('span', { class: 'wz-pill', text: 'Preview' }), h('p', { text: 'Preview mode: you can see what would come in, but nothing is saved.' }));
  return null;
}
/* An import that already came from this source (newest), so its row reads "Brought in" and sits last. A failed one
 * never counts. State: imported | partly | failed | importing | scanned (only looked at); an older engine sends none. */
function importState(i) {
  return i.state || ((i.imported_at || i.archived_at) ? 'imported' : 'scanned');
}
const cameIn = i => ['imported', 'partly'].includes(importState(i));
const didntFinish = i => importState(i) === 'failed';
function broughtIn(path, self) {
  const hits = S.imports.filter(i => cameIn(i) && typeof i.source === 'string'
    && (i.source === path || i.source.endsWith('/' + path)) && (!self || i.dest));
  return hits.sort((a, b) => (b.imported_at || b.archived_at) - (a.imported_at || a.archived_at))[0] || null;
}
function whenText(ts) {
  const d = new Date(1000 * ts), days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 864e5);
  return days === 0 ? 'today' : days === 1 ? 'yesterday' : 'on ' + d.toLocaleDateString();
}
/* A cheap up-front guess from the engine (size of what it reads), shown on the row: "about 2 min". */
const estText = s => !s ? '' : s < 60 ? ' · under a minute' : ` · about ${Math.round(s / 60)} min`;
const doneSub = (hit, rest) => `Brought in ${whenText(hit.imported_at || hit.archived_at)}${hit.into ? ' to ' + hit.into : ''} · tap to bring in again`;
function readyRows(filterKind) {
  const byDone = list => list.map(x => ({ x, hit: broughtIn(x.path, x.self) })).sort((a, b) => (a.hit ? 1 : 0) - (b.hit ? 1 : 0));
  const local = byDone((S.sources?.local || []).filter(s => !filterKind || s.kind === filterKind));
  const files = byDone((S.sources?.files || []).filter(f => f.kind && (!filterKind || f.kind === filterKind || (filterKind === 'claude' && f.kind === 'claude-links'))));
  const row = (g, title, sub, on, attrs) => h('button', { class: 'imp-src', type: 'button', onclick: on, ...attrs }, mark(g),
    h('span', { class: 'imp-src-t' }, h('b', { text: title }), sub ? h('small', { text: sub }) : null), h('span', { class: 'imp-chev', 'aria-hidden': 'true' }, svg('M9 5l7 7-7 7')));
  return [
    ...local.filter(({ x: s }) => !s.self || intoList().length).map(({ x: s, hit }) => s.self
      ? row(G.hermes, localTitle(s), hit ? doneSub(hit) : `${s.label} · its memories, facts, skills and chats go into an agent inside Wizard OS${estText(s.estimate_seconds)}`, () => startSelf(s), { 'data-local': 'self', 'data-done': hit ? '1' : undefined })
      : row(G[s.kind] || G.other, localTitle(s), hit ? doneSub(hit) : (s.kind === 'hermes' ? 'Another agent on this box · no export needed' : 'On this Wizard · no export needed') + estText(s.estimate_seconds),
        () => { S.dest = ''; S.selfPath = null; startScan({ path: s.path }, s.kind); }, { 'data-local': s.kind, 'data-done': hit ? '1' : undefined })),
    ...files.map(({ x: f, hit }) => row(G[f.kind === 'claude-links' ? 'claude' : f.kind] || G.other, f.name, hit ? doneSub(hit) : `In your Files · ${bytes(f.size || 0)}${estText(f.estimate_seconds)}`, () => { S.selfPath = null; S.dest = ''; startScan({ path: f.path }, f.kind); }, { 'data-file': f.path, 'data-done': hit ? '1' : undefined })),
  ];
}
function homeView() {
  if (passOn()) return passHomeView();
  const out = [h('h1', { class: 'imp-h1', text: 'Bring your AI' }),
    h('p', { class: 'imp-sub', text: 'Where have you been using AI?' }), banner(), macSection()];
  if (S.waiting && G[S.waiting.source]) out.push(h('div', { class: 'imp-pending-row' },
    h('button', { class: 'imp-pending', type: 'button', onclick: () => openGuide(S.waiting.source) },
      h('span', { class: 'imp-spin', 'aria-hidden': 'true' }), h('span', { text: `Waiting for your ${G[S.waiting.source].name} file` }), h('b', { text: 'Open' })),
    h('button', { class: 'imp-pending-x', type: 'button', 'data-cancel-wait': '1', 'aria-label': 'Stop waiting', onclick: () => { S.waiting = null; saveWaiting(); say('Stopped waiting.', true); render(); } },
      svg('M6 6l12 12M18 6L6 18'), h('span', { text: 'Cancel' }))));
  const rows = readyRows();
  // The ChatGPT or Claude app found on this Mac already has its row above (same guide): no second tile.
  const onMac = new Set(S.mac && S.mac.available ? (S.mac.found || []).filter(f => f.app).map(f => f.id) : []);
  const tiles = ['chatgpt', 'claude', 'claude-code', 'hermes'].filter(id => !onMac.has(id) && !(S.sources?.local || []).some(s => s.kind === id && !s.self))
    .map(id => h('button', { class: 'imp-src', type: 'button', 'data-source': id, onclick: () => openGuide(id) }, mark(G[id]),
      h('span', { class: 'imp-src-t' }, h('b', { text: tileName(id) })), h('span', { class: 'imp-chev', 'aria-hidden': 'true' }, svg('M9 5l7 7-7 7'))));
  out.push(h('div', { class: 'imp-list' }, ...rows, ...tiles));
  out.push(h('button', { class: 'imp-link', type: 'button', 'data-source': 'other', onclick: () => openGuide('other'), text: 'Something else' }));
  out.push(h('p', { class: 'imp-fine', text: 'Nothing is saved until you approve it.' }));
  out.push(pastButton());
  return out;
}
function pastButton() {
  const ok = S.imports.filter(cameIn).length, bad = S.imports.filter(didntFinish).length;
  return ok || bad ? h('button', { class: 'imp-link imp-past', type: 'button', onclick: pastSheet, 'data-failed': bad || undefined,
    text: ok && bad ? `Already brought in (${ok}) · ${fmt(bad)} didn’t finish` : ok ? `Already brought in (${ok})` : `${plural(bad, 'import')} didn’t finish` }) : null;
}
/* What a past import's row says under its name; a failed one says it didn't finish, how much came in, and why. */
function pastLine(i) {
  const when = i.imported_at || i.archived_at || i.scanned_at;
  const got = [i.archived_chats ? (didntFinish(i) && i.chats ? `${fmt(i.archived_chats)} of ${plural(i.chats, 'chat')}` : plural(i.archived_chats, 'chat')) : '',
    i.skills_installed ? plural(i.skills_installed, 'skill') : '', i.memories_added ? plural(i.memories_added, 'memory', 'memories') : ''].filter(Boolean);
  if (didntFinish(i)) return [got.length ? got.join(', ') + ' came in' : 'Nothing came in', when ? new Date(1000 * when).toLocaleDateString() : ''].filter(Boolean).join(' · ');
  return [...got, when ? new Date(1000 * when).toLocaleDateString() : ''].filter(Boolean).join(' · ');
}
const leftSomething = i => !!(i.archived_chats || i.skills_installed || i.memories_added || i.facts_added || i.personality || i.schedules_created || i.about);
function pastSheet() {
  const past = S.imports.filter(i => cameIn(i) || didntFinish(i));
  openSheet(() => [h('h2', { id: 'sheet-h', text: 'Brought in' }), h('ul', { class: 'wz-list' }, past.map(i => h('li', { 'data-state': importState(i) }, h('div', { class: 'wz-row' },
    mark(G[i.kind] || G.other), h('span', { class: 'wz-main' }, h('b', { text: (i.label || KIND_NAME[i.kind] || 'Import') + (i.into ? ` → ${i.into}` : '') }),
      didntFinish(i) ? h('span', { class: 'wz-pill warn imp-pill', text: 'Didn’t finish' }) : null,
      h('small', { text: pastLine(i) }),
      (didntFinish(i) || importState(i) === 'partly') && i.error ? h('small', { class: 'imp-why', text: plainError(i.error) }) : null),
    h('button', { class: 'wz-button secondary imp-small', type: 'button', onclick: () => { closeSheet(); confirmUndo(i); },
      text: didntFinish(i) && !leftSomething(i) ? 'Remove' : 'Undo' })))))]);
}
function dropZone() {
  // The whole screen accepts a dropped file; this is the tap way in.
  return [h('button', { class: 'imp-link', type: 'button', 'data-choose': '1', onclick: () => $('file').click(), text: 'I already have the file' }), h('ul', { class: 'wz-list', id: 'uploads' })];
}
function renderUploads() {
  const ul = $('uploads'); if (!ul) return;
  ul.replaceChildren(...S.uploads.map(u => h('li', { class: 'wz-row' }, h('span', { class: 'wz-main' }, h('b', { text: u.name }),
    h('small', { text: u.error || (u.path ? 'In Files › Inbox' : `Uploading… ${u.pct}%`) })),
    h('span', { class: 'wz-meter imp-meter' }, h('i', { style: `width:${u.error ? 0 : u.path ? 100 : u.pct}%` })))));
}
function backRow() { return null; }
function guideView() {
  if (S.passGuide && !S.links && G[S.source]) return passGuideView();
  const g = G[S.source] || G.other;
  const out = [h('div', { class: 'imp-hero' }, mark(g)), h('h1', { class: 'imp-h1', text: S.source === 'other' ? 'Bring a file' : `From ${g.name}` }), banner()];
  const rows = readyRows(S.source === 'other' ? '' : S.source);
  if (S.links) {
    out.push(h('p', { class: 'imp-sub', text: 'Claude split your export. Open each link once, then add the files.' }),
      h('div', { class: 'imp-stack' }, S.links.links.map(l => ext(l.url, 'Download ' + l.part, 'wz-button secondary imp-wide'))), ...dropZone());
    return out;
  }
  if (rows.length) out.push(h('p', { class: 'imp-sub', text: 'Found on this Wizard. Tap to bring it in.' }), h('div', { class: 'imp-list' }, rows));
  out.push(h('ol', { class: 'imp-num' }, g.steps.map(s => h('li', { text: s }))));
  if (g.command) out.push(h('div', { class: 'imp-command' }, h('code', { text: g.command }), h('button', { class: 'wz-button secondary imp-small', type: 'button', onclick: async () => {
    try { await navigator.clipboard.writeText(g.command); say('Copied.', true); } catch (e) { say('Select the line and copy it.', true); } }, text: 'Copy' })));
  if (g.link) out.push(ext(g.link.url, g.link.label, 'wz-button imp-primary imp-open'));
  const mail = mailCard();
  if (g.mail) out.push(mail || h('div', { class: 'imp-waitline' }, h('span', { class: 'imp-spin', 'aria-hidden': 'true' }), h('span', { text: g.next || 'Waiting for your file. We’ll continue when it arrives.' })));
  else if (S.source === 'other') out.push(filesPath());
  out.push(...dropZone());
  // Inside the pass (issue 28), a guide for Hermes or Claude Code found nowhere: Next carries the walk on.
  if (S.walk && S.walk.steps[S.walk.i]?.t === 'guide') out.push(h('button', { class: 'wz-button imp-primary', type: 'button', 'data-walk-next': '1', onclick: walkNext, text: 'Next' }));
  const more = [g.after, g.phone, ...g.expect, ...g.notes].filter(Boolean);
  if (more.length || g.help) out.push(h('details', { class: 'imp-help' }, h('summary', { text: 'Need help?' }), h('ul', { class: 'imp-expect' }, more.map(x => h('li', { text: x }))),
    g.portal ? ext(g.portal.url, g.portal.label) : null, g.help ? h('p', { class: 'imp-muted' }, ext(g.help, g.helpName || `${g.name} help page`)) : null));
  return out;
}
function mailCard() {
  const g = G[S.source];
  if (!g || !g.mail || S.mail.state !== 'ready') return null;
  const found = S.mail.hits.filter(x => x.links.length);
  if (found.length) return h('div', { class: 'imp-arrived' }, h('span', { class: 'wz-pill ok', text: 'Your email arrived' }),
    ...found[0].links.map((u, i) => ext(u, found[0].links.length > 1 ? `Download part ${i + 1}` : 'Download it', 'wz-button imp-primary')));
  return h('div', { class: 'imp-waitline' }, h('span', { class: 'imp-spin', 'aria-hidden': 'true' }), h('span', { text: `Watching your Mail for ${g.name}’s email…` }));
}
function filesPath() {
  const input = h('input', { class: 'wz-input', placeholder: 'In Files, e.g. Inbox/my-export.zip', 'aria-label': 'File or folder in Files' });
  return h('form', { class: 'imp-path', onsubmit: e => { e.preventDefault(); if (input.value.trim()) startScan({ path: input.value.trim() }); } },
    input, h('button', { class: 'wz-button secondary', type: 'submit', text: 'Look inside' }));
}
function intoView() {
  // Move this agent into Wizard OS: one screen, one choice.
  const pick = d => { S.dest = d.id; startScan({ path: S.selfPath }, 'hermes'); };
  return [h('div', { class: 'imp-hero' }, mark(G.hermes)), h('h1', { class: 'imp-h1', text: 'Move into which agent?' }),
    h('p', { class: 'imp-sub', text: `${S.sources?.here || 'This agent'}: its memories, facts, skills, personality and chats are copied. Sign-ins and keys stay here.` }),
    h('div', { class: 'imp-list' }, intoList().map(d => h('button', { class: 'imp-src', type: 'button', 'data-dest': d.id, onclick: () => pick(d) }, mark(G.hermes),
      h('span', { class: 'imp-src-t' }, h('b', { text: d.label }), h('small', { text: d.where || '' })), h('span', { class: 'imp-chev', 'aria-hidden': 'true' }, svg('M9 5l7 7-7 7')))))];
}
function busyView(title, line) {
  return h('div', { class: 'imp-center-col' }, h('span', { class: 'imp-spin big', 'aria-hidden': 'true' }), h('h1', { class: 'imp-h1', text: title }), h('p', { class: 'imp-sub', text: line }));
}
function errorView() {
  return h('div', { class: 'imp-center-col' }, h('div', { class: 'imp-badge warn', 'aria-hidden': 'true', text: '!' }), h('h1', { class: 'imp-h1', text: 'That didn’t work' }), h('p', { class: 'imp-sub', text: S.error }),
    h('button', { class: 'wz-button imp-primary', type: 'button', onclick: () => back(), text: 'Try again' }));
}
function option(name, title, line, extra) {
  const c = S.choice;
  return h('li', { class: 'imp-option' }, h('button', { class: 'wz-row', type: 'button', 'aria-pressed': String(!!c[name]), 'data-choice': name, onclick: () => { c[name] = !c[name]; render(); } },
    check(), h('span', { class: 'wz-main' }, h('b', { text: title }), h('small', { text: line }))), extra || null);
}
function previewView() {
  const sc = S.scan, c = S.choice, n = sc.counts;
  const found = [n.chats && plural(n.chats, 'chat'), n.memories && plural(n.memories, 'memory', 'memories'), n.projects && plural(n.projects, 'project'),
    n.skills && plural(n.skills, 'skill'), n.custom_instructions && (sc.kind === 'chatgpt' ? 'custom instructions' : plural(n.custom_instructions, 'instruction file')),
    n.facts && plural(n.facts, 'fact'), sc.personality && sc.personality.found && !sc.history && 'personality'].filter(Boolean);
  const out = [h('h1', { class: 'imp-h1', text: 'Here’s what we found' }),
    h('p', { class: 'imp-sub', 'data-found': '', text: found.join(' · ') || 'Nothing to bring in.' }), banner()];
  if (intoList().length) out.push(h('button', { class: 'imp-src imp-into', type: 'button', 'data-into': S.dest || 'here', onclick: pickDest }, mark(G.hermes),
    h('span', { class: 'imp-src-t' }, h('small', { text: 'Bring into' }), h('b', { text: sc.into || destLabel(S.dest) })), h('span', { class: 'imp-chev', 'aria-hidden': 'true' }, svg('M9 5l7 7-7 7'))));
  const blocked = sc.blocked || {};
  const block = Object.values(blocked)[0];
  if (block) out.push(h('div', { class: 'wz-card imp-banner imp-blocked' }, h('span', { class: 'wz-pill warn', text: 'Files is locked' }), h('p', { text: block })));
  const opts = [];
  const hist = sc.history;
  if (hist) out.push(h('div', { class: 'wz-card imp-banner imp-history' }, h('span', { class: 'wz-pill', text: 'History' }),
    h('p', { text: 'Your earlier agent’s past comes in read-only, with its dates. Your Wizard’s own memory is newer and wins. Sign-ins, settings, personality and other profiles stay behind.' })));
  if (n.chats || n.projects) opts.push(option('chats', hist ? 'Chats and memories' : `Chats${n.projects ? ' and projects' : ''}`,
    hist ? `Saved as History your Wizard can search${hist.memories_as_of ? `, memories as of ${hist.memories_as_of}` : ''}.` : 'Saved as files your Wizard can search.'));
  if (sc.new_skill_count) opts.push(option('skills', 'Skills', `${c.allSkills ? 'All' : fmt(c.skillNames.size) + ' of'} ${plural(sc.new_skill_count, 'new skill')}${c.allSkills ? '' : ' chosen'}${hist ? ', as documents to read, not active skills' : ''}.${sc.skills_already_here ? ` ${fmt(sc.skills_already_here)} it already has are skipped.` : ''}`,
    h('button', { class: 'wz-button secondary imp-small imp-pick', type: 'button', onclick: pickSkills, text: 'Choose' })));
  const short = shortPreview();
  if (c.facts.length) opts.push(short ? option('about', 'What I know about you', `${fmt(c.facts.filter(f => f.on).length)} of ${plural(c.facts.length, 'fact')} chosen.`,
    h('button', { class: 'wz-button secondary imp-small imp-pick', type: 'button', 'data-pick': 'about', onclick: pickFacts, text: 'Choose' }))
    : option('about', 'What I know about you', `${fmt(c.facts.filter(f => f.on).length)} of ${plural(c.facts.length, 'fact')} chosen. Review them below.`));
  if (n.facts) opts.push(option('store', 'Fact store', `${plural(n.facts, 'fact')} from its long-term memory`
    + (hist ? ', dated and ranked below what your Wizard learns itself.' : sc.fact_store && sc.fact_store.here ? `, added to the ${fmt(sc.fact_store.here)} already here.` : '.')));
  if (sc.personality && sc.personality.found && !hist) opts.push(option('personality', 'Personality', sc.personality.here === 'custom'
    ? 'Replaces the current one. Undo brings it back.' : `Your ${sc.source} agent’s way of talking.`));
  out.push(opts.length ? h('ul', { class: 'wz-list imp-options' }, opts) : h('p', { class: 'imp-muted', text: 'This export has nothing the Importer can bring in yet.' }));
  const jobs = hist ? hist.cron_jobs || [] : [];
  if (jobs.length) out.push(h('div', { class: 'imp-card imp-jobs' }, h('h2', { text: 'Scheduled jobs' }),
    h('p', { class: 'imp-muted', text: 'Only the ones you tick come in, paused. Turn them on in Schedules when you’re ready.' }),
    h('ul', { class: 'wz-list' }, jobs.map(j => h('li', {}, h('button', { class: 'wz-row', type: 'button', 'data-job': j.id, disabled: !j.can_import || undefined,
      'aria-pressed': String(c.schedules.has(j.id)), onclick: () => { if (c.schedules.has(j.id)) c.schedules.delete(j.id); else c.schedules.add(j.id); render(); } },
      check(), h('span', { class: 'wz-main' }, h('b', { text: j.name }), h('small', { text: j.can_import ? [j.when, j.prompt].filter(Boolean).join(' · ') : `Stays behind: ${j.why_not}` }))))))));
  // Switch off (standalone): today's preview, every fact as an editable card below the options.
  if (c.about && !short) out.push(factCards(c));
  const ro = S.status && S.status.read_only;
  const go = h('button', { class: 'wz-button imp-primary', type: 'button', id: 'import', disabled: ro || !opts.length || undefined, onclick: runImport, text: ro ? 'Preview only: nothing is saved' : 'Bring it in' });
  out.push(short ? h('div', { class: 'imp-foot' }, go) : go);
  return out;
}
/* short-preview off: what it knows about you, as editable cards on the preview (unchanged from 0.1.13). */
function factCards(c) {
  const cards = c.facts.map((f, i) => {
    const box = h('textarea', { class: 'imp-fact-t', rows: '1', 'aria-label': `Fact ${i + 1}`, spellcheck: 'true' });
    box.value = f.text;
    box.addEventListener('input', () => { f.text = box.value; fit(box); });
    requestAnimationFrame(() => fit(box));
    return h('li', { class: 'imp-fact' + (f.on ? '' : ' off') },
      h('button', { class: 'imp-fact-c', type: 'button', 'aria-pressed': String(f.on), 'aria-label': f.on ? 'Keep (tap to leave out)' : 'Left out (tap to keep)', onclick: () => { f.on = !f.on; render(); } }, check()),
      box,
      h('button', { class: 'imp-fact-x', type: 'button', 'aria-label': 'Delete this fact', onclick: () => { c.facts.splice(i, 1); render(); } }, svg('M6 6l12 12M18 6L6 18')));
  });
  return h('div', { class: 'imp-card' }, h('h2', { text: 'What I know about you' }),
    h('p', { class: 'imp-muted', text: 'Untick or edit anything. Only ticked facts are saved.' }),
    h('ul', { class: 'imp-facts-list' }, cards),
    h('button', { class: 'imp-link', type: 'button', onclick: () => { c.facts.push({ text: '', on: true }); render(); requestAnimationFrame(() => { const t = screen.querySelectorAll('.imp-fact-t'); t[t.length - 1]?.focus(); }); }, text: '+ Add a fact' }));
}
/* The foot of a Choose sheet: Bring it in is always in sight, whatever the list's length. */
function sheetFoot() {
  const ro = S.status && S.status.read_only;
  return h('div', { class: 'imp-sheet-foot' }, h('button', { class: 'wz-button secondary', type: 'button', onclick: closeSheet, text: 'Done' }),
    h('button', { class: 'wz-button', type: 'button', 'data-sheet-import': '1', disabled: ro || undefined, onclick: () => { closeSheet(); runImport(); }, text: 'Bring it in' }));
}
/* Choose rows: the same checklist for skills and for what it knows about you. */
function pickRow(on, title, line, toggle) {
  return h('li', {}, h('button', { class: 'wz-row', type: 'button', 'aria-pressed': String(on), onclick: e => { const now = toggle(); e.currentTarget.setAttribute('aria-pressed', String(now)); } },
    check(), h('span', { class: 'wz-main' }, h('b', { text: title }), line ? h('small', { text: line }) : null)));
}
function pickFacts() {
  const c = S.choice;
  openSheet(() => [h('h2', { id: 'sheet-h', text: 'What I know about you' }),
    h('p', { class: 'imp-muted', text: 'Only ticked facts are saved.' }),
    h('ul', { class: 'wz-list imp-pick-list' }, c.facts.map(f => pickRow(f.on, f.text, '', () => { f.on = !f.on; c.about = c.facts.some(x => x.on); return f.on; }))),
    sheetFoot()]);
}
function pickSkills() {
  const sc = S.scan, c = S.choice;
  const short = shortPreview();
  openSheet(() => [h('h2', { id: 'sheet-h', text: 'Skills to bring in' }),
    h('ul', { class: short ? 'wz-list imp-pick-list' : 'wz-list' }, sc.new_skills.map(s => pickRow(c.skillNames.has(s.name), s.name,
      (s.description || 'No description') + (s.left_behind && s.left_behind.length ? ` (leaves behind ${plural(s.left_behind.length, 'file')} that look like keys)` : ''), () => {
        c.allSkills = false;
        if (c.skillNames.has(s.name)) c.skillNames.delete(s.name); else c.skillNames.add(s.name);
        c.skills = c.skillNames.size > 0; return c.skillNames.has(s.name);
      }))),
    sc.more_new_skills ? h('p', { class: 'imp-muted', text: `${fmt(sc.more_new_skills)} more are not listed: they come in only while you leave every skill chosen.` }) : null,
    short ? sheetFoot() : h('div', { class: 'wz-actions' }, h('button', { class: 'wz-button', type: 'button', onclick: closeSheet, text: 'Done' }))]);
}
/* The "What I know about you" line: saved = always-on memory + the long-term fact store (when memory has no room). */
function aboutLine(a) {
  const saved = (a.memory_added || 0) + (a.in_fact_store || 0) + (a.already_known || 0);
  const left = (a.not_added || []).length;
  const parts = [];
  if (saved || !left) parts.push(`${plural(saved, 'thing')} about you, saved to memory`);
  if (left) parts.push(saved ? `${fmt(left)} more in Files › Imported › About me` : `${plural(left, 'thing')} about you, in Files › Imported › About me`);
  if (a.waiting_for_approval) parts.push(`${fmt(a.waiting_for_approval)} waiting for your approval`);
  return parts.join(', ');
}
/* The fact store line says whether the agent will use them: imported facts in a store it never recalls from are no use. */
function factsLine(f) {
  const line = `${plural(f.facts_added, 'fact')} in its fact store`;
  const m = f.fact_memory || (f.provider_on === false ? { on: false } : { on: true });
  if (m.on) return m.turned_on ? `${line}. Fact memory is now on, so it can recall them` : line;
  return `${line}, not used yet: ${String(m.why || 'Fact memory is off for this agent.').replace(/\.$/, '')}`;
}
function doneView() {
  const r = S.result, d = r.done || {}, sc = S.scan || {};
  const lines = [];
  if (d.facts) lines.push(factsLine(d.facts));
  if (d.chats) lines.push(`${plural(d.chats.chats_written, 'chat')} it can look up, in Files › ${String(d.chats.folder).replace('/', ' › ')}`);
  if (d.about) lines.push(aboutLine(d.about));
  if (d.skills && d.skills.documents !== undefined) lines.push(`${plural(d.skills.documents, 'old skill')} it can read (not active skills), in Files › ${String(d.skills.folder).split('/').join(' › ')}`);
  else if (d.skills) lines.push(`${plural(d.skills.installed.length, 'new skill')}${d.skills.installed.length ? ': ' + d.skills.installed.slice(0, 6).map(s => s.name).join(', ') + (d.skills.installed.length > 6 ? '…' : '') : ''}`);
  if (d.personality) lines.push('its personality, from your next chat');
  if (d.schedules) lines.push(`${plural(d.schedules.created, 'scheduled job')} in Schedules, paused`);
  const errors = Object.entries(r.errors || {});
  const who = S.dest ? (sc.into || destLabel(S.dest)) : 'Your Wizard';
  const head = errors.length
    ? [h('div', { class: 'imp-badge warn', 'aria-hidden': 'true', text: '!' }), h('h1', { class: 'imp-h1', text: 'Some of it didn’t come in' }),
      h('p', { class: 'imp-sub', text: lines.length ? 'The rest is in. Fix the part below, then try again: what already came in is skipped.' : 'Fix the part below, then try again.' })]
    : [h('div', { class: 'imp-badge ok', 'aria-hidden': 'true' }, svg('M5 12.5l4.5 4.5L19 7.5')), h('h1', { class: 'imp-h1', text: 'All set' }),
      h('p', { class: 'imp-sub', text: `${who} now knows your ${sc.source || 'history'}.` })];
  return [h('div', { class: 'imp-center-col' }, ...head),
    lines.length ? h('ul', { class: 'imp-expect imp-knows' }, lines.map(x => h('li', { text: x }))) : null,
    errors.length ? h('div', { class: 'wz-card imp-failed' }, h('ul', { class: 'imp-expect' }, errors.map(([k, v]) => h('li', {}, h('b', { text: `${PART_NAME[k] || k}: ` }), plainError(v))))) : null,
    errors.length ? h('button', { class: 'wz-button imp-primary', type: 'button', 'data-retry': '1', onclick: retryFailed, text: 'Try again' })
      : h('button', { class: 'wz-button imp-primary', type: 'button', onclick: finish, text: 'Done' }),
    errors.length ? h('button', { class: 'imp-link', type: 'button', onclick: finish, text: 'Done for now' }) : null,
    h('button', { class: 'imp-link', type: 'button', onclick: () => confirmUndo({ import_id: r.import_id, label: sc.source, dest: S.dest || undefined }), text: 'Undo' })];
}

/* ---------------- boot ---------------- */
// Inside an onboarding step (the Welcome's or Mac setup's "Bring what your old AI knows") the card already carries the
// title, and it tells that step which screen shows, so its own Continue waits while a scan or an import runs and turns
// primary once something came in. Only the screen's name goes out, never what is in it.
if (EMBEDDED) document.documentElement.dataset.embedded = '1';
function tellHost() {
  if (!EMBEDDED || window.parent === window) return;
  try { window.parent.postMessage({ source: 'wizard-importer', view: S.view, imported: S.imports.filter(cameIn).length }, location.origin); } catch (e) { /* no host */ }
}
for (const ev of ['dragover', 'drop']) document.addEventListener(ev, e => { e.preventDefault(); if (ev === 'drop' && e.dataTransfer && e.dataTransfer.files.length) { if (S.view !== 'guide') { S.source = S.source || 'other'; go('guide'); } addFiles(e.dataTransfer.files); } });
$('file').addEventListener('change', e => { addFiles(e.target.files); e.target.value = ''; });
if (WA) {
  WA.ready({ name: 'importer', version: '0.1.16' });
  WA.back.register({ canGoBack: () => S.view !== 'home', back });
} else if (!EMBEDDED) say('Wizard system functions are unavailable. Open the Importer through Wizard.', true);
// Mac setup shows this screen before Wizard's own window exists (no shell, so no WizardApp): it works on its own there.
document.addEventListener('visibilitychange', () => { if (!document.hidden && S.view === 'guide') poll(); });
S.waiting = loadWaiting();
if (S.waiting && Date.now() - S.waiting.since > 8 * 24 * 3600 * 1000) { S.waiting = null; saveWaiting(); }
render();
loadMac();
refresh().then(() => {
  if (passOn()) {
    if (S.waiting) { S.waiting = null; saveWaiting(); }
    if (new URLSearchParams(location.search).get('exports') === '1' && S.view === 'home') { go('exports'); loadPass(); }
    return;
  }
  // Came back while waiting for an export: straight to that guide, still watching.
  if (S.waiting && G[S.waiting.source] && S.view === 'home') { S.source = S.waiting.source; go('guide'); poll(); mailProbe().then(() => mailLook(true)); }
});
window.__importer = { S, render, go, startScan, refresh, plainError, localTitle, openGuide, loadMac, macBring, walkSteps, passStart };

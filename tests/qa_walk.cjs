'use strict';
// Browser QA of the Importer walk (Miguel's fresh-Mac test, 16 Dec 2026), on the real web/ files with a fake engine.
// Every combination of Hermes, Claude Code, ChatGPT and Claude, with and without the Mac bridge, at phone width and at
// the width of the Wizard docked pane on a desktop. Asserts: the walk follows Home's order; every screen of the walk
// says "<source> · Step i of n"; ChatGPT's step shows the Export data row picture; the last screen after asking is a
// calm step (no error colour anywhere); Later works. After the last picked source, a walk that brought something in ends
// on one done screen ("All set: Hermes Agent and Claude Code are in", what came in, exports still on their way, Bring in
// another source), never back on Home with the finished sources still ticked (Miguel, 16 Dec 2026).
// Usage: QA_PLAYWRIGHT=<playwright-core dir> QA_CHROMIUM=/usr/bin/chromium [QA_OUT=dir] [QA_SHOTS=1] node tests/qa_walk.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { chromium } = require(process.env.QA_PLAYWRIGHT || 'playwright-core');
const web = path.resolve(__dirname, '..', 'web'), origin = 'https://importer.test';
const out = process.env.QA_OUT || path.resolve(__dirname, '..', 'qa-evidence');
fs.mkdirSync(out, { recursive: true });
const NAME = { hermes: 'Hermes Agent', 'claude-code': 'Claude Code', chatgpt: 'ChatGPT', claude: 'Claude' };
const ORDER = ['hermes', 'claude-code', 'chatgpt', 'claude'];
const WIDTHS = { phone: { width: 390, height: 844 }, pane: { width: 560, height: 860 } };
const shots = process.env.QA_SHOTS === '1';

function fakeBox(mac) {
  const box = { exports: {}, packs: 0, cleans: 0, files: [], imports: [], pending: null, log: [] };
  box.handle = (p, method, body) => {
    if (p === '/api/sources') return { local: [], files: box.files, into: [], here: 'Merlin', read_only: false };
    if (p === '/api/imports') return { imports: box.imports };
    if (p === '/api/mac') return mac ? { available: true, shared: true, found: [
      { id: 'claude-code', label: 'Claude Code', chats: 12, projects: 3, memories: 1, worth: true, folder: '~/.claude' },
      { id: 'hermes', label: 'Hermes', chats: 40, skills: 5, memories: 2, worth: true, folder: '~/.hermes' }], pack: { state: 'idle' } } : { available: false };
    if (p === '/api/mac/pack') { box.packs++; box.pending = body.ids; box.log.push('pack:' + body.ids.join('+')); return { state: 'packing' }; }
    if (p === '/api/mac/status') {
      const paths = (box.pending || []).map(id => `Inbox/${id === 'hermes' ? 'Hermes' : 'Claude Code'} on this Mac.zip`);
      for (const [i, pth] of paths.entries()) { box.files = box.files.filter(f => f.path !== pth); box.files.push({ path: pth, name: pth.slice(6), kind: box.pending[i], size: 1e6, modified: box.packs }); }
      return { state: 'done', done: paths.map(x => x.slice(6)), paths };
    }
    // Like the Mac's bring-clean (BringFromMac.swift): the copies it made leave Inbox.
    if (p === '/api/mac/clean') { box.cleans++; box.log.push('clean'); box.files = box.files.filter(f => !/ on this Mac\.zip$/.test(f.path)); return { ok: true }; }
    if (p === '/api/exports') {
      if (method === 'POST') { box.exports[body.source] = { state: body.state, at: 1797400000 }; box.log.push('export:' + body.source + ':' + body.state); }
      return { sources: Object.entries(box.exports).map(([id, v]) => ({ id, name: NAME[id], label: v.state, ...v })) };
    }
    if (p === '/api/scan') {
      const kind = (box.files.find(f => f.path === body.path) || {}).kind || 'hermes';
      box.log.push('scan:' + kind);
      return { import_id: 'imp-' + kind, kind, source: NAME[kind], counts: { chats: 3, memories: 1 }, draft_facts: ['Likes tea'], new_skills: [], new_skill_count: 0, personality: { found: false } };
    }
    if (p === '/api/progress') return { state: 'done' };
    if (p === '/api/import') {
      box.log.push('import:' + body.import_id);
      const kind = body.import_id.slice(4), file = box.files.find(f => f.kind === kind);
      box.imports.push({ import_id: body.import_id, kind, label: NAME[kind], source: '/media/' + (file ? file.path : kind), state: 'imported', imported_at: Date.now() / 1000, archived_chats: 3 });
      return { import_id: body.import_id, done: { chats: { chats_written: 3, folder: 'Imported/' + kind }, skills: { installed: kind === 'hermes' ? [{ name: 'a' }, { name: 'b' }] : [] } } };
    }
    if (p === '/api/switches') return { switches: [] };
    return null;
  };
  return box;
}

// host: the Importer as the shell's chat onboarding holds it (a pane frame whose parent answers the onboarding's
// { source: 'wizard-onboarding', step: 'importer', live: true }), Miguel, 17 Dec 2026.
const HOST = '<!doctype html><body style="margin:0;background:#151225"><iframe id="imp" src="/" style="border:0;width:100vw;height:100vh"></iframe><script>window.__told=[];addEventListener("message",e=>{const d=e.data;if(!d||d.source!=="wizard-importer"||!d.event)return;__told.push(d.event);e.source.postMessage({source:"wizard-onboarding",step:"importer",live:true},"*")})</script>';
async function page(browser, size, mac, host) {
  const box = fakeBox(mac);
  const ctx = await browser.newContext({ viewport: size, deviceScaleFactor: 2, colorScheme: 'dark' });
  await ctx.addInitScript(() => {
    const noop = () => ({ release() {} });
    window.WizardApp = { version: 1, ready() {}, back: { register() {}, push: noop }, update: { hold: noop }, nav: { back: () => false } };
    window.open = () => null;
  });
  await ctx.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.fulfill({ status: 204, body: '' });
    const p = u.pathname;
    if (p === '/__host') return r.fulfill({ body: HOST, contentType: 'text/html' });
    if (p.startsWith('/api/')) {
      let body = null; try { body = r.request().postDataJSON(); } catch (_) { /* GET */ }
      const j = box.handle(p, r.request().method(), body);
      return j ? r.fulfill({ json: j }) : r.fulfill({ status: 404, json: { error: 'Not found.' } });
    }
    // Brand marks come from the shell on a real box; QA_BRAND=<wizard-ux>/web serves them here.
    if (p.startsWith('/wizard-os-home/')) { const b = process.env.QA_BRAND && path.join(process.env.QA_BRAND, p.slice(16)); return b && fs.existsSync(b) ? r.fulfill({ body: fs.readFileSync(b), contentType: 'image/svg+xml' }) : r.fulfill({ status: 404, body: '' }); }
    const f = path.join(web, p === '/' ? 'index.html' : p.slice(1));
    if (!f.startsWith(web) || !fs.existsSync(f)) return r.fulfill({ status: 404, body: '' });
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(f)] || 'application/octet-stream';
    return r.fulfill({ body: fs.readFileSync(f), contentType: type });
  });
  const pg = await ctx.newPage();
  const errors = [];
  pg.on('pageerror', e => errors.push(String(e)));
  if (!host) { await pg.goto(origin + '/'); return { pg, ctx, box, errors, top: pg }; }
  await pg.goto(origin + '/__host');
  await pg.waitForFunction(() => document.getElementById('imp').contentDocument?.querySelector('#pass-next'));
  return { pg: pg.frames().find(f => f !== pg.mainFrame()), ctx, box, errors, top: pg };
}

const where = pg => pg.$eval('#screen', s => (s.querySelector('[data-walk-where]') || {}).dataset?.walkWhere || '').catch(() => '');
const view = pg => pg.$eval('#screen', s => s.dataset.view);
async function waitView(pg, want, ms = 8000) {
  const t = Date.now();
  for (;;) { const v = await view(pg); if ((Array.isArray(want) ? want : [want]).includes(v)) return v; if (Date.now() - t > ms) throw new Error(`view ${v}, wanted ${want}`); await pg.waitForTimeout(80); }
}
// No visible text anywhere in the colour the kit uses for errors.
async function noRed(pg) {
  return pg.evaluate(() => {
    const probe = document.createElement('i'); probe.style.color = 'var(--danger)'; document.body.append(probe);
    const danger = getComputedStyle(probe).color; probe.remove();
    const bad = [];
    for (const n of document.querySelectorAll('body *')) {
      if (!n.offsetParent && getComputedStyle(n).position !== 'fixed') continue;
      const own = [...n.childNodes].some(c => c.nodeType === 3 && c.textContent.trim());
      if (own && getComputedStyle(n).color === danger) bad.push(n.textContent.trim().slice(0, 80));
    }
    return bad;
  });
}

async function runCombo(browser, sizeName, mac, picked, opts = {}) {
  const { pg, ctx, box, errors, top } = await page(browser, WIDTHS[sizeName], mac, opts.host);
  const tag = `${sizeName}-${mac ? 'mac' : 'nomac'}-${picked.join('+') || 'none'}${opts.later ? '-later' : ''}${opts.host ? '-onboarding' : ''}`;
  const told = () => top.evaluate(() => window.__told || []);
  const seen = [];
  try {
    await pg.waitForSelector('#pass-next');
    if (mac) await pg.waitForSelector('[data-pass="mac:hermes"]');
    // Home order: Hermes, Claude Code, ChatGPT, Claude
    const rows = await pg.$$eval('[data-pass]', ns => ns.map(n => n.dataset.pass));
    assert.deepEqual(rows.map(r => r.split(':').pop()), ORDER, `${tag}: home order ${rows}`);
    // Tick exactly what was picked.
    for (const r of rows) {
      const want = picked.includes(r.split(':').pop());
      const on = await pg.$eval(`[data-pass-tick="${r}"]`, b => b.getAttribute('aria-pressed') === 'true');
      if (on !== want) await pg.click(`[data-pass-tick="${r}"]`);
    }
    if (shots && opts.shot) await top.screenshot({ path: path.join(out, `${tag}-0-home.png`), fullPage: true });
    if (!picked.length) { assert.equal(await pg.$eval('#pass-next', b => b.disabled), true); return { tag, seen }; }
    await pg.click('#pass-next');
    const n = picked.length;
    for (let i = 0; i < n; i++) {
      const id = picked[i], label = `${NAME[id]} · Step ${i + 1} of ${n}`;
      const v = await waitView(pg, ['guide', 'preview', 'macpack', 'scanning']);
      if (['chatgpt', 'claude'].includes(id)) {
        assert.equal(v, 'guide', `${tag}: step ${i + 1} view`);
        // guide follows guide (ChatGPT then Claude): the view name stays, so wait for this step's header
        await pg.waitForFunction(t => document.querySelector('[data-walk-where]')?.dataset.walkWhere === t, label, { timeout: 5000 }).catch(() => {});
        assert.equal(await where(pg), label, `${tag}: header on ${id} guide`);
        if (id === 'chatgpt') {
          const img = await pg.$('img[data-shot="chatgpt-export"]');
          assert.ok(img, `${tag}: ChatGPT step shows the Export data row`);
          await pg.waitForFunction(() => { const i = document.querySelector('img[data-shot]'); return i && i.complete && i.naturalWidth > 0; });
          const box2 = await img.boundingBox();
          assert.ok(box2.width > 200 && box2.width <= WIDTHS[sizeName].width, `${tag}: picture width ${box2.width}`);
        }
        seen.push(await where(pg));
        if (shots && opts.shot) await top.screenshot({ path: path.join(out, `${tag}-${i + 1}-${id}.png`), fullPage: true });
        await pg.click(opts.later ? '[data-pass-later]' : '[data-pass-requested]');
      } else if (mac) {
        await waitView(pg, 'preview');
        assert.equal(await where(pg), label, `${tag}: header on ${id} preview`);
        assert.match(await pg.$eval('.imp-h1', h => h.textContent), new RegExp(NAME[id]));
        seen.push(await where(pg));
        if (shots && opts.shot) await top.screenshot({ path: path.join(out, `${tag}-${i + 1}-${id}-preview.png`), fullPage: true });
        await pg.click('#import');
        await waitView(pg, 'done');
        assert.equal(await where(pg), label, `${tag}: header on ${id} done`);
        const next = await pg.$eval('[data-done-next]', b => b.textContent);
        const expect = i + 1 < n ? `Next: ${NAME[picked[i + 1]]}` : 'Done';
        assert.equal(next, expect, `${tag}: done button`);
        if (shots && opts.shot) await top.screenshot({ path: path.join(out, `${tag}-${i + 1}-${id}-done.png`), fullPage: true });
        await pg.click('[data-done-next]');
      } else {
        // No Mac bridge: Hermes / Claude Code are their how-to guide, with Next.
        assert.equal(v, 'guide');
        assert.equal(await where(pg), label, `${tag}: header on ${id} guide`);
        seen.push(await where(pg));
        if (shots && opts.shot) await top.screenshot({ path: path.join(out, `${tag}-${i + 1}-${id}.png`), fullPage: true });
        await pg.click('[data-walk-next]');
      }
    }
    const asked = picked.filter(id => ['chatgpt', 'claude'].includes(id));
    const came = mac ? picked.filter(id => !['chatgpt', 'claude'].includes(id)) : [];
    if (came.length) {
      // Something came in: one done screen, never Home with the sources still ticked.
      await waitView(pg, 'finished');
      assert.equal(await where(pg), '', `${tag}: done screen has no step header`);
      const names = came.map(id => NAME[id]);
      const title = `All set: ${names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] : names[0]} ${names.length > 1 ? 'are' : 'is'} in`;
      assert.equal(await pg.$eval('.imp-h1', h => h.textContent), title, `${tag}: done title`);
      const rows = await pg.$$eval('[data-finished] li[data-came-in]', ls => ls.map(l => [l.dataset.cameIn, l.querySelector('small').textContent]));
      assert.deepEqual(rows.map(r => r[0]), came, `${tag}: one row per source that came in`);
      for (const [k, line] of rows) assert.match(line, k === 'hermes' ? /^3 chats · 2 skills$/ : /^3 chats$/, `${tag}: what came in from ${k}`);
      assert.deepEqual(await pg.$$eval('[data-finished] [data-export]', ns => ns.map(n => n.dataset.export)), asked, `${tag}: exports still pending`);
      if (asked.length) assert.match(await pg.$eval('.imp-still', n => n.textContent), opts.later ? /can come later/ : /on (its|their) way/);
      assert.equal(await pg.$$eval('.imp-dots', n => n.length), 0, `${tag}: no step 1 of 4 on the done screen`);
      assert.ok(await pg.$('[data-bring-another]'), `${tag}: a way to bring in another source`);
      // Miguel, 17 Dec 2026: no "Already brought in (n)" link here, the list above already says it
      assert.equal(await pg.$('.imp-past'), null, `${tag}: no Already brought in link on the done screen`);
      assert.deepEqual(await noRed(pg), [], `${tag}: red text on the done screen`);
      if (opts.host) {
        // inside the chat onboarding: the shell heard the walk end, and Continue setup leads (primary, above Bring in another)
        assert.deepEqual(await told(), ['walk-done'], `${tag}: the shell is told the walk ended, once`);
        await pg.waitForSelector('[data-continue-setup]', { timeout: 5000 });
        const order = await pg.$$eval('.imp-stage > button', bs => bs.map(b => b.dataset.continueSetup ? 'continue' : b.dataset.bringAnother ? 'another' : b.className));
        assert.deepEqual(order, ['continue', 'another'], `${tag}: Continue setup, then Bring in another source`);
        assert.match(await pg.$eval('[data-continue-setup]', b => b.className), /imp-primary/);
      } else assert.equal(await pg.$('[data-continue-setup]'), null, `${tag}: no Continue setup outside the onboarding`);
      if (shots && opts.shot) await top.screenshot({ path: path.join(out, `${tag}-z-finished.png`), fullPage: true });
      if (opts.host) {
        await pg.click('[data-continue-setup]');
        await top.waitForFunction(() => (window.__told || []).includes('continue'), null, { timeout: 5000 }).catch(() => {});
        assert.deepEqual(await told(), ['walk-done', 'continue'], `${tag}: Continue setup tells the shell`);
        return { tag, seen };
      }
      await pg.click('[data-bring-another]');
      await waitView(pg, 'home');
      await pg.waitForFunction(n => (document.querySelector('.imp-past') || {}).textContent === `Already brought in (${n})`, came.length, { timeout: 5000 }).catch(() => {});
      // Home again only by the owner's tap: nothing ticked, what came in says Brought in, the count is right.
      const ticked = await pg.$$eval('[data-pass-tick][aria-pressed="true"]', ns => ns.map(n => n.dataset.passTick));
      assert.deepEqual(ticked, [], `${tag}: finished sources stay unticked (${ticked})`);
      for (const id of came) { const t = await pg.$eval(`[data-pass="mac:${id}"] small`, n => n.textContent); assert.match(t, /^Brought in today/, `${tag}: ${id} row says Brought in (${t})`); }
      assert.equal(await pg.$eval('.imp-past', b => b.textContent), `Already brought in (${came.length})`);
      if (shots && opts.shot) await top.screenshot({ path: path.join(out, `${tag}-zz-home-after.png`), fullPage: true });
    } else if (asked.length) {
      await waitView(pg, 'asked');
      assert.equal(await where(pg), '', `${tag}: last screen has no step header`);
      const title = await pg.$eval('.imp-h1', h => h.textContent);
      assert.equal(title, opts.later ? 'Saved for later' : asked.length > 1 ? 'Your exports are on their way' : 'Your export is on its way');
      assert.equal(await pg.$$eval('[data-asked] li', l => l.length) >= 2, true);
      if (shots && opts.shot) await top.screenshot({ path: path.join(out, `${tag}-z-asked.png`), fullPage: true });
      if (opts.host) {
        await pg.waitForSelector('[data-continue-setup]', { timeout: 5000 });
        assert.deepEqual(await told(), [opts.later ? 'hello' : 'walk-done'], `${tag}: an export asked for ends the step; all put off only asks`);
        await pg.click('[data-continue-setup]');
        return { tag, seen };
      }
      await pg.click('[data-asked-done]');
    }
    await waitView(pg, 'home');
    const red = await noRed(pg);
    assert.deepEqual(red, [], `${tag}: red text ${red}`);
    assert.equal(await pg.$eval('#status', s => s.textContent.includes('Your exports wait')), false);
    const macIds = picked.filter(id => !['chatgpt', 'claude'].includes(id));
    if (mac) assert.equal(box.packs, macIds.length, `${tag}: one Mac copy per source`);
    // every clean finished before the next pack started
    const order = box.log.filter(x => x.startsWith('pack') || x === 'clean');
    for (let k = 1; k < order.length; k++) if (order[k].startsWith('pack')) assert.equal(order[k - 1], 'clean', `${tag}: pack before clean ${order}`);
    assert.deepEqual(errors, [], `${tag}: page errors`);
    return { tag, seen };
  } finally { await ctx.close(); }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.QA_CHROMIUM || '/usr/bin/chromium' });
  const results = [], fails = [];
  const subsets = [];
  for (let m = 0; m < 16; m++) subsets.push(ORDER.filter((_, i) => m & (1 << i)));
  const SHOT = new Set(['hermes+claude-code+chatgpt', 'chatgpt', 'hermes', 'claude-code', 'claude', 'chatgpt+claude', 'hermes+claude-code+chatgpt+claude']);
  try {
    for (const sizeName of Object.keys(WIDTHS)) for (const mac of [true, false]) for (const picked of subsets) {
      try { results.push(await runCombo(browser, sizeName, mac, picked, { shot: SHOT.has(picked.join('+')) && (mac || picked.join('+') === 'hermes+claude-code+chatgpt') })); }
      catch (e) { fails.push(`${sizeName} ${mac ? 'mac' : 'nomac'} ${picked.join('+')}: ${e.message.split('\n')[0]}`); }
    }
    for (const sizeName of Object.keys(WIDTHS)) {
      try { results.push(await runCombo(browser, sizeName, true, ['hermes', 'chatgpt', 'claude'], { later: true, shot: true })); }
      catch (e) { fails.push(`${sizeName} later: ${e.message.split('\n')[0]}`); }
    }
    // inside the shell's chat onboarding (Miguel's walk: Hermes, Claude Code, ChatGPT; and exports only, asked or put off)
    for (const [picked, o] of [[['hermes', 'claude-code', 'chatgpt'], {}], [['chatgpt'], {}], [['chatgpt', 'claude'], { later: true }]]) {
      try { results.push(await runCombo(browser, 'pane', true, picked, { ...o, host: true, shot: true })); }
      catch (e) { fails.push(`pane onboarding ${picked.join('+')}: ${e.message.split('\n')[0]}`); }
    }
  } finally { await browser.close(); }
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ results, fails }, null, 1));
  console.log(`${results.length} paths passed, ${fails.length} failed`);
  for (const f of fails) console.log('FAIL', f);
  const miguel = results.find(r => r.tag === 'pane-mac-hermes+claude-code+chatgpt');
  if (miguel) console.log('Miguel\'s path:', miguel.seen.join(' → '));
  process.exit(fails.length ? 1 : 0);
})();

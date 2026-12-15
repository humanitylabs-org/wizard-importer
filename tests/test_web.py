"""Screen logic from the owner's real runs, checked by running the real functions out of web/app.js in node.

1. A failed part never shows a raw "[Errno 13] Permission denied: <path>"; the done screen never says All set then.
2. Nothing waits on an export email (issue 31): no saved wait, no Mail watch, no spinner for ChatGPT or Claude.
3. A source already brought in says so and sits under the ones still to do.
4. Miguel's Claude Code import: "0 things about you (3 more are in About me: memory is full)". Facts the small
   always-on memory has no room for go to the fact store and count as saved; "memory is full" never shows.
5. "Reading your export…" gave no idea how long or whether it was stuck: real progress, time left, a heartbeat,
   a slow note with Cancel, and Back/Cancel stop the scan.
"""
import json
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
JS = (ROOT / 'web/app.js').read_text('utf-8')


def piece(start, end):
    i = JS.index(start)
    return JS[i:JS.index(end, i)]


FMT = ("const fmt = n => Number(n || 0).toLocaleString('en-US');\n"
       "const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : (many || one + 's')}`;\n")


def node(script):
    out = subprocess.run(['node', '-e', script], capture_output=True, text=True, timeout=30)
    if out.returncode:
        raise AssertionError(out.stderr)
    return json.loads(out.stdout)


@unittest.skipUnless(shutil.which('node'), 'node not installed')
class WebLogicTests(unittest.TestCase):
    def test_raw_errno_never_reaches_the_owner(self):
        code = piece('function plainError', 'const PART_NAME')
        got = node(code + """
console.log(JSON.stringify([
  plainError("[Errno 13] Permission denied: '/home/oscar/runtipi/media/Imported'"),
  plainError("[Errno 28] No space left on device: '/x'"),
  plainError('Scan the export first.')]));""")
        self.assertIn('Files › Imported', got[0])
        self.assertIn('Try again', got[0])
        for text in got[:2]:
            self.assertNotIn('Errno', text)
            self.assertNotIn('/home/', text)
        self.assertEqual(got[2], 'Scan the export first.')

    def test_done_with_errors_is_not_all_set_and_offers_try_again(self):
        done = piece('function doneView', '/* ---------------- boot')
        errors_branch = done[done.index('const head = errors.length'):done.index(': [h(')]
        self.assertIn('Some of it didn’t come in', errors_branch)
        self.assertNotIn('All set', errors_branch)
        self.assertIn('retryFailed', done)
        self.assertIn('plainError(v)', done)
        retry = piece('function retryFailed', 'function pickDest')
        self.assertIn("failed.includes('chats')", retry)

    def test_an_import_that_did_not_finish_is_marked_with_why_and_never_counts_as_brought_in(self):
        # Issue 15: a killed import sat in the list like the ones that worked. The engine now says state + error.
        code = FMT + piece('/* An import that already came', 'function readyRows') + piece('function plainError', 'const PART_NAME') \
            + piece('function pastLine', 'function pastSheet')
        why = 'It stopped part way: your agent restarted before it finished, often because it ran out of memory.'
        got = node("const S = {imports: [{source: '/m/Inbox/a.zip', imported_at: 5, archived_chats: 2, state: 'imported'},"
                   " {source: '/m/Inbox/b.zip', scanned_at: 9, chats: 8802, archived_chats: 3, state: 'failed', error: '%s'},"
                   " {source: '/m/Inbox/c.zip', scanned_at: 9, state: 'failed', error: 'x'},"
                   " {source: '/m/Inbox/d.zip', scanned_at: 9, state: 'scanned'},"
                   " {source: '/m/Inbox/e.zip', imported_at: 7}, {source: '/m/Inbox/f.zip', scanned_at: 7}]};\n" % why + code + """
const [a, b, c, d, e, f] = S.imports;
console.log(JSON.stringify([!!broughtIn('Inbox/a.zip'), !!broughtIn('Inbox/b.zip'), !!broughtIn('Inbox/d.zip'),
  importState(e), importState(f), didntFinish(b), pastLine(b), pastLine(c), leftSomething(b), leftSomething(c)]));""")
        self.assertEqual(got[:6], [True, False, False, 'imported', 'scanned', True])
        self.assertTrue(got[6].startswith('3 of 8,802 chats came in'), got[6])
        self.assertTrue(got[7].startswith('Nothing came in'), got[7])
        self.assertEqual(got[8:], [True, False])
        home = piece('function homeView', 'function passStart') + piece('function pastButton', 'function pastLine')
        self.assertIn('didn’t finish', home)
        self.assertIn('filter(didntFinish)', home)
        sheet = piece('function pastSheet', 'function dropZone')
        self.assertIn('Didn’t finish', sheet)
        self.assertIn('plainError(i.error)', sheet)
        self.assertIn("'Remove' : 'Undo'", sheet)

    def test_nothing_waits_on_an_export_email(self):
        # Issue 31: the one-pass flow is the only flow; the old wait (saved in the browser for 8 days), the Mail watch
        # and its spinner are gone, and the export-pass switch is no longer read.
        for gone in ('S.waiting', 'saveWaiting', 'loadWaiting', 'mailLook', 'mailProbe', 'mailCard', 'imp-waitline',
                     'imp-pending', 'data-cancel-wait', 'Waiting for', 'export_pass', 'passOn', 'macSection'):
            self.assertNotIn(gone, JS)
        back = piece('function back()', 'function finish()')
        self.assertIn("if (S.view === 'guide') clearTimeout(pollT);", back)
        boot = JS[JS.index('/* ---------------- boot'):]
        self.assertIn("localStorage.removeItem('importer.waiting.v1')", boot)
        guides = (ROOT / 'web/guides.js').read_text('utf-8')
        self.assertNotIn('Waiting for', guides)
        self.assertNotIn('mail:', guides)

    def test_sources_already_brought_in_say_so_and_go_last(self):
        code = piece('/* An import that already came', 'function readyRows')
        got = node("const S = {imports: [{source: '/home/u/.claude', imported_at: Date.now() / 1000, kind: 'claude-code'},"
                   " {source: '/srv/media/Inbox/c.zip', archived_at: 1, kind: 'chatgpt'},"
                   " {source: '/home/u/.hermes', imported_at: 5, dest: 'oscar-os', into: 'Oscar in Wizard OS'},"
                   " {source: '/home/u/.hermes', scanned_at: 9}]};\n" + code + """
console.log(JSON.stringify([!!broughtIn('/home/u/.claude'), !!broughtIn('Inbox/c.zip'), !!broughtIn('/home/u/.hermes/profiles/x'),
  doneSub(broughtIn('/home/u/.claude')), !!broughtIn('/home/u/.hermes', true), doneSub(broughtIn('/home/u/.hermes', true))]));""")
        self.assertEqual(got[:3], [True, True, False])
        self.assertEqual(got[3], 'Brought in today · tap to bring in again')
        self.assertTrue(got[4])
        self.assertIn('to Oscar in Wizard OS', got[5])
        rows = piece('function readyRows', 'function pastButton')
        self.assertIn("(a.hit ? 1 : 0) - (b.hit ? 1 : 0)", rows)

    def test_about_line_counts_the_fact_store_and_never_says_memory_is_full(self):
        code = FMT + piece('function aboutLine', 'function doneView')
        got = node(code + """
console.log(JSON.stringify([
  aboutLine({memory_added: 0, in_fact_store: 3, already_known: 0, not_added: []}),
  aboutLine({memory_added: 2, already_known: 1, not_added: []}),
  aboutLine({memory_added: 0, already_known: 0, not_added: [{fact: 'a'}, {fact: 'b'}, {fact: 'c'}]}),
  aboutLine({memory_added: 1, in_fact_store: 1, not_added: [{fact: 'a'}], waiting_for_approval: 2})]));""")
        self.assertEqual(got[0], '3 things about you, saved to memory')
        self.assertEqual(got[1], '3 things about you, saved to memory')
        self.assertEqual(got[2], '3 things about you, in Files › Imported › About me')
        self.assertEqual(got[3], '2 things about you, saved to memory, 1 more in Files › Imported › About me, 2 waiting for your approval')
        self.assertNotIn('memory is full', JS)
        self.assertIn('aboutLine(d.about)', piece('function doneView', '/* ---------------- boot'))

    def test_facts_line_says_whether_the_agent_will_use_them(self):
        """wizard-importer issue 14: 1,207 facts came in, fact memory stayed off, and nothing said so."""
        code = FMT + piece('function factsLine', 'function doneView')
        got = node(code + """
console.log(JSON.stringify([
  factsLine({facts_added: 1207, provider_on: true, fact_memory: {on: true, turned_on: true}}),
  factsLine({facts_added: 2, provider_on: true, fact_memory: {on: true, turned_on: false}}),
  factsLine({facts_added: 1207, provider_on: false, fact_memory: {on: false, turned_on: false,
             why: 'This agent uses the honcho memory, not its fact store.'}}),
  factsLine({facts_added: 1207, provider_on: false}),
  factsLine({facts_added: 3, provider_on: true})]));""")
        self.assertEqual(got[0], '1,207 facts in its fact store. Fact memory is now on, so it can recall them')
        self.assertEqual(got[1], '2 facts in its fact store')
        self.assertEqual(got[2], '1,207 facts in its fact store, not used yet: This agent uses the honcho memory, not its fact store')
        self.assertEqual(got[3], '1,207 facts in its fact store, not used yet: Fact memory is off for this agent')
        self.assertEqual(got[4], '3 facts in its fact store')
        self.assertIn('factsLine(d.facts)', piece('function doneView', '/* ---------------- boot'))

    def test_reading_screen_shows_progress_time_left_heartbeat_and_slow_note(self):
        code = FMT + piece('const STEP_TEXT', 'function paintScan')
        got = node(code + """
console.log(JSON.stringify([
  scanText({step: 'chats', done: 140, total: 296, seconds_left: 70}, 42, 1),
  scanText({step: 'chats', done: 1, total: 296, seconds_left: 400}, 5, 0),
  scanText({step: 'chats', done: 140, total: 296, seconds_left: 20}, 200, 61),
  scanText(null, 30, 30), scanText(null, 95, 95),
  scanText({step: 'skills', done: 0, total: 0, seconds_left: null}, 61, 2),
  scanText({step: 'chats', done: 4, total: 5, fraction: 0.1, seconds_left: 30}, 10, 0)]));""")
        self.assertEqual((got[0]['line'], got[0]['left'], got[0]['beat'], got[0]['slow']),
                         ('Reading chats · 140 of 296', 'about 1 minute left', 'Still working · 0:42', False))
        self.assertTrue(0 < got[0]['pct'] < 100)
        self.assertEqual(got[6]['pct'], 5 + 9)  # the bar follows the engine's work fraction (one huge chat left)
        self.assertEqual(got[1]['left'], 'about 7 minutes left')
        self.assertTrue(got[2]['slow'])                      # no movement for a minute
        self.assertEqual((got[3]['slow'], got[3]['pct']), (False, None))  # older agent: heartbeat only
        self.assertTrue(got[4]['slow'])
        self.assertEqual((got[5]['line'], got[5]['left'], got[5]['beat']), ('Reading skills', '', 'Still working · 1:01'))
        view = piece('function scanView', 'function render()')
        self.assertIn('This is taking longer than usual', view)
        self.assertIn('onclick: cancelScan', view)

    def test_back_and_cancel_stop_the_scan_and_a_late_answer_is_ignored(self):
        back = piece('function back()', 'function finish()')
        self.assertIn("if (S.view === 'scanning') { cancelScan(); return true; }", back)
        self.assertIn("'scanning'", piece('const canBack', ';'))
        cancel = piece('function cancelScan', 'const STEP_TEXT')
        self.assertIn("api('api/cancel', { scan_id: id })", cancel)
        self.assertIn('S.scanId = null', cancel)
        start = piece('async function startScan', 'async function runImport')
        self.assertIn('scan_id: id', start)
        self.assertEqual(start.count('if (S.scanId !== id) return'), 2)  # answer and failure of a cancelled scan

    def test_source_rows_show_a_rough_estimate(self):
        code = piece('const estText', 'const doneSub')
        got = node(code + "console.log(JSON.stringify([estText(undefined), estText(30), estText(76), estText(200)]));")
        self.assertEqual(got, ['', ' · under a minute', ' · about 1 min', ' · about 3 min'])
        rows = piece('function readyRows', 'function pastButton')
        self.assertEqual(rows.count('estText('), 3)

    def test_bring_your_wizard_for_another_hermes_agent_never_this_one(self):
        code = piece('function historyScan', '/* ---------------- render')
        got = node("const G = { hermes: { name: 'Hermes' }, claude: { name: 'Claude' } };\n" + code + """
const out = [];
for (const [source, selfPath] of [['hermes', null], ['claude', null], ['hermes', '/home/x/.hermes']]) {
  globalThis.S = { status: {}, selfPath };
  out.push([historyScan(source), tileName('hermes'), tileName('claude')]);
}
console.log(JSON.stringify(out));""".replace('globalThis.S', 'S').replace('const out', 'let S; const out'))
        self.assertEqual(got, [[True, 'Another Hermes agent', 'Claude'], [False, 'Another Hermes agent', 'Claude'],
                               [False, 'Another Hermes agent', 'Claude']])

    def test_history_preview_hides_personality_and_ticks_no_job(self):
        preview = piece('function previewView', 'function pickSkills')
        self.assertIn("sc.personality.found && !hist", preview)
        start = piece('async function startScan', '/* Progress while a scan reads')
        self.assertIn("schedules: new Set()", start)
        self.assertIn("personality: !scan.history", start)
        run = piece('async function runImport', 'async function sendImport')
        self.assertIn("schedules: sc.history && c.schedules.size ? [...c.schedules] : undefined", run)

class PreviewChooseTests(unittest.TestCase):
    """Issue 23 (switch short-preview; always when embedded): the preview is one short list. What it knows about you is
    chosen in a sheet like skills, and Bring it in is always in sight, on the preview and on both sheets. Switch off:
    today's preview, every fact as an editable card."""

    def test_facts_are_chosen_in_a_sheet_when_short_and_listed_when_off(self):
        preview = piece('function previewView', 'function factCards')
        self.assertIn('const short = shortPreview();', preview)
        self.assertIn("onclick: pickFacts, text: 'Choose'", preview)
        self.assertIn("onclick: pickSkills, text: 'Choose'", preview)
        self.assertIn("if (c.about && !short) out.push(factCards(c));", preview)
        self.assertIn("out.push(short ? h('div', { class: 'imp-foot' }, go) : go);", preview)
        self.assertIn('Review them below', preview)
        self.assertIn('imp-fact-t', piece('function factCards', 'function sheetFoot'))

    def test_short_preview_is_the_switch_or_embedded(self):
        self.assertIn("const shortPreview = () => EMBEDDED || !!(S.status && S.status.short_preview);", JS)
        self.assertIn("short_preview: sources.short_preview === true", JS)

    def test_both_sheets_use_the_same_rows_and_end_with_bring_it_in(self):
        for fn in ('function pickFacts', 'function pickSkills'):
            body = piece(fn, '\n}\n')
            self.assertIn('pickRow(', body)
            self.assertIn('sheetFoot()', body)
        self.assertIn("short ? sheetFoot() : h('div', { class: 'wz-actions' }", piece('function pickSkills', '\n}\n'))
        foot = piece('function sheetFoot', '\n}\n')
        self.assertIn("closeSheet(); runImport();", foot)
        self.assertIn("text: 'Bring it in'", foot)
        css = (ROOT / 'web/styles.css').read_text()
        self.assertIn('.imp-sheet-foot { position: sticky;', css)
        self.assertIn('.imp-foot { position: sticky;', css)
        self.assertIn('.imp-fact {', css)

    @unittest.skipUnless(shutil.which('node'), 'node not installed')
    def test_unticking_every_fact_leaves_about_out(self):
        row = piece('function pickFacts', '\n}\n')
        got = node("""const c = { facts: [{ text: 'a', on: true }, { text: 'b', on: true }], about: true };
const toggles = [];
const pickRow = (on, t, l, toggle) => toggles.push(toggle);
const h = () => ({}); const openSheet = b => b(); const sheetFoot = () => null; const S = { choice: c };
""" + row + """\n}\npickFacts(); toggles[0](); const one = c.about; toggles[1](); console.log(JSON.stringify([one, c.about, c.facts.map(f => f.on)]));""")
        self.assertEqual(got, [True, False, [False, False]])


class EmbeddedTests(unittest.TestCase):
    """Onboarding (the Welcome's and Mac setup's "Bring what your old AI knows") shows this screen inside its card."""

    def test_embedded_without_the_shell_says_nothing_is_wrong(self):
        boot = JS[JS.index('/* ---------------- boot'):]
        self.assertIn("else if (!EMBEDDED) say('Wizard system functions are unavailable", boot)

    @unittest.skipUnless(shutil.which('node'), 'node not installed')
    def test_tells_the_onboarding_step_only_the_screen_name(self):
        tell = piece('function tellHost', '\n}') + '\n}'
        got = node("""const posted = []; const S = { view: 'done', imports: [{ state: 'imported', secret: 'x' }, { state: 'failed' }] };
const cameIn = i => ['imported', 'partly'].includes(i.state); const location = { origin: 'http://box' };
for (const EMBEDDED of [true, false]) { const window = { parent: { postMessage: (m, o) => posted.push([m, o]) } };
""" + tell + """
tellHost(); }
console.log(JSON.stringify(posted));""")
        self.assertEqual(got, [[{'source': 'wizard-importer', 'view': 'done', 'imported': 1}, 'http://box']])

    def test_home_is_always_the_tick_list_with_next(self):
        # Issue 31: no switch decides Home (onboarding runs before anyone can turn one on).
        home = piece('function homeView', 'function passStart')
        self.assertIn("id: 'pass-next'", home)
        self.assertIn('data-pass-tick', home)
        self.assertEqual(JS.count('function homeView'), 1)

    def test_open_guide_is_exposed_next_to_start_scan(self):
        self.assertIn('startScan, refresh, plainError, localTitle, openGuide, loadMac, macBring };', JS)


class ExportPassTests(unittest.TestCase):
    """Issue 28 (standard since issue 31): ask for ChatGPT and Claude in one pass, bring the rest in, upload the zips later."""

    @unittest.skipUnless(shutil.which('node'), 'node not installed')
    def test_walk_asks_chatgpt_then_claude_then_brings_in_what_is_here(self):
        code = "const PASS_ACCOUNTS = ['chatgpt', 'claude'];\n" + piece('function walkSteps', 'function homeView')
        got = node(code + """
const cands = [{ id: 'mac:hermes', t: 'mac', src: 'hermes' }, { id: 'mac:claude-code', t: 'mac', src: 'claude-code' },
  { id: 'local:/h', t: 'local', src: 'hermes', path: '/h' }, { id: 'acct:claude', t: 'acct', src: 'claude' },
  { id: 'acct:chatgpt', t: 'acct', src: 'chatgpt' }, { id: 'guide:claude-code', t: 'guide', src: 'claude-code' }];
const all = new Set(cands.map(c => c.id));
console.log(JSON.stringify([walkSteps(cands, all), walkSteps(cands, new Set(['mac:hermes', 'mac:claude-code'])),
  walkSteps(cands, new Set(['acct:claude'])), walkSteps(cands, new Set())]));""")
        self.assertEqual(got[0], [{'t': 'acct', 'id': 'chatgpt'}, {'t': 'acct', 'id': 'claude'}, {'t': 'mac', 'ids': ['hermes', 'claude-code']},
                                  {'t': 'local', 'path': '/h', 'kind': 'hermes'}, {'t': 'guide', 'id': 'claude-code'}])
        # Unticking ChatGPT and Claude: only the imports, no account step (so nothing is asked for, no thread).
        self.assertEqual(got[1], [{'t': 'mac', 'ids': ['hermes', 'claude-code']}])
        self.assertEqual(got[2], [{'t': 'acct', 'id': 'claude'}])
        self.assertEqual(got[3], [])

    def test_no_screen_in_the_pass_waits_on_email(self):
        guide = piece('function passGuideView', 'async function passMark')
        for waiting in ('imp-waitline', 'imp-spin', 'mailCard', 'mailLook', 'g.next', 'poll(', 'saveWaiting', 'Waiting'):
            self.assertNotIn(waiting, guide)
        self.assertIn("walk ? 'Requested, next' : 'Requested'", guide)
        self.assertIn("text: 'Later'", guide)
        exports = piece('function exportsView', '\n}\n')
        self.assertNotRegex(exports, r'[Ww]aiting for|[Ww]atching|arrived|we.ll continue')
        # ChatGPT and Claude never watch Files for the export, and always get the Requested / Later guide.
        self.assertIn("if (S.view !== 'guide' || PASS_ACCOUNTS.includes(S.source)) return;", piece('async function poll', '\n}'))
        self.assertIn("if (PASS_ACCOUNTS.includes(S.source) && !S.links) return passGuideView();", piece('function guideView', 'function filesPath'))
        walk = piece('function walkNext', 'function passGuideView')
        self.assertNotIn('openGuide', walk)  # openGuide starts the old wait and the Mail watch

    @unittest.skipUnless(shutil.which('node'), 'node not installed')
    def test_an_export_brought_in_marks_only_a_row_the_pass_has(self):
        code = "const PASS_ACCOUNTS = ['chatgpt', 'claude'];\n" + piece('function markBroughtIn', '/* The Inbox thread opens here')
        got = node(code + """
const sent = []; const api = (p, b) => { sent.push(b); return Promise.resolve({ sources: [] }); };
let S = { scan: { kind: 'chatgpt' }, result: { done: { chats: {} } }, exportFor: '', pass: { rows: [{ id: 'chatgpt' }] } }; markBroughtIn();
S = { scan: { kind: 'claude' }, result: { done: { chats: {} } }, exportFor: '', pass: { rows: [{ id: 'chatgpt' }] } }; markBroughtIn();
S = { scan: { kind: 'chatgpt' }, result: { done: {} }, exportFor: '', pass: { rows: [{ id: 'chatgpt' }] } }; markBroughtIn();
S = { scan: { kind: 'claude-code' }, result: { done: { chats: {} } }, exportFor: '', pass: { rows: [{ id: 'chatgpt' }] } }; markBroughtIn();
console.log(JSON.stringify(sent));""")
        self.assertEqual(got, [{'source': 'chatgpt', 'state': 'in'}])


if __name__ == '__main__':
    unittest.main()

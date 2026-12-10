"""Importer app server: relays to a fake agent dashboard (stdlib only, no Hermes, no network beyond loopback).

Covers the dashboard sign-in, the write guard (custom header, foreign Origin), streaming upload relay, the
"agent too old" answer, and that the app forwards only the documented fields.
"""
import importlib.util
import json
import os
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class FakeDashboard(BaseHTTPRequestHandler):
    calls = []
    engine = True

    def log_message(self, *a):
        pass

    def reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        if self.path == '/auth/password-login':
            self.send_header('Set-Cookie', 'hermes_session_at=ok; Path=/; HttpOnly')
        self.end_headers()
        self.wfile.write(data)

    def body(self):
        n = int(self.headers.get('Content-Length') or 0)
        return self.rfile.read(n)

    def authed(self):
        return 'hermes_session_at=ok' in (self.headers.get('Cookie') or '')

    def do_POST(self):
        raw = self.body()
        if self.path == '/auth/password-login':
            ok = json.loads(raw).get('password') == 'p' * 20
            return self.reply(200 if ok else 401, {})
        FakeDashboard.calls.append((self.command, self.path, self.headers.get('X-Wizard-Import'), raw))
        if not self.authed():
            return self.reply(401, {'detail': 'Unauthorized'})
        if self.path.endswith('/scan') or self.path.endswith('/cancel'):
            return self.reply(200, {'success': True, 'import_id': 'abc', 'echo': json.loads(raw)})
        return self.reply(409, {'detail': 'Scan the export first.'})

    def do_GET(self):
        FakeDashboard.calls.append((self.command, self.path, None, b''))
        if not self.authed():
            return self.reply(401, {'detail': 'Unauthorized'})
        if not FakeDashboard.engine:
            return self.reply(404, {'detail': 'Not Found'})
        return self.reply(200, {'success': True, 'local': [], 'files': [], 'read_only': False})

    def do_PUT(self):
        raw = self.body()
        FakeDashboard.calls.append((self.command, self.path, self.headers.get('X-Wizard-Import'), raw))
        return self.reply(200, {'success': True, 'path': 'Inbox/x.zip', 'size': len(raw)})


def serve(handler):
    server = ThreadingHTTPServer(('127.0.0.1', 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


class FakeRelay:
    """The guest's wizard-mac-bridge as the container sees it: /data/mac-bridge.sock, one line in, one JSON line out."""

    def __init__(self, path):
        import socket
        self.path, self.seen, self.state = path, [], {'state': 'idle'}
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.bind(path)
        self.sock.listen(8)
        threading.Thread(target=self.loop, daemon=True).start()

    def loop(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            with conn:
                line = conn.recv(4096).decode().strip()
                self.seen.append(line)
                if line == 'bring-scan':
                    reply = {'ok': True, 'shared': True, 'found': [
                        {'id': 'hermes', 'label': 'Hermes', 'chats': 12, 'skills': 2, 'folder': '~/.hermes', 'lastUsed': 1.8e9,
                         'items': [{'kind': 'chat', 'name': 'Trip'}], 'worth': True, 'app': False, 'secret': 'x'},
                        {'id': 'chatgpt', 'label': 'ChatGPT', 'app': True},
                        {'id': 'evil', 'label': 'Evil', 'app': True}]}
                elif line.startswith('bring-pack '):
                    self.state = {'state': 'done', 'ids': ['hermes'], 'done': ['Hermes on this Mac.zip', '../x.zip']}
                    reply = {'ok': True, 'state': 'packing'}
                elif line == 'bring-status':
                    reply = self.state
                elif line == 'bring-clean':
                    reply = {'ok': True, 'removed': 1}
                else:
                    reply = {'ok': False, 'error': 'refused'}
                conn.sendall(json.dumps(reply).encode() + b'\n')


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dash = serve(FakeDashboard)
        import tempfile
        cls.switch_dir = tempfile.mkdtemp(prefix='importer-switches-')
        os.environ.update(WIZARD_IMPORTER_HERMES_URL=f'http://127.0.0.1:{cls.dash.server_port}',
                          HERMES_DASHBOARD_BASIC_AUTH_PASSWORD='p' * 20, PORT='18999', WIZARD_SWITCHES_DIR=cls.switch_dir,
                          DATA_DIR=cls.switch_dir)
        spec = importlib.util.spec_from_file_location('importer_server', ROOT / 'app/server.py')
        cls.mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.mod)
        cls.app = serve(cls.mod.Handler)
        cls.base = f'http://127.0.0.1:{cls.app.server_port}'
        cls.mod.TRUSTED_HOSTS.add(f'127.0.0.1:{cls.app.server_port}')

    @classmethod
    def tearDownClass(cls):
        cls.app.shutdown(); cls.dash.shutdown()

    def setUp(self):
        FakeDashboard.calls.clear(); FakeDashboard.engine = True; self.mod.Agent.opener = None
        (Path(self.switch_dir) / 'switches.json').unlink(missing_ok=True)
        (Path(self.switch_dir) / 'export-pass.json').unlink(missing_ok=True)

    def req(self, method, path, body=None, data=None, headers=None):
        h = {'X-Wizard-Request': 'importer', **(headers or {})}
        if body is not None:
            data = json.dumps(body).encode(); h['Content-Type'] = 'application/json'
        r = urllib.request.Request(self.base + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(r, timeout=10) as res:
                return res.status, json.loads(res.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b'{}')

    def test_status_signs_in_and_reports_connected(self):
        self.assertEqual(self.req('GET', '/api/status'), (200, {'connected': True, 'read_only': False}))

    def test_agent_without_engine_says_update_needed(self):
        FakeDashboard.engine = False
        code, body = self.req('GET', '/api/status')
        self.assertEqual((code, body['connected'], body['reason']), (200, False, 'no_engine'))

    def test_writes_need_the_app_header_and_a_trusted_origin(self):
        self.assertEqual(self.req('POST', '/api/scan', {'path': 'x'}, headers={'X-Wizard-Request': ''})[0], 403)
        self.assertEqual(self.req('POST', '/api/scan', {'path': 'x'}, headers={'Origin': 'https://evil.example'})[0], 403)
        self.assertEqual(FakeDashboard.calls, [])

    def test_scan_forwards_only_documented_fields_with_the_engine_header(self):
        code, body = self.req('POST', '/api/scan', {'path': 'Inbox/x.zip', 'evil': '../../etc'})
        self.assertEqual(code, 200)
        self.assertEqual(body['echo'], {'path': 'Inbox/x.zip'})
        self.assertEqual(FakeDashboard.calls[-1][:3], ('POST', '/api/plugins/wizard-os/bring-data/scan', '1'))

    def test_scan_progress_and_cancel_relay_a_checked_scan_id(self):
        code, body = self.req('POST', '/api/scan', {'path': 'x', 'scan_id': 'sabcdef0123'})
        self.assertEqual((code, body['echo']), (200, {'path': 'x', 'scan_id': 'sabcdef0123'}))
        self.assertEqual(self.req('GET', '/api/progress?scan_id=sabcdef0123')[0], 200)
        self.assertEqual(FakeDashboard.calls[-1][1], '/api/plugins/wizard-os/bring-data/progress?scan_id=sabcdef0123')
        code, body = self.req('POST', '/api/cancel', {'scan_id': 'sabcdef0123', 'evil': 1})
        self.assertEqual((code, body['echo']), (200, {'scan_id': 'sabcdef0123'}))
        self.assertEqual(FakeDashboard.calls[-1][:3], ('POST', '/api/plugins/wizard-os/bring-data/cancel', '1'))
        calls = len(FakeDashboard.calls)
        for bad in ('../../x', 'short', 'a b c d e f g h', 3):
            self.assertEqual(self.req('POST', '/api/scan', {'path': 'x', 'scan_id': bad})[0], 400, bad)
            self.assertEqual(self.req('POST', '/api/cancel', {'scan_id': bad})[0], 400, bad)
        self.assertEqual(self.req('GET', '/api/progress?scan_id=..%2F..%2Fsources')[0], 400)
        self.assertEqual(self.req('POST', '/api/cancel', {'scan_id': 'sabcdef0123'}, headers={'X-Wizard-Request': ''})[0], 403)
        self.assertEqual(len(FakeDashboard.calls), calls)

    def test_dest_is_an_agent_id_relayed_to_the_engine(self):
        code, body = self.req('POST', '/api/scan', {'path': 'x', 'dest': 'oscar-os'})
        self.assertEqual((code, body['echo']), (200, {'path': 'x', 'dest': 'oscar-os'}))
        for bad in ('../x', '/home', 'Oscar', 3):
            self.assertEqual(self.req('POST', '/api/scan', {'path': 'x', 'dest': bad})[0], 400, bad)
            self.assertEqual(self.req('POST', '/api/undo', {'import_id': 'a', 'dest': bad})[0], 400, bad)
        self.assertEqual(self.req('GET', '/api/imports?dest=oscar-os')[0], 200)
        self.assertEqual(FakeDashboard.calls[-1][1], '/api/plugins/wizard-os/bring-data/imports?dest=oscar-os')
        self.assertEqual(self.req('GET', '/api/imports?dest=..%2Fx')[0], 400)
        self.req('POST', '/api/import', {'import_id': 'a', 'facts': True, 'dest': 'oscar-os', 'evil': 1})
        self.assertEqual(json.loads(FakeDashboard.calls[-1][3]), {'import_id': 'a', 'facts': True, 'dest': 'oscar-os'})

    def test_bring_your_wizard_is_on_for_everyone(self):
        """Bring your Wizard (wizard-agent-service issue 544, approved): no switch; the history flag always goes through."""
        self.assertNotIn('hermes-history', [x['id'] for x in self.mod.SWITCHES])
        self.assertNotIn('history', self.req('GET', '/api/sources')[1])
        code, body = self.req('POST', '/api/scan', {'path': 'Inbox/h.zip'})
        self.assertEqual((code, body['echo']), (200, {'path': 'Inbox/h.zip'}))
        code, body = self.req('POST', '/api/scan', {'path': 'Inbox/h.zip', 'history': True})
        self.assertEqual((code, body['echo']), (200, {'path': 'Inbox/h.zip', 'history': True}))
        code, body = self.req('POST', '/api/scan', {'path': 'Inbox/h.zip', 'history': 'yes'})
        self.assertEqual(body['echo'], {'path': 'Inbox/h.zip'})
        self.req('POST', '/api/import', {'import_id': 'a', 'chats': True, 'schedules': ['brief']})
        self.assertEqual(json.loads(FakeDashboard.calls[-1][3]), {'import_id': 'a', 'chats': True, 'schedules': ['brief']})

    def test_short_preview_switch_is_off_by_default_and_reaches_the_screen(self):
        """Issue 23: the one short preview is behind the short-preview app switch, linked to its issue."""
        self.assertEqual([(x['id'], x['default'], x['issues']) for x in self.mod.SWITCHES],
                         [('short-preview', False, ['humanitylabs-org/wizard-importer#23']),
                          ('export-pass', False, ['humanitylabs-org/wizard-importer#28'])])
        self.assertIs(self.req('GET', '/api/sources')[1]['short_preview'], False)
        (Path(self.switch_dir) / 'switches.json').write_text(json.dumps({'short-preview': True}))
        self.assertIs(self.req('GET', '/api/sources')[1]['short_preview'], True)

    def test_export_pass_is_off_by_default_and_changes_nothing(self):
        """Issue 28 switch off: no inbox feed (the shell lists no Importer thread), no exports state, sources say off."""
        self.assertIs(self.req('GET', '/api/sources')[1]['export_pass'], False)
        self.assertEqual(self.req('GET', '/api/inbox')[0], 404)
        self.assertEqual(self.req('GET', '/api/exports')[0], 404)
        self.assertEqual(self.req('POST', '/api/exports', {'source': 'chatgpt', 'state': 'later'})[0], 404)
        self.assertFalse((Path(os.environ['DATA_DIR']) / 'export-pass.json').exists())

    def test_export_pass_keeps_one_inbox_thread_whose_rows_update(self):
        """Issue 28: requested and put-off exports are one inbox feed item (one Inbox thread), never one per source;
        a row turns brought in, and the thread goes once nothing is left to come. Nothing claims to see email."""
        (Path(self.switch_dir) / 'switches.json').write_text(json.dumps({'export-pass': True}))
        self.assertIs(self.req('GET', '/api/sources')[1]['export_pass'], True)
        self.assertEqual(self.req('GET', '/api/inbox'), (200, {'inbox': 1, 'items': []}))
        self.assertEqual(self.req('POST', '/api/exports', {'source': 'chatgpt', 'state': 'requested'})[0], 200)
        code, body = self.req('POST', '/api/exports', {'source': 'claude', 'state': 'later'})
        self.assertEqual([(r['id'], r['state']) for r in body['sources']], [('chatgpt', 'requested'), ('claude', 'later')])
        items = self.req('GET', '/api/inbox')[1]['items']
        self.assertEqual(len(items), 1)
        self.assertEqual((items[0]['key'], items[0]['open']), ('exports', '?exports=1'))
        self.assertIn('ChatGPT: requested · Claude: put off', items[0]['text'])
        self.assertNotRegex(items[0]['text'].lower(), r'waiting|watch|arriv|we.ll (see|know|continue)')
        self.req('POST', '/api/exports', {'source': 'chatgpt', 'state': 'in'})
        items = self.req('GET', '/api/inbox')[1]['items']
        self.assertEqual(len(items), 1)
        self.assertIn('ChatGPT: brought in · Claude: put off', items[0]['text'])
        self.req('POST', '/api/exports', {'source': 'claude', 'state': 'in'})
        self.assertEqual(self.req('GET', '/api/inbox')[1]['items'], [])
        for bad in ({'source': 'gemini', 'state': 'later'}, {'source': 'claude', 'state': 'arrived'}, {'source': ['x']}):
            self.assertEqual(self.req('POST', '/api/exports', bad)[0], 400)
        self.assertEqual(self.req('POST', '/api/exports', {'source': 'claude', 'state': 'later'}, headers={'X-Wizard-Request': ''})[0], 403)

    def test_a_stored_value_of_the_removed_switch_is_cleared(self):
        f = Path(self.switch_dir) / 'switches.json'
        f.write_text(json.dumps({'hermes-history': False, 'other': True}))
        self.mod.forget_retired_switches()
        self.assertEqual(json.loads(f.read_text()), {'other': True})
        f.unlink()
        self.mod.forget_retired_switches()  # nothing stored: nothing written
        self.assertFalse(f.exists())

    def test_engine_refusal_text_reaches_the_screen(self):
        code, body = self.req('POST', '/api/import', {'import_id': 'nope', 'chats': True})
        self.assertEqual((code, body['error']), (409, 'Scan the export first.'))

    def test_upload_is_relayed_byte_for_byte(self):
        data = os.urandom(3 * 1024 * 1024 + 7)
        code, body = self.req('PUT', '/api/upload?name=my%20export.zip', data=data)
        self.assertEqual((code, body['size']), (200, len(data)))
        method, path, header, raw = FakeDashboard.calls[-1]
        self.assertEqual((method, path, header), ('PUT', '/api/plugins/wizard-os/bring-data/upload?name=my+export.zip', '1'))
        self.assertEqual(raw, data)

    def test_mcp_tools_are_read_only(self):
        code, body = self.req('POST', '/mcp', {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/list'})
        self.assertEqual([t['name'] for t in body['result']['tools']], ['importer_sources', 'importer_imports'])
        code, body = self.req('POST', '/mcp', {'jsonrpc': '2.0', 'id': 2, 'method': 'tools/call', 'params': {'name': 'importer_sources'}})
        self.assertFalse(body['result']['isError'])
        self.assertEqual(body['result']['structuredContent']['files'], [])


    # ---- On this Mac: the section shows only with the guest relay; only the four bring commands go through it ----
    def mac(self):
        import tempfile
        self.tmp = tempfile.mkdtemp(prefix='importer-mac-')
        self.mod.MAC_SOCK = Path(self.tmp) / 'mac-bridge.sock'
        self.mod.Mac.scan_cache = {}
        return str(self.mod.MAC_SOCK)

    def test_no_relay_hides_the_section(self):
        self.mac()
        self.assertEqual(self.req('GET', '/api/mac'), (200, {'available': False}))

    def test_scan_shows_what_the_mac_has_and_nothing_else(self):
        relay = FakeRelay(self.mac())
        code, body = self.req('GET', '/api/mac')
        self.assertEqual((code, body['available'], body['shared']), (200, True, True))
        ids = [f['id'] for f in body['found']]
        self.assertEqual(ids, ['hermes', 'chatgpt'])
        self.assertNotIn('secret', body['found'][0])
        self.assertEqual(body['found'][0]['chats'], 12)
        self.assertEqual(body['found'][1]['url'], 'https://chatgpt.com/#settings/DataControls')
        self.req('GET', '/api/mac')
        self.assertEqual(relay.seen.count('bring-scan'), 1)       # cached a minute
        self.req('GET', '/api/mac?fresh=1')
        self.assertEqual(relay.seen.count('bring-scan'), 2)

    def test_pack_then_status_gives_inbox_paths(self):
        relay = FakeRelay(self.mac())
        self.assertEqual(self.req('POST', '/api/mac/pack', {'ids': ['chatgpt']})[0], 400)
        self.assertEqual(self.req('POST', '/api/mac/pack', {'ids': 'hermes'})[0], 400)
        self.assertEqual(self.req('POST', '/api/mac/pack', {'ids': ['hermes']}, headers={'X-Wizard-Request': ''})[0], 403)
        code, body = self.req('POST', '/api/mac/pack', {'ids': ['hermes', 'hermes']})
        self.assertEqual((code, body['state'], body['paths']), (200, 'done', ['Inbox/Hermes on this Mac.zip']))
        self.assertIn('bring-pack hermes', relay.seen)
        self.assertEqual(self.req('GET', '/api/mac/status')[1]['paths'], ['Inbox/Hermes on this Mac.zip'])
        self.assertEqual(self.req('POST', '/api/mac/clean', {}), (200, {'removed': 1}))

    def test_status_without_relay_is_a_plain_error(self):
        self.mac()
        code, body = self.req('GET', '/api/mac/status')
        self.assertEqual((code, body['reason']), (503, 'no_bridge'))


class PackageTests(unittest.TestCase):
    def test_install_form_values_reach_the_container(self):
        # The install form's agent address and login must be passed into the container, or an installed app
        # can never sign in to the agent (0.1.0 shipped without them).
        compose = (ROOT / 'runtipi/docker-compose.yml').read_text('utf-8')
        fields = json.loads((ROOT / 'runtipi/config.json').read_text('utf-8'))['form_fields']
        for field in fields:
            var = field['env_variable']
            self.assertIn(f'      {var}: ${{{var}:-', compose, var)


if __name__ == '__main__':
    unittest.main()

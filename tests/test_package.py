import base64, json, sys, unittest, zlib
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'tools'))
import package_env


class CompressTests(unittest.TestCase):
    def test_big_payload_fits_exec_limit_and_round_trips(self):
        files = {'web/app.js': 'x = 1;\n' * 40000}
        b64 = base64.b64encode(json.dumps(files).encode()).decode()
        self.assertGreater(len(b64), package_env.LIMIT)
        svc = {'command': ['python', '-c', "import base64,json,pathlib,runpy\nfiles=json.loads(base64.b64decode('%s'))" % b64]}
        package_env.compress_payload(svc)
        arg = svc['command'][2]
        self.assertLess(len(arg), package_env.LIMIT)
        ns = {}
        exec(arg, ns)
        self.assertEqual(ns['files'], files)

    def test_shipped_compose_fits(self):
        import yaml
        compose = yaml.safe_load((Path(__file__).resolve().parent.parent / 'runtipi/docker-compose.yml').read_text())
        for arg in compose['services']['importer']['command']:
            self.assertLess(len(arg.encode()), package_env.LIMIT)

    def test_shipped_compose_trusts_its_published_port(self):
        # A new Mac publishes the Importer on another host port when 8799 is taken (the Claude connection has it);
        # the Mac window's local route asks with Host 127.0.0.1:<APP_PORT>, so the app must be told that address.
        import yaml
        compose = yaml.safe_load((Path(__file__).resolve().parent.parent / 'runtipi/docker-compose.yml').read_text())
        env = compose['services']['importer']['environment']
        self.assertEqual(env['WIZARD_LOCAL_HOSTS'], '127.0.0.1:${APP_PORT},localhost:${APP_PORT}')


class LocalHostTests(unittest.TestCase):
    def load(self, **env):
        import importlib.util, os
        old = {k: os.environ.get(k) for k in ('PORT', 'WIZARD_LOCAL_HOSTS', 'WIZARD_TRUSTED_HOSTS', 'WIZARD_TRUSTED_ORIGINS')}
        try:
            for k in old:
                os.environ.pop(k, None)
            os.environ.update(env)
            spec = importlib.util.spec_from_file_location('importer_server_hosts', Path(__file__).resolve().parent.parent / 'app/server.py')
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            return mod
        finally:
            for k, v in old.items():
                os.environ.pop(k, None)
                if v is not None:
                    os.environ[k] = v

    def test_published_port_is_trusted_without_tailnet(self):
        mod = self.load(PORT='8799', WIZARD_LOCAL_HOSTS='127.0.0.1:8805,localhost:8805', WIZARD_TRUSTED_HOSTS='')
        self.assertIn('127.0.0.1:8805', mod.TRUSTED_HOSTS)
        self.assertIn('localhost:8805', mod.TRUSTED_HOSTS)
        self.assertIn('http://127.0.0.1:8805', mod.TRUSTED_ORIGINS)
        self.assertIn('127.0.0.1:8799', mod.TRUSTED_HOSTS)
        self.assertIn('importer:8799', mod.TRUSTED_HOSTS)

    def test_local_hosts_are_loopback_only(self):
        mod = self.load(WIZARD_LOCAL_HOSTS='evil.example:80,127.0.0.1:,127.0.0.1:${APP_PORT}')
        self.assertNotIn('evil.example:80', mod.TRUSTED_HOSTS)
        self.assertFalse(any('$' in h or h.endswith(':') for h in mod.TRUSTED_HOSTS))


if __name__ == '__main__':
    unittest.main()

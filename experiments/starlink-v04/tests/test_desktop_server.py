"""Desktop server contract (Python 3.9+, no Node). SIMULATED upstream on loopback."""
import http.client
import json
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'desktop'))
import serve  # noqa: E402

AT = '2030-01-01T16:30:00.000Z'
VIEW = {'sourceKind': 'native_export', 'asOf': AT, 'events': ['SIMULATED_PRIVATE'],
        'tasks': [{'id': 'zzz-to-do:owner::SIMULATED-1', 'title': 'SIMULATION task', 'status': 'pending',
                   'completedAt': None, 'notes': 'SIMULATED_PRIVATE', 'link': 'SIMULATED_PRIVATE', 'raw': {'userId': 'SIMULATED_PRIVATE'},
                   'visualAssessment': {'sector': 'study', 'u': 1, 'i': 1, 'b': 0, 'revision': 1, 'confirmedAt': AT, 'purpose': 'operational_current'}}],
        'annotations': [{'id': 'zzz-to-do:owner::SIMULATED-1', 'firstConfirmed': {'u': 1}, 'notes': 'SIMULATED_PRIVATE'}]}


class Upstream(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        body = VIEW if self.path == '/api/view?mode=real' else \
            {'extensionOrigin': 'chrome-extension://' + 'b' * 32, 'tokenExpiresAt': 'SIMULATED_PRIVATE'} if self.path == '/api/bridge/status' else None
        data = json.dumps(body or {}).encode()
        self.send_response(200 if body else 404)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def start(server):
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


class DesktopServer(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / 'design-view.json'
        self.data.write_text(json.dumps({'schemaVersion': 1, 'tasks': [], 'fromFile': True}))
        self.up = start(ThreadingHTTPServer(('127.0.0.1', 0), Upstream))
        self.upstream = 'http://127.0.0.1:%d' % self.up.server_address[1]

    def tearDown(self):
        for s in getattr(self, 'servers', []):
            s.shutdown(); s.server_close()
        self.up.shutdown(); self.up.server_close(); self.tmp.cleanup()

    def desk(self, upstream=None):
        probe = ThreadingHTTPServer(('127.0.0.1', 0), BaseHTTPRequestHandler)
        port = probe.server_address[1]; probe.server_close()
        s = start(serve.create_server(port, upstream or self.upstream, self.data))
        self.servers = getattr(self, 'servers', []) + [s]
        return port

    def get(self, port, path, host=None, method='GET'):
        c = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
        c.request(method, path, headers={'Host': host or '127.0.0.1:%d' % port})
        r = c.getresponse(); body = r.read(); c.close()
        return r.status, dict(r.getheaders()), body

    def test_page_scripts_live_view_and_extension_id(self):
        port = self.desk()
        status, headers, body = self.get(port, '/')
        self.assertEqual(status, 200); self.assertIn("frame-ancestors 'none'", headers['Content-Security-Policy'])
        self.assertIn(b'task-projection.js', body)
        for script in ('/task-projection.js', '/design-view.js'):
            self.assertEqual(self.get(port, script)[0], 200)
        status, headers, body = self.get(port, '/design-view.json')
        self.assertEqual(headers['X-Starlink-Source'], 'live')
        view = json.loads(body)
        self.assertEqual(view['tasks'][0]['id'], 'zzz-to-do:owner::SIMULATED-1')
        self.assertNotIn(b'SIMULATED_PRIVATE', body)
        self.assertEqual(json.loads(self.get(port, '/extension.json')[2]), {'extensionId': 'b' * 32})

    def test_private_files_other_hosts_and_writes_are_refused(self):
        port = self.desk()
        for p in ('/data/bridge-account.json', '/../data/bridge-device.json', '/serve.py', '/api/view?mode=real', '/%2e%2e/data/real-state.json', '/web/app.js'):
            self.assertEqual(self.get(port, p)[0], 404, p)
        self.assertEqual(self.get(port, '/design-view.json', 'evil.example')[0], 403)
        self.assertEqual(self.get(port, '/design-view.json', 'evil.example:%d' % port)[0], 403)
        self.assertEqual(self.get(port, '/design-view.json', method='POST')[0], 405)

    def test_falls_back_to_exported_file_when_starlink_is_down(self):
        port = self.desk('http://127.0.0.1:9')
        status, headers, body = self.get(port, '/design-view.json')
        self.assertEqual(headers['X-Starlink-Source'], 'file'); self.assertTrue(json.loads(body)['fromFile'])
        self.assertEqual(json.loads(self.get(port, '/extension.json')[2]), {'extensionId': None})
        self.data.unlink()
        self.assertEqual(self.get(port, '/design-view.json')[0], 503)

    def test_upstream_must_stay_on_loopback(self):
        for bad in ('http://evil.example:8766', 'http://localhost:8766'):
            with self.assertRaises(ValueError):
                serve.create_server(0, bad, self.data)


if __name__ == '__main__':
    unittest.main()

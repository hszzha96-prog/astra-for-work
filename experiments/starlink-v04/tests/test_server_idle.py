"""Real idle TCP connections against temporary loopback-only server fixtures.

No production service, credential, source task, or real data file is used.
"""
import http.client
import json
from pathlib import Path
import socket
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server


class AcceptedHTTPServer(server.HTTPServer):
    def __init__(self, *args, **kwargs):
        self.accepted = threading.Event()
        super().__init__(*args, **kwargs)

    def get_request(self):
        request = super().get_request()
        self.accepted.set()
        return request


class IdleConnectionContracts(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='starlink-idle-synthetic-')
        self.addCleanup(self.tmp.cleanup)
        self.data = Path(self.tmp.name) / 'data'
        self.data.mkdir()
        data_patch = patch.object(server, 'DATA', self.data)
        data_patch.start()
        self.addCleanup(data_patch.stop)
        self.httpd = AcceptedHTTPServer(('127.0.0.1', 0), server.Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever,
            kwargs={'poll_interval': 0.01}, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop_server)

    def stop_server(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=3)

    def open_idle_client(self):
        client = socket.create_connection(('127.0.0.1', self.httpd.server_port), timeout=5)
        self.addCleanup(client.close)
        self.assertTrue(self.httpd.accepted.wait(timeout=1), 'fixture did not accept idle client')
        return client

    def get_status(self):
        connection = http.client.HTTPConnection('127.0.0.1', self.httpd.server_port, timeout=4.5)
        try:
            connection.request('GET', '/api/bridge/status')
            response = connection.getresponse()
            self.assertEqual(response.status, 200)
            return json.loads(response.read())
        finally:
            connection.close()

    def test_empty_preopened_socket_expires_then_status_serves_without_restart(self):
        self.assertEqual(server.Handler.timeout, 2.0)
        client = self.open_idle_client()
        started = time.monotonic()
        status = self.get_status()
        self.assertLess(time.monotonic() - started, 4.5)
        self.assertEqual(status['state'], 'disconnected')
        self.assertFalse(status['paired'])
        self.assertEqual(client.recv(1), b'')
        self.assertEqual(list(self.data.iterdir()), [])

    def test_incomplete_post_body_expires_without_pairing_or_data_writes(self):
        client = self.open_idle_client()
        host = f'127.0.0.1:{self.httpd.server_port}'
        headers = (f'POST /api/bridge/pairing HTTP/1.1\r\nHost: {host}\r\n'
            f'Origin: http://{host}\r\nX-Starlink-Local: 1\r\n'
            'Content-Type: application/json\r\nContent-Length: 64\r\n\r\n{')
        client.sendall(headers.encode())
        status = self.get_status()
        self.assertFalse(status['paired'])
        self.assertIsNone(status['pairingExpiresAt'])
        self.assertIsNone(status['candidate'])
        self.assertEqual(list(self.data.iterdir()), [])


if __name__ == '__main__':
    unittest.main()

"""HTTP contract tests using invented fixtures in TemporaryDirectory only.

The native-format fixture tests the native protocol, not a real work record.
No production data, source-site request, credential, or external network is used.
"""
import hashlib
import http.client
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import observer
import server
from test_annotations import confirmation
from test_observer import snapshot as simulation_snapshot


def native_contract_fixture():
    """Invented native-schema testscope fixture; never loaded into real data/."""
    return {
        "format": "zzz-to-do-export", "version": 1,
        "exportedAt": "2025-01-27T02:00:00.000Z", "timezone": "Asia/Singapore",
        "tasks": [{
            "id": "testscope-native-contract-001",
            "title": "TEST FIXTURE ONLY — invented HTTP contract task",
            "project": None, "dueDate": None, "nextStep": None,
            "notes": "Synthetic protocol fixture. Not a real task or work record.",
            "link": None, "status": "backlog", "scheduledToday": True,
            "todayPriority": 4, "completedAt": None, "deletedAt": None,
            "createdAt": "2025-01-26T16:00:00.000Z",
            "updatedAt": "2025-01-27T01:00:00.000Z",
        }], "days": [],
    }


class LocalServerContracts(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="starlink-http-contract-")
        self.addCleanup(self.tmp.cleanup)
        self.data = Path(self.tmp.name) / "data"
        self.data.mkdir()
        self.patch = patch.object(server, "DATA", self.data)
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.httpd = server.HTTPServer(("127.0.0.1", 0), server.Handler)
        self.port = self.httpd.server_port
        self.host = f"127.0.0.1:{self.port}"
        self.thread = threading.Thread(
            target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop_server)

    def stop_server(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)

    def request(self, method, path, body=None, headers=None):
        # All connections target our ephemeral loopback server, even when testing
        # a disallowed Host/Origin header. No external destination is contacted.
        request_headers = {
            "Host": self.host, "Origin": f"http://{self.host}",
            "Content-Type": "application/json", "X-Starlink-Local": "1",
        }
        if headers:
            request_headers.update(headers)
        data = body if isinstance(body, bytes) else (
            json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None)
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        try:
            connection.request(method, path, data, request_headers)
            response = connection.getresponse()
            result = (response.status, dict(response.getheaders()), json.loads(response.read()))
        finally:
            connection.close()
        return result

    def import_body(self, source_text=None):
        return {
            "sourceId": "zzz-to-do:testscope-http-contract",
            "sourceName": "SYNTHETIC-native-contract.json",
            "sourceText": source_text if source_text is not None else
                json.dumps(native_contract_fixture(), ensure_ascii=False, indent=2) + "\n",
        }

    def test_native_format_import_read_and_byte_preservation(self):
        body = self.import_body()
        status, _, response = self.request("POST", "/api/import", body)
        self.assertEqual(status, 200, response)
        status, headers, view = self.request("GET", "/api/view?mode=real")
        self.assertEqual(status, 200)
        self.assertEqual(view["sourceKind"], "native_export")
        self.assertEqual(view["sourceId"], body["sourceId"])
        self.assertEqual(view["tasks"][0]["raw"], native_contract_fixture()["tasks"][0])
        self.assertIsNone(view["tasks"][0]["firstResearchScore"])
        self.assertIsNone(view["tasks"][0]["blindLabel"])
        source_bytes = body["sourceText"].encode("utf-8")
        sha = hashlib.sha256(source_bytes).hexdigest()
        self.assertEqual((self.data / "source" / f"{sha}.json").read_bytes(), source_bytes)
        self.assertEqual(view["tasks"][0]["source"]["sha256"], sha)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertNotIn("Access-Control-Allow-Origin", headers)

    def test_same_file_import_is_idempotent(self):
        body = self.import_body()
        self.assertEqual(self.request("POST", "/api/import", body)[0], 200)
        state_path = self.data / "real-state.json"
        before, mtime = state_path.read_bytes(), state_path.stat().st_mtime_ns
        self.assertEqual(self.request("POST", "/api/import", body)[0], 200)
        self.assertEqual(state_path.read_bytes(), before)
        self.assertEqual(state_path.stat().st_mtime_ns, mtime)
        self.assertEqual(len(list((self.data / "source").glob("*.json"))), 1)

    def test_marked_simulation_cannot_enter_native_endpoint(self):
        body = self.import_body(json.dumps(simulation_snapshot(), ensure_ascii=False))
        status, _, response = self.request("POST", "/api/import", body)
        self.assertEqual(status, 400)
        self.assertIn("模拟", response["error"])
        self.assertEqual(list(self.data.iterdir()), [])

    def test_wrong_source_kind_file_is_not_displayed(self):
        simulation_state = observer.import_snapshot(
            simulation_snapshot(), source_id="demo:http-contract", source_kind="simulation")
        native_state = observer.import_snapshot(
            native_contract_fixture(), source_id="zzz-to-do:testscope-http-contract")
        for mode, state in (("real", simulation_state), ("simulation", native_state),
                            ("legacy", native_state)):
            with self.subTest(mode=mode):
                path = self.data / f"{mode}-state.json"
                path.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
                before = path.read_bytes()
                status, _, response = self.request("GET", f"/api/view?mode={mode}")
                self.assertEqual(status, 409)
                self.assertIn("来源标签不匹配", response["error"])
                self.assertNotIn("tasks", response)
                self.assertEqual(path.read_bytes(), before)

    def test_wrong_host_origin_and_missing_local_header_rejected(self):
        body = self.import_body()
        for headers in ({"Host": "untrusted.invalid"},
                        {"Origin": "https://untrusted.invalid"},
                        {"Origin": "null"}, {"X-Starlink-Local": ""}):
            with self.subTest(headers=headers):
                self.assertEqual(self.request("POST", "/api/import", body, headers)[0], 403)
        self.assertEqual(self.request("GET", "/api/view?mode=real", headers={"Host": "untrusted.invalid"})[0], 403)
        self.assertEqual(list(self.data.iterdir()), [])

    def test_null_source_id_returns_400_without_writes(self):
        body = self.import_body()
        body["sourceId"] = None
        status, _, response = self.request("POST", "/api/import", body)
        self.assertEqual(status, 400)
        self.assertIn("来源名称必须是文本", response["error"])
        self.assertEqual(list(self.data.iterdir()), [])

    def test_duplicate_source_json_keys_rejected_without_writes(self):
        source = self.import_body()["sourceText"]
        # Native export with two tasks keys; parsing must reject before mutation.
        source = source.replace('"tasks": [', '"tasks": [], "tasks": [', 1)
        status, _, response = self.request("POST", "/api/import", self.import_body(source))
        self.assertEqual(status, 400)
        self.assertIn("重复键", response["error"])
        self.assertEqual(list(self.data.iterdir()), [])

    def test_duplicate_request_json_keys_rejected_without_writes(self):
        request_body = json.dumps(self.import_body(), ensure_ascii=False)
        request_body = request_body.replace('"sourceId": ', '"sourceId": "zzz-to-do:ignored", "sourceId": ', 1)
        status, _, response = self.request("POST", "/api/import", request_body.encode("utf-8"))
        self.assertEqual(status, 400)
        self.assertIn("重复键", response["error"])
        self.assertEqual(list(self.data.iterdir()), [])

    def annotation_body(self):
        self.assertEqual(self.request('POST', '/api/import', self.import_body())[0], 200)
        state = observer.read_json(self.data / 'real-state.json')
        body = confirmation(state)
        body['mode'] = 'real'
        return body

    def test_annotation_writes_only_sidecar_and_get_view_enriches_without_research_mutation(self):
        body = self.annotation_body()
        state_path = self.data / 'real-state.json'; original = state_path.read_bytes()
        sources = {p.name: p.read_bytes() for p in (self.data / 'source').iterdir()}
        status, _, response = self.request('POST', '/api/annotations', body)
        self.assertEqual(status, 200, response)
        self.assertEqual(state_path.read_bytes(), original)
        self.assertEqual({p.name: p.read_bytes() for p in (self.data / 'source').iterdir()}, sources)
        self.assertTrue((self.data / 'real-annotations.json').exists())
        self.assertFalse((self.data / 'simulation-annotations.json').exists())
        status, _, view = self.request('GET', '/api/view?mode=real')
        self.assertEqual(status, 200)
        self.assertEqual(view['annotationsRevision'], 1)
        self.assertEqual(view['tasks'][0]['visualAssessment']['displayOrbit'], 5)
        self.assertIsNone(view['tasks'][0]['firstResearchScore'])
        self.assertIsNone(view['tasks'][0]['blindLabel'])
        self.assertFalse(view['tasks'][0]['researchEligible'])

    def test_annotation_retry_does_not_rewrite_or_increment(self):
        body = self.annotation_body()
        self.assertEqual(self.request('POST', '/api/annotations', body)[0], 200)
        path = self.data / 'real-annotations.json'; before = path.read_bytes(); mtime = path.stat().st_mtime_ns
        status, _, response = self.request('POST', '/api/annotations', body)
        self.assertEqual(status, 200)
        self.assertTrue(response['duplicate'])
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(path.stat().st_mtime_ns, mtime)

    def test_annotation_unconfirmed_or_backdated_or_cross_origin_cannot_write(self):
        body = self.annotation_body()
        for override in ({'confirmed': False}, {'confirmedAt': '2020-01-01T00:00:00Z'}):
            status, _, _ = self.request('POST', '/api/annotations', {**body, **override})
            self.assertEqual(status, 400)
        for headers in ({'Origin': 'https://untrusted.invalid'}, {'X-Starlink-Local': ''},
                        {'Origin': f'http://localhost:{self.port}'}):
            self.assertEqual(self.request('POST', '/api/annotations', body, headers)[0], 403)
        self.assertFalse((self.data / 'real-annotations.json').exists())

    def test_annotation_conflicts_return_409_without_sidecar_change(self):
        body = self.annotation_body()
        self.assertEqual(self.request('POST', '/api/annotations', body)[0], 200)
        path = self.data / 'real-annotations.json'; original = path.read_bytes()
        altered = dict(body); altered.update(idempotencyKey='new-synthetic-key', expectedRevision=0)
        self.assertEqual(self.request('POST', '/api/annotations', altered)[0], 409)
        altered.update(expectedRevision=1, expectedContentHash='0'*64)
        self.assertEqual(self.request('POST', '/api/annotations', altered)[0], 409)
        self.assertEqual(path.read_bytes(), original)

    def test_simulation_annotation_stays_in_separate_sidecar_and_legacy_rejected(self):
        state = observer.import_snapshot(simulation_snapshot(), source_id='demo:http-annotation', source_kind='simulation')
        observer.atomic_json(self.data / 'simulation-state.json', state)
        body = confirmation(state)
        status, _, response = self.request('POST', '/api/annotations', body)
        self.assertEqual(status, 200, response)
        self.assertTrue((self.data / 'simulation-annotations.json').exists())
        self.assertFalse((self.data / 'real-annotations.json').exists())
        status, _, view = self.request('GET', '/api/view?mode=simulation')
        self.assertEqual(status, 200)
        self.assertEqual(view['sourceKind'], 'simulation')
        self.assertEqual(view['tasks'][0]['visualAssessment']['sourceKind'], 'simulation')
        body['mode'] = 'legacy'
        self.assertEqual(self.request('POST', '/api/annotations', body)[0], 400)

    def test_pairing_remember_option_is_explicit_boolean_and_default_remains_temporary(self):
        extension = 'chrome-extension://' + 'a' * 32
        for bad in ({'rememberDevice': 1}, {'rememberDevice': None}, {'rememberDevice': 'true'},
                    {'rememberDevice': True, 'sourceUrl': 'other'}, []):
            self.assertEqual(self.request('POST', '/api/bridge/pairing', bad)[0], 400)
        for body, remembered in (({}, False), ({'rememberDevice': False}, False), ({'rememberDevice': True}, True)):
            status, _, result = self.request('POST', '/api/bridge/pairing', body)
            self.assertEqual(status, 200)
            status, _, claim = self.request('POST', '/api/bridge/claim', {'code': result['code']}, {'Origin': extension})
            self.assertEqual(status, 200)
            self.assertIs(claim['remembered'], remembered)
            self.assertFalse(claim['deviceRemembered'])
            self.assertEqual(claim['expiresAt'] is None, remembered)
        self.assertFalse((self.data / 'bridge-device.json').exists())

    def test_check_and_revoke_keep_host_origin_token_and_cors_guards(self):
        extension = 'chrome-extension://' + 'a' * 32
        _, _, pairing = self.request('POST', '/api/bridge/pairing', {'rememberDevice': True})
        _, _, claim = self.request('POST', '/api/bridge/claim', {'code': pairing['code']}, {'Origin': extension})
        auth = {'Origin': extension, 'Authorization': 'Bearer ' + claim['token']}
        for endpoint in ('check', 'revoke'):
            path = '/api/bridge/' + endpoint
            self.assertEqual(self.request('POST', path, {}, {**auth, 'Host': 'untrusted.invalid'})[0], 403)
            self.assertEqual(self.request('POST', path, {}, {**auth, 'Origin': 'https://untrusted.invalid'})[0], 403)
            self.assertEqual(self.request('POST', path, {}, {**auth, 'Authorization': 'Bearer incorrect'})[0], 401)
            self.assertEqual(self.request('POST', path, {'extra': True}, auth)[0], 400)
            preflight = {'Origin': extension, 'Access-Control-Request-Method': 'POST',
                'Access-Control-Request-Headers': 'authorization, content-type'}
            status, headers, _ = self.request('OPTIONS', path, headers=preflight)
            self.assertEqual(status, 200)
            self.assertEqual(headers['Access-Control-Allow-Origin'], extension)
        status, headers, result = self.request('POST', '/api/bridge/check', {}, auth)
        self.assertEqual(status, 200)
        self.assertEqual(headers['Access-Control-Allow-Origin'], extension)
        self.assertTrue(result['accepted'])
        self.assertTrue(result['remembered'])
        self.assertFalse(result['deviceRemembered'])
        self.assertIsNone(result['status']['lastReceivedAt'])
        self.assertNotIn(claim['token'], json.dumps(result))
        status, headers, result = self.request('POST', '/api/bridge/revoke', {}, auth)
        self.assertEqual(status, 200)
        self.assertEqual(headers['Access-Control-Allow-Origin'], extension)
        self.assertTrue(result['disconnected'])
        self.assertFalse(result['status']['paired'])
        self.assertEqual(self.request('POST', '/api/bridge/check', {}, auth)[0], 403)


if __name__ == "__main__":
    unittest.main()

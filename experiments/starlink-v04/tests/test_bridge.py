"""Synthetic protocol tests; all writes go to TemporaryDirectory.

No production source requests, account credentials, real tasks, or real data/
files are used. Loopback HTTP tests bind ephemeral ports only.
"""
import copy
from datetime import datetime, timedelta, timezone
import http.client
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stderr
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import annotations
import bridge as bridge_module
import observer
import server
from bridge import BrowserBridge, BridgeError, SOURCE_URL, iso
from test_annotations import confirmation
from test_server import native_contract_fixture

ORIGIN = 'chrome-extension://' + 'a' * 32
OTHER_ORIGIN = 'chrome-extension://' + 'b' * 32
SOURCE_ID = 'zzz-to-do:testscope-bridge'


class BridgeFixture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='starlink-bridge-synthetic-')
        self.addCleanup(self.tmp.cleanup)
        self.data = Path(self.tmp.name) / 'data'
        self.data.mkdir()
        self.now = datetime(2025, 1, 29, tzinfo=timezone.utc)
        self.bridge = BrowserBridge(self.data, clock=lambda: self.now)
        payload = native_contract_fixture()
        self.native = observer.import_snapshot(payload, source_id=SOURCE_ID,
            observed_at='2025-01-27T02:00:01.000Z')
        observer.atomic_json(self.data / 'real-state.json', self.native)
        body = confirmation(self.native)
        body['mode'] = 'real'
        with patch.object(annotations, 'utc_now', return_value='2025-01-27T02:01:00.000Z'):
            self.annotations, _ = annotations.confirm_assessment(body, self.native)
        observer.atomic_json(self.data / 'real-annotations.json', self.annotations)
        self.rows = copy.deepcopy(payload['tasks'])
        self.rows[0].update(userId='SYNTHETIC-ACCOUNT-ONE', createRequestId='SYNTHETIC-CREATE-REQUEST')

    def tick(self, seconds=1):
        self.now += timedelta(seconds=seconds)

    def pair(self):
        code = self.bridge.start_pairing()['code']
        self.token = self.bridge.claim(ORIGIN, {'code': code})['token']
        return self.token

    def body(self, rows=None, captured_at=None):
        return {'sourceUrl': SOURCE_URL, 'capturedAt': captured_at or iso(self.now),
            'tasks': copy.deepcopy(self.rows if rows is None else rows)}

    def accept(self):
        self.pair()
        status, result = self.bridge.snapshot(ORIGIN, self.token, self.body())
        self.assertEqual(status, 202)
        return self.bridge.approve({'candidateId': result['status']['candidate']['id']})

    def read_state(self):
        return observer.read_json(self.data / 'real-state.json')

    def state_bytes(self):
        return (self.data / 'real-state.json').read_bytes()

    def expect_error(self, status, function, *args):
        with self.assertRaises(BridgeError) as caught:
            function(*args)
        self.assertEqual(caught.exception.status, status)


class BridgeContracts(BridgeFixture):
    def test_pairing_is_one_use_origin_bound_and_secrets_are_hash_only(self):
        code = self.bridge.start_pairing()['code']
        self.assertEqual(len(code), 24)
        self.assertNotIn(code, repr(self.bridge.__dict__))
        for origin in (None, 'null', 'https://untrusted.invalid', 'chrome-extension://bad', ORIGIN + '/'):
            self.expect_error(403, self.bridge.claim, origin, {'code': code})
        self.expect_error(401, self.bridge.claim, ORIGIN, {'code': 'incorrect'})
        response = self.bridge.claim(ORIGIN, {'code': code})
        token = response['token']
        self.assertNotIn(token, repr(self.bridge.__dict__))
        self.assertNotIn(code, repr(self.bridge.__dict__))
        self.expect_error(401, self.bridge.claim, ORIGIN, {'code': code})
        self.expect_error(403, self.bridge.authorize, OTHER_ORIGIN, token)
        self.expect_error(401, self.bridge.authorize, ORIGIN, 'wrong-token')
        self.bridge.authorize(ORIGIN, token)
        self.assertEqual(observer.parse_time(response['expiresAt']) - self.now, timedelta(hours=24))
        self.assertEqual(list(self.data.glob('bridge*')), [])

    def test_eight_bad_claims_revoke_code_and_pairing_expires(self):
        code = self.bridge.start_pairing()['code']
        for _ in range(8):
            self.expect_error(401, self.bridge.claim, ORIGIN, {'code': 'wrong'})
        self.expect_error(401, self.bridge.claim, ORIGIN, {'code': code})
        code = self.bridge.start_pairing()['code']
        self.tick(300)
        self.expect_error(401, self.bridge.claim, ORIGIN, {'code': code})

    def test_pair_disconnect_expiry_and_restart_revoke_tokens_but_keep_binding(self):
        self.accept()
        token = self.token
        binding = (self.data / 'bridge-account.json').read_bytes()
        self.bridge.disconnect()
        self.expect_error(401, self.bridge.authorize, ORIGIN, token)
        self.assertTrue(self.bridge.status()['boundAccount'])
        self.pair()
        self.tick(24 * 3600)
        self.expect_error(401, self.bridge.authorize, ORIGIN, self.token)
        self.assertEqual(self.bridge.status()['state'], 'session_expired')
        restarted = BrowserBridge(self.data, clock=lambda: self.now)
        self.expect_error(401, restarted.authorize, ORIGIN, token)
        self.assertEqual((self.data / 'bridge-account.json').read_bytes(), binding)
        self.assertEqual(restarted.status()['state'], 'disconnected')

    def test_initial_snapshot_waits_in_memory_and_approval_preserves_raw_and_annotations(self):
        initial = self.state_bytes()
        annotation_bytes = (self.data / 'real-annotations.json').read_bytes()
        self.pair()
        status, response = self.bridge.snapshot(ORIGIN, self.token, self.body())
        self.assertEqual(status, 202)
        candidate = response['status']['candidate']
        self.assertEqual((candidate['overlapCount'], candidate['taskCount']), (1, 1))
        self.assertEqual(self.state_bytes(), initial)
        self.assertFalse((self.data / 'bridge-account.json').exists())
        self.assertFalse((self.data / 'source').exists())
        self.bridge.approve({'candidateId': candidate['id']})
        state = self.read_state()
        task = state['tasks'][0]
        self.assertEqual(task['raw'], self.rows[0])
        self.assertEqual(task['contentHash'], self.native['tasks'][0]['contentHash'])
        self.assertIsNone(task['firstResearchScore'])
        self.assertIsNone(task['blindLabel'])
        self.assertFalse(task['researchEligible'])
        self.assertEqual((self.data / 'real-annotations.json').read_bytes(), annotation_bytes)
        view = annotations.enrich_view(observer.make_view(state), self.annotations)
        self.assertFalse(view['tasks'][0]['visualAssessment']['stale'])
        self.assertEqual(view['asOfBasis'], 'authenticated_browser_capture')
        self.assertEqual(view['capturedDateSgt'], '2025-01-29')
        self.assertIsNone(view['sourceExportedAt'])
        self.assertIsNone(view['sourceExportDate'])
        self.assertIsNone(task['source']['exportedAt'])
        self.assertEqual(task['source']['capturedAt'], iso(self.now))
        self.assertEqual(state['events'][-1]['kind'], 'raw_fields_changed')
        self.assertEqual(state['events'][-1]['observationWindow']['throughBasis'], 'authenticated_browser_capture')

    def test_zero_stable_id_overlap_cannot_bind_existing_ledger(self):
        self.rows[0]['id'] = 'SYNTHETIC-UNRELATED-ID'
        self.pair()
        initial = self.state_bytes()
        _, response = self.bridge.snapshot(ORIGIN, self.token, self.body())
        self.assertEqual(response['status']['candidate']['overlapCount'], 0)
        self.expect_error(409, self.bridge.approve, {'candidateId': response['status']['candidate']['id']})
        self.assertEqual(self.state_bytes(), initial)
        self.assertFalse((self.data / 'bridge-account.json').exists())

    def test_empty_local_ledger_can_bind_after_explicit_approval(self):
        (self.data / 'real-state.json').unlink()
        self.accept()
        self.assertTrue(self.bridge.status()['boundAccount'])
        self.assertEqual(self.read_state()['sourceId'], 'zzz-to-do:owner')

    def test_pending_replaced_expired_or_source_changed_cannot_be_approved(self):
        self.pair()
        _, result = self.bridge.snapshot(ORIGIN, self.token, self.body())
        original = result['status']['candidate']['id']
        self.tick()
        self.rows[0]['todayPriority'] = 3
        _, result = self.bridge.snapshot(ORIGIN, self.token, self.body())
        changed = result['status']['candidate']['id']
        self.assertNotEqual(original, changed)
        self.expect_error(409, self.bridge.approve, {'candidateId': original})
        current = self.read_state()
        current['warnings'].append('SYNTHETIC concurrent change')
        observer.atomic_json(self.data / 'real-state.json', current)
        self.expect_error(409, self.bridge.approve, {'candidateId': changed})
        self.tick()
        _, result = self.bridge.snapshot(ORIGIN, self.token, self.body())
        self.tick(300)
        self.expect_error(409, self.bridge.approve, {'candidateId': result['status']['candidate']['id']})

    def test_pending_newer_identical_read_keeps_candidate_id_but_older_read_fails(self):
        self.pair()
        old_body = self.body()
        _, result = self.bridge.snapshot(ORIGIN, self.token, old_body)
        original = result['status']['candidate']['id']
        self.tick()
        _, result = self.bridge.snapshot(ORIGIN, self.token, self.body())
        self.assertEqual(result['status']['candidate']['id'], original)
        self.expect_error(409, self.bridge.snapshot, ORIGIN, self.token, old_body)

    def test_complete_undo_same_id_keeps_current_scores_and_research_null(self):
        self.accept()
        annotation_bytes = (self.data / 'real-annotations.json').read_bytes()
        for completed in (True, False):
            self.tick()
            self.rows[0].update(completedAt=iso(self.now) if completed else None,
                updatedAt=iso(self.now), scheduledToday=False)
            _, result = self.bridge.snapshot(ORIGIN, self.token, self.body())
            self.assertTrue(result['changed'])
            state = self.read_state()
            task = state['tasks'][0]
            self.assertEqual(task['id'], self.native['tasks'][0]['id'])
            self.assertEqual(task['status'], 'completed' if completed else 'pending')
            self.assertIsNone(task['firstResearchScore'])
            self.assertIsNone(task['blindLabel'])
            self.assertFalse(task['researchEligible'])
            view = annotations.enrich_view(observer.make_view(state), self.annotations)
            self.assertFalse(view['tasks'][0]['visualAssessment']['stale'])
            self.assertEqual(view['tasks'][0]['visualAssessment']['u'], 2)
            self.assertEqual((self.data / 'real-annotations.json').read_bytes(), annotation_bytes)
        event = next(event for event in reversed(state['events']) if event['kind'] == 'reopened')
        self.assertIsNone(event['occurredAt'])
        self.assertEqual(event['observationWindow']['through'], iso(self.now))

    def test_content_changes_stale_only_affected_assessment_and_priority_is_detected(self):
        self.accept()
        old_updated = self.rows[0]['updatedAt']
        self.tick()
        self.rows[0]['todayPriority'] = 1
        _, result = self.bridge.snapshot(ORIGIN, self.token, self.body())
        self.assertTrue(result['changed'])
        state = self.read_state()
        self.assertEqual(state['tasks'][0]['updatedAt'], old_updated)
        self.assertIn('todayPriority', state['events'][-1]['changedFields'])
        self.assertFalse(annotations.enrich_view(observer.make_view(state), self.annotations)['tasks'][0]['visualAssessment']['stale'])
        self.tick()
        self.rows[0]['title'] = 'SYNTHETIC changed task content'
        self.bridge.snapshot(ORIGIN, self.token, self.body())
        self.assertTrue(annotations.enrich_view(observer.make_view(self.read_state()), self.annotations)['tasks'][0]['visualAssessment']['stale'])

    def test_unchanged_heartbeat_does_not_grow_ledger_and_disconnect_is_detected(self):
        self.accept()
        before = self.state_bytes()
        status = self.bridge.status()
        self.tick(30)
        _, repeated = self.bridge.snapshot(ORIGIN, self.token, self.body())
        self.assertFalse(repeated['changed'])
        self.assertEqual(self.state_bytes(), before)
        self.assertEqual(len(list((self.data / 'source').glob('*.json'))), 1)
        self.assertEqual(self.bridge.status()['lastChangedAt'], status['lastChangedAt'])
        self.assertNotEqual(self.bridge.status()['lastReceivedAt'], status['lastReceivedAt'])
        self.tick(91)
        self.assertEqual(self.bridge.status()['state'], 'source_error')
        self.bridge.snapshot(ORIGIN, self.token, self.body())
        self.assertEqual(self.bridge.status()['state'], 'connected')
        self.assertEqual(self.state_bytes(), before)

    def test_account_switch_and_mixed_account_rows_preserve_old_data_and_binding(self):
        self.accept()
        before = self.state_bytes()
        binding = (self.data / 'bridge-account.json').read_bytes()
        self.tick()
        other = copy.deepcopy(self.rows)
        other[0]['userId'] = 'SYNTHETIC-OTHER-ACCOUNT'
        self.expect_error(409, self.bridge.snapshot, ORIGIN, self.token, self.body(other))
        self.assertEqual(self.bridge.status()['state'], 'account_mismatch')
        other[0]['id'] = 'SYNTHETIC-SECOND-ID'
        self.expect_error(409, self.bridge.snapshot, ORIGIN, self.token, self.body(self.rows + other))
        self.assertEqual(self.state_bytes(), before)
        self.assertEqual((self.data / 'bridge-account.json').read_bytes(), binding)

    def test_bad_rows_duplicate_ids_url_timestamp_and_future_fields_are_atomic(self):
        self.pair()
        initial = self.state_bytes()
        bad = []
        for field, value in [('tasks', []), ('tasks', self.rows * 2), ('sourceUrl', SOURCE_URL + '?other=1'),
                             ('capturedAt', '2026-02-30T00:00:00Z'), ('capturedAt', '2025-01-29T00:00:00')]:
            body = self.body(); body[field] = value; bad.append(body)
        for field, value in [('userId', None), ('title', 1), ('todayPriority', True), ('scheduledToday', 'yes')]:
            body = self.body(); body['tasks'][0][field] = value; bad.append(body)
        body = self.body(); body['unexpected'] = True; bad.append(body)
        for body in bad:
            with self.subTest(body=body), self.assertRaises(BridgeError):
                self.bridge.snapshot(ORIGIN, self.token, body)
            self.assertEqual(self.state_bytes(), initial)
        for seconds in (-301, 61):
            self.expect_error(409, self.bridge.snapshot, ORIGIN, self.token,
                self.body(captured_at=iso(self.now + timedelta(seconds=seconds))))
        self.assertFalse((self.data / 'bridge-account.json').exists())

    def test_stale_and_equal_timestamp_conflicts_reject_even_after_unchanged_poll(self):
        self.accept()
        initial_time = iso(self.now)
        self.tick(30)
        self.bridge.snapshot(ORIGIN, self.token, self.body())
        before = self.state_bytes()
        self.expect_error(409, self.bridge.snapshot, ORIGIN, self.token, self.body(captured_at=initial_time))
        self.rows[0]['todayPriority'] = 2
        self.expect_error(409, self.bridge.snapshot, ORIGIN, self.token, self.body())
        self.assertEqual(self.state_bytes(), before)

    def test_report_uses_fixed_message_and_never_changes_stored_tasks(self):
        self.accept()
        before = self.state_bytes()
        last_success = self.bridge.status()['lastReceivedAt']
        self.tick()
        result = self.bridge.report(ORIGIN, self.token, {'state': 'login_required', 'message': '<script>unsafe</script>'})
        self.assertNotIn('<script>', result['status']['message'])
        self.assertEqual(result['status']['state'], 'login_required')
        self.assertEqual(result['status']['lastReceivedAt'], last_success)
        self.assertEqual(result['status']['lastContactAt'], iso(self.now))
        self.assertEqual(self.state_bytes(), before)
        self.expect_error(400, self.bridge.report, ORIGIN, self.token, {'state': 'connected'})

    def test_browser_wrapper_cannot_bypass_normal_file_import(self):
        self.pair()
        self.bridge.snapshot(ORIGIN, self.token, self.body())
        with self.assertRaises(observer.ObserverError):
            observer.import_snapshot(self.bridge.pending['wrapper'], self.native, source_id=SOURCE_ID)
        with self.assertRaises(observer.ObserverError):
            observer.import_snapshot(self.bridge.pending['wrapper'], source_id='demo:bridge',
                source_kind='simulation', allow_browser_snapshot=True)

    def test_process_lock_blocks_second_writer_and_cli_rejects_bound_directory(self):
        with observer.StateFileLock(self.data):
            command = [sys.executable, '-B', '-c',
                'from observer import StateFileLock; import sys; StateFileLock(sys.argv[1]).__enter__()', str(self.data)]
            child = subprocess.run(command, cwd=Path(observer.__file__).parent,
                capture_output=True, text=True, timeout=5)
            self.assertNotEqual(child.returncode, 0)
            self.assertIn('已有写入服务', child.stderr)
        with observer.StateFileLock(self.data):
            pass
        self.accept()
        source = Path(self.tmp.name) / 'synthetic.json'
        observer.atomic_json(source, native_contract_fixture())
        before = self.state_bytes()
        error = io.StringIO()
        with redirect_stderr(error):
            result = observer.main(['import', '--input', str(source), '--state', str(self.data / 'real-state.json'),
                '--view', str(self.data / 'real-view.json'), '--source-id', SOURCE_ID])
        self.assertEqual(result, 2)
        self.assertIn('已绑定浏览器账号', error.getvalue())
        self.assertEqual(self.state_bytes(), before)


class BridgeHTTPContracts(BridgeFixture):
    def setUp(self):
        super().setUp()
        self.data_patch = patch.object(server, 'DATA', self.data)
        self.data_patch.start()
        self.addCleanup(self.data_patch.stop)
        self.httpd = server.HTTPServer(('127.0.0.1', 0), server.Handler)
        self.httpd.browser_bridge = self.bridge
        self.host = f'127.0.0.1:{self.httpd.server_port}'
        self.thread = threading.Thread(target=self.httpd.serve_forever,
            kwargs={'poll_interval': 0.01}, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop_server)

    def stop_server(self):
        self.httpd.shutdown(); self.httpd.server_close(); self.thread.join(timeout=2)

    def request(self, method, path, body=None, *, origin=None, headers=None):
        request_headers = {'Host': self.host, 'Origin': origin or f'http://{self.host}',
            'Content-Type': 'application/json', 'X-Starlink-Local': '1'}
        request_headers.update(headers or {})
        wire = body if isinstance(body, bytes) else json.dumps(body).encode() if body is not None else None
        connection = http.client.HTTPConnection('127.0.0.1', self.httpd.server_port, timeout=3)
        try:
            connection.request(method, path, wire, request_headers)
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), json.loads(response.read())
        finally:
            connection.close()

    def test_local_routes_reject_web_origins_and_wrong_host(self):
        for path in ('pairing', 'approve', 'disconnect'):
            self.assertEqual(self.request('POST', '/api/bridge/' + path, {}, origin='https://evil.invalid')[0], 403)
            self.assertEqual(self.request('POST', '/api/bridge/' + path, {}, origin=ORIGIN)[0], 403)
            self.assertEqual(self.request('POST', '/api/bridge/' + path, {}, headers={'X-Starlink-Local': '0'})[0], 403)
        self.assertEqual(self.request('GET', '/api/bridge/status', headers={'Host': 'evil.invalid'})[0], 403)
        self.assertEqual(self.request('POST', '/api/bridge/pairing', {}, headers={'Host': 'evil.invalid'})[0], 403)
        self.assertEqual(self.request('POST', '/api/bridge/other', {})[0], 404)

    def test_extension_cors_is_exact_and_token_required(self):
        preflight = {'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers': 'content-type, authorization',
            'Access-Control-Request-Private-Network': 'true'}
        status, headers, _ = self.request('OPTIONS', '/api/bridge/claim', origin=ORIGIN, headers=preflight)
        self.assertEqual(status, 200)
        self.assertEqual(headers['Access-Control-Allow-Origin'], ORIGIN)
        self.assertEqual(headers['Access-Control-Allow-Private-Network'], 'true')
        self.assertEqual(headers['Cache-Control'], 'no-store')
        for origin in ('https://evil.invalid', 'null', ORIGIN + '/'):
            status, headers, _ = self.request('OPTIONS', '/api/bridge/claim', origin=origin, headers=preflight)
            self.assertEqual(status, 403)
            self.assertNotIn('Access-Control-Allow-Origin', headers)
        self.assertEqual(self.request('OPTIONS', '/api/bridge/pairing', origin=ORIGIN, headers=preflight)[0], 403)
        _, _, pairing = self.request('POST', '/api/bridge/pairing', {})
        status, headers, session = self.request('POST', '/api/bridge/claim', {'code': pairing['code']}, origin=ORIGIN)
        self.assertEqual(status, 200)
        self.assertEqual(headers['Access-Control-Allow-Origin'], ORIGIN)
        self.assertEqual(self.request('POST', '/api/bridge/snapshot', self.body(), origin=ORIGIN)[0], 401)
        auth = {'Authorization': 'Bearer ' + session['token']}
        self.assertEqual(self.request('POST', '/api/bridge/snapshot', self.body(), origin=OTHER_ORIGIN, headers=auth)[0], 403)
        self.assertEqual(self.request('POST', '/api/bridge/snapshot', self.body(), origin=ORIGIN, headers=auth)[0], 202)

    def test_duplicate_json_keys_fail_and_bound_import_is_rejected(self):
        self.pair()
        auth = {'Authorization': 'Bearer ' + self.token}
        self.assertEqual(self.request('POST', '/api/bridge/status', b'{"state":"source_closed","state":"connected"}', origin=ORIGIN, headers=auth)[0], 400)
        self.bridge.snapshot(ORIGIN, self.token, self.body())
        candidate = self.bridge.status()['candidate']['id']
        self.assertEqual(self.request('POST', '/api/bridge/approve', {'candidateId': candidate})[0], 200)
        before = self.state_bytes()
        body = {'sourceId': SOURCE_ID, 'sourceName': 'SYNTHETIC.json',
            'sourceText': json.dumps(native_contract_fixture())}
        self.assertEqual(self.request('POST', '/api/import', body)[0], 409)
        _, _, view = self.request('GET', '/api/view?mode=real')
        self.assertEqual(view['snapshotTransport'], 'authenticated_browser_polling')
        self.assertFalse(view['tasks'][0]['visualAssessment']['stale'])
        self.assertEqual(self.state_bytes(), before)
        self.assertEqual(self.request('POST', '/api/bridge/disconnect', {})[0], 200)
        self.assertEqual(self.request('POST', '/api/bridge/snapshot', self.body(), origin=ORIGIN, headers=auth)[0], 403)
        self.assertEqual(self.request('POST', '/api/import', body)[0], 409)

    def test_approved_state_write_failure_recovers_without_expiring_old_candidate(self):
        self.pair()
        _, result = self.bridge.snapshot(ORIGIN, self.token, self.body())
        candidate_id = result['status']['candidate']['id']
        before = self.state_bytes()
        annotation_bytes = (self.data / 'real-annotations.json').read_bytes()
        original_write = bridge_module.atomic_json

        def fail_state_write(path, value):
            if Path(path).name == 'real-state.json':
                raise OSError('SYNTHETIC disk write failure')
            return original_write(path, value)

        with patch.object(bridge_module, 'atomic_json', side_effect=fail_state_write):
            status, _, result = self.request('POST', '/api/bridge/approve', {'candidateId': candidate_id})
        self.assertEqual(status, 500)
        self.assertEqual(self.state_bytes(), before)
        self.assertEqual((self.data / 'real-annotations.json').read_bytes(), annotation_bytes)
        self.assertTrue(self.bridge.status()['boundAccount'])
        self.assertEqual(self.bridge.status()['state'], 'source_error')
        self.assertIsNone(self.bridge.status()['lastChangedAt'])

        self.tick()
        auth = {'Authorization': 'Bearer ' + self.token}
        status, _, result = self.request('POST', '/api/bridge/snapshot', self.body(), origin=ORIGIN, headers=auth)
        self.assertEqual(status, 200, result)
        self.assertEqual(result['status']['state'], 'connected')
        self.assertIsNone(result['status']['candidate'])
        self.assertIsNone(self.bridge.pending)
        recovered = self.state_bytes()
        self.assertNotEqual(recovered, before)
        self.assertEqual((self.data / 'real-annotations.json').read_bytes(), annotation_bytes)
        # Keep valid successful heartbeats while crossing the old 5-minute
        # candidate deadline, so the independent 90-second timeout is not involved.
        for _ in range(6):
            self.tick(60)
            status, _, result = self.request('POST', '/api/bridge/snapshot', self.body(), origin=ORIGIN, headers=auth)
            self.assertEqual(status, 200)
            self.assertFalse(result['changed'])
            self.assertEqual(result['status']['state'], 'connected')
            self.assertIsNone(result['status']['candidate'])
        self.assertEqual(self.state_bytes(), recovered)
        self.assertEqual(self.bridge.status()['state'], 'connected')

    def test_remembered_revoke_disk_failure_returns_500_without_false_success_or_new_code(self):
        code = self.bridge.start_pairing(True)['code']
        token = self.bridge.claim(ORIGIN, {'code': code})['token']
        _, result = self.bridge.snapshot(ORIGIN, token, self.body())
        self.bridge.approve({'candidateId': result['status']['candidate']['id']})
        original = self.bridge.device_path.read_bytes()
        for endpoint in ('revoke', 'disconnect', 'pairing'):
            kwargs = {'origin': ORIGIN, 'headers': {'Authorization': 'Bearer ' + token}} if endpoint == 'revoke' else {}
            body = {'rememberDevice': True} if endpoint == 'pairing' else {}
            with patch.object(bridge_module.os, 'replace', side_effect=OSError('SYNTHETIC revoke failure')):
                status, _, result = self.request('POST', '/api/bridge/' + endpoint, body, **kwargs)
            self.assertEqual(status, 500)
            self.assertNotIn('code', result)
            self.assertNotIn('disconnected', result)
            self.assertTrue(self.bridge.status()['paired'])
            self.assertTrue(self.bridge.status()['deviceRemembered'])
            self.assertEqual(self.bridge.device_path.read_bytes(), original)
            self.assertIsNone(self.bridge.pair)
        self.bridge.disconnect()
        self.expect_error(401, BrowserBridge(self.data).authorize, ORIGIN, token)


class RememberedDeviceContracts(BridgeFixture):
    def pair_remembered(self):
        code = self.bridge.start_pairing(remember_device=True)['code']
        result = self.bridge.claim(ORIGIN, {'code': code})
        self.token = result['token']
        self.assertTrue(result['remembered'])
        self.assertIsNone(result['expiresAt'])
        return result

    def accept_remembered(self):
        self.pair_remembered()
        status, result = self.bridge.snapshot(ORIGIN, self.token, self.body())
        if status == 202:
            self.bridge.approve({'candidateId': result['status']['candidate']['id']})
        return self.token

    def restarted(self):
        return BrowserBridge(self.data, clock=lambda: self.now)

    def test_first_account_is_not_persisted_until_approved_then_restores_only_paired(self):
        annotation_bytes = (self.data / 'real-annotations.json').read_bytes()
        result = self.pair_remembered()
        self.assertFalse(result['deviceRemembered'])
        self.assertFalse(self.bridge.device_path.exists())
        self.expect_error(401, self.restarted().check, ORIGIN, self.token, {})
        _, result = self.bridge.snapshot(ORIGIN, self.token, self.body())
        self.assertFalse(self.bridge.device_path.exists())
        self.assertTrue(result['status']['remembered'])
        self.assertFalse(result['status']['deviceRemembered'])
        self.bridge.approve({'candidateId': result['status']['candidate']['id']})
        self.assertTrue(self.bridge.status()['deviceRemembered'])
        restarted = self.restarted()
        result = restarted.check(ORIGIN, self.token, {})
        self.assertTrue(result['remembered'])
        self.assertTrue(result['deviceRemembered'])
        self.assertEqual(result['status']['state'], 'paired')
        for field in ('lastCapturedAt', 'lastReceivedAt', 'lastChangedAt', 'lastContactAt'):
            self.assertIsNone(result['status'][field])
        self.assertEqual((self.data / 'real-annotations.json').read_bytes(), annotation_bytes)

    def test_approved_account_claim_persists_private_bound_hash_and_survives_24_hours(self):
        self.accept()
        before = self.state_bytes()
        result = self.pair_remembered()
        self.assertTrue(result['deviceRemembered'])
        path = self.bridge.device_path
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        text = path.read_text()
        record = json.loads(text)
        self.assertNotIn(self.token, text)
        self.assertNotIn(self.token, repr(self.bridge.__dict__))
        self.assertNotEqual(record['tokenHash'], bridge_module.secret_hash(self.token))
        self.assertEqual(record['sourceUrl'], SOURCE_URL)
        self.assertEqual(record['extensionOrigin'], ORIGIN)
        self.assertEqual(record['sourceId'], SOURCE_ID)
        self.tick(10 * 24 * 3600)
        self.restarted().authorize(ORIGIN, self.token)
        self.assertEqual(self.state_bytes(), before)

    def test_regular_session_is_still_memory_only_and_expires_in_24_hours(self):
        self.accept()
        self.bridge.disconnect()
        code = self.bridge.start_pairing(remember_device=False)['code']
        result = self.bridge.claim(ORIGIN, {'code': code})
        self.assertFalse(result['remembered'])
        self.assertFalse(result['deviceRemembered'])
        self.assertIsNotNone(result['expiresAt'])
        self.expect_error(401, self.restarted().authorize, ORIGIN, result['token'])
        self.tick(24 * 3600)
        self.expect_error(401, self.bridge.authorize, ORIGIN, result['token'])

    def test_each_revoke_path_persists_no_secret_tombstone_and_old_token_never_recovers(self):
        for action in ('disconnect', 'revoke', 'new_pair'):
            with self.subTest(action=action):
                token = self.accept_remembered()
                if action == 'disconnect':
                    self.bridge.disconnect()
                elif action == 'revoke':
                    self.bridge.revoke(ORIGIN, token, {})
                else:
                    self.bridge.start_pairing(True)
                tombstone = observer.read_json(self.bridge.device_path)
                self.assertEqual(tombstone['state'], 'revoked')
                self.assertNotIn('tokenHash', tombstone)
                self.assertNotIn(token, self.bridge.device_path.read_text())
                self.assertFalse(self.bridge.status()['deviceRemembered'])
                self.expect_error(401, self.bridge.authorize, ORIGIN, token)
                self.expect_error(401, self.restarted().authorize, ORIGIN, token)
                self.tick()

    def test_check_and_revoke_require_exact_origin_token_and_empty_body(self):
        self.accept_remembered()
        before = self.state_bytes()
        status_before = self.bridge.status()
        self.tick(20)
        self.bridge.check(ORIGIN, self.token, {})
        for field in ('lastCapturedAt', 'lastReceivedAt', 'lastChangedAt', 'lastContactAt'):
            self.assertEqual(self.bridge.status()[field], status_before[field])
        for operation in (self.bridge.check, self.bridge.revoke):
            self.expect_error(403, operation, OTHER_ORIGIN, self.token, {})
            self.expect_error(401, operation, ORIGIN, 'wrong', {})
            self.expect_error(400, operation, ORIGIN, self.token, {'unexpected': True})
        self.assertEqual(self.state_bytes(), before)
        self.assertTrue(self.restarted().status()['deviceRemembered'])

    def test_restored_session_rejects_changed_account_and_preserves_scores(self):
        self.accept_remembered()
        before = self.state_bytes()
        annotation_bytes = (self.data / 'real-annotations.json').read_bytes()
        restarted = self.restarted()
        self.tick()
        other = copy.deepcopy(self.rows)
        other[0]['userId'] = 'SYNTHETIC-ACCOUNT-SWITCH'
        self.expect_error(409, restarted.snapshot, ORIGIN, self.token, self.body(other))
        self.assertEqual(self.state_bytes(), before)
        self.assertEqual((self.data / 'real-annotations.json').read_bytes(), annotation_bytes)

    def test_bad_schema_source_account_dates_or_plaintext_field_fail_closed_and_can_repair(self):
        self.accept_remembered()
        path = self.bridge.device_path
        original = json.loads(path.read_text())
        for key, value in [('version', True), ('format', 'other'), ('sourceUrl', SOURCE_URL + '/other'),
            ('sourceId', 'zzz-to-do:other'), ('accountHash', '0' * 64), ('tokenHash', 'bad'),
            ('extensionOrigin', 'https://example.invalid'), ('createdAt', '2026-02-30T00:00:00Z'),
            ('token', 'SYNTHETIC forbidden plaintext field')]:
            with self.subTest(key=key):
                bad = dict(original); bad[key] = value
                path.write_text(json.dumps(bad))
                restored = self.restarted()
                self.assertFalse(restored.status()['paired'])
                self.assertFalse(restored.status()['deviceRemembered'])
                self.assertEqual(restored.status()['deviceWarning'], bridge_module.INVALID_DEVICE_WARNING)
                self.expect_error(401, restored.authorize, ORIGIN, self.token)
        for text in ('{broken', '{"format":"x","format":"x"}', '[]'):
            path.write_text(text)
            self.assertFalse(self.restarted().status()['paired'])
        repaired = self.restarted()
        repaired.start_pairing(True)
        self.assertEqual(observer.read_json(path)['state'], 'revoked')
        self.assertIsNone(repaired.status()['deviceWarning'])

    def test_valid_origin_tampering_cannot_rebind_existing_token(self):
        self.accept_remembered()
        record = observer.read_json(self.bridge.device_path)
        record['extensionOrigin'] = OTHER_ORIGIN
        self.bridge.device_path.write_text(json.dumps(record))
        restored = self.restarted()
        self.expect_error(403, restored.authorize, ORIGIN, self.token)
        self.expect_error(401, restored.authorize, OTHER_ORIGIN, self.token)

    def test_unsafe_permissions_and_symlinks_fail_closed_without_touching_symlink_target(self):
        self.accept_remembered()
        path = self.bridge.device_path
        for mode in (0o644, 0o640, 0o400):
            path.chmod(mode)
            restored = self.restarted()
            self.assertFalse(restored.status()['deviceRemembered'])
            self.assertIsNotNone(restored.status()['deviceWarning'])
        path.chmod(0o600)
        outside = Path(self.tmp.name) / 'SYNTHETIC-grant-target.json'
        outside.write_bytes(path.read_bytes())
        outside.chmod(0o600)
        original = outside.read_bytes()
        path.unlink(); path.symlink_to(outside)
        restored = self.restarted()
        self.assertFalse(restored.status()['paired'])
        restored.start_pairing(True)
        self.assertFalse(path.is_symlink())
        self.assertEqual(outside.read_bytes(), original)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_revoke_or_repair_io_failure_never_claims_success_or_reactivates_after_false_disconnect(self):
        self.accept_remembered()
        original = self.bridge.device_path.read_bytes()
        operations = (self.bridge.disconnect, lambda: self.bridge.revoke(ORIGIN, self.token, {}),
            lambda: self.bridge.start_pairing(True))
        for operation in operations:
            with self.subTest(operation=operation), patch.object(bridge_module.os, 'replace', side_effect=OSError('SYNTHETIC denied replace')):
                with self.assertRaises(OSError): operation()
            self.assertTrue(self.bridge.status()['paired'])
            self.assertTrue(self.bridge.status()['deviceRemembered'])
            self.assertEqual(self.bridge.device_path.read_bytes(), original)
            self.assertIsNone(self.bridge.pair)
            self.assertEqual(self.bridge.status()['deviceWarning'], bridge_module.DEVICE_IO_WARNING)
            self.restarted().authorize(ORIGIN, self.token)
        self.bridge.disconnect()
        self.expect_error(401, self.restarted().authorize, ORIGIN, self.token)

    def test_claim_persistence_failure_returns_no_success_and_same_code_can_retry(self):
        self.accept()
        code = self.bridge.start_pairing(True)['code']
        with patch.object(bridge_module.os, 'fsync', side_effect=OSError('SYNTHETIC sync failure')):
            with self.assertRaises(OSError): self.bridge.claim(ORIGIN, {'code': code})
        self.assertIsNone(self.bridge.session)
        self.assertIsNotNone(self.bridge.pair)
        self.assertFalse(self.bridge.status()['deviceRemembered'])
        self.assertFalse(self.restarted().status()['paired'])
        self.assertEqual(list(self.data.glob('.bridge-device-*.tmp')), [])
        result = self.bridge.claim(ORIGIN, {'code': code})
        self.restarted().authorize(ORIGIN, result['token'])

    def test_approval_grant_write_failure_can_retry_without_score_change_or_false_success(self):
        self.pair_remembered()
        annotation_bytes = (self.data / 'real-annotations.json').read_bytes()
        _, result = self.bridge.snapshot(ORIGIN, self.token, self.body())
        candidate = result['status']['candidate']['id']
        original_replace = bridge_module.os.replace
        def fail_grant(source, destination):
            if Path(destination) == self.bridge.device_path:
                raise OSError('SYNTHETIC grant write failure')
            return original_replace(source, destination)
        with patch.object(bridge_module.os, 'replace', side_effect=fail_grant):
            with self.assertRaises(OSError): self.bridge.approve({'candidateId': candidate})
        self.assertFalse(self.bridge.status()['deviceRemembered'])
        self.assertFalse(self.restarted().status()['paired'])
        self.assertEqual((self.data / 'real-annotations.json').read_bytes(), annotation_bytes)
        self.tick()
        status, result = self.bridge.snapshot(ORIGIN, self.token, self.body())
        self.assertEqual(status, 200)
        self.assertTrue(result['status']['deviceRemembered'])
        self.assertIsNone(result['status']['candidate'])
        self.restarted().authorize(ORIGIN, self.token)


if __name__ == '__main__':
    unittest.main()

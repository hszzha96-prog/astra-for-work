"""Display-date references; all mutable fixtures live in memory or temp folders."""
import copy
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
import display_dates as dates
import observer
import server
from test_annotations import simulation_state


def view_fixture():
    view = observer.make_view(simulation_state())
    view['tasks'][0]['title'] = '模拟日期引用任务（不是实际待办）'
    return view


def ledger_fixture(view):
    return {'schemaVersion': 1, 'revision': 1, 'sourceId': view['sourceId'],
        'sourceKind': view['sourceKind'], 'purpose': 'display_date_reference', 'entries': [{
            'sourceTaskId': view['tasks'][0]['sourceTaskId'], 'titleAtAssignment': view['tasks'][0]['title'],
            'taskDate': '2025-01-22', 'dateBasis': dates.DATE_BASIS, 'dateBasisLabel': dates.DATE_BASIS_LABEL,
            'assignedAt': '2025-01-27T16:01:00.000Z', 'assignedDateSgt': '2025-01-28',
            'note': '模拟测试的明确日期约定，可以调整；不是截止或创建日期。'}]}


class DisplayDateContracts(unittest.TestCase):
    def test_absent_sidecar_does_not_infer_from_title_creation_or_deadline(self):
        view = view_fixture(); before = copy.deepcopy(view)
        result = dates.enrich_display_dates(view)
        self.assertIsNone(result['tasks'][0]['displayDate'])
        self.assertEqual(result['displayDatesRevision'], 0)
        self.assertEqual(view, before)

    def test_reference_is_pure_and_never_overwrites_source_or_research(self):
        view = view_fixture(); ledger = ledger_fixture(view)
        before_view = copy.deepcopy(view); before_ledger = copy.deepcopy(ledger)
        result = dates.enrich_display_dates(view, ledger)
        display = result['tasks'][0]['displayDate']
        self.assertEqual(display['taskDate'], '2025-01-22')
        self.assertFalse(display['stale'])
        self.assertEqual(display['dateBasisLabel'], dates.DATE_BASIS_LABEL)
        for key in ('createdAt', 'createdDateSgt', 'dueDate', 'raw', 'firstResearchScore', 'researchEligible', 'blindLabel'):
            self.assertEqual(result['tasks'][0][key], before_view['tasks'][0][key])
        self.assertNotEqual(display['taskDate'], result['tasks'][0]['createdDateSgt'])
        self.assertEqual(view, before_view); self.assertEqual(ledger, before_ledger)

    def test_invalid_calendar_date_and_unzoned_assignment_rejected(self):
        view = view_fixture()
        for field, value in (('taskDate', '2026-02-30'), ('taskDate', '2026-2-3'),
                             ('taskDate', None), ('taskDate', '2025-01-22T00:00:00Z'),
                             ('assignedAt', '2025-01-27T16:01:00'), ('assignedDateSgt', '2026-02-30')):
            ledger = ledger_fixture(view); ledger['entries'][0][field] = value
            with self.subTest(field=field, value=value), self.assertRaises(dates.DisplayDateError):
                dates.enrich_display_dates(view, ledger)

    def test_assignment_singapore_day_is_verified(self):
        view = view_fixture(); ledger = ledger_fixture(view)
        ledger['entries'][0]['assignedDateSgt'] = '2025-01-27'
        with self.assertRaises(dates.DisplayDateError): dates.enrich_display_dates(view, ledger)

    def test_different_source_or_source_kind_cannot_merge(self):
        view = view_fixture()
        for field, value in (('sourceId', 'demo:other'), ('sourceKind', 'native_export'), ('purpose', 'due_date')):
            ledger = ledger_fixture(view); ledger[field] = value
            with self.subTest(field=field), self.assertRaises(dates.DisplayDateError):
                dates.enrich_display_dates(view, ledger)

    def test_duplicate_stable_id_and_misleading_basis_rejected(self):
        view = view_fixture(); ledger = ledger_fixture(view)
        ledger['entries'].append(copy.deepcopy(ledger['entries'][0]))
        with self.assertRaises(dates.DisplayDateError): dates.enrich_display_dates(view, ledger)
        ledger = ledger_fixture(view); ledger['entries'][0]['dateBasis'] = 'createdAt'
        with self.assertRaises(dates.DisplayDateError): dates.enrich_display_dates(view, ledger)

    def test_title_change_marks_date_stale_without_losing_original_reference(self):
        view = view_fixture(); ledger = ledger_fixture(view)
        view['tasks'][0]['title'] = '改名后还需用户重新确认日期'
        result = dates.enrich_display_dates(view, ledger)
        display = result['tasks'][0]['displayDate']
        self.assertTrue(display['stale'])
        self.assertEqual(display['taskDate'], '2025-01-22')
        self.assertIn('标题', display['staleReason'])
        self.assertEqual(len(result['displayDateWarnings']), 1)

    def test_operational_state_changes_keep_date_reference_valid(self):
        view = view_fixture(); ledger = ledger_fixture(view)
        view['tasks'][0].update(status='completed', completedAt='2025-01-27T12:00:00Z', scheduledToday=False,
            todayPriority=99, updatedAt='2025-01-27T12:00:00Z')
        self.assertFalse(dates.enrich_display_dates(view, ledger)['tasks'][0]['displayDate']['stale'])

    def test_unknown_id_does_not_manufacture_tasks(self):
        view = view_fixture(); ledger = ledger_fixture(view)
        ledger['entries'][0]['sourceTaskId'] = 'missing-synthetic-task'
        result = dates.enrich_display_dates(view, ledger)
        self.assertEqual(len(result['tasks']), len(view['tasks']))
        self.assertIsNone(result['tasks'][0]['displayDate'])
        self.assertEqual(len(result['displayDateWarnings']), 1)

    def test_http_get_merges_sidecar_without_writing_or_exposing_a_write_endpoint(self):
        with tempfile.TemporaryDirectory(prefix='starlink-date-contract-') as folder:
            data = Path(folder)
            state = simulation_state(); view = observer.make_view(state); ledger = ledger_fixture(view)
            observer.atomic_json(data / 'simulation-state.json', state)
            observer.atomic_json(data / 'simulation-display-dates.json', ledger)
            before = {path.name: path.read_bytes() for path in data.iterdir()}
            with patch.object(server, 'DATA', data):
                httpd = server.HTTPServer(('127.0.0.1', 0), server.Handler)
                thread = threading.Thread(target=httpd.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True)
                thread.start()
                connection = http.client.HTTPConnection('127.0.0.1', httpd.server_port, timeout=3)
                host = f'127.0.0.1:{httpd.server_port}'
                try:
                    connection.request('GET', '/api/view?mode=simulation', headers={'Host': host})
                    response = connection.getresponse(); result = json.loads(response.read())
                    self.assertEqual(response.status, 200)
                    self.assertEqual(result['tasks'][0]['displayDate']['taskDate'], '2025-01-22')
                    self.assertEqual(result['displayDatesRevision'], 1)
                    connection.request('POST', '/api/display-dates', body='{}', headers={'Host': host,
                        'Origin': f'http://{host}', 'X-Starlink-Local': '1', 'Content-Type': 'application/json'})
                    response = connection.getresponse(); response.read()
                    self.assertEqual(response.status, 404)
                finally:
                    connection.close(); httpd.shutdown(); httpd.server_close(); thread.join(timeout=2)
            self.assertEqual({path.name: path.read_bytes() for path in data.iterdir()}, before)


if __name__ == '__main__':
    unittest.main()

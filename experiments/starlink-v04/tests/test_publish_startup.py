"""Clean install and existing-data preservation using synthetic temp installs."""
import json
from pathlib import Path
import select
import shutil
import subprocess
import sys
import tempfile
import unittest
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / 'tests'))
import annotations
import observer
from test_annotations import confirmation
from test_display_dates import ledger_fixture
from test_server import native_contract_fixture


class CleanInstallContracts(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='starlink-SYNTHETIC-install-')
        self.addCleanup(self.tmp.cleanup)
        self.app = Path(self.tmp.name)
        for name in ('server.py', 'bridge.py', 'observer.py', 'annotations.py', 'display_dates.py'):
            shutil.copyfile(ROOT / name, self.app / name)

    def start(self):
        process = subprocess.Popen([sys.executable, '-B', str(self.app / 'server.py'), '--port', '0'],
            cwd=self.app, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.addCleanup(self.stop, process)
        self.assertTrue(select.select([process.stdout], [], [], 5)[0], 'temporary server did not start')
        line = process.stdout.readline()
        self.assertIn('http://127.0.0.1:', line)
        self.port = int(line.rsplit(':', 1)[1].strip())
        self.assertGreater(self.port, 0)

    def stop(self, process):
        process.terminate()
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            process.kill(); process.wait(timeout=3)
        process.stdout.close(); process.stderr.close()

    def get(self, endpoint):
        with urlopen(f'http://127.0.0.1:{self.port}' + endpoint, timeout=3) as response:
            self.assertEqual(response.status, 200)
            return json.loads(response.read())

    def test_fresh_main_process_starts_empty_without_copying_demo_or_credentials(self):
        self.start()
        status = self.get('/api/bridge/status')
        self.assertEqual(status['state'], 'disconnected')
        self.assertFalse(status['paired'])
        self.assertFalse(status['boundAccount'])
        self.assertFalse(status['deviceRemembered'])
        for mode in ('real', 'simulation', 'legacy'):
            view = self.get('/api/view?mode=' + mode)
            self.assertEqual(view['tasks'], [])
            self.assertEqual(view['events'], [])
        self.assertEqual({path.name for path in (self.app / 'data').iterdir()}, {'.starlink-writer.lock'})

    def test_existing_source_scores_and_previous_date_label_stay_byte_identical(self):
        data = self.app / 'data'
        state = observer.import_snapshot(native_contract_fixture(), source_id='zzz-to-do:synthetic-install')
        body = confirmation(state); body['mode'] = 'real'
        scores, _ = annotations.confirm_assessment(body, state)
        dates = ledger_fixture(observer.make_view(state))
        dates['entries'][0]['dateBasisLabel'] = '任务标注日期（本轮对话约定）'
        for name, value in (('real-state.json', state), ('real-annotations.json', scores), ('real-display-dates.json', dates)):
            observer.atomic_json(data / name, value)
        original = {path.name: path.read_bytes() for path in data.glob('*.json')}
        self.start()
        view = self.get('/api/view?mode=real')
        self.assertEqual(len(view['tasks']), 1)
        self.assertFalse(view['tasks'][0]['visualAssessment']['stale'])
        self.assertFalse(view['tasks'][0]['displayDate']['stale'])
        self.assertIsNone(view['tasks'][0]['firstResearchScore'])
        self.assertIsNone(view['tasks'][0]['blindLabel'])
        self.assertEqual({path.name: path.read_bytes() for path in data.glob('*.json')}, original)


if __name__ == '__main__':
    unittest.main()

"""Synthetic local-only fixture for JS/Python restart interoperability tests.

Every server process uses the same TemporaryDirectory. No real data, Chrome
profile, source website, production account or real credential is accessed.
"""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / 'tests'))
import observer
import annotations
from test_server import native_contract_fixture
from test_annotations import confirmation

CHILD = '''import json,sys
from pathlib import Path
import server
server.DATA=Path(sys.argv[1])
with server.StateFileLock(server.DATA):
    receiver=server.HTTPServer(('127.0.0.1',0),server.Handler)
    print(json.dumps({'port':receiver.server_port}),flush=True)
    receiver.serve_forever()
'''


def main():
    child = None
    with tempfile.TemporaryDirectory(prefix='starlink-SIMULATED-restart-') as tmp:
        data = Path(tmp) / 'data'
        data.mkdir()
        seed = native_contract_fixture()
        seed['tasks'][0]['title'] = 'SIMULATED ONLY - remembered-device restart'
        state = observer.import_snapshot(seed, source_id='zzz-to-do:simulated-restart')
        body = confirmation(state)
        body['mode'] = 'real'
        ledger, _ = annotations.confirm_assessment(body, state)
        observer.atomic_json(data / 'real-state.json', state)
        observer.atomic_json(data / 'real-annotations.json', ledger)
        seed['tasks'][0]['userId'] = 'SIMULATED-DEVICE-TEST-ACCOUNT'

        def emit(value):
            print(json.dumps(value), flush=True)

        def start():
            nonlocal child
            child = subprocess.Popen([sys.executable, '-c', CHILD, str(data)],
                cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            line = child.stdout.readline()
            if not line:
                raise RuntimeError('Synthetic receiver failed: ' + child.stderr.read())
            return json.loads(line)

        def stop():
            nonlocal child
            if child is not None:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=5)
                child.stdout.close()
                child.stderr.close()
                child = None

        try:
            emit({**start(), 'tasks': seed['tasks'], 'simulation': True})
            for line in sys.stdin:
                command = json.loads(line).get('command')
                if command == 'restart':
                    stop()
                    emit(start())
                elif command == 'inspect':
                    saved = observer.read_json(data / 'real-state.json')
                    grant = data / 'bridge-device.json'
                    emit({'annotationsSha256': hashlib.sha256((data / 'real-annotations.json').read_bytes()).hexdigest(),
                        'status': saved['tasks'][0]['status'],
                        'researchScore': saved['tasks'][0]['firstResearchScore'],
                        'grantExists': grant.exists(),
                        'grantPermissions': oct(grant.stat().st_mode & 0o777) if grant.exists() else None})
                elif command == 'quit':
                    emit({'stopped': True})
                    break
                else:
                    raise ValueError('Unsupported fixture command')
        finally:
            stop()


if __name__ == '__main__':
    main()

"""Operational assessment contracts using simulated tasks only."""
import copy
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import annotations as ann
import observer
from test_observer import snapshot


def simulation_state(payload=None, previous=None):
    return observer.import_snapshot(payload or snapshot(), previous,
        source_id='demo:annotation-contract', source_kind='simulation')


def confirmation(state, *, revision=0, key='synthetic-confirmation-001'):
    task = state['tasks'][0]
    return {'mode': 'simulation', 'sourceId': state['sourceId'], 'sourceTaskId': task['sourceTaskId'],
        'expectedContentHash': task['contentHash'], 'expectedRevision': revision,
        'idempotencyKey': key, 'confirmed': True,
        'assessment': {'deliverable': '模拟交付物，仅供协议验证', 'sector': 'study',
            'u': 2, 'i': 1, 'b': 0, 'goal': '模拟目标', 'blockedNextStep': '', 'notes': ''}}


class AssessmentContracts(unittest.TestCase):
    def test_confirm_is_sidecar_only_preserving_all_source_and_research_values(self):
        state = simulation_state(); original = copy.deepcopy(state)
        with patch.object(ann, 'utc_now', return_value='2025-01-27T16:01:00.000Z'):
            ledger, response = ann.confirm_assessment(confirmation(state), state)
        self.assertEqual(state, original)
        latest = response['annotation']['latest']
        self.assertEqual(latest['confirmedAt'], '2025-01-27T16:01:00.000Z')
        self.assertEqual(latest['confirmedDateSgt'], '2025-01-28')
        self.assertEqual((latest['orbitA'], latest['orbitB'], latest['displayOrbit'], latest['sectorAngle']), (4, 5, 5, 90))
        self.assertEqual(latest['purpose'], 'operational_current')
        self.assertFalse(latest['pairedResearchEligible'])
        view = ann.enrich_view(observer.make_view(state), ledger)
        self.assertFalse(view['tasks'][0]['visualAssessment']['stale'])
        for field in ('raw', 'firstResearchScore', 'blindLabel', 'researchEligible', 'rawHistory'):
            self.assertEqual(view['tasks'][0][field], original['tasks'][0][field])
        self.assertEqual(view['summary']['researchEligible'], 0)

    def test_all_32_score_combinations_retain_exact_a_b_formulas(self):
        state = simulation_state()
        for u in range(4):
            for i in range(4):
                for b in range(2):
                    with self.subTest(u=u, i=i, b=b):
                        body = confirmation(state); body['assessment'].update(u=u, i=i, b=b,
                            blockedNextStep='模拟阻塞下一步' if b else '')
                        _, result = ann.confirm_assessment(body, state)
                        score = result['annotation']['latest']
                        self.assertEqual(score['orbitA'], 8 - (2*u+b))
                        self.assertEqual(score['orbitB'], 8 - (u+i+b))
                        self.assertTrue(1 <= score['displayOrbit'] <= 8)

    def test_no_default_scores_or_category_and_required_reasons(self):
        state = simulation_state()
        for field in ('deliverable', 'sector', 'u', 'i', 'b', 'goal'):
            body = confirmation(state); del body['assessment'][field]
            with self.subTest(field=field), self.assertRaises(ann.AnnotationError):
                ann.confirm_assessment(body, state)
        body = confirmation(state); body['assessment'].update(b=1, blockedNextStep='')
        with self.assertRaises(ann.AnnotationError): ann.confirm_assessment(body, state)
        for field, value in (('u', True), ('u', '2'), ('i', -1), ('b', 2), ('sector', 'unclear')):
            body = confirmation(state); body['assessment'][field] = value
            with self.subTest(field=field, value=value), self.assertRaises(ann.AnnotationError):
                ann.confirm_assessment(body, state)

    def test_no_client_timestamp_or_historical_research_override(self):
        state = simulation_state()
        for field in ('confirmedAt', 'firstResearchScore', 'blindLabel', 'purpose'):
            body = confirmation(state); body[field] = '2025-01-01T00:00:00Z'
            with self.subTest(field=field), self.assertRaises(ann.AnnotationError):
                ann.confirm_assessment(body, state)
        body = confirmation(state); body['assessment']['confirmedAt'] = '2025-01-01T00:00:00Z'
        with self.assertRaises(ann.AnnotationError): ann.confirm_assessment(body, state)

    def test_confirmation_must_be_explicit_boolean(self):
        state = simulation_state()
        for value in (None, False, 1, 'true'):
            body = confirmation(state); body['confirmed'] = value
            with self.subTest(value=value), self.assertRaises(ann.AnnotationError):
                ann.confirm_assessment(body, state)

    def test_first_confirmation_is_immutable_and_history_appends(self):
        state = simulation_state(); first, _ = ann.confirm_assessment(confirmation(state), state)
        before = copy.deepcopy(first)
        body = confirmation(state, revision=1, key='synthetic-confirmation-002')
        body['assessment']['u'] = 3
        second, result = ann.confirm_assessment(body, state, first)
        self.assertEqual(first, before)
        entry = result['annotation']
        self.assertEqual(entry['firstConfirmed'], before['annotations'][entry['id']]['firstConfirmed'])
        self.assertEqual(len(entry['history']), 2)
        self.assertEqual(entry['latest']['u'], 3)
        self.assertEqual(entry['revision'], 2)
        self.assertEqual(second['revision'], 2)

    def test_exact_retry_is_idempotent_but_reused_key_with_other_payload_conflicts(self):
        state = simulation_state(); body = confirmation(state)
        first, response = ann.confirm_assessment(body, state)
        duplicate, retry = ann.confirm_assessment(body, state, first)
        self.assertEqual(duplicate, first)
        self.assertTrue(retry['duplicate'])
        self.assertEqual(retry['annotation'], response['annotation'])
        body['assessment']['u'] = 3
        with self.assertRaises(ann.AnnotationError) as error: ann.confirm_assessment(body, state, first)
        self.assertEqual(error.exception.status, 409)

    def test_source_hash_and_annotation_revision_prevent_lost_updates(self):
        state = simulation_state(); ledger, _ = ann.confirm_assessment(confirmation(state), state)
        for change in ({'expectedContentHash': '0'*64, 'expectedRevision': 1}, {'expectedRevision': 0}):
            body = confirmation(state, key='fresh-key'); body.update(change)
            with self.subTest(change=change), self.assertRaises(ann.AnnotationError) as error:
                ann.confirm_assessment(body, state, ledger)
            self.assertEqual(error.exception.status, 409)

    def test_completion_reversal_and_priority_keep_same_assessment_usable(self):
        payload = snapshot(); state = simulation_state(payload)
        ledger, _ = ann.confirm_assessment(confirmation(state), state)
        original_first = copy.deepcopy(next(iter(ledger['annotations'].values()))['firstConfirmed'])
        payload['exportedAt'] = '2025-01-27T03:00:00Z'
        payload['tasks'][0].update(completedAt='2025-01-27T02:59:00Z', scheduledToday=False,
            todayPriority=9, status='waiting', updatedAt='2025-01-27T02:59:00Z')
        state = simulation_state(payload, state)
        complete = ann.enrich_view(observer.make_view(state), ledger)['tasks'][0]
        self.assertEqual(complete['status'], 'completed')
        self.assertFalse(complete['visualAssessment']['stale'])
        self.assertNotEqual(complete['contentHash'], complete['visualAssessment']['sourceContentHash'])
        payload['exportedAt'] = '2025-01-27T04:00:00Z'
        payload['tasks'][0].update(completedAt=None, updatedAt='2025-01-27T03:59:00Z')
        state = simulation_state(payload, state)
        reopen = ann.enrich_view(observer.make_view(state), ledger)['tasks'][0]
        self.assertEqual(reopen['status'], 'pending')
        self.assertFalse(reopen['visualAssessment']['stale'])
        self.assertEqual(reopen['visualAssessment']['displayOrbit'], 5)
        self.assertEqual(next(iter(ledger['annotations'].values()))['firstConfirmed'], original_first)

    def test_content_changes_require_reconfirmation_but_deletion_only_hides_star(self):
        state = simulation_state(); ledger, _ = ann.confirm_assessment(confirmation(state), state)
        for field in ann.BASIS_FIELDS:
            changed = copy.deepcopy(state); changed['tasks'][0][field] = 'changed content'
            with self.subTest(field=field):
                view = ann.enrich_view(observer.make_view(changed), ledger)
                self.assertTrue(view['tasks'][0]['visualAssessment']['stale'])
        deleted = copy.deepcopy(state); deleted['tasks'][0].update(deletedAt='2025-01-27T03:00:00Z', status='deleted')
        assessment = ann.enrich_view(observer.make_view(deleted), ledger)['tasks'][0]['visualAssessment']
        self.assertFalse(assessment['stale'])
        self.assertFalse(assessment['sourceAvailable'])

    def test_nonexistent_deleted_missing_and_cross_source_tasks_rejected(self):
        state = simulation_state()
        for mutation in ('deleted', 'missing', 'nonexistent', 'wrong_source', 'wrong_mode'):
            current = copy.deepcopy(state); body = confirmation(current)
            if mutation == 'deleted': current['tasks'][0]['deletedAt'] = '2025-01-27T03:00:00Z'
            if mutation == 'missing': current['tasks'][0]['presentInLatestSnapshot'] = False
            if mutation == 'nonexistent': body['sourceTaskId'] = 'nonexistent'
            if mutation == 'wrong_source': body['sourceId'] = 'demo:another'
            if mutation == 'wrong_mode': body['mode'] = 'real'
            with self.subTest(mutation=mutation), self.assertRaises(ann.AnnotationError):
                ann.confirm_assessment(body, current)


if __name__ == '__main__':
    unittest.main()

"""Deterministic simulated contract tests; no production mutations or credentials."""
import copy
import contextlib
import csv
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import observer as obs


def task(task_id="sim-task-001"):
    return {"id": task_id, "title": "模拟验证任务（不是真实工作记录）", "project": None,
            "dueDate": "2025-01-28", "nextStep": None, "notes": None, "link": None,
            "status": "backlog", "scheduledToday": True, "todayPriority": 3,
            "createdAt": "2025-01-26T16:00:00.000Z", "updatedAt": "2025-01-27T01:00:00.000Z",
            "completedAt": None, "deletedAt": None}


def snapshot(at="2025-01-27T02:00:00.000Z", rows=None):
    return {"format": "zzz-to-do-export", "version": 1, "dataKind": "simulation",
            "exportedAt": at, "timezone": "Asia/Singapore",
            "tasks": [task()] if rows is None else rows, "days": []}


def load(payload, state=None, **kwargs):
    return obs.import_snapshot(payload, state, source_id="demo:test", source_kind="simulation",
                               observed_at="2025-01-27T10:00:00.000Z", **kwargs)


class SnapshotContracts(unittest.TestCase):
    def test_first_observation_keeps_exact_identity_and_missing_score(self):
        raw = task(); raw["researchScore"] = {"u": 3, "i": 3, "b": 1}
        raw["unknownField"] = {"opaque": "preserve only"}
        s = load(snapshot(rows=[raw])); t = s["tasks"][0]
        self.assertEqual(t["id"], "demo:test::sim-task-001")
        self.assertEqual(t["raw"], raw)
        self.assertEqual(t["todayPriority"], 3)
        self.assertIsNone(t["firstResearchScore"])
        self.assertIsNone(t["blindLabel"])
        self.assertFalse(t["researchEligible"])
        self.assertEqual([e["kind"] for e in s["events"]], ["first_observed"])

    def test_singapore_midnight_has_distinct_original_and_local_date(self):
        self.assertEqual(obs.sgt_date("2025-01-26T15:59:59.999Z"), "2025-01-26")
        self.assertEqual(obs.sgt_date("2025-01-26T16:00:00.000Z"), "2025-01-27")
        t = load(snapshot())["tasks"][0]
        self.assertEqual(t["createdAt"], "2025-01-26T16:00:00.000Z")
        self.assertEqual(t["createdDateSgt"], "2025-01-27")

    def test_exact_duplicate_is_noop(self):
        p = snapshot(); s = load(p)
        self.assertEqual(load(p, s), s)

    def test_same_task_different_export_time_does_not_duplicate_events(self):
        s = load(snapshot())
        s2 = load(snapshot("2025-01-27T03:00:00.000Z"), s)
        self.assertEqual(s2["events"], s["events"])
        self.assertEqual(len(s2["imports"]), 2)
        self.assertEqual(len(s2["tasks"][0]["rawHistory"]), 1)

    def test_priority_change_without_updated_at_is_captured(self):
        s = load(snapshot()); p = snapshot("2025-01-27T03:00:00.000Z")
        p["tasks"][0]["todayPriority"] = 9
        s2 = load(p, s)
        self.assertEqual(s2["tasks"][0]["todayPriority"], 9)
        self.assertEqual(s2["tasks"][0]["updatedAt"], s["tasks"][0]["updatedAt"])
        self.assertEqual(s2["events"][-1]["changedFields"], ["todayPriority"])
        self.assertIsNone(s2["tasks"][0]["firstResearchScore"])

    def test_completion_reversal_keeps_original_timestamp_and_unknown_undo_time(self):
        initial = snapshot(); s = load(initial)
        complete = snapshot("2025-01-27T03:00:00.000Z")
        complete["tasks"][0].update(completedAt="2025-01-27T02:59:00.000Z", scheduledToday=False,
                                     updatedAt="2025-01-27T02:59:00.000Z")
        s = load(complete, s)
        completed = next(e for e in s["events"] if e["kind"] == "completed")
        self.assertEqual(completed["occurredAt"], "2025-01-27T02:59:00.000Z")
        undone = copy.deepcopy(complete); undone["exportedAt"] = "2025-01-27T04:00:00.000Z"
        undone["tasks"][0].update(completedAt=None, updatedAt="2025-01-27T03:59:00.000Z")
        s = load(undone, s)
        self.assertEqual(s["tasks"][0]["status"], "pending")
        self.assertFalse(s["tasks"][0]["scheduledToday"])
        reopened = next(e for e in s["events"] if e["kind"] == "reopened")
        self.assertIsNone(reopened["occurredAt"])
        self.assertEqual(reopened["observationWindow"], {"after": complete["exportedAt"], "through": undone["exportedAt"]})
        self.assertEqual(len(s["tasks"][0]["rawHistory"]), 3)

    def test_deletion_restoration_is_explicit(self):
        s = load(snapshot()); p = snapshot("2025-01-27T03:00:00.000Z")
        p["tasks"][0]["deletedAt"] = "2025-01-27T02:59:00.000Z"
        s = load(p, s); self.assertEqual(s["tasks"][0]["status"], "deleted")
        p["exportedAt"] = "2025-01-27T04:00:00.000Z"; p["tasks"][0]["deletedAt"] = None
        s = load(p, s)
        self.assertEqual(s["tasks"][0]["status"], "pending")
        self.assertIn("restored", [e["kind"] for e in s["events"]])

    def test_missing_task_never_becomes_deleted(self):
        s = load(snapshot()); s2 = load(snapshot("2025-01-27T03:00:00.000Z", []), s)
        self.assertEqual(len(s2["tasks"]), 1)
        self.assertEqual(s2["tasks"][0]["status"], "pending")
        self.assertFalse(s2["tasks"][0]["presentInLatestSnapshot"])
        self.assertEqual(s2["events"], s["events"])
        self.assertEqual(obs.make_view(s2)["summary"]["scheduledToday"], 0)

    def test_old_snapshot_rejected_without_mutating_state(self):
        s = load(snapshot("2025-01-27T03:00:00.000Z")); before = copy.deepcopy(s)
        with self.assertRaises(obs.ObserverError): load(snapshot(), s)
        self.assertEqual(before, s)

    def test_same_time_conflict_rejected(self):
        p = snapshot(); s = load(p); p["tasks"][0]["title"] = "模拟冲突"
        with self.assertRaises(obs.ObserverError): load(p, s)

    def test_duplicate_id_and_invalid_batch_are_atomic(self):
        s = load(snapshot()); before = copy.deepcopy(s)
        p = snapshot("2025-01-27T03:00:00.000Z", [task(), task()])
        with self.assertRaises(obs.ObserverError): load(p, s)
        p["tasks"][1] = task("second"); p["tasks"][1]["scheduledToday"] = "true"
        with self.assertRaises(obs.ObserverError): load(p, s)
        self.assertEqual(s, before)

    def test_simulation_cannot_enter_real_namespace(self):
        with self.assertRaises(obs.ObserverError): obs.import_snapshot(snapshot(), source_id="zzz-to-do:owner")
        with self.assertRaises(obs.ObserverError): obs.import_snapshot(snapshot(), source_id="zzz-to-do:owner", source_kind="simulation")
        p = snapshot(); del p["dataKind"]
        with self.assertRaises(obs.ObserverError): load(p)

    def test_accounts_and_source_kinds_cannot_mix(self):
        s = load(snapshot()); p = snapshot("2025-01-27T03:00:00.000Z")
        with self.assertRaises(obs.ObserverError):
            obs.import_snapshot(p, s, source_id="demo:other", source_kind="simulation")

    def test_date_timestamp_priority_boolean_validation(self):
        for field, bad in (("dueDate", "2026-02-30"), ("createdAt", "2025-01-26T16:00:00"),
                           ("completedAt", "yesterday"), ("todayPriority", True), ("todayPriority", 1000),
                           ("scheduledToday", 1), ("status", "done")):
            with self.subTest(field=field, bad=bad):
                p = snapshot(); p["tasks"][0][field] = bad
                with self.assertRaises(obs.ObserverError): load(p)

    def test_due_date_does_not_schedule_task(self):
        t = task(); t.update(scheduledToday=False, dueDate="2025-01-27")
        v = obs.make_view(load(snapshot(rows=[t])))
        self.assertEqual(v["summary"]["scheduledToday"], 0)
        self.assertIsNone(v["tasks"][0]["scheduledDateSgt"])

    def test_first_research_score_remains_immutable_if_already_retained(self):
        s = load(snapshot()); first = {"u": 1, "i": 2, "b": 0, "recordedAt": "2025-01-27T02:00:00.000Z"}
        s["tasks"][0]["firstResearchScore"] = first
        s["tasks"][0]["firstResearchScoreState"] = "retained_from_independent_research_ledger"
        p = snapshot("2025-01-27T03:00:00.000Z"); p["tasks"][0]["title"] = "模拟改名"
        result = load(p, s)
        self.assertEqual(result["tasks"][0]["firstResearchScore"], first)
        self.assertEqual(obs.make_view(result)["summary"]["researchEligible"], 0)

    def test_native_history_is_not_blind_label_and_missing_history_is_not_revoke(self):
        p = snapshot(); p["days"] = [{"date": "2025-01-27", "settled": True, "tomatoes": 0, "focusMinutes": 0,
            "tasks": [{"id": "sim-task-001", "title": "模拟历史完成", "project": None, "completedAt": "2025-01-27T01:30:00Z"}]}]
        s = load(p); p["exportedAt"] = "2025-01-27T03:00:00Z"; p["days"] = []
        s = load(p, s)
        self.assertEqual(len(s["sourceCompletions"]), 1)
        self.assertEqual(s["sourceCompletions"][0]["revocationKnowledge"], "not_available")
        self.assertNotIn("reopened", [e["kind"] for e in s["events"]])
        self.assertIsNone(s["tasks"][0]["blindLabel"])

    def test_duplicate_json_keys_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            p = Path(folder) / "invalid.json"; p.write_text('{"tasks":[],"tasks":[1]}')
            with self.assertRaises(obs.ObserverError): obs.read_json(p)

    def test_cli_never_overwrites_input(self):
        with tempfile.TemporaryDirectory() as folder:
            p = Path(folder) / "export.json"; obs.atomic_json(p, snapshot()); original = p.read_bytes()
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                obs.main(["import", "--input", str(p), "--state", str(p), "--view", str(Path(folder)/"view.json"),
                          "--source-id", "demo:test", "--source-kind", "simulation"])
            self.assertEqual(p.read_bytes(), original)

    def test_unknown_nonfinite_values_rejected(self):
        p = snapshot(); p["tasks"][0]["unknownField"] = float("nan")
        with self.assertRaises(obs.ObserverError): load(p)


class LegacyContracts(unittest.TestCase):
    def write_bundle(self, folder, *, ghost=False, bad_revoke=False):
        folder = Path(folder)
        task_row = {"task_id": "sim-legacy-task", "title_snapshot": "模拟历史任务", "project_snapshot": "",
            "due_date_snapshot": "", "status_raw_snapshot": "backlog", "scheduled_today_snapshot": "0",
            "today_priority_snapshot": "", "created_at_utc": "2025-01-24T01:00:00Z",
            "updated_at_utc": "2025-01-24T03:00:00Z", "completed_at_snapshot_utc": "", "deleted_at_snapshot_utc": ""}
        event_row = {"event_id": "sim-legacy-event", "date_sgt": "2025-01-24", "task_id": "ghost" if ghost else "sim-legacy-task",
            "title_at_completion": "模拟完成时标题", "project_at_completion": "", "completed_at_utc": "2025-01-24T02:00:00Z",
            "revoked_at_utc": "2025-01-24T01:30:00Z" if bad_revoke else "2025-01-24T03:00:00Z", "valid_at_export": "0"}
        for name, row in (("tasks_snapshot.csv", task_row), ("completion_events.csv", event_row)):
            with (folder / name).open("w", encoding="utf-8-sig", newline="") as stream:
                writer = csv.DictWriter(stream, fieldnames=list(row)); writer.writeheader(); writer.writerow(row)

    def test_legacy_keeps_date_precision_source_ids_and_revocation(self):
        with tempfile.TemporaryDirectory() as folder:
            self.write_bundle(folder)
            s = obs.import_legacy_bundle(folder, source_id="legacy:synthetic-contract",
                observed_at="2025-01-27T10:00:00Z", source_export_date="2025-01-26")
            self.assertIsNone(s["lastSnapshotAt"])
            self.assertIsNone(s["imports"][0]["source"]["exportedAt"])
            self.assertEqual(s["sourceExportDate"], "2025-01-26")
            self.assertEqual(s["sourceKind"], "legacy_export_unverified")
            self.assertEqual([e["kind"] for e in s["events"]], ["completed", "reopened"])
            self.assertEqual(s["events"][1]["occurredAt"], "2025-01-24T03:00:00Z")
            self.assertEqual(s["sourceCompletions"][0]["sourceEventId"], "sim-legacy-event")
            self.assertEqual(s["tasks"][0]["rawCsv"]["title_snapshot"], "模拟历史任务")
            self.assertIsNone(s["tasks"][0]["firstResearchScore"])
            self.assertEqual(obs.import_legacy_bundle(folder, s, source_id="legacy:synthetic-contract"), s)

    def test_legacy_never_creates_ghost_task(self):
        with tempfile.TemporaryDirectory() as folder:
            self.write_bundle(folder, ghost=True)
            with self.assertRaises(obs.ObserverError): obs.import_legacy_bundle(folder)

    def test_missing_legacy_export_date_remains_unknown(self):
        with tempfile.TemporaryDirectory() as folder:
            self.write_bundle(folder)
            state = obs.import_legacy_bundle(folder)
            self.assertEqual(state['sourceId'], 'zzz-to-do:legacy-local')
            self.assertIsNone(state['sourceExportDate'])
            self.assertIsNone(state['imports'][0]['source']['exportedAt'])
            self.assertIsNone(state['imports'][0]['source']['exportDateSgt'])
            self.assertIsNone(obs.make_view(state)['sourceExportDate'])

    def test_legacy_rejects_time_reversal(self):
        with tempfile.TemporaryDirectory() as folder:
            self.write_bundle(folder, bad_revoke=True)
            with self.assertRaises(obs.ObserverError): obs.import_legacy_bundle(folder)

    def test_legacy_source_files_cannot_be_overwritten(self):
        with tempfile.TemporaryDirectory() as folder:
            self.write_bundle(folder)
            raw = Path(folder) / "tasks_snapshot.csv"; before = raw.read_bytes()
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                obs.main(["legacy", "--bundle", folder, "--state", str(Path(folder) / "state.json"),
                          "--view", str(raw), "--source-id", "legacy:synthetic-contract"])
            self.assertEqual(raw.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()

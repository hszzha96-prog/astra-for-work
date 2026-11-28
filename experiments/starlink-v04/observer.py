#!/usr/bin/env python3
"""Local-only, read-only zzz to do snapshot observer. Python standard library only.

No network or source-write capability is present. A native JSON export is an
account-scoped snapshot, not an event stream. Source IDs must be kept stable and
must not be shared between accounts. Unknown task fields are retained as evidence
but are never interpreted as scores, labels, or external application state.
"""
from __future__ import annotations

import argparse
import copy
import csv
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import time
import fcntl
from datetime import datetime, date, timezone
from zoneinfo import ZoneInfo

SGT = ZoneInfo("Asia/Singapore")
SCHEMA_VERSION = 1
TASK_FIELDS = ("id", "title", "project", "dueDate", "nextStep", "notes", "link",
               "status", "scheduledToday", "todayPriority", "completedAt",
               "deletedAt", "createdAt", "updatedAt")
NULLABLE_TEXT = ("project", "nextStep", "notes", "link")
LIMITATIONS = [
    "本地导出快照同步；没有实时云端连接。",
    "两次导出之间的完成、撤销、再完成可能被覆盖；不虚构缺失事件。",
    "导出缺少账号标识，需为同一账号保持独立且稳定的来源名称。",
    "scheduledToday 只反映导出时的今日安排，不重构历史每日待办。",
    "源数据无首次科研评分与独立盲标；缺失保留空，不计入科研评价。",
    "快照中缺少某任务不代表删除；仅 deletedAt 是明确删除证据。",
]


class ObserverError(ValueError):
    """Invalid, ambiguous, stale, or cross-source input; no partial import occurs."""


def canonical(value):
    try:
        return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    except (TypeError, ValueError) as exc:
        raise ObserverError("输入含有无法保留的非 JSON 值") from exc


def digest(value):
    return hashlib.sha256(canonical(value).encode("utf-8")).hexdigest()


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_time(value, field="timestamp", nullable=False):
    if value is None and nullable:
        return None
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})", value):
        raise ObserverError(f"{field} 必须是含时区的 ISO 时间戳")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ObserverError(f"{field} 时间无效") from exc
    if parsed.tzinfo is None:
        raise ObserverError(f"{field} 缺少时区")
    return parsed


def sgt_date(value):
    return parse_time(value).astimezone(SGT).date().isoformat() if value else None


def parse_date(value, field="date", nullable=False):
    if value is None and nullable:
        return None
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        raise ObserverError(f"{field} 必须为 YYYY-MM-DD")
    try:
        date.fromisoformat(value)
    except ValueError as exc:
        raise ObserverError(f"{field} 日期无效") from exc
    return value


def validate_task(raw):
    if not isinstance(raw, dict):
        raise ObserverError("tasks 中每条记录必须为对象")
    for field in ("id", "title"):
        if not isinstance(raw.get(field), str) or not raw[field].strip():
            raise ObserverError(f"task.{field} 必须为非空字符串")
    if raw["id"] != raw["id"].strip():
        raise ObserverError("task.id 不允许前后空格，避免稳定 ID 歧义")
    if raw.get("status") not in ("backlog", "waiting"):
        raise ObserverError("task.status 仅允许 backlog/waiting")
    if type(raw.get("scheduledToday")) is not bool:
        raise ObserverError("task.scheduledToday 必须为布尔值")
    for field in NULLABLE_TEXT:
        if raw.get(field) is not None and not isinstance(raw[field], str):
            raise ObserverError(f"task.{field} 必须为字符串或空")
    priority = raw.get("todayPriority")
    if priority is not None and (type(priority) is not int or not 1 <= priority <= 999):
        raise ObserverError("todayPriority 必须为空或 1–999 整数；它不是科研评分")
    parse_date(raw.get("dueDate"), "task.dueDate", nullable=True)
    for field in ("createdAt", "updatedAt"):
        parse_time(raw.get(field), f"task.{field}")
    for field in ("completedAt", "deletedAt"):
        parse_time(raw.get(field), f"task.{field}", nullable=True)
    # Exercise JSON validation before any state is copied or mutated.
    canonical(raw)
    return {field: raw.get(field) for field in TASK_FIELDS}


def validate_days(days):
    if not isinstance(days, list):
        raise ObserverError("days 必须为数组")
    dates = set()
    for day in days:
        if not isinstance(day, dict):
            raise ObserverError("days 条目必须为对象")
        d = parse_date(day.get("date"), "days.date")
        if d in dates:
            raise ObserverError("days 中出现重复日期")
        dates.add(d)
        if type(day.get("settled")) is not bool or not isinstance(day.get("tasks"), list):
            raise ObserverError("days.settled/tasks 类型无效")
        for field in ("tomatoes", "focusMinutes"):
            value = day.get(field)
            if type(value) not in (int, float) or not 0 <= value < float("inf"):
                raise ObserverError(f"days.{field} 必须为非负有限数字")
        seen = set()
        for task in day["tasks"]:
            if not isinstance(task, dict) or not isinstance(task.get("id"), str) or not task["id"].strip():
                raise ObserverError("days.tasks.id 无效")
            if task["id"] in seen:
                raise ObserverError("同一 days 日期出现重复任务 ID")
            seen.add(task["id"])
            if not isinstance(task.get("title"), str):
                raise ObserverError("days.tasks.title 无效")
            if task.get("project") is not None and not isinstance(task["project"], str):
                raise ObserverError("days.tasks.project 无效")
            parse_time(task.get("completedAt"), "days.tasks.completedAt")
            if sgt_date(task["completedAt"]) != d:
                raise ObserverError("days 日期与完成时间的新加坡日期不一致")


def validate_state(state, source_id, source_kind):
    if state is None:
        return
    if not isinstance(state, dict) or state.get("schemaVersion") != SCHEMA_VERSION:
        raise ObserverError("观察器状态版本不兼容")
    if state.get("sourceId") != source_id or state.get("sourceKind") != source_kind:
        raise ObserverError("来源不匹配：真实、历史导出、模拟及不同账号必须分别保存")
    if not isinstance(state.get("tasks"), list) or not isinstance(state.get("events"), list):
        raise ObserverError("观察器状态结构损坏")


def new_state(source_id, source_kind):
    return {"schemaVersion": SCHEMA_VERSION, "sourceId": source_id,
            "sourceKind": source_kind, "timezone": "Asia/Singapore",
            "lastSnapshotAt": None, "lastSnapshotHash": None, "observedAt": None,
            "tasks": [], "events": [], "imports": [], "sourceCompletions": [],
            "limitations": list(LIMITATIONS), "warnings": []}


def normalize_task(raw, source, observed_at, previous=None):
    fields = {field: raw.get(field) for field in TASK_FIELDS}
    status = "deleted" if fields["deletedAt"] else "completed" if fields["completedAt"] else "pending"
    result = {**fields, "id": source["namespace"] + "::" + fields["id"],
              "sourceTaskId": fields["id"], "sourceStatus": fields["status"], "status": status,
              "source": copy.deepcopy(source), "raw": copy.deepcopy(raw),
              "contentHash": digest(fields), "rawHash": digest(raw),
              "createdDateSgt": sgt_date(fields["createdAt"]),
              "updatedDateSgt": sgt_date(fields["updatedAt"]),
              "completedDateSgt": sgt_date(fields["completedAt"]),
              "deletedDateSgt": sgt_date(fields["deletedAt"]),
              "scheduledDateSgt": (source.get("capturedDateSgt") or source.get("exportDateSgt")) if fields["scheduledToday"] else None,
              "firstObservedAt": previous["firstObservedAt"] if previous else observed_at,
              "firstResearchScore": copy.deepcopy(previous.get("firstResearchScore")) if previous else None,
              "firstResearchScoreState": previous.get("firstResearchScoreState", "absent_in_source") if previous else "absent_in_source",
              "researchEligible": False, "blindLabel": None,
              "presentInLatestSnapshot": True,
              "rawHistory": copy.deepcopy(previous.get("rawHistory", [])) if previous else []}
    if not previous or previous["rawHash"] != result["rawHash"]:
        result["rawHistory"].append({"observedAt": observed_at, "source": copy.deepcopy(source), "raw": copy.deepcopy(raw)})
    return result


def add_event(state, task, kind, observed_at, source, *, occurred_at=None, previous=None, changed_fields=None, evidence="snapshot_diff", extra=None):
    event = {"id": digest([state["sourceId"], task["sourceTaskId"], kind, source["sha256"], (extra or {}).get("sourceEventId")]),
             "taskId": task["id"], "sourceTaskId": task["sourceTaskId"], "kind": kind,
             "occurredAt": occurred_at, "occurredDateSgt": sgt_date(occurred_at),
             "observedAt": observed_at, "observedDateSgt": sgt_date(observed_at),
             "evidence": evidence, "source": copy.deepcopy(source),
             "observationWindow": {"after": state.get("lastSnapshotAt"), "through": source.get("capturedAt") or source.get("exportedAt"),
                                   **({'afterBasis': state.get('lastSnapshotBasis', 'native_export_time'),
                                       'throughBasis': 'authenticated_browser_capture'} if source.get('capturedAt') else {})},
             "sourceUpdatedAt": task["updatedAt"], "changedFields": changed_fields or [],
             "beforeStatus": previous.get("status") if previous else None, "afterStatus": task["status"]}
    if extra:
        event.update(extra)
    if event["id"] not in {item["id"] for item in state["events"]}:
        state["events"].append(event)


def import_snapshot(payload, state=None, *, source_id="zzz-to-do:local-account", observed_at=None,
                    source_name="<memory>", source_path=None, source_sha256=None,
                    source_kind="native_export", allow_browser_snapshot=False):
    """Validate a complete native export, returning a new state atomically.

    Same timestamp + different JSON is rejected. Older snapshots are rejected.
    Unchanged reimports have no effect. Source updatedAt alone is never a cursor.
    The caller chooses a separate stable namespace per account (export lacks one).
    """
    if source_kind not in ("native_export", "simulation"):
        raise ObserverError("原生导入仅允许 native_export 或 simulation")
    if not isinstance(source_id, str) or not source_id.strip():
        raise ObserverError("source_id 不可为空")
    browser_snapshot = isinstance(payload, dict) and payload.get('format') == 'authenticated_browser_snapshot'
    if browser_snapshot and (not allow_browser_snapshot or source_kind != 'native_export'):
        raise ObserverError('浏览器捕获必须经过已配对且账号已确认的只读连接。')
    if not isinstance(payload, dict) or payload.get("format") not in ("zzz-to-do-export", "authenticated_browser_snapshot") or type(payload.get("version")) is not int or payload["version"] != 1:
        raise ObserverError("需要原生 zzz-to-do-export version 1 JSON")
    is_sim = payload.get("dataKind") == "simulation"
    if source_kind == "simulation":
        if not is_sim or not source_id.startswith("demo:"):
            raise ObserverError("模拟输入必须标记 dataKind=simulation 且使用 demo: 来源")
    elif is_sim or source_id.startswith("demo:"):
        raise ObserverError("模拟数据不能导入真实来源")
    if payload.get("timezone") != "Asia/Singapore":
        raise ObserverError("timezone 必须为 Asia/Singapore")
    exported_at = payload.get("capturedAt") if browser_snapshot else payload.get("exportedAt")
    exported = parse_time(exported_at, "capturedAt" if browser_snapshot else "exportedAt")
    if browser_snapshot:
        if payload.get('sourceUrl') != 'https://zzz-to-do.hszzha96.chatgpt.site/api/tasks' or not re.fullmatch('[0-9a-f]{64}', str(payload.get('accountHash', ''))):
            raise ObserverError('浏览器捕获来源或账号指纹无效。')
    observed_at = observed_at or utc_now()
    parse_time(observed_at, "observedAt")
    rows = payload.get("tasks")
    if not isinstance(rows, list):
        raise ObserverError("tasks 必须为数组")
    seen = set()
    for row in rows:
        fields = validate_task(row)
        if fields["id"] in seen:
            raise ObserverError(f"重复稳定任务 ID: {fields['id']}")
        seen.add(fields["id"])
    validate_days([] if browser_snapshot else payload.get("days"))
    snapshot_hash = digest(payload)
    content_hash = digest(sorted(rows, key=lambda row: row['id']))
    validate_state(state, source_id, source_kind)
    if state and state.get("lastSnapshotAt"):
        last = parse_time(state["lastSnapshotAt"])
        if exported < last:
            raise ObserverError("拒绝较旧快照：不会用历史导出覆盖当前状态")
        if exported == last:
            if browser_snapshot and state.get('lastSnapshotBasis') == 'authenticated_browser_capture' and state.get('lastContentHash') == content_hash:
                return copy.deepcopy(state)
            if snapshot_hash != state["lastSnapshotHash"]:
                raise ObserverError("同一导出时间出现不同内容，需核查来源后再导出")
            return copy.deepcopy(state)
    if browser_snapshot and state and state.get('lastSnapshotBasis') == 'authenticated_browser_capture' and state.get('lastContentHash') == content_hash:
        return copy.deepcopy(state)
    result = copy.deepcopy(state) if state else new_state(source_id, source_kind)
    source = {"kind": source_kind, "namespace": source_id, "name": source_name,
              "path": source_path, "sha256": source_sha256 or snapshot_hash,
              "canonicalSha256": snapshot_hash, "exportedAt": exported_at,
              "exportDateSgt": sgt_date(exported_at), "observedAt": observed_at,
              "origin": "zzz-to-do native JSON export", "accountIdentityPresent": False}
    if browser_snapshot:
        source.update(exportedAt=None, exportDateSgt=None, capturedAt=exported_at,
            capturedDateSgt=sgt_date(exported_at), sourceUrl=payload['sourceUrl'],
            accountHash=payload['accountHash'], accountIdentityPresent=True,
            captureMethod='authenticated_browser_snapshot', sourceExportTime='unknown',
            origin='GET /api/tasks from the paired browser authenticated session')
    existing = {task["sourceTaskId"]: task for task in result["tasks"]}
    result["warnings"] = []
    for raw in rows:
        previous = existing.get(raw["id"])
        task = normalize_task(raw, source, observed_at, previous)
        if previous is None:
            add_event(result, task, "first_observed", observed_at, source, evidence="snapshot_first_observation")
            if task["completedAt"]:
                add_event(result, task, "completed", observed_at, source, occurred_at=task["completedAt"], evidence="source_completedAt")
            if task["deletedAt"]:
                add_event(result, task, "deleted", observed_at, source, occurred_at=task["deletedAt"], evidence="source_deletedAt")
        elif task["rawHash"] != previous["rawHash"]:
            changed = [field for field in TASK_FIELDS if raw.get(field) != previous["raw"].get(field)]
            before_complete, after_complete = previous["completedAt"], task["completedAt"]
            if before_complete != after_complete:
                kind = "completed" if not before_complete else "reopened" if not after_complete else "completion_time_changed"
                add_event(result, task, kind, observed_at, source, occurred_at=after_complete, previous=previous, changed_fields=["completedAt"])
            before_delete, after_delete = previous["deletedAt"], task["deletedAt"]
            if before_delete != after_delete:
                kind = "deleted" if not before_delete else "restored" if not after_delete else "deletion_time_changed"
                add_event(result, task, kind, observed_at, source, occurred_at=after_delete, previous=previous, changed_fields=["deletedAt"])
            other = [f for f in changed if f not in ("completedAt", "deletedAt")]
            if other or not changed:
                add_event(result, task, "updated" if changed else "raw_fields_changed", observed_at, source, previous=previous, changed_fields=other)
        existing[raw["id"]] = task
    for key, task in existing.items():
        if key not in seen:
            task["presentInLatestSnapshot"] = False
            result["warnings"].append(f"最新快照未包含任务 {key}；保留上次状态，未推断删除。")
    # History contains only currently visible non-revoked completions. Missing
    # history entries are never treated as revocations or task deletions.
    known_completions = {entry["id"] for entry in result["sourceCompletions"]}
    for day in ([] if browser_snapshot else payload["days"]):
        for row in day["tasks"]:
            key = digest([source_id, day["date"], row["id"], row["completedAt"]])
            if key not in known_completions:
                result["sourceCompletions"].append({"id": key, "sourceTaskId": row["id"],
                    "dateSgt": day["date"], "completedAt": row["completedAt"],
                    "raw": copy.deepcopy(row), "source": copy.deepcopy(source),
                    "evidence": "native_days_nonrevoked_at_export", "revokedAt": None,
                    "revocationKnowledge": "not_available"})
                known_completions.add(key)
    result["tasks"] = sorted(existing.values(), key=lambda task: task["sourceTaskId"])
    result["imports"].append({"source": source, "taskCount": len(rows),
                               "observedAt": observed_at, "snapshotHash": snapshot_hash})
    result.update(lastSnapshotAt=exported_at, lastSnapshotHash=snapshot_hash, observedAt=observed_at)
    result.update(lastContentHash=content_hash, lastSnapshotBasis='authenticated_browser_capture' if browser_snapshot else 'native_export_time')
    if browser_snapshot:
        result['limitations'] = [line for line in result['limitations'] if line != LIMITATIONS[0]]
        note = '已配对浏览器只读轮询；capturedAt 是读取时刻，源端导出时间未知；两次读取间的短暂变化仍可能遗漏。'
        if note not in result['limitations']:
            result['limitations'].append(note)
    return result


def read_csv(path):
    with Path(path).open(encoding="utf-8-sig", newline="") as stream:
        return list(csv.DictReader(stream))


def import_legacy_bundle(bundle, state=None, *, source_id="zzz-to-do:legacy-local",
                         observed_at=None, source_export_date=None):
    """Import only the two task/completion CSV files, never adjacent app state.

    These files claim a past cloud export; this import does not verify the claim.
    An optional explicitly supplied export date is day-only. A missing date
    remains unknown, and exportedAt always remains null.
    """
    observed_at = observed_at or utc_now()
    parse_time(observed_at, "observedAt")
    parse_date(source_export_date, "source_export_date", nullable=True)
    root = Path(bundle).resolve()
    folder = root / "data" if (root / "data").is_dir() else root
    task_path, event_path = folder / "tasks_snapshot.csv", folder / "completion_events.csv"
    rows, events = read_csv(task_path), read_csv(event_path)
    file_hashes = {path.name: hashlib.sha256(path.read_bytes()).hexdigest() for path in (task_path, event_path)}
    snapshot_hash = digest(file_hashes)
    validate_state(state, source_id, "legacy_export_unverified")
    if state:
        if state["lastSnapshotHash"] == snapshot_hash:
            return copy.deepcopy(state)
        raise ObserverError("历史包内容变更，因无精确导出时刻，须导入新的独立来源")
    raw_tasks = []
    seen = set()
    def blank(value):
        return value if value != "" else None
    for row in rows:
        if row.get("scheduled_today_snapshot") not in ("0", "1"):
            raise ObserverError("历史 scheduled_today_snapshot 必须为 0/1")
        try:
            priority = int(row["today_priority_snapshot"]) if row.get("today_priority_snapshot") else None
        except ValueError as exc:
            raise ObserverError("历史 today_priority_snapshot 无效") from exc
        raw = {"id": row.get("task_id"), "title": row.get("title_snapshot"),
               "project": blank(row.get("project_snapshot", "")), "dueDate": blank(row.get("due_date_snapshot", "")),
               "status": row.get("status_raw_snapshot"), "scheduledToday": row["scheduled_today_snapshot"] == "1",
               "todayPriority": priority, "createdAt": row.get("created_at_utc"), "updatedAt": row.get("updated_at_utc"),
               "completedAt": blank(row.get("completed_at_snapshot_utc", "")), "deletedAt": blank(row.get("deleted_at_snapshot_utc", ""))}
        validate_task(raw)
        if raw["id"] in seen:
            raise ObserverError("历史包含重复 task_id")
        seen.add(raw["id"])
        raw_tasks.append((raw, row))
    seen_events = set()
    for row in events:
        event_id = row.get("event_id")
        if not event_id or event_id in seen_events:
            raise ObserverError("历史包含空或重复 event_id")
        seen_events.add(event_id)
        if row.get("task_id") not in seen:
            raise ObserverError("完成事件无法匹配 task_id；未制造占位任务")
        parse_date(row.get("date_sgt"), "completion.date_sgt")
        parse_time(row.get("completed_at_utc"), "completion.completed_at_utc")
        revoked = blank(row.get("revoked_at_utc", ""))
        parse_time(revoked, "completion.revoked_at_utc", nullable=True)
        if row.get("valid_at_export") not in ("0", "1") or (row["valid_at_export"] == "1") != (revoked is None):
            raise ObserverError("完成事件 valid_at_export 与撤销时间矛盾")
        if sgt_date(row["completed_at_utc"]) != row["date_sgt"]:
            raise ObserverError("完成事件新加坡日期与时间戳不一致")
        if revoked and parse_time(revoked) < parse_time(row["completed_at_utc"]):
            raise ObserverError("撤销时间早于完成时间")
    result = new_state(source_id, "legacy_export_unverified")
    result["limitations"] += ["历史 CSV 包自述为真实云端导出，本次未从云端重新核验；不是实时数据。",
        "历史包没有精确导出时间；exportedAt 保持 null，未提供的导出日期也保持 null。",
        "完成事件可回放；任务标题、安排、优先级为导出时快照，不能用于历史评分回测。"]
    source = {"kind": "legacy_export_unverified", "namespace": source_id,
              "name": root.name, "path": str(root), "sha256": snapshot_hash,
              "fileSha256": file_hashes, "exportedAt": None, "exportDateSgt": source_export_date,
              "observedAt": observed_at, "origin": "local historical CSV export; cloud provenance not reverified",
              "accountIdentityPresent": False, "authenticity": "claimed_real_unverified"}
    for raw, csv_raw in raw_tasks:
        task = normalize_task(raw, source, observed_at)
        task["rawCsv"] = copy.deepcopy(csv_raw)
        result["tasks"].append(task)
    by_id = {task["sourceTaskId"]: task for task in result["tasks"]}
    for row in events:
        task = by_id[row["task_id"]]
        event_source = {**source, "file": "completion_events.csv"}
        extra = {"sourceEventId": row["event_id"], "raw": copy.deepcopy(row), "sourceDateSgt": row["date_sgt"]}
        add_event(result, task, "completed", observed_at, event_source,
                  occurred_at=row["completed_at_utc"], evidence="legacy_completion_record", extra=extra)
        revoked = blank(row.get("revoked_at_utc", ""))
        if revoked:
            add_event(result, task, "reopened", observed_at, event_source,
                      occurred_at=revoked, evidence="legacy_revokedAt", extra=extra)
        result["sourceCompletions"].append({"id": source_id + "::" + row["event_id"],
            "sourceEventId": row["event_id"], "sourceTaskId": row["task_id"],
            "dateSgt": row["date_sgt"], "completedAt": row["completed_at_utc"], "revokedAt": revoked,
            "validAtExport": row["valid_at_export"] == "1", "raw": copy.deepcopy(row), "source": event_source,
            "evidence": "legacy_completion_record", "revocationKnowledge": "as_exported"})
    result["events"].sort(key=lambda event: (parse_time(event["occurredAt"]), event["id"]))
    result["imports"].append({"source": source, "taskCount": len(rows), "snapshotHash": snapshot_hash, "observedAt": observed_at})
    result.update(lastSnapshotHash=snapshot_hash, observedAt=observed_at, sourceExportDate=source_export_date)
    return result


def make_view(state):
    """A transparent read-only view; no generated or inferred tasks or scores."""
    tasks = copy.deepcopy(state["tasks"])
    summary = {"tasks": len(tasks), "pending": sum(t["status"] == "pending" for t in tasks),
               "completed": sum(t["status"] == "completed" for t in tasks),
               "deleted": sum(t["status"] == "deleted" for t in tasks),
               "scheduledToday": sum(t["scheduledToday"] and t["status"] == "pending" and t["presentInLatestSnapshot"] for t in tasks),
               "missingFromSnapshot": sum(not t["presentInLatestSnapshot"] for t in tasks),
               "events": len(state["events"]), "researchEligible": 0,
               "unscored": sum(t["firstResearchScore"] is None for t in tasks)}
    return {"schemaVersion": SCHEMA_VERSION, "sourceKind": state["sourceKind"],
            "sourceId": state["sourceId"], "asOf": state["lastSnapshotAt"],
            "asOfBasis": state.get('lastSnapshotBasis', 'native_export_time'),
            "capturedAt": state['lastSnapshotAt'] if state.get('lastSnapshotBasis') == 'authenticated_browser_capture' else None,
            "sourceExportedAt": None if state.get('lastSnapshotBasis') == 'authenticated_browser_capture' else state['lastSnapshotAt'],
            "snapshotTransport": 'authenticated_browser_polling' if state.get('lastSnapshotBasis') == 'authenticated_browser_capture' else 'local_file_import',
            "sourceExportDate": None if state.get('lastSnapshotBasis') == 'authenticated_browser_capture' else state.get("sourceExportDate") or sgt_date(state["lastSnapshotAt"]),
            "capturedDateSgt": sgt_date(state['lastSnapshotAt']) if state.get('lastSnapshotBasis') == 'authenticated_browser_capture' else None,
            "observedAt": state["observedAt"], "timezone": "Asia/Singapore",
            "tasks": tasks, "events": copy.deepcopy(state["events"]),
            "sourceCompletions": copy.deepcopy(state["sourceCompletions"]),
            "summary": summary, "imports": copy.deepcopy(state["imports"]),
            "warnings": list(state["warnings"]), "limitations": list(state["limitations"])}


def read_json(path):
    return parse_json_bytes(Path(path).read_bytes())


def parse_json_bytes(data):
    try:
        def no_duplicate_keys(pairs):
            result = {}
            for key, value in pairs:
                if key in result:
                    raise ObserverError(f"JSON 包含重复键: {key}")
                result[key] = value
            return result
        return json.loads(data.decode("utf-8-sig"), object_pairs_hook=no_duplicate_keys,
                          parse_constant=lambda value: (_ for _ in ()).throw(ObserverError(f"非法 JSON 常量 {value}")))
    except (UnicodeError, json.JSONDecodeError) as exc:
        raise ObserverError("文件不是有效 UTF-8 JSON") from exc


def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".{os.getpid()}.tmp")
    try:
        with tmp.open("w", encoding="utf-8") as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2, allow_nan=False)
            stream.write("\n")
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink()


class StateFileLock:
    """Nonblocking directory-wide writer lock shared by this server and CLI."""
    def __init__(self, directory):
        self.directory = Path(directory).resolve()
        self.fd = None

    def __enter__(self):
        self.directory.mkdir(parents=True, exist_ok=True)
        fd = os.open(self.directory / '.starlink-writer.lock', os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            os.close(fd)
            raise ObserverError('本数据目录已有写入服务或文件监视器运行；请先停止另一个进程。') from exc
        self.fd = fd
        return self

    def __exit__(self, *_):
        if self.fd is not None:
            fcntl.flock(self.fd, fcntl.LOCK_UN)
            os.close(self.fd)
            self.fd = None


def main(argv=None):
    parser = argparse.ArgumentParser(description="zzz to do 本地只读观测器；不会访问网络或写回工作台")
    sub = parser.add_subparsers(dest="command", required=True)
    native = sub.add_parser("import", help="导入原生 JSON 快照")
    native.add_argument("--input", required=True)
    native.add_argument("--source-kind", choices=("native_export", "simulation"), default="native_export")
    native.add_argument("--watch", type=float, metavar="SECONDS", help="仅监视本地文件；并非云端实时同步")
    legacy = sub.add_parser("legacy", help="读取历史 CSV 包；云端来源未重新核验")
    legacy.add_argument("--bundle", required=True)
    legacy.add_argument("--source-export-date", help="已知且明确的导出日期 YYYY-MM-DD；省略则保持未知")
    for command in (native, legacy):
        command.add_argument("--state", required=True)
        command.add_argument("--view", required=True)
        command.add_argument("--source-id", required=True, help="稳定的账号/来源名称；模拟以 demo: 开头")
    args = parser.parse_args(argv)
    if getattr(args, "watch", None) is not None and args.watch < 1:
        parser.error("--watch 至少 1 秒")
    state_path, view_path = Path(args.state).resolve(), Path(args.view).resolve()
    if state_path == view_path:
        parser.error("state 与 view 不能为同一文件")
    if args.command == "import" and Path(args.input).resolve() in (state_path, view_path):
        parser.error("输出不能覆盖原始导出文件")
    if args.command == "legacy":
        bundle = Path(args.bundle).resolve()
        folder = bundle / "data" if (bundle / "data").is_dir() else bundle
        sources = {folder / "tasks_snapshot.csv", folder / "completion_events.csv"}
        if state_path in sources or view_path in sources:
            parser.error("输出不能覆盖历史包的原始 CSV 文件")
    def run_once():
        if state_path.name == 'real-state.json' and (state_path.parent / 'bridge-account.json').exists():
            raise ObserverError('本连接目录已绑定浏览器账号，不能用无账号身份的文件导入覆盖；请使用原只读实验目录。')
        state = read_json(state_path) if state_path.exists() else None
        if args.command == "import":
            source = Path(args.input).resolve()
            source_bytes = source.read_bytes()
            updated = import_snapshot(parse_json_bytes(source_bytes), state, source_id=args.source_id,
                source_kind=args.source_kind, source_name=source.name, source_path=str(source),
                source_sha256=hashlib.sha256(source_bytes).hexdigest())
        else:
            updated = import_legacy_bundle(args.bundle, state, source_id=args.source_id, source_export_date=args.source_export_date)
        view = make_view(updated)
        if updated != state or not view_path.exists():
            atomic_json(state_path, updated)
            atomic_json(view_path, view)
        return view["summary"]
    lock = StateFileLock(state_path.parent)
    try:
        lock.__enter__()
        print(json.dumps({"ok": True, "summary": run_once()}, ensure_ascii=False))
        if getattr(args, "watch", None):
            last_hash = hashlib.sha256(Path(args.input).read_bytes()).hexdigest()
            print("只监视本地文件变化；按 Ctrl+C 停止。", flush=True)
            while True:
                time.sleep(args.watch)
                try:
                    current_hash = hashlib.sha256(Path(args.input).read_bytes()).hexdigest()
                    if current_hash != last_hash:
                        print(json.dumps({"ok": True, "summary": run_once()}, ensure_ascii=False), flush=True)
                        last_hash = current_hash
                except (ObserverError, OSError) as exc:
                    print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr, flush=True)
        return 0
    except KeyboardInterrupt:
        return 0
    except (ObserverError, OSError) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2
    finally:
        lock.__exit__()


if __name__ == "__main__":
    raise SystemExit(main())

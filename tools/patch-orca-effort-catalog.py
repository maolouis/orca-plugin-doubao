#!/usr/bin/env python3
"""Add Doubao model/effort metadata to Orca's Kimi model catalog.

Orca's launch picker shows a reasoning-effort choice only when the model rows in
agent-model-catalog.db carry `efforts`. The Doubao CLI already knows those levels
(`doubao model list --json`); this script copies them into every cached `kimi`
catalog row and backs the database up first.

Run with Orca closed for the cleanest result; the next launch reads the patched
catalog. Usage:
  py -3 tools/patch-orca-effort-catalog.py [--catalog PATH] [--dry-run]
"""
from __future__ import annotations

import argparse
import json
import os
import sqlite3
import subprocess
import sys
from datetime import datetime
from pathlib import Path

LABELS = {
    "low": "Low",
    "medium": "Medium",
    "high": "High",
    "xhigh": "Extra high",
    "max": "Maximum",
}


def doubao_models() -> list[dict]:
    exe = Path(os.environ["LOCALAPPDATA"]) / "doubao_cli" / "app" / "current" / "doubao.exe"
    if not exe.exists():
        raise SystemExit(f"Doubao CLI not found: {exe}")
    proc = subprocess.run(
        [str(exe), "model", "list", "--json"],
        capture_output=True,
        text=True,
        timeout=60,
        encoding="utf-8",
        errors="replace",
    )
    for line in proc.stdout.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            payload = json.loads(line)
        except json.JSONDecodeError:
            continue
        models = payload.get("result", {}).get("models")
        if isinstance(models, list):
            return models
    raise SystemExit(f"Could not parse doubao model list (exit {proc.returncode}).")


def effort_rows(model: dict) -> dict:
    return {
        "id": model["id"],
        "label": model.get("name") or model["id"],
        "isDefault": bool(model.get("is_default")),
        "efforts": [
            {"value": value, "label": LABELS.get(value, value)}
            for value in model.get("efforts") or []
        ],
        "defaultEffort": model.get("default_effort") or "",
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--catalog",
        default=str(Path(os.environ["APPDATA"]) / "orca" / "agent-model-catalog.db"),
    )
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    catalog = Path(args.catalog)
    if not catalog.exists():
        raise SystemExit(f"Catalog not found: {catalog}")

    models = {m["id"]: m for m in doubao_models()}
    print(f"Doubao models: {len(models)}")

    con = sqlite3.connect(catalog)
    rows = list(con.execute("select rowid, key, seq, value from rows where key like 'kimi%'"))
    print(f"Kimi catalog rows: {len(rows)}")
    backup = None
    if not args.dry_run:
        backup_dir = Path(os.environ["LOCALAPPDATA"]) / "doubao-acp" / "backups"
        backup_dir.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now().strftime("%Y%m%d%H%M%S")
        backup = backup_dir / f"agent-model-catalog-{stamp}.db"
        target = sqlite3.connect(backup)
        try:
            con.backup(target)
        finally:
            target.close()
        print(f"Backup: {backup}")
    changed = 0
    for rowid, key, seq, value in rows:
        try:
            doc = json.loads(value)
        except json.JSONDecodeError:
            continue
        live = doc.get("live") or {}
        listed = live.get("models") or []
        for index, row in enumerate(listed):
            source = models.get(row.get("id"))
            if not source:
                continue
            listed[index] = {**row, **effort_rows(source)}
        live["models"] = listed
        doc["live"] = live
        if args.dry_run:
            continue
        con.execute(
            "update rows set value=? where rowid=?",
            (json.dumps(doc, ensure_ascii=False, separators=(",", ":")), rowid),
        )
        changed += 1
    if not args.dry_run:
        con.commit()
    con.close()
    print(("Would update" if args.dry_run else "Updated") + f" {changed if not args.dry_run else len(rows)} rows")
    return 0


if __name__ == "__main__":
    sys.exit(main())

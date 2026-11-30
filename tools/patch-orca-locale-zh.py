"""Translate Orca's built-in Chinese effort labels.

Orca ships an English ``optionValue`` block inside its zh locale, which makes
the native model picker read ``Low / Medium / High / Extra high / Max`` even
when the rest of the UI is Chinese. A plugin language pack is only loaded for
marketplace installs, so a local development plugin cannot override that
bundle. This script patches the unpacked renderer locale in place and keeps a
one-time backup next to the file.

Run after every Orca update, then fully quit and reopen Orca:

    python tools/patch-orca-locale-zh.py
"""

from __future__ import annotations

import json
import shutil
from pathlib import Path

LOCALE_DIR = (
    Path.home()
    / "AppData"
    / "Local"
    / "Programs"
    / "orca"
    / "resources"
    / "app.asar.unpacked"
    / "out"
    / "renderer"
    / "assets"
)


def find_locale() -> Path:
    matches = [p for p in LOCALE_DIR.glob("zh-*.json") if not p.name.startswith("zh-Hant")]
    if not matches:
        raise SystemExit(f"Orca Chinese locale not found under: {LOCALE_DIR}")
    return max(matches, key=lambda p: p.stat().st_mtime)

VALUES = {
    "minimal": "最小",
    "low": "低",
    "medium": "中",
    "high": "高",
    "xhigh": "极高",
    "max": "最高",
    "ultra": "极致",
}
SHORT = {"minimal": "最小", "medium": "中", "xhigh": "极高"}


def main() -> int:
    locale = find_locale()

    backup = locale.with_suffix(locale.suffix + ".doubao-backup")
    if not backup.exists():
        shutil.copy2(locale, backup)

    data = json.loads(locale.read_text(encoding="utf-8"))
    composer = data["components"]["native-chat"]["composer"]
    composer["optionValue"].update(VALUES)
    composer.setdefault("optionValueShort", {}).update(SHORT)

    locale.write_text(
        json.dumps(data, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    print(f"Patched {locale}")
    print(f"Backup  {backup}")
    print("Now fully quit Orca and reopen it.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Repair old imported true/false questions that have no A/B options.

Earlier versions of the fast text importer could store a judgment question as
`qtype=single`, `options=[]`, `answer=√/×`. This script safely converts those
rows to `A. 对` / `B. 错` with an A/B answer. It only touches the exact bug
pattern and creates a SQLite backup first.

Run from anywhere:
    .venv\\Scripts\\python backend\\repair_judgment_questions.py
"""
from __future__ import annotations

import argparse
import json
import sqlite3
from datetime import datetime
from pathlib import Path

from db import DB_PATH, now_iso
from question_normalizer import normalize_judgment_question


def repair(db_path: Path) -> tuple[int, int, Path | None]:
    if not db_path.exists():
        raise FileNotFoundError(f"数据库不存在：{db_path}")

    backup_path: Path | None = db_path.with_name(
        f"{db_path.name}.bak-{datetime.now().strftime('%Y%m%d-%H%M%S')}"
    )
    src = sqlite3.connect(db_path)
    dst = sqlite3.connect(backup_path)
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()

    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    changed = 0
    total = 0
    try:
        rows = conn.execute(
            "SELECT id, qtype, options_json, answer FROM questions"
        ).fetchall()
        total = len(rows)
        for row in rows:
            try:
                options = json.loads(row["options_json"] or "[]")
            except Exception:
                options = []
            item = {
                "qtype": row["qtype"],
                "options": options,
                "answer": row["answer"] or "",
            }
            if not normalize_judgment_question(item):
                continue
            conn.execute(
                "UPDATE questions SET qtype = ?, options_json = ?, answer = ?, updated_at = ? WHERE id = ?",
                (
                    item["qtype"],
                    json.dumps(item.get("options") or [], ensure_ascii=False),
                    item.get("answer") or "",
                    now_iso(),
                    row["id"],
                ),
            )
            changed += 1
        conn.commit()
    finally:
        conn.close()
    return total, changed, backup_path


def main() -> None:
    parser = argparse.ArgumentParser(description="修复旧版导入的判断题选项")
    parser.add_argument("--db", default=str(DB_PATH), help="SQLite 数据库路径")
    args = parser.parse_args()
    total, changed, backup = repair(Path(args.db))
    print(f"检查 {total} 道题，修复 {changed} 道判断题")
    if backup:
        print(f"备份文件：{backup}")


if __name__ == "__main__":
    main()

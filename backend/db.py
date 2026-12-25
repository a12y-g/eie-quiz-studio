import json
import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
MEDIA_DIR = DATA_DIR / "media"
IMAGES_DIR = MEDIA_DIR / "images"
DRAWINGS_DIR = MEDIA_DIR / "drawings"
UPLOADS_DIR = DATA_DIR / "uploads"
DB_PATH = DATA_DIR / "quiz_studio.db"

for d in (DATA_DIR, MEDIA_DIR, IMAGES_DIR, DRAWINGS_DIR, UPLOADS_DIR):
    d.mkdir(parents=True, exist_ok=True)

QUESTION_TYPES = ("single", "multi", "fill", "short", "drawing")
_QUESTION_TYPE_CHECK = "('single', 'multi', 'fill', 'short', 'drawing')"
QUESTIONS_TABLE_BODY = f"""
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                bank_id INTEGER NOT NULL,
                qtype TEXT NOT NULL CHECK(qtype IN {_QUESTION_TYPE_CHECK}),
                subject TEXT NOT NULL DEFAULT '通用',
                chapter TEXT NOT NULL DEFAULT '',
                difficulty INTEGER NOT NULL DEFAULT 2,
                prompt TEXT NOT NULL,
                options_json TEXT NOT NULL DEFAULT '[]',
                answer TEXT NOT NULL DEFAULT '',
                answer_source TEXT NOT NULL DEFAULT 'manual',
                analysis TEXT NOT NULL DEFAULT '',
                rubric TEXT NOT NULL DEFAULT '',
                image_path TEXT NOT NULL DEFAULT '',
                source_file TEXT NOT NULL DEFAULT '',
                source_token TEXT NOT NULL DEFAULT '',
                source_page INTEGER NOT NULL DEFAULT 0,
                source_paper_label TEXT NOT NULL DEFAULT '',
                source_section TEXT NOT NULL DEFAULT '',
                source_question_number TEXT NOT NULL DEFAULT '',
                source_answer_pages TEXT NOT NULL DEFAULT '',
                tags_json TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY (bank_id) REFERENCES banks(id) ON DELETE CASCADE
"""


def now_iso() -> str:
    return datetime.now().isoformat(timespec="seconds")


@contextmanager
def get_conn():
    conn = sqlite3.connect(str(DB_PATH), timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def _migrate_questions_for_multi() -> None:
    """Rebuild the questions table when an old DB lacks the ``multi`` qtype."""
    conn = sqlite3.connect(str(DB_PATH), timeout=30, isolation_level=None)
    conn.row_factory = sqlite3.Row
    try:
        row = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'questions'"
        ).fetchone()
        if not row or "'multi'" in (row["sql"] or ""):
            return

        conn.execute("PRAGMA foreign_keys=OFF")
        backup_path = DB_PATH.with_name(
            f"{DB_PATH.name}.bak-pre-multi-{datetime.now().strftime('%Y%m%d-%H%M%S')}"
        )
        dst = sqlite3.connect(str(backup_path))
        try:
            conn.backup(dst)
        finally:
            dst.close()

        conn.executescript(
            f"""
            BEGIN;
            CREATE TABLE questions_new ({QUESTIONS_TABLE_BODY});
            INSERT INTO questions_new (
                id, bank_id, qtype, subject, chapter, difficulty, prompt, options_json,
                answer, answer_source, analysis, rubric, image_path, source_file,
                tags_json, created_at, updated_at
            )
            SELECT
                id, bank_id, qtype, subject, chapter, difficulty, prompt, options_json,
                answer, answer_source, analysis, rubric, image_path, source_file,
                tags_json, created_at, updated_at
            FROM questions;
            DROP TABLE questions;
            ALTER TABLE questions_new RENAME TO questions;
            CREATE INDEX IF NOT EXISTS idx_questions_bank ON questions(bank_id);
            CREATE INDEX IF NOT EXISTS idx_questions_type ON questions(qtype);
            COMMIT;
            """
        )
    except Exception:
        try:
            conn.execute("ROLLBACK")
        except sqlite3.Error:
            pass
        raise
    finally:
        conn.close()


def _ensure_question_source_columns() -> None:
    """Add source-provenance columns to existing question tables."""
    columns = {
        "source_token": "TEXT NOT NULL DEFAULT ''",
        "source_page": "INTEGER NOT NULL DEFAULT 0",
        "source_paper_label": "TEXT NOT NULL DEFAULT ''",
        "source_section": "TEXT NOT NULL DEFAULT ''",
        "source_question_number": "TEXT NOT NULL DEFAULT ''",
        "source_answer_pages": "TEXT NOT NULL DEFAULT ''",
    }
    with get_conn() as conn:
        existing = {
            row["name"]
            for row in conn.execute("PRAGMA table_info(questions)").fetchall()
        }
        for name, ddl in columns.items():
            if name not in existing:
                conn.execute(f"ALTER TABLE questions ADD COLUMN {name} {ddl}")


def init_db() -> None:
    _migrate_questions_for_multi()
    with get_conn() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS banks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                subject TEXT NOT NULL DEFAULT '通用',
                description TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS questions (__QUESTIONS_TABLE_BODY__);

            CREATE TABLE IF NOT EXISTS attempts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                question_id INTEGER NOT NULL,
                user_answer_text TEXT NOT NULL DEFAULT '',
                drawing_path TEXT NOT NULL DEFAULT '',
                is_correct INTEGER,
                score REAL,
                max_score REAL NOT NULL DEFAULT 100,
                grading_source TEXT NOT NULL DEFAULT 'local',
                ai_feedback_json TEXT NOT NULL DEFAULT '{}',
                manual_override INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_questions_bank ON questions(bank_id);
            CREATE INDEX IF NOT EXISTS idx_questions_type ON questions(qtype);
            CREATE INDEX IF NOT EXISTS idx_attempts_question ON attempts(question_id);
            """.replace("__QUESTIONS_TABLE_BODY__", QUESTIONS_TABLE_BODY)
        )
        # Default settings (do not overwrite existing values)
        defaults = {
            "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1",
            "api_key": "",
            "import_model": "qwen3-vl-flash",
            "grading_model": "qwen3-vl-flash",
            "text_model": "deepseek-v4.1-flash",
            "timeout_seconds": "90",
            "max_image_size": "1200",
            "fast_mode": "1",
            "image_format": "jpeg",
        }
        for k, v in defaults.items():
            conn.execute(
                "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)", (k, v)
            )
    _ensure_question_source_columns()


def get_settings() -> dict[str, str]:
    with get_conn() as conn:
        rows = conn.execute("SELECT key, value FROM settings").fetchall()
        data = {r["key"]: r["value"] for r in rows}
    # Allow env variable fallback if user didn't store key in DB
    if not data.get("api_key"):
        env_key = os.getenv("DASHSCOPE_API_KEY", "").strip()
        if env_key:
            data["api_key"] = env_key
    return data


def update_settings(updates: dict[str, Any]) -> None:
    allowed = {
        "base_url",
        "api_key",
        "import_model",
        "grading_model",
        "text_model",
        "timeout_seconds",
        "max_image_size",
        "fast_mode",
        "image_format",
    }
    with get_conn() as conn:
        for k, v in updates.items():
            if k not in allowed:
                continue
            if k == "api_key" and (v is None or v == "__KEEP__"):
                continue
            conn.execute(
                "INSERT INTO settings (key, value) VALUES (?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (k, str(v).strip()),
            )


def mask_api_key(key: str) -> str:
    if not key:
        return ""
    if len(key) <= 8:
        return "*" * len(key)
    return f"{key[:4]}{'*' * min(12, len(key) - 8)}{key[-4:]}"


def row_to_question(
    row: sqlite3.Row,
    latest_attempt: Optional[dict[str, Any]] = None,
    attempt_stats: Optional[dict[str, int]] = None,
) -> dict[str, Any]:
    stats = attempt_stats or {"attempt_count": 0, "wrong_count": 0, "correct_count": 0}
    return {
        "id": row["id"],
        "bank_id": row["bank_id"],
        "qtype": row["qtype"],
        "subject": row["subject"],
        "chapter": row["chapter"],
        "difficulty": row["difficulty"],
        "prompt": row["prompt"],
        "options": json.loads(row["options_json"] or "[]"),
        "answer": row["answer"],
        "answer_source": row["answer_source"],
        "analysis": row["analysis"],
        "rubric": row["rubric"],
        "image_path": row["image_path"],
        "source_file": row["source_file"],
        "source_token": row["source_token"],
        "source_page": row["source_page"],
        "source_paper_label": row["source_paper_label"],
        "source_section": row["source_section"],
        "source_question_number": row["source_question_number"],
        "source_answer_pages": row["source_answer_pages"],
        "tags": json.loads(row["tags_json"] or "[]"),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "latest_attempt": latest_attempt,
        "attempt_count": stats["attempt_count"],
        "wrong_count": stats["wrong_count"],
        "correct_count": stats["correct_count"],
    }


def row_to_attempt(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "question_id": row["question_id"],
        "user_answer_text": row["user_answer_text"],
        "drawing_path": row["drawing_path"],
        "is_correct": None if row["is_correct"] is None else bool(row["is_correct"]),
        "score": row["score"],
        "max_score": row["max_score"],
        "grading_source": row["grading_source"],
        "ai_feedback": json.loads(row["ai_feedback_json"] or "{}"),
        "manual_override": bool(row["manual_override"]),
        "created_at": row["created_at"],
    }

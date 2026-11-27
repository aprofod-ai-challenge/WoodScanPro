"""Rinomina volume_m3 -> volume_m3_con_carri e volume_steri -> volume_steri_senza_carri.

Richiede SQLite >= 3.35 per DROP COLUMN.
"""
from __future__ import annotations

from pathlib import Path

from sqlalchemy import create_engine, text

DB_PATH = Path("data/cataste.db")


def _column_names(conn) -> set[str]:
    rows = conn.execute(text("PRAGMA table_info(catasta)")).fetchall()
    return {row[1] for row in rows}


def main() -> int:
    if not DB_PATH.exists():
        print(f"DB non trovato in {DB_PATH} — nulla da migrare.")
        return 0

    engine = create_engine(f"sqlite:///{DB_PATH}")
    renamed_m3 = renamed_steri = 0

    with engine.begin() as conn:
        cols = _column_names(conn)

        if "volume_m3_con_carri" not in cols:
            conn.execute(text("ALTER TABLE catasta ADD COLUMN volume_m3_con_carri REAL"))
            cols.add("volume_m3_con_carri")
        if "volume_steri_senza_carri" not in cols:
            conn.execute(text(
                "ALTER TABLE catasta ADD COLUMN volume_steri_senza_carri REAL"
            ))
            cols.add("volume_steri_senza_carri")

        if "volume_m3" in cols:
            result = conn.execute(text(
                "UPDATE catasta SET volume_m3_con_carri = volume_m3 "
                "WHERE volume_m3_con_carri IS NULL AND volume_m3 IS NOT NULL"
            ))
            renamed_m3 = result.rowcount
            conn.execute(text("ALTER TABLE catasta DROP COLUMN volume_m3"))
        if "volume_steri" in cols:
            result = conn.execute(text(
                "UPDATE catasta SET volume_steri_senza_carri = volume_steri "
                "WHERE volume_steri_senza_carri IS NULL AND volume_steri IS NOT NULL"
            ))
            renamed_steri = result.rowcount
            conn.execute(text("ALTER TABLE catasta DROP COLUMN volume_steri"))

    print(
        f"Rename completato: {renamed_m3} valori copiati su volume_m3_con_carri, "
        f"{renamed_steri} valori copiati su volume_steri_senza_carri. "
        "Colonne vecchie rimosse."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

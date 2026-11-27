"""
Rename delle colonne dei volumi per rimuovere l'asimmetria del naming.

Prima:
  - volume_m3            (CON carri, senza suffisso)
  - volume_m3_senza_carri
  - volume_steri         (SENZA carri, senza suffisso)
  - volume_steri_con_carri

Dopo:
  - volume_m3_con_carri
  - volume_m3_senza_carri
  - volume_steri_con_carri
  - volume_steri_senza_carri

Operazioni (tutte idempotenti):
  1. ADD COLUMN volume_m3_con_carri / volume_steri_senza_carri se mancano.
  2. COPY volume_m3    -> volume_m3_con_carri    (WHERE con_carri IS NULL)
  3. COPY volume_steri -> volume_steri_senza_carri (WHERE senza_carri IS NULL)
  4. DROP COLUMN volume_m3 / volume_steri (SQLite >= 3.35).

Uso:
    cd backend
    /Users/francescaloffredo/.venvs/woodvision-macos/bin/python \\
        scripts/migrate_2026_11_rename_volumi.py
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

        # 1. ADD nuove colonne se mancano.
        if "volume_m3_con_carri" not in cols:
            conn.execute(text("ALTER TABLE catasta ADD COLUMN volume_m3_con_carri REAL"))
            cols.add("volume_m3_con_carri")
        if "volume_steri_senza_carri" not in cols:
            conn.execute(text(
                "ALTER TABLE catasta ADD COLUMN volume_steri_senza_carri REAL"
            ))
            cols.add("volume_steri_senza_carri")

        # 2-3. Copia dai nomi vecchi (se ci sono ancora).
        if "volume_m3" in cols:
            result = conn.execute(text(
                "UPDATE catasta SET volume_m3_con_carri = volume_m3 "
                "WHERE volume_m3_con_carri IS NULL AND volume_m3 IS NOT NULL"
            ))
            renamed_m3 = result.rowcount
        if "volume_steri" in cols:
            result = conn.execute(text(
                "UPDATE catasta SET volume_steri_senza_carri = volume_steri "
                "WHERE volume_steri_senza_carri IS NULL AND volume_steri IS NOT NULL"
            ))
            renamed_steri = result.rowcount

        # 4. DROP delle colonne vecchie. Richiede SQLite >= 3.35.
        if "volume_m3" in cols:
            conn.execute(text("ALTER TABLE catasta DROP COLUMN volume_m3"))
        if "volume_steri" in cols:
            conn.execute(text("ALTER TABLE catasta DROP COLUMN volume_steri"))

    print(
        f"Rename completato: {renamed_m3} valori copiati su volume_m3_con_carri, "
        f"{renamed_steri} valori copiati su volume_steri_senza_carri. "
        "Colonne vecchie rimosse."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Riempie i volumi derivati (senza_carri, steri) per cataste confermate prima dei carri.

I valori si ricavano da volume_m3_con_carri, n_carri, pieni_vuoti_ratio e
dal numero di cerchi. Per n_carri=0 "senza carri" coincide con "con carri".
"""
from __future__ import annotations

import json
from pathlib import Path

from sqlalchemy import create_engine, text

DB_PATH = Path("data/cataste.db")


def main() -> int:
    if not DB_PATH.exists():
        print(f"DB non trovato in {DB_PATH} — nulla da migrare.")
        return 0

    engine = create_engine(f"sqlite:///{DB_PATH}")
    updated = 0
    skipped = 0

    with engine.begin() as conn:
        saved = conn.execute(text(
            "SELECT id, volume_m3_con_carri, volume_m3_senza_carri, "
            "volume_steri_senza_carri, volume_steri_con_carri, "
            "pieni_vuoti_ratio, circles_json, n_carri "
            "FROM catasta WHERE volume_m3_con_carri IS NOT NULL "
            "AND (volume_m3_senza_carri IS NULL OR volume_steri_senza_carri IS NULL "
            "OR volume_steri_con_carri IS NULL)"
        )).fetchall()

        for row in saved:
            try:
                visible_count = len(json.loads(row.circles_json or "[]"))
                if visible_count <= 0:
                    skipped += 1
                    continue
                visible_volume = row.volume_m3_senza_carri
                if visible_volume is None:
                    visible_volume = row.volume_m3_con_carri / (
                        1 + (row.n_carri or 0) / visible_count
                    )
                fill_ratio = row.pieni_vuoti_ratio
                visible_steri = row.volume_steri_senza_carri
                if visible_steri is None and fill_ratio and fill_ratio > 0:
                    visible_steri = visible_volume / fill_ratio
                total_steri = row.volume_steri_con_carri
                if (
                    total_steri is None
                    and visible_steri is not None
                    and visible_volume > 0
                ):
                    total_steri = visible_steri * row.volume_m3_con_carri / visible_volume
                conn.execute(
                    text(
                        "UPDATE catasta SET "
                        "volume_m3_senza_carri = COALESCE(volume_m3_senza_carri, :m3_visible), "
                        "volume_steri_senza_carri = COALESCE(volume_steri_senza_carri, :steri_visible), "
                        "volume_steri_con_carri = COALESCE(volume_steri_con_carri, :steri_total) "
                        "WHERE id = :id"
                    ),
                    {
                        "m3_visible": visible_volume,
                        "steri_visible": visible_steri,
                        "steri_total": total_steri,
                        "id": row.id,
                    },
                )
                updated += 1
            except (TypeError, ValueError, ZeroDivisionError):
                skipped += 1

    print(f"Backfill volumi completato: {updated} record aggiornati, {skipped} saltati.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

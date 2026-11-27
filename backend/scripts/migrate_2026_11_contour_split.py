"""Genera contour_full + handle indices per le cataste salvate col solo contour_json."""
from __future__ import annotations

import json
import sys
from pathlib import Path

from sqlalchemy import create_engine, text

DB_PATH = Path("data/cataste.db")

# Riusiamo services.* per non duplicare la logica del contorno.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from services import (  # noqa: E402
    circles_from_json,
    compute_full_contour,
    map_contour_handles_to_indices,
    simplify_contour_with_indices,
)


def main() -> int:
    if not DB_PATH.exists():
        print(f"DB non trovato in {DB_PATH} — nulla da migrare.")
        return 0

    engine = create_engine(f"sqlite:///{DB_PATH}")
    updated = 0
    skipped = 0

    with engine.begin() as conn:
        rows = conn.execute(text(
            "SELECT id, circles_json, contour_json, contour_full_json, "
            "contour_handle_indices_json, stitched_width, stitched_height "
            "FROM catasta "
            "WHERE circles_json IS NOT NULL "
            "AND stitched_width IS NOT NULL AND stitched_height IS NOT NULL "
            "AND (contour_full_json IS NULL OR contour_handle_indices_json IS NULL)"
        )).fetchall()

        for row in rows:
            try:
                circles = circles_from_json(json.loads(row.circles_json))
                full = (
                    json.loads(row.contour_full_json)
                    if row.contour_full_json
                    else compute_full_contour(
                        circles, image_shape=(row.stitched_height, row.stitched_width)
                    )
                )
                handles = json.loads(row.contour_json) if row.contour_json else []

                if not full:
                    skipped += 1
                    continue

                if not handles:
                    handles, indices = simplify_contour_with_indices(full)
                else:
                    indices = map_contour_handles_to_indices(full, handles)

                conn.execute(
                    text(
                        "UPDATE catasta SET "
                        "contour_json = COALESCE(contour_json, :contour_json), "
                        "contour_full_json = :contour_full_json, "
                        "contour_handle_indices_json = :contour_handle_indices_json "
                        "WHERE id = :id"
                    ),
                    {
                        "contour_json": json.dumps(handles) if handles else None,
                        "contour_full_json": json.dumps(full),
                        "contour_handle_indices_json": json.dumps(indices) if indices else None,
                        "id": row.id,
                    },
                )
                updated += 1
            except Exception as exc:  # noqa: BLE001
                print(f"  SKIP {row.id}: {type(exc).__name__}: {exc}")
                skipped += 1

    print(f"Backfill contour completato: {updated} record aggiornati, {skipped} saltati.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

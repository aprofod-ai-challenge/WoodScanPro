"""Client minimale per i Worker Cloudflare (SQL su D1 + object storage su R2).

I due Worker fanno da proxy autenticato; il Worker SQL accetta solo un
sottoinsieme di SQL (CREATE/DROP TABLE, SELECT * FROM, DELETE FROM,
INSERT INTO ... VALUES).

Token hardcoded come nell'app Android: in demo locale non vale la pena
cablare variabili d'ambiente, in produzione si sposteranno fuori dal
codice.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

import requests

R2_URL = "https://woodscan-r2.nima00.workers.dev"
R2_TOKEN = "dcd36cbaa97f0944a3d22b32951d169aba2378e13434203500bc511ee052edf1"
SQL_URL = "https://woodscan-sql.nima00.workers.dev"
SQL_TOKEN = "16b101942dd7bb3cc7fe7567b473a15c7d5450c4be31b0666b38692e9a45a0e5"


class CloudflareError(RuntimeError):
    pass


def _sql(sql: str, params: list[Any] | None = None) -> list[dict]:
    r = requests.post(
        SQL_URL,
        headers={"Authorization": f"Bearer {SQL_TOKEN}"},
        json={"sql": sql, "params": params or []},
        timeout=15,
    )
    body = r.json()
    if not body.get("success"):
        raise CloudflareError(f"SQL fallita: {body.get('errors')}")
    return body["result"][0].get("results", [])


def list_scansioni() -> list[dict]:
    """Tutte le scansioni della tabella `scansioni`, piu' recenti prima.

    Il Worker non accetta ORDER BY nella whitelist, quindi ordiniamo in Python.
    """
    rows = _sql("SELECT * FROM scansioni")
    return sorted(rows, key=lambda r: r.get("data") or "", reverse=True)


def download_archivio(key: str, dest: Path) -> None:
    """Scarica <key> dal bucket R2 in `dest`, streaming."""
    r = requests.get(
        f"{R2_URL}/oggetto/{key}",
        headers={"Authorization": f"Bearer {R2_TOKEN}"},
        stream=True,
        timeout=120,
    )
    if not r.ok:
        raise CloudflareError(f"Download di {key} fallito: HTTP {r.status_code}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    with dest.open("wb") as f:
        for chunk in r.iter_content(chunk_size=1 << 20):
            if chunk:
                f.write(chunk)

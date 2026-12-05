"""
Carica un archivio .tar su R2 (bucket woodscan-videos) + inserisce una riga
nella tabella `scansioni` di D1, così la scansione appare nella home della webapp.

Uso:
    python upload_tar.py <path_tar> [id]

Se `id` è omesso, viene usato il nome del file senza estensione.
Richiede: pip install boto3 requests pyyaml

Credenziali lette da backend/src/config.yaml (non committato in git).
"""
from __future__ import annotations

import sys
from datetime import datetime, timezone
from pathlib import Path

import boto3
import requests
import yaml

_CONFIG_PATH = Path(__file__).resolve().parent.parent / "backend" / "src" / "config.yaml"
if not _CONFIG_PATH.is_file():
    print(f"✗ Config non trovata: {_CONFIG_PATH}")
    sys.exit(1)
with open(_CONFIG_PATH) as _f:
    _cfg = yaml.safe_load(_f)

ACCOUNT_ID    = _cfg["account_id"]
DATABASE_ID   = _cfg["d1"]["database_id"]
D1_TOKEN      = _cfg["d1"]["token"]
R2_BUCKET     = _cfg["r2"]["bucket"]
R2_ACCESS_KEY = _cfg["r2"]["access_key"]
R2_SECRET_KEY = _cfg["r2"]["secret_key"]

D1_URL = f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/d1/database/{DATABASE_ID}/query"

s3 = boto3.client(
    "s3",
    endpoint_url=f"https://{ACCOUNT_ID}.r2.cloudflarestorage.com",
    aws_access_key_id=R2_ACCESS_KEY,
    aws_secret_access_key=R2_SECRET_KEY,
    region_name="auto",
)


def upload_r2(path: Path, key: str) -> None:
    size_mb = path.stat().st_size / 1024 / 1024
    print(f"→ Upload R2 {path.name} ({size_mb:.1f} MB) come '{key}'…")
    s3.upload_file(str(path), R2_BUCKET, key)
    print(f"✓ Caricato su R2")


def insert_scansione(id_: str, archivio: str) -> None:
    data = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    r = requests.post(
        D1_URL,
        headers={"Authorization": f"Bearer {D1_TOKEN}"},
        json={
            "sql": "INSERT INTO scansioni (id, data, archivio) VALUES (?, ?, ?)",
            "params": [id_, data, archivio],
        },
        timeout=15,
    )
    body = r.json()
    if not body.get("success"):
        raise RuntimeError(f"INSERT D1 fallita: {body.get('errors')}")
    print(f"✓ Scansione registrata su D1 (id={id_}, data={data})")


if __name__ == "__main__":
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        sys.exit(1)

    path = Path(args[0]).expanduser().resolve()
    if not path.is_file():
        print(f"✗ File non trovato: {path}")
        sys.exit(1)

    id_ = args[1] if len(args) > 1 else path.stem
    archivio = f"{id_}.tar"

    try:
        upload_r2(path, archivio)
        insert_scansione(id_, archivio)
        print(f"\nFatto. Appare in home come scansione '{id_}'.")
    except Exception as e:
        print(f"✗ Errore: {e}")
        sys.exit(1)

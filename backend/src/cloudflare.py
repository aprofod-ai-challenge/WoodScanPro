from __future__ import annotations

import json
import shutil
import tarfile
import tempfile
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

import boto3
import requests
import yaml
from botocore.exceptions import ClientError

# Credenziali e account da config.yaml
_CONFIG_PATH = Path(__file__).parent / "config.yaml"
with open(_CONFIG_PATH) as _f:
    _cfg = yaml.safe_load(_f)

ACCOUNT_ID    = _cfg["account_id"]
DATABASE_ID   = _cfg["d1"]["database_id"]
R2_BUCKET     = _cfg["r2"]["bucket"]

# D1: API ufficiale Cloudflare (supporta multi-row INSERT, DELETE WHERE, ecc.)
D1_URL   = f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/d1/database/{DATABASE_ID}/query"
D1_TOKEN = _cfg["d1"]["token"]

# R2: S3-compatible API (supporta DELETE e PUT overwrite nativi)
R2_ACCESS_KEY = _cfg["r2"]["access_key"]
R2_SECRET_KEY = _cfg["r2"]["secret_key"]

TABLE = "cataste"
CERCHI_PREFIX = "cerchi"  # cerchi/<codice>.json su R2
# Tabella scansioni: coda tar caricati dall'app mobile. Letta da config per
# retrocompatibilità (prima era d1.tabella in config.yaml).
SCANSIONI_TABLE = _cfg["d1"].get("tabella", "scansioni")
# Cartella temporanea dove estrarre i tar scaricati da R2.
_SCANSIONI_CACHE = Path(tempfile.gettempdir()) / "woodscan"

class CloudflareError(RuntimeError):
    pass

# D1

def sql(query: str, params: list[Any] | None = None) -> list[dict]:
    r = requests.post(
        D1_URL,
        headers={"Authorization": f"Bearer {D1_TOKEN}"},
        json={"sql": query, "params": params or []},
        timeout=15,
    )
    body = r.json()
    if not body.get("success"):
        raise CloudflareError(f"SQL fallita: {body.get('errors')}")
    results = body.get("result", [])
    if not results:
        return []
    return results[0].get("results", []) or []

# Cataste

def list_cataste() -> list[dict]:
    rows = sql(f"SELECT * FROM {TABLE}")
    return sorted(rows, key=lambda r: r.get("modified_at") or "", reverse=True)

def get_catasta(codice: str) -> dict | None:
    rows = sql(f"SELECT * FROM {TABLE} WHERE codice = ?", [codice])
    return rows[0] if rows else None

def insert_catasta(data: dict) -> None:
    keys = list(data.keys())
    cols = ", ".join(keys)
    placeholders = ", ".join("?" for _ in keys)
    values = [data[k] for k in keys]
    sql(f"INSERT INTO {TABLE} ({cols}) VALUES ({placeholders})", values)

def update_catasta(codice: str, data: dict) -> None:
    if not data:
        return
    keys = list(data.keys())
    assignments = ", ".join(f"{k} = ?" for k in keys)
    values = [data[k] for k in keys] + [codice]
    sql(f"UPDATE {TABLE} SET {assignments} WHERE codice = ?", values)

def delete_catasta(codice: str) -> None:
    sql(f"DELETE FROM {TABLE} WHERE codice = ?", [codice])

# Cerchi: salvati come JSON su R2 (cerchi/<codice>.json).
# Scelta motivata: ~1000 cerchi per catasta, sempre caricati tutti insieme,
# nessuna query per-cerchio. D1 pagava 1000 read/write senza nessun beneficio
# relazionale → spostati su R2 (1 GET/PUT per catasta).

_CERCHI_COLS = ("cx", "cy", "radius", "confidence", "confidence_confirmed", "diametro")

def _cerchi_key(codice: str) -> str:
    return f"{CERCHI_PREFIX}/{codice}.json"

def list_cerchi(codice: str) -> list[dict]:
    """Ritorna i cerchi di una catasta (lista vuota se assenti)."""
    try:
        raw = _s3.get_object(Bucket=R2_BUCKET, Key=_cerchi_key(codice))["Body"].read()
    except ClientError as e:
        if e.response["Error"]["Code"] in ("NoSuchKey", "404"):
            return []
        raise CloudflareError(f"R2 GET cerchi {codice} fallita: {e}")
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return []

def insert_cerchi(codice: str, cerchi: list[dict]) -> None:
    """Salva TUTTI i cerchi della catasta (overwrite)."""
    if not cerchi:
        return
    data = [{k: c.get(k) for k in _CERCHI_COLS} for c in cerchi]
    try:
        _s3.put_object(
            Bucket=R2_BUCKET,
            Key=_cerchi_key(codice),
            Body=json.dumps(data).encode("utf-8"),
            ContentType="application/json",
        )
    except ClientError as e:
        raise CloudflareError(f"R2 PUT cerchi {codice} fallita: {e}")

def delete_cerchi(codice: str) -> None:
    try:
        _s3.delete_object(Bucket=R2_BUCKET, Key=_cerchi_key(codice))
    except ClientError as e:
        raise CloudflareError(f"R2 DELETE cerchi {codice} fallita: {e}")

# R2 (S3 client riutilizzato)

_s3 = boto3.client(
    "s3",
    endpoint_url=f"https://{ACCOUNT_ID}.r2.cloudflarestorage.com",
    aws_access_key_id=R2_ACCESS_KEY,
    aws_secret_access_key=R2_SECRET_KEY,
    region_name="auto",
)

def r2_get(key: str) -> bytes:
    try:
        return _s3.get_object(Bucket=R2_BUCKET, Key=key)["Body"].read()
    except ClientError as e:
        raise CloudflareError(f"R2 GET {key} fallita: {e}")

def r2_put(key: str, data: bytes) -> None:
    try:
        _s3.put_object(Bucket=R2_BUCKET, Key=key, Body=data)
    except ClientError as e:
        raise CloudflareError(f"R2 PUT {key} fallita: {e}")

def r2_delete(key: str) -> None:
    try:
        _s3.delete_object(Bucket=R2_BUCKET, Key=key)
    except ClientError as e:
        raise CloudflareError(f"R2 DELETE {key} fallita: {e}")

# Scansioni: coda tar caricati dall'app mobile.
# Tabella D1 separata da `cataste` perché il ciclo di vita è diverso:
# scansione grezza (tar su R2) → elaborata → riga in `cataste`.

@dataclass
class ScansioneD1:
    id: str              # codice della scansione (anche chiave R2: <id>.tar)
    data: datetime       # quando è stata fatta
    nome_archivio: str   # nome del tar su R2

def lista_scansioni() -> list[ScansioneD1]:
    """Tutte le scansioni registrate su D1."""
    righe = sql(f"SELECT id, data, archivio FROM {SCANSIONI_TABLE}")
    return [ScansioneD1(r["id"], datetime.fromisoformat(r["data"]), r["archivio"]) for r in righe]

def percorso_anteprima_scansione(id: str) -> Path:
    """Percorso della miniatura temporanea accanto ai file estratti."""
    if not id or id in {".", ".."} or Path(id).name != id or "/" in id or "\\" in id:
        raise ValueError("ID scansione non valido")
    return _SCANSIONI_CACHE / id / "preview.jpg"

def scarica_scansione(id: str) -> tuple[Path | None, Path | None, Path | None]:
    """Scarica <id>.tar da R2 in una cartella temporanea e restituisce
    (video, calibrazione, orientation). Riusa la cache se già scaricata."""
    cartella = _SCANSIONI_CACHE / id
    if not cartella.exists():
        _SCANSIONI_CACHE.mkdir(parents=True, exist_ok=True)
        provvisoria = Path(tempfile.mkdtemp(prefix=f".{id}_", dir=_SCANSIONI_CACHE))
        try:
            tar_path = provvisoria / f"{id}.tar"
            _s3.download_file(R2_BUCKET, f"{id}.tar", str(tar_path))
            with tarfile.open(tar_path) as tar:
                tar.extractall(provvisoria, filter="data")
            tar_path.unlink()
            provvisoria.rename(cartella)
        except Exception:
            shutil.rmtree(provvisoria, ignore_errors=True)
            if not cartella.exists():
                raise
    video = next(cartella.rglob("*.mp4"), None)
    calibrazione = next(cartella.rglob("calib*.json"), None)
    orientation = next(cartella.rglob("*orientation*.json"), None)
    return video, calibrazione, orientation

def rimuovi_scansione(id: str) -> None:
    """Cancella <id>.tar da R2, la riga su D1 e la copia locale."""
    try:
        _s3.delete_object(Bucket=R2_BUCKET, Key=f"{id}.tar")
    except ClientError as e:
        raise CloudflareError(f"R2 DELETE tar {id} fallita: {e}")
    sql(f"DELETE FROM {SCANSIONI_TABLE} WHERE id = ?", [id])
    shutil.rmtree(_SCANSIONI_CACHE / id, ignore_errors=True)

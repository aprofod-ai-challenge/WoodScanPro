from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Form, HTTPException, UploadFile, File
from fastapi.responses import Response
from pydantic import BaseModel, Field, ValidationError

import cloudflare

router = APIRouter(prefix="/cataste", tags=["cataste"])

# Colonne scheda + aggregati (modificabili via PATCH/POST)
SCHEDA_COLS = {
    # Localizzazione
    "zona", "latitudine", "longitudine",
    # Dati catasta
    "operatore", "data", "specie", "assortimento",
    "categoria", "categoria_altro", "classificazione",
    "lunghezza", "n_carri", "note",
    # Aggregati da /estimate × nCarri
    "volume_m3_con_carri", "volume_m3_senza_carri",
    "volume_mst_con_carri", "volume_mst_senza_carri",
    "volume_unitario_m3",
    "n_tronchi_con_carri", "n_tronchi_senza_carri",
    "diametro_medio_cm", "pieni_vuoti_ratio",
}
# Colonne di sistema modificabili
SYSTEM_COLS = {"stato", "confirmed_at"}

# Timestamp corrente
def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")

class ReferenceMeasurement(BaseModel):
    start_x: float = Field(allow_inf_nan=False)
    start_y: float = Field(allow_inf_nan=False)
    end_x: float = Field(allow_inf_nan=False)
    end_y: float = Field(allow_inf_nan=False)
    actual_length: float = Field(gt=0, allow_inf_nan=False)

class CatastaPatch(BaseModel):
    metadata: Optional[dict] = None     # campi scheda/aggregati/stato
    contour: Optional[list] = None      # lista di {x, y}
    cerchi: Optional[list] = None       # lista di cerchi
    reference_measurement: Optional[ReferenceMeasurement] = None

def _decode_reference_measurement(row: dict | None) -> dict | None:
    if row is None:
        return None
    raw = row.get("reference_measurement")
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            parsed = None
        row["reference_measurement"] = parsed if isinstance(parsed, dict) else None
    return row

# Lista cataste (solo metadati, no cerchi)
@router.get("")
def list_cataste():
    return [_decode_reference_measurement(row) for row in cloudflare.list_cataste()]

# Lista cataste + cerchi + contour parsato (per archivio)
@router.get("/full")
def list_cataste_full():
    rows = cloudflare.list_cataste()
    full = []
    for row in rows:
        enriched = dict(row)
        _decode_reference_measurement(enriched)
        if enriched.get("contour"):
            try:
                enriched["contour"] = json.loads(enriched["contour"])
            except json.JSONDecodeError:
                enriched["contour"] = None
        enriched["cerchi"] = cloudflare.list_cerchi(row["codice"])
        full.append(enriched)
    return full

# Dettaglio catasta (metadati + cerchi + contour parsato)
@router.get("/{codice}")
def get_catasta(codice: str):
    row = cloudflare.get_catasta(codice)
    if row is None:
        raise HTTPException(404, f"Catasta '{codice}' non trovata")
    _decode_reference_measurement(row)
    if row.get("contour"):
        try:
            row["contour"] = json.loads(row["contour"])
        except json.JSONDecodeError:
            row["contour"] = None
    row["cerchi"] = cloudflare.list_cerchi(codice)
    return row

# PNG stitched da R2
@router.get("/{codice}/stitched")
def get_stitched(codice: str):
    row = cloudflare.get_catasta(codice)
    if row is None or not row.get("stitched_key"):
        raise HTTPException(404, "Immagine stitched non trovata")
    try:
        png = cloudflare.r2_get(row["stitched_key"])
    except cloudflare.CloudflareError as e:
        raise HTTPException(502, str(e))
    return Response(content=png, media_type="image/png")

# Crea una nuova catasta come bozza
@router.post("", status_code=201)
async def create_catasta(
    codice: str = Form(...),
    stitched: UploadFile = File(...),
    data: str = Form("{}"),
):
    if cloudflare.get_catasta(codice) is not None:
        raise HTTPException(409, f"Codice '{codice}' gia' usato")

    try:
        payload = json.loads(data)
    except json.JSONDecodeError as e:
        raise HTTPException(400, f"JSON malformato: {e}")

    cerchi = payload.get("cerchi") or []
    contour = payload.get("contour")
    metadata = payload.get("metadata") or {}
    try:
        reference = (
            ReferenceMeasurement.model_validate(payload["reference_measurement"])
            if payload.get("reference_measurement") is not None
            else None
        )
    except ValidationError as exc:
        raise HTTPException(422, detail=exc.errors()) from exc

    # 1. Upload PNG su R2
    stitched_key = f"{codice}.png"
    png_bytes = await stitched.read()
    try:
        cloudflare.r2_put(stitched_key, png_bytes)
    except cloudflare.CloudflareError as e:
        raise HTTPException(502, f"Upload R2 fallito: {e}")

    # 2. Insert catasta su D1
    now = _now_iso()
    row = {
        "codice": codice,
        "stato": "bozza",
        "created_at": now,
        "modified_at": now,
        "stitched_key": stitched_key,
        "contour": json.dumps(contour) if contour is not None else None,
        "reference_measurement": reference.model_dump_json() if reference else None,
    }
    for k, v in metadata.items():
        if k in SCHEDA_COLS:
            row[k] = v

    try:
        cloudflare.insert_catasta(row)
    except cloudflare.CloudflareError as e:
        try: cloudflare.r2_delete(stitched_key)
        except Exception: pass
        raise HTTPException(502, f"Insert catasta fallito: {e}")

    # 3. Insert cerchi (N chiamate)
    if cerchi:
        try:
            cloudflare.insert_cerchi(codice, cerchi)
        except cloudflare.CloudflareError as e:
            # Rollback catasta + cerchi parziali + R2
            try: cloudflare.delete_cerchi(codice)
            except Exception: pass
            try: cloudflare.delete_catasta(codice)
            except Exception: pass
            try: cloudflare.r2_delete(stitched_key)
            except Exception: pass
            raise HTTPException(502, f"Insert cerchi fallito: {e}")

    return _decode_reference_measurement(cloudflare.get_catasta(codice))

# Aggiorna una catasta (scheda, contour, cerchi)
@router.patch("/{codice}")
def patch_catasta(codice: str, payload: CatastaPatch):
    row = cloudflare.get_catasta(codice)
    if row is None:
        raise HTTPException(404, f"Catasta '{codice}' non trovata")

    d1_update: dict = {"modified_at": _now_iso()}
    if payload.metadata:
        for k, v in payload.metadata.items():
            if k in SCHEDA_COLS or k in SYSTEM_COLS:
                d1_update[k] = v
    if payload.contour is not None:
        d1_update["contour"] = json.dumps(payload.contour)
    if "reference_measurement" in payload.model_fields_set:
        d1_update["reference_measurement"] = (
            payload.reference_measurement.model_dump_json()
            if payload.reference_measurement is not None
            else None
        )

    try:
        cloudflare.update_catasta(codice, d1_update)
    except cloudflare.CloudflareError as e:
        raise HTTPException(502, f"Update catasta fallito: {e}")

    # Re-upload cerchi: cancella e re-inserisci
    if payload.cerchi is not None:
        try:
            cloudflare.delete_cerchi(codice)
            cloudflare.insert_cerchi(codice, payload.cerchi)
        except cloudflare.CloudflareError as e:
            raise HTTPException(502, f"Update cerchi fallito: {e}")

    return get_catasta(codice)

# Elimina catasta + cerchi + PNG
@router.delete("/{codice}", status_code=204)
def delete_catasta(codice: str):
    row = cloudflare.get_catasta(codice)
    if row is None:
        raise HTTPException(404, f"Catasta '{codice}' non trovata")

    if row.get("stitched_key"):
        try: cloudflare.r2_delete(row["stitched_key"])
        except cloudflare.CloudflareError: pass

    try: cloudflare.delete_cerchi(codice)
    except cloudflare.CloudflareError: pass

    try:
        cloudflare.delete_catasta(codice)
    except cloudflare.CloudflareError as e:
        raise HTTPException(502, f"Delete catasta fallito: {e}")

    return Response(status_code=204)

"""
Schemi Pydantic per gli endpoint cataste.

Il modello di DB `Catasta` vive in db.py; qui ci sono solo le proiezioni
I/O usate dal router:

- CatastaRead      -> vista "elenco/archivio" per il frontend
- CatastaEditorRead -> CatastaRead + contorno completo e mapping handles
- CatastaPatch     -> campi aggiornabili via PATCH
- ConfirmRequest   -> body di POST /cataste/{id}/confirm
"""
from __future__ import annotations

import json
from datetime import datetime
from typing import Any, Optional

from pydantic import BaseModel, Field

from db import Catasta, Categoria, ProgressPhase, StatoCatasta
from volume_estimator import DistanceMeasurement


class CatastaRead(BaseModel):
    """Vista di una catasta per il frontend."""
    id: str
    stato: StatoCatasta
    codice: str
    zona: Optional[str]
    specie: Optional[str]
    categoria: Optional[Categoria]
    assortimento: Optional[str]
    categoria_scheda: Optional[str]
    note: Optional[str]
    lunghezza_tronchi: float
    n_carri: int
    scheda_dati: Optional[dict[str, Any]]

    created_at: datetime
    processed_at: Optional[datetime]
    confirmed_at: Optional[datetime]

    has_video: bool
    has_thumbnail: bool
    has_stitched: bool

    circles: list[dict]
    stitched_width: Optional[int]
    stitched_height: Optional[int]
    reference_measurement: Optional[dict]
    contour: list[list[int]]
    contour_manual: bool

    tronchi_count: Optional[int]
    volume_m3_con_carri: Optional[float]
    volume_m3_senza_carri: Optional[float]
    volume_steri_con_carri: Optional[float]
    volume_steri_senza_carri: Optional[float]
    diametro_medio_cm: Optional[float]
    pieni_vuoti_ratio: Optional[float]

    progress_phase: ProgressPhase
    progress_percent: int
    progress_message: Optional[str]
    error_message: Optional[str]

    @classmethod
    def from_orm_row(cls, c: Catasta) -> "CatastaRead":
        return cls(
            id=c.id,
            stato=c.stato,
            codice=c.codice,
            zona=c.zona,
            specie=c.specie,
            categoria=c.categoria,
            assortimento=c.assortimento,
            categoria_scheda=c.categoria_scheda,
            note=c.note,
            lunghezza_tronchi=c.lunghezza_tronchi,
            n_carri=c.n_carri or 0,
            scheda_dati=json.loads(c.scheda_dati_json) if c.scheda_dati_json else None,
            created_at=c.created_at,
            processed_at=c.processed_at,
            confirmed_at=c.confirmed_at,
            has_video=bool(c.video_filename),
            has_thumbnail=bool(c.thumbnail_filename),
            has_stitched=bool(c.stitched_filename),
            circles=json.loads(c.circles_json) if c.circles_json else [],
            stitched_width=c.stitched_width,
            stitched_height=c.stitched_height,
            reference_measurement=(
                json.loads(c.reference_measurement_json)
                if c.reference_measurement_json else None
            ),
            contour=json.loads(c.contour_json) if c.contour_json else [],
            contour_manual=bool(c.contour_manual),
            tronchi_count=c.tronchi_count,
            volume_m3_con_carri=c.volume_m3_con_carri,
            volume_m3_senza_carri=c.volume_m3_senza_carri,
            volume_steri_con_carri=c.volume_steri_con_carri,
            volume_steri_senza_carri=c.volume_steri_senza_carri,
            diametro_medio_cm=c.diametro_medio_cm,
            pieni_vuoti_ratio=c.pieni_vuoti_ratio,
            progress_phase=c.progress_phase,
            progress_percent=c.progress_percent,
            progress_message=c.progress_message,
            error_message=c.error_message,
        )


class CatastaEditorRead(CatastaRead):
    """Dettaglio editor con bordo backend completo e mapping delle maniglie."""
    contour_full: list[list[int]] = Field(default_factory=list)
    contour_indices: list[int] = Field(default_factory=list)

    @classmethod
    def from_orm_row(cls, c: Catasta) -> "CatastaEditorRead":
        data = CatastaRead.from_orm_row(c).model_dump()
        data["contour_full"] = json.loads(c.contour_full_json) if c.contour_full_json else []
        data["contour_indices"] = (
            json.loads(c.contour_handle_indices_json)
            if c.contour_handle_indices_json else []
        )
        return cls(**data)


class CatastaPatch(BaseModel):
    """Campi aggiornabili dall'editor web."""
    codice: Optional[str] = None
    zona: Optional[str] = None
    specie: Optional[str] = None
    categoria: Optional[Categoria] = None
    assortimento: Optional[str] = None
    categoria_scheda: Optional[str] = None
    note: Optional[str] = None
    lunghezza_tronchi: Optional[float] = Field(default=None, gt=0)
    # Numero carri (sostegni non visibili). Correzione volume + conteggio.
    n_carri: Optional[int] = Field(default=None, ge=0)
    scheda_dati: Optional[dict[str, Any]] = None
    # circles: [{"x": .., "y": .., "r": ..}]
    circles: Optional[list[dict]] = None
    # reference: {"start_x", "start_y", "end_x", "end_y", "actual_length"}
    reference_measurement: Optional[dict] = None
    # contour: [[x, y], ...] in pixel immagine stitched. Se passato da
    # qui (anche come []) viene marcato come manuale e non ricalcolato.
    contour: Optional[list[list[int]]] = None
    contour_full: Optional[list[list[int]]] = None
    contour_indices: Optional[list[int]] = None


class ConfirmRequest(BaseModel):
    # Se non passato, usa reference_measurement salvato nel DB.
    measurement: Optional[DistanceMeasurement] = None
    lunghezza_tronchi: Optional[float] = Field(default=None, gt=0)

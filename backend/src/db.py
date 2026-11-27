"""
Persistenza cataste — SQLite locale via SQLModel.

Il DB sta in `data/cataste.db` (relativo alla cwd del server, che per
convenzione è `WoodVision/backend/`). Lo schema è pensato per essere
portato tale e quale a Cloudflare D1 (SQLite-compatible) in Fase 5:
SQLModel + UUID string ci consentono il porting cambiando solo la
connection string.
"""
from __future__ import annotations

import enum
import json
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from sqlalchemy import text
from sqlmodel import Field, Session, SQLModel, create_engine


# ------------------------------------------------------------------
# Enum
# ------------------------------------------------------------------

class StatoCatasta(str, enum.Enum):
    uploaded = "uploaded"
    processing = "processing"
    ready_to_review = "ready_to_review"
    confirmed = "confirmed"
    failed = "failed"


class Categoria(str, enum.Enum):
    normale = "normale"
    azzurramento = "azzurramento"
    bostrico = "bostrico"


class ProgressPhase(str, enum.Enum):
    """Sotto-stato di `processing` per il feed SSE."""
    idle = "idle"
    stitching = "stitching"
    predicting = "predicting"
    fitting_circles = "fitting_circles"
    estimating = "estimating"
    done = "done"


# ------------------------------------------------------------------
# Tabella Catasta
# ------------------------------------------------------------------

class Catasta(SQLModel, table=True):
    # --- identità e stato ---
    id: str = Field(default_factory=lambda: str(uuid.uuid4()), primary_key=True)
    stato: StatoCatasta = Field(default=StatoCatasta.uploaded, index=True)

    # --- metadati dal mobile all'upload ---
    codice: str = Field(index=True)
    zona: Optional[str] = Field(default=None, index=True)

    # --- metadati dall'editor web ---
    specie: Optional[str] = None
    categoria: Optional[Categoria] = None
    assortimento: Optional[str] = None
    categoria_scheda: Optional[str] = None
    note: Optional[str] = None
    lunghezza_tronchi: float = Field(default=4.0)  # metri
    # Tutti i campi della scheda operatore, inclusi quelli ancora non
    # normalizzati in colonne dedicate.
    scheda_dati_json: Optional[str] = None
    # Numero "carri" (sostegni / tronchi non visibili nella faccia della
    # catasta ma parte di essa). Usato come correttivo:
    #   tronchi_tot = tronchi_visibili + n_carri
    #   volume_tot  = volume_cerchi + n_carri · volume_unitario_medio
    # Inserito a mano dall'operatore. Default 0 = nessuna correzione.
    n_carri: int = Field(default=0)
    # Catasta creata via upload diretto di immagine (pagina debug):
    # salta stitching, usa l'immagine così com'è. Serve a distinguere
    # dove sta il file (data/debug_images/ vs data/stitched/).
    is_debug: bool = Field(default=False)

    # --- timestamps ---
    created_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    processed_at: Optional[datetime] = None
    confirmed_at: Optional[datetime] = None

    # --- file su disco (relativi a data/) ---
    video_filename: Optional[str] = None       # data/videos/<id>.mp4
    thumbnail_filename: Optional[str] = None   # data/thumbnails/<id>.jpg
    stitched_filename: Optional[str] = None    # data/stitched/<id>.png

    # --- risultati del modello ---
    # Cerchi: JSON string di [{"x": float, "y": float, "r": float}, ...].
    # Dimensioni in pixel sull'immagine stitched.
    circles_json: Optional[str] = None
    stitched_width: Optional[int] = None
    stitched_height: Optional[int] = None

    # Riferimento metrico (2 punti + distanza reale in metri):
    # JSON string {"start_x": float, "start_y": float, "end_x": float,
    #              "end_y": float, "actual_length": float}
    # Settato dall'operatore nell'editor, usato al confirm per /estimate.
    reference_measurement_json: Optional[str] = None

    # Punti-maniglia ridotti (~150) dell'editor.
    contour_json: Optional[str] = None
    # Contorno completo backend, visualizzato e usato nelle metriche.
    contour_full_json: Optional[str] = None
    # Indici nel contorno completo corrispondenti ai punti editabili.
    contour_handle_indices_json: Optional[str] = None
    contour_manual: bool = Field(default=False)

    # --- metriche finali (dopo confirm) ---
    tronchi_count: Optional[int] = None
    volume_m3: Optional[float] = None
    volume_m3_senza_carri: Optional[float] = None
    # Volume apparente della catasta (metro stero accatastato, vuoti inclusi).
    volume_steri: Optional[float] = None
    volume_steri_con_carri: Optional[float] = None
    diametro_medio_cm: Optional[float] = None
    pieni_vuoti_ratio: Optional[float] = None

    # --- progress live (letto dallo stream SSE) ---
    progress_phase: ProgressPhase = Field(default=ProgressPhase.idle)
    progress_percent: int = Field(default=0)
    progress_message: Optional[str] = None
    error_message: Optional[str] = None


# ------------------------------------------------------------------
# Engine + session
# ------------------------------------------------------------------

DATA_DIR = Path("data")
DB_PATH = DATA_DIR / "cataste.db"

# `check_same_thread=False` perché il background task gira in un thread
# diverso dalla request HTTP che l'ha lanciato.
_engine = create_engine(
    f"sqlite:///{DB_PATH}",
    connect_args={"check_same_thread": False},
    echo=False,
)


def init_db() -> None:
    """Crea le cartelle e lo schema se non esistono. Idempotente.

    Applica anche soft-migration minimali: se la tabella `catasta` esiste
    già da una versione precedente senza qualche colonna, la aggiunge via
    ALTER TABLE invece di richiedere di cancellare il DB.
    """
    DATA_DIR.mkdir(exist_ok=True)
    (DATA_DIR / "videos").mkdir(exist_ok=True)
    (DATA_DIR / "thumbnails").mkdir(exist_ok=True)
    (DATA_DIR / "stitched").mkdir(exist_ok=True)
    (DATA_DIR / "debug_images").mkdir(exist_ok=True)
    SQLModel.metadata.create_all(_engine)

    # Soft migrations — SQLite supporta ADD COLUMN senza riscrivere la tabella.
    pending = {
        "reference_measurement_json": "TEXT",
        "contour_json": "TEXT",
        "contour_full_json": "TEXT",
        "contour_handle_indices_json": "TEXT",
        "contour_manual": "INTEGER DEFAULT 0",
        "n_carri": "INTEGER DEFAULT 0",
        "is_debug": "INTEGER DEFAULT 0",
        "volume_steri": "REAL",
        "volume_m3_senza_carri": "REAL",
        "volume_steri_con_carri": "REAL",
        "scheda_dati_json": "TEXT",
        "assortimento": "TEXT",
        "categoria_scheda": "TEXT",
    }
    with _engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(catasta)")).fetchall()
        existing = {r[1] for r in rows}
        for col, coltype in pending.items():
            if col not in existing:
                conn.execute(text(f"ALTER TABLE catasta ADD COLUMN {col} {coltype}"))

        # Backfill delle cataste confermate: volume_m3 include già la
        # correzione dei carri, mentre il rapporto pieni/vuoti descrive i
        # tronchi visibili. Ricaviamo i valori senza/con carri coerenti.
        saved = conn.execute(text(
            "SELECT id, volume_m3, volume_m3_senza_carri, volume_steri, "
            "volume_steri_con_carri, pieni_vuoti_ratio, circles_json, n_carri "
            "FROM catasta WHERE volume_m3 IS NOT NULL "
            "AND (volume_m3_senza_carri IS NULL OR volume_steri IS NULL "
            "OR volume_steri_con_carri IS NULL)"
        )).fetchall()
        for row in saved:
            try:
                visible_count = len(json.loads(row.circles_json or "[]"))
                if visible_count <= 0:
                    continue
                visible_volume = row.volume_m3_senza_carri
                if visible_volume is None:
                    visible_volume = row.volume_m3 / (
                        1 + (row.n_carri or 0) / visible_count
                    )
                fill_ratio = row.pieni_vuoti_ratio
                visible_steri = row.volume_steri
                if visible_steri is None and fill_ratio and fill_ratio > 0:
                    visible_steri = visible_volume / fill_ratio
                total_steri = row.volume_steri_con_carri
                if total_steri is None and visible_steri is not None and visible_volume > 0:
                    total_steri = visible_steri * row.volume_m3 / visible_volume
                conn.execute(
                    text("UPDATE catasta SET "
                         "volume_m3_senza_carri = COALESCE(volume_m3_senza_carri, :m3_visible), "
                         "volume_steri = COALESCE(volume_steri, :steri_visible), "
                         "volume_steri_con_carri = COALESCE(volume_steri_con_carri, :steri_total) "
                         "WHERE id = :id"),
                    {"m3_visible": visible_volume, "steri_visible": visible_steri,
                     "steri_total": total_steri, "id": row.id},
                )
            except (TypeError, ValueError, ZeroDivisionError):
                continue


def get_session() -> Session:
    """FastAPI dependency: nuova sessione per ogni request."""
    with Session(_engine) as session:
        yield session


def engine():
    """Esposto per i background task che aprono la sessione manualmente."""
    return _engine

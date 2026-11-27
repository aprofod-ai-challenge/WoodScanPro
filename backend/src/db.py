"""Persistenza cataste su SQLite locale (data/cataste.db).

Schema pensato per essere portato su Cloudflare D1 cambiando solo la
connection string: tutto SQLite-compatible, PK come stringa UUID.
"""
from __future__ import annotations

import enum
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from sqlalchemy import text
from sqlmodel import Field, Session, SQLModel, create_engine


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
    idle = "idle"
    stitching = "stitching"
    predicting = "predicting"
    fitting_circles = "fitting_circles"
    estimating = "estimating"
    done = "done"


class Catasta(SQLModel, table=True):
    id: str = Field(default_factory=lambda: str(uuid.uuid4()), primary_key=True)
    stato: StatoCatasta = Field(default=StatoCatasta.uploaded, index=True)

    codice: str = Field(index=True)
    zona: Optional[str] = Field(default=None, index=True)
    # Codice della scansione sorgente sulla tabella Cloudflare `scansioni`
    # (null = catasta creata localmente, senza import).
    codice_cloudflare: Optional[str] = Field(default=None, index=True)

    specie: Optional[str] = None
    categoria: Optional[Categoria] = None
    assortimento: Optional[str] = None
    categoria_scheda: Optional[str] = None
    note: Optional[str] = None
    lunghezza_tronchi: float = Field(default=4.0)  # metri
    # Blob dei campi scheda operatore non ancora promossi a colonne.
    scheda_dati_json: Optional[str] = None
    # Tronchi non visibili (puntoni laterali, sostegni a terra). Si sommano
    # al conteggio e al volume con il volume medio dei tronchi visibili.
    n_carri: int = Field(default=0)
    # Catasta creata via foto diretta (pagina debug): file in debug_images/
    # anziche' stitched/.
    is_debug: bool = Field(default=False)

    created_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    processed_at: Optional[datetime] = None
    confirmed_at: Optional[datetime] = None

    video_filename: Optional[str] = None
    thumbnail_filename: Optional[str] = None
    stitched_filename: Optional[str] = None

    circles_json: Optional[str] = None
    stitched_width: Optional[int] = None
    stitched_height: Optional[int] = None

    reference_measurement_json: Optional[str] = None

    # Handle editabili (~150 punti) usati dall'editor.
    contour_json: Optional[str] = None
    # Contorno completo: usato per le metriche e per ridisegnare la linea.
    contour_full_json: Optional[str] = None
    # Indice nel contorno completo per ogni handle.
    contour_handle_indices_json: Optional[str] = None
    contour_manual: bool = Field(default=False)

    tronchi_count: Optional[int] = None
    volume_m3_con_carri: Optional[float] = None
    volume_m3_senza_carri: Optional[float] = None
    volume_steri_con_carri: Optional[float] = None
    volume_steri_senza_carri: Optional[float] = None
    diametro_medio_cm: Optional[float] = None
    pieni_vuoti_ratio: Optional[float] = None

    progress_phase: ProgressPhase = Field(default=ProgressPhase.idle)
    progress_percent: int = Field(default=0)
    progress_message: Optional[str] = None
    error_message: Optional[str] = None


DATA_DIR = Path("data")
DB_PATH = DATA_DIR / "cataste.db"

# check_same_thread=False: il background task gira su un thread diverso dalla request.
_engine = create_engine(
    f"sqlite:///{DB_PATH}",
    connect_args={"check_same_thread": False},
    echo=False,
)


def init_db() -> None:
    """Prepara data/ e schema. Soft-migra solo colonne, mai valori.

    Se mancano colonne su un DB vecchio le aggiunge via ALTER TABLE.
    I backfill dei valori derivati e i rename sono in backend/scripts/.
    """
    DATA_DIR.mkdir(exist_ok=True)
    (DATA_DIR / "videos").mkdir(exist_ok=True)
    (DATA_DIR / "thumbnails").mkdir(exist_ok=True)
    (DATA_DIR / "stitched").mkdir(exist_ok=True)
    (DATA_DIR / "debug_images").mkdir(exist_ok=True)
    SQLModel.metadata.create_all(_engine)

    pending = {
        "reference_measurement_json": "TEXT",
        "contour_json": "TEXT",
        "contour_full_json": "TEXT",
        "contour_handle_indices_json": "TEXT",
        "contour_manual": "INTEGER DEFAULT 0",
        "n_carri": "INTEGER DEFAULT 0",
        "is_debug": "INTEGER DEFAULT 0",
        "volume_m3_con_carri": "REAL",
        "volume_m3_senza_carri": "REAL",
        "volume_steri_con_carri": "REAL",
        "volume_steri_senza_carri": "REAL",
        "scheda_dati_json": "TEXT",
        "assortimento": "TEXT",
        "categoria_scheda": "TEXT",
        "codice_cloudflare": "TEXT",
    }
    with _engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(catasta)")).fetchall()
        existing = {r[1] for r in rows}
        for col, coltype in pending.items():
            if col not in existing:
                conn.execute(text(f"ALTER TABLE catasta ADD COLUMN {col} {coltype}"))


def get_session() -> Session:
    with Session(_engine) as session:
        yield session


def engine():
    return _engine

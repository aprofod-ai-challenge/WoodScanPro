"""Client per le cataste WoodScan su Cloudflare: metadati su D1, archivi .tar su R2."""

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


@dataclass
class CatastaD1:
    id: str              # codice della scansione
    data: datetime       # quando è stata fatta
    nome_archivio: str   # nome del tar su R2 (<id>.tar)


class CloudflareClient:
    """Legge, scarica e rimuove le cataste caricate dall'app."""

    def __init__(self, config_path: str) -> None:
        # Lettura del file di configurazione
        with open(config_path) as f:
            config = yaml.safe_load(f)
        account_id: str = config["account_id"]
        d1: dict[str, str] = config["d1"]
        r2: dict[str, str] = config["r2"]

        # D1: indirizzo e token per le query via API REST
        self.tabella = d1["tabella"]
        self.d1_url = f"https://api.cloudflare.com/client/v4/accounts/{account_id}/d1/database/{d1['database_id']}/query"
        self.headers = {"Authorization": f"Bearer {d1['token']}"}

        # R2: client S3 compatibile
        self.bucket = r2["bucket"]
        self.s3 = boto3.client(
            "s3",
            endpoint_url=f"https://{account_id}.r2.cloudflarestorage.com",
            aws_access_key_id=r2["access_key"],
            aws_secret_access_key=r2["secret_key"],
            region_name="auto",
        )

        # Cataste scaricate nella cartella temporanea di sistema (su Windows %TEMP%\woodscan)
        self.cartella_dati = Path(tempfile.gettempdir()) / "woodscan"

    def query(self, sql: str, params: list[Any] | None = None) -> list[dict[str, Any]]:
        """Esegue una query su D1 e restituisce le righe come dizionari."""
        r = requests.post(self.d1_url, headers=self.headers, json={"sql": sql, "params": params or []}, timeout=30)
        data = r.json()
        if not data["success"]:
            raise RuntimeError(data["errors"])
        return data["result"][0]["results"]

    def lista_cataste(self) -> list[CatastaD1]:
        """Tutte le cataste registrate su D1."""
        righe = self.query(f"SELECT id, data, archivio FROM {self.tabella}")
        return [CatastaD1(r["id"], datetime.fromisoformat(r["data"]), r["archivio"]) for r in righe]

    def scarica_catasta(self, id: str) -> tuple[Path | None, Path | None, Path | None]:
        """Scarica <id>.tar da R2 in una cartella temporanea e restituisce i percorsi di
        (video, calibrazione, orientation). Se la catasta è già stata scaricata la riusa.
        """
        cartella = self.cartella_dati / id

        if not cartella.exists():
            # Si estrae in una cartella provvisoria e la si rinomina solo a lavoro finito:
            # così una cartella <id> esistente è sempre completa
            self.cartella_dati.mkdir(parents=True, exist_ok=True)
            provvisoria = Path(tempfile.mkdtemp(prefix=f".{id}_", dir=self.cartella_dati))
            try:
                tar_path = provvisoria / f"{id}.tar"
                self.s3.download_file(self.bucket, f"{id}.tar", str(tar_path))
                with tarfile.open(tar_path) as tar:
                    tar.extractall(provvisoria, filter="data")
                tar_path.unlink()
                provvisoria.rename(cartella)
            except Exception:
                shutil.rmtree(provvisoria, ignore_errors=True)
                if not cartella.exists():   # nel frattempo può averla scaricata un'altra richiesta
                    raise

        video = next(cartella.rglob("*.mp4"), None)
        calibrazione = next(cartella.rglob("calib*.json"), None)
        orientation = next(cartella.rglob("*orientation*.json"), None)
        return video, calibrazione, orientation

    def rimuovi_catasta(self, id: str) -> None:
        """Cancella <id>.tar da R2, la riga corrispondente da D1 e la copia locale."""
        self.s3.delete_object(Bucket=self.bucket, Key=f"{id}.tar")
        self.query(f"DELETE FROM {self.tabella} WHERE id = ?", [id])
        shutil.rmtree(self.cartella_dati / id, ignore_errors=True)

if __name__ == "__main__":
    client = CloudflareClient("config.yaml")

    for catasta in client.lista_cataste():
        print(catasta)

    video, calibrazione, orientation = client.scarica_catasta("test01")
    print(video)
    print(calibrazione)
    print(orientation)
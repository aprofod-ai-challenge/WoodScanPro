import io
import tarfile
from dataclasses import dataclass
from datetime import datetime
from typing import Any

import boto3
import requests
import yaml


@dataclass
class Catasta:
    id: str              # codice della scansione
    data: datetime       # quando è stata fatta
    archivio: str        # nome del tar su R2 (<id>.tar)


class CloudflareClient:
    """Accesso alle cataste: metadati su D1, archivi .tar su R2."""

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

    def query(self, sql: str, params: list[Any] | None = None) -> list[dict[str, Any]]:
        """Esegue una query su D1 e restituisce le righe come dizionari."""
        r = requests.post(self.d1_url, headers=self.headers, json={"sql": sql, "params": params or []}, timeout=30)
        data = r.json()
        if not data["success"]:
            raise RuntimeError(data["errors"])
        return data["result"][0]["results"]

    def lista_cataste(self) -> list[Catasta]:
        """Tutte le cataste registrate su D1."""
        righe = self.query(f"SELECT id, data, archivio FROM {self.tabella}")
        return [Catasta(r["id"], datetime.fromisoformat(r["data"]), r["archivio"]) for r in righe]

    def scarica_catasta(self, id: str) -> tuple[bytes, bytes, bytes]:
        """Scarica <id>.tar da R2 e restituisce (video, calibrazione, orientation)."""
        archivio = self.s3.get_object(Bucket=self.bucket, Key=f"{id}.tar")["Body"].read()

        video = calibrazione = orientation = b""
        with tarfile.open(fileobj=io.BytesIO(archivio)) as tar:
            for f in tar.getmembers():
                if not f.isfile():
                    continue
                contenuto = tar.extractfile(f).read()
                # Il file si riconosce dal nome; quello che non è calibrazione né orientation è il video
                if "calib" in f.name.lower():
                    calibrazione = contenuto
                elif "orient" in f.name.lower():
                    orientation = contenuto
                else:
                    video = contenuto
        return video, calibrazione, orientation

    def rimuovi_catasta(self, id: str) -> None:
        """Cancella <id>.tar da R2 e la riga corrispondente da D1."""
        self.s3.delete_object(Bucket=self.bucket, Key=f"{id}.tar")
        self.query(f"DELETE FROM {self.tabella} WHERE id = ?", [id])


if __name__ == "__main__":
    client = CloudflareClient("config.yaml")
    for catasta in client.lista_cataste():
        print(catasta)
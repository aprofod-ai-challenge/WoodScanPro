import io
import tarfile

import boto3
import requests

ACCOUNT_ID = "852d1480edb60924bd0516e8154326c7"
DATABASE_ID = "5c231a7e-0379-4f84-87bd-e0e7fa68f377"
BUCKET = "woodscan-videos"   # bucket R2 dove l'app carica i <id>.tar
TABELLA = "scansioni"


class CloudflareClient:
    def __init__(self, d1_token, r2_access_key, r2_secret_key):
        self.d1_url = f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/d1/database/{DATABASE_ID}/query"
        self.headers = {"Authorization": f"Bearer {d1_token}"}
        self.s3 = boto3.client(
            "s3",
            endpoint_url=f"https://{ACCOUNT_ID}.r2.cloudflarestorage.com",
            aws_access_key_id=r2_access_key,
            aws_secret_access_key=r2_secret_key,
            region_name="auto",
        )

    def query(self, sql, params=None):
        r = requests.post(self.d1_url, headers=self.headers, json={"sql": sql, "params": params or []}, timeout=30)
        data = r.json()
        if not data["success"]:
            raise RuntimeError(data["errors"])
        return data["result"][0]["results"]

    def lista_cataste(self):
        """Tutte le righe della tabella (id, data, archivio)."""
        return self.query(f"SELECT * FROM {TABELLA}")

    def scarica_catasta(self, id):
        """Restituisce il contenuto (bytes) di ogni file in <id>.tar, nell'ordine del tar."""
        archivio = self.s3.get_object(Bucket=BUCKET, Key=f"{id}.tar")["Body"].read()
        with tarfile.open(fileobj=io.BytesIO(archivio)) as tar:
            return tuple(tar.extractfile(f).read() for f in tar.getmembers() if f.isfile())

    def rimuovi_catasta(self, id):
        """Cancella <id>.tar da R2 e la riga corrispondente da D1."""
        self.s3.delete_object(Bucket=BUCKET, Key=f"{id}.tar")
        self.query(f"DELETE FROM {TABELLA} WHERE id = ?", [id])



if __name__ == "__main__":
    D1_TOKEN = "cfat_9rW9vMZGMoKtt0wX6Pqpwjtffer9Y2P1bQIXbnX671ddd670"
    R2_ACCESS_KEY = "efde1a8191ccc0c97d94d7cae77c43e1"
    R2_SECRET_KEY = "2bf28f7a1b516abde35af3efa3f8adfacf145a8e7f7c0ee6a75335f1f8d58027"

    client = CloudflareClient(D1_TOKEN, R2_ACCESS_KEY, R2_SECRET_KEY)
    for riga in client.lista_cataste():
        print(riga)
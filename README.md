# WoodScan Pro

Applicazione web per la misurazione e l'archiviazione digitale delle cataste di
tronchi a partire da scansioni acquisite sul campo. Gli operatori caricano una
scansione, il sistema ricostruisce l'immagine della catasta, individua i
tronchi, stima i diametri e il volume; l'operatore rivede e corregge il
risultato in un editor dedicato, poi archivia la catasta e genera la scheda
PDF di consegna.

## Architettura

- **Backend** — API REST in FastAPI che orchestra la pipeline di visione
  (stitching dei frame, inferenza del modello, fit dei cerchi e del contorno,
  stima del volume) e dialoga con lo storage cloud.
- **Frontend** — SPA statica in HTML/CSS/JavaScript vanilla, servita da un
  qualsiasi web server statico; comunica con il backend via `fetch`.
- **Storage** — Cloudflare R2 per i file binari (archivi TAR, immagini
  stitchate, JSON dei cerchi) e Cloudflare D1 per i metadati delle cataste e
  la coda delle scansioni.

## Requisiti

- Python ≥ 3.13
- [uv](https://docs.astral.sh/uv/getting-started/installation/) per la
  gestione delle dipendenze del backend
- Node.js ≥ 18 (solo per lo script di cache-bust del frontend)
- `pip` (per lo script `upload_tar.py`)
- Un account Cloudflare con bucket R2 e database D1 configurati

## Struttura del progetto

```
WoodScanPro/
├── backend/                     # API FastAPI + pipeline di visione
│   ├── pyproject.toml           # dipendenze (gestite con uv)
│   ├── model.onnx               # modello YOLO (non versionato, vedi Setup)
│   ├── scripts/
│   │   ├── build-cache.mjs      # cache-bust dei ?v=<hash> nei file frontend
│   │   └── upload_tar.py        # carica un TAR su R2 e lo registra su D1
│   └── src/
│       ├── main.py              # entrypoint FastAPI
│       ├── cataste_api.py       # rotte /scansioni, /cataste, /stitch_catasta, ...
│       ├── cloudflare.py        # client R2 + D1
│       ├── stitcher.py          # stitching dei frame video
│       ├── tiled_inference.py   # inferenza YOLO a tile con confidence
│       ├── volume_estimator.py  # stima del volume dai cerchi
│       └── schemas.py           # modelli Pydantic
│
├── frontend/                    # Webapp statica
│   ├── app.js                   # bootstrap: dispatch su data-page
│   ├── api.js                   # client del backend
│   ├── state.js                 # stato condiviso lato client
│   ├── style.css
│   ├── pages/                   # home, archivio, elaborazione, statistiche, debug
│   ├── components/              # componenti condivisi (sidebar, ...)
│   ├── editor/                  # editor catasta (cerchi, contorno, zoom, ...)
│   ├── scheda/                  # modale scheda ed export PDF
│   ├── utils/                   # utility DOM, formattazione, feedback
│   ├── assets/                  # loghi e font
│   └── vendor/                  # librerie di terze parti (html2pdf)
│
└── export_catasta.py
```

## Setup iniziale

### 1. Credenziali Cloudflare

Il backend e gli script leggono le credenziali da `backend/src/config.yaml`.
Il file non è versionato (è nel `.gitignore`) e va creato manualmente al primo
clone, usando i token condivisi fuori da Git.

```yaml
account_id: <account_id cloudflare>

d1:
  database_id: <database_id>
  token: <d1 token>
  tabella: scansioni

r2:
  bucket: <nome bucket r2>
  access_key: <r2 access key>
  secret_key: <r2 secret key>
```

### 2. Modello di inferenza

Il file `backend/model.onnx` (modello YOLO esportato in ONNX) non è versionato
nel repository per via delle sue dimensioni. Va richiesto al team e salvato
in `backend/model.onnx` prima di avviare il backend.

## Avvio del backend

Dalla cartella `backend/`, con [uv](https://docs.astral.sh/uv/):

```bash
cd backend
uv sync --extra cpu            # installa dipendenze + torch/ultralytics CPU
uv run fastapi dev src/main.py # avvia il server su http://127.0.0.1:8000
```

Per riavvii più rapidi in sviluppo:

```bash
uv run uvicorn src.main:app --reload --host 127.0.0.1 --port 8000
```

## Avvio del frontend

Il frontend è statico: è sufficiente servire la cartella `frontend/` su una
porta locale.

```bash
cd frontend
python3 -m http.server 5500
```

Aprire poi [http://127.0.0.1:5500/pages/home.html](http://127.0.0.1:5500/pages/home.html).

## Caricamento di un TAR su R2 e D1

Lo script `backend/scripts/upload_tar.py` carica un archivio `.tar` nel bucket R2
configurato e inserisce la riga corrispondente nella tabella `scansioni` di
D1, rendendo la scansione visibile nella home della webapp. Le credenziali
vengono lette da `backend/src/config.yaml` (vedi [Setup iniziale](#setup-iniziale)).

```bash
pip install boto3 requests pyyaml
python backend/scripts/upload_tar.py <path_tar> [id]
```

Se `id` viene omesso, viene usato il nome del file senza estensione.

Esempio:

```bash
python backend/scripts/upload_tar.py ~/Downloads/106P26_03.tar 106P26_03
```

## Convenzioni di sviluppo

Prima di committare modifiche al frontend, rigenerare gli hash di cache-bust
(`?v=<hash>`) con:

```bash
node backend/scripts/build-cache.mjs
```

Lo script calcola un hash SHA-256 dei file `.js` e `.css` sotto `frontend/`
(esclusa `vendor/`) e aggiorna i riferimenti nei file `.html` e `.js`.

# Migration scripts

Script da lanciare a mano **una sola volta** su un DB esistente dopo un pull
che cambia uno schema o deriva valori nuovi da colonne gia' popolate.
`src/db.py` fa solo `ALTER TABLE ADD COLUMN` all'avvio; qui c'è il resto.

Tutti filtrano via `WHERE ... IS NULL`, quindi rilanciarli non fa danni.

## Come si lanciano

Dalla directory `backend/`, con il venv attivo:

```bash
/Users/francescaloffredo/.venvs/woodvision-macos/bin/python scripts/<nome>.py
```

Tutti leggono `data/cataste.db`.

## Script

| Script | Cosa fa |
|---|---|
| `migrate_2026_11_rename_volumi.py` | Rinomina `volume_m3` → `volume_m3_con_carri` e `volume_steri` → `volume_steri_senza_carri`. Richiede SQLite ≥ 3.35 (DROP COLUMN). Eseguire prima degli altri. |
| `migrate_2026_11_volumi_carri.py` | Backfill di `volume_m3_senza_carri`, `volume_steri_senza_carri`, `volume_steri_con_carri` per cataste confermate prima dell'introduzione dei carri. |
| `migrate_2026_11_contour_split.py` | Backfill di `contour_full_json` e `contour_handle_indices_json` per cataste elaborate prima della separazione tra contorno completo e handles. |

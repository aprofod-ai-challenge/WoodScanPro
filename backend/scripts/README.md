# Migration scripts

Script one-shot da eseguire **una sola volta** su un DB esistente dopo un
pull che introduce colonne nuove derivate da dati già salvati. Vanno in
contrasto con le soft-migration `ALTER TABLE` di `src/db.py`, che
aggiungono solo lo schema (colonne vuote).

Sono tutti idempotenti: `WHERE … IS NULL` → se già riempiti non fanno
nulla.

## Come si eseguono

Dalla directory `backend/` con il venv attivo:

```bash
/Users/francescaloffredo/.venvs/woodvision-macos/bin/python \
    scripts/<nome_script>.py
```

Tutti leggono `data/cataste.db` (stesso path usato dal server).

## Script disponibili

| Script | Cosa fa |
|---|---|
| `migrate_2026_11_rename_volumi.py` | Rinomina `volume_m3` → `volume_m3_con_carri` e `volume_steri` → `volume_steri_senza_carri`. Richiede SQLite ≥ 3.35 (DROP COLUMN). Da eseguire **prima** degli altri script se il DB è pre-rename. |
| `migrate_2026_11_volumi_carri.py` | Backfill di `volume_m3_senza_carri`, `volume_steri_senza_carri`, `volume_steri_con_carri` per cataste confermate prima dell'introduzione dei carri. |
| `migrate_2026_11_contour_split.py` | Backfill di `contour_full_json` e `contour_handle_indices_json` per cataste elaborate prima della separazione contour completo + handles. |

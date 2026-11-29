# webapp

Frontend web — dashboard desktop per gestire le cataste misurate con WoodScanPro.

Collegamenti:
- Mobile (video → upload): [WoodScanPro](https://github.com/aprofod-ai-challenge/WoodScanPro)
- Backend (stitching + inferenza + API cataste): [WoodVision](https://github.com/aprofod-ai-challenge/WoodVision)
- Tool stitching standalone: [image-stitch](https://github.com/aprofod-ai-challenge/image-stitch)

## Struttura

```
webapp/
├── api.js        # chiamate al backend WoodVision
├── app.js        # dashboard, elaborazione, editor, archivio e statistiche live
├── style.css     # foglio di stile condiviso
├── assets/       # logo APROFOD completo e simbolo per le sidebar compatte
└── pages/
    ├── home.html          # dashboard e cataste da elaborare
    ├── elaborazione.html  # avanzamento della pipeline ed editor
    ├── archivio.html      # cataste confermate e scheda archivio
    ├── statistiche.html   # aggregati e grafici
    └── debug.html         # upload di una foto senza stitching
```

## Avvio

Statico, nessuna build. Dalla cartella `Interfaccia/` avvia:

```bash
python3 -m http.server 8080 --bind 127.0.0.1
```

Apri `http://127.0.0.1:8080/pages/home.html` in un browser desktop. Il backend WoodVision deve essere attivo su `http://127.0.0.1:8000`.

La sidebar delle pagine principali usa il logo completo APROFOD; nelle viste compatte di Elabora usa il simbolo. Gli asset sono in `assets/`. Per verificare lo stack, l'API docs risponde su `http://127.0.0.1:8000/docs`; ferma il server statico con `Ctrl+C` nel terminale in cui è stato avviato.

La webapp è collegata al backend WoodVision locale; il layer di gestione cataste è nella branch `feature/cataste-management` di WoodVision.

## Home ed elaborazione

- La card in home mostra codice, quando è stato caricato e stato; non mostra il numero dei tronchi. Stati: **Da elaborare**, **In elaborazione** (verde), **Da revisionare** (azzurro), **Errore**.
- Le cataste si possono eliminare dalla home o dall'archivio. `DELETE /cataste/{id}` rimuove il record SQLite e i file locali; il backend rifiuta l'eliminazione mentre una catasta è in elaborazione.
- Avviando l'elaborazione, la percentuale totale e le fasi si aggiornano via SSE. Le card **Unione dei fotogrammi** e **Riconoscimento dei tronchi** non mostrano contatori.
- Il banner di avanzamento resta vuoto finché lo stitching non è pronto. Poi mostra l'immagine stitchata intera con una linea verde che scorre da sinistra a destra; non sovrappone i cerchi del riconoscimento.

## Editor della catasta

- Il backend restituisce il contorno completo generato dai cerchi, senza ridurlo, insieme a circa 150 punti-maniglia e agli indici che li associano ai vertici originali.
- La linea visibile è il contorno completo, disegnato come segmenti SVG lineari. Le maniglie servono per spostare, aggiungere o rimuovere punti; gli aggiornamenti mantengono il contorno ad alta risoluzione e vengono salvati al backend.
- Il rapporto pieni/vuoti dell'editor usa l'area del contorno completo. Alla conferma, il backend calcola le metriche usando tutti i punti del contorno aggiornato.
- I cerchi mostrano la confidenza del modello: verde da 0,85, arancione tra 0,65 e 0,85, rosso sotto 0,65. Il flusso **Controlla / Prossimo** mette a fuoco prima i rossi e poi gli arancioni, seleziona il cerchio e attiva **Modifica tronchi**; **Invio** lo conferma come corretto e salva lo stato verde.
- Per elaborazioni esistenti prive di confidenza, la webapp chiede al backend di ricalcolare e associare i punteggi ai cerchi senza cambiare centro o raggio.
- Quando è impostato il riferimento, ogni cerchio mostra il proprio diametro in centimetri, calcolato dal raggio e dalla scala (`2·r·mpp·100`). L'etichetta usa un decimale (per esempio `37.1`) senza scrivere l'unità, ed è visibile solo con zoom superiore alla vista adattata. Volume e metriche live sono invece calcolati nel frontend con la formula cilindrica; il backend restituisce il calcolo definitivo alla conferma.
- **Scarta, da rifare** resetta la revisione e rilancia la pipeline sul video caricato. **Salva bozza** invia al backend il form completo e lo stato dell’editor. **Conferma e archivia** salva cerchi, bordo completo e riferimento reale, calcola le metriche e sposta la catasta nell’archivio. I campi non normalizzati della scheda sono conservati in `scheda_dati_json` nel database SQLite; assortimento e categoria forestale hanno anche colonne dedicate.

## Archivio

- L’archivio permette di filtrare per deposito, categoria, specie, assortimento, classificazione e periodo, cercare per codice e ordinare le cataste.
- Selezionando una catasta si apre la scheda modificabile con anteprima PDF. Le modifiche si salvano nel database tramite il backend; sono disponibili esportazione CSV e PDF.
- Le azioni della scheda sono Esporta CSV, Esporta PDF, Apri in editor, Elimina e Salva. Elimina è evidenziato in rosso; la cancellazione rimuove anche la catasta dal database locale tramite il backend.
- Nella foto della scheda e nell'anteprima dell'archivio sono mostrati bordo, riferimento e cerchi, senza valori numerici sovrapposti ai cerchi.

I cerchi creati o modificati manualmente dall'operatore non hanno un punteggio del modello finché non sono associati a una predizione.

## Statistiche

- La pagina carica le cataste confermate dal backend e calcola riepiloghi e grafici sui dati dell’archivio.
- I filtri comprendono periodo, categoria, specie, assortimento, deposito e classificazione; le barre aprono l’archivio con i filtri corrispondenti.
- KPI e grafici includono volume mensile per categoria, ripartizioni per categoria/specie/assortimento/classificazione e distribuzione dei diametri misurati.

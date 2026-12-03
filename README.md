# Zielgruppentest Studio

Web-App für Zielgruppentests mit einer festen Fokusgruppe aus 20 Musik-Branchen-Personas. Du beschreibst in einer Nachricht, was getestet werden soll (Slogans, Logos, UI-Designs, Ratgeber-Texte, Features …). Ein Planer-Modell erstellt daraus den Testauftrag. Die 20 Tester bewerten jeden Kandidaten mit 1–10 Punkten, nennen einen Favoriten und schlagen eigene Varianten vor.

Die App ist eine statische Seite (`docs/`). Sie läuft ohne eigenen Server, z. B. kostenlos auf GitHub Pages.

## Nutzung

1. Seite öffnen und unter **Einstellungen** deinen Anthropic-API-Key eintragen. Dazu Planer- und Tester-Modell, die Standard-Kandidatenzahl und den API-Modus wählen.
2. Unter **Neuer Test** die Nachricht beschreiben. Optional die Kandidatenzahl und den API-Modus pro Test ändern.
3. Der Test läuft im Hintergrund. Fertige Tests findest du im **Archiv**. Dort lassen sich Filter nach Typ, API-Modus und Status kombinieren. Der Report öffnet sich in einem neuen Tab.

### Instant und Batch

- **Instant**: Die Bewertungen kommen direkt zurück, ca. 1–2 Minuten. Funktioniert ohne Proxy.
- **Batch**: Die 20 Bewertungen laufen über die Message-Batch-API. Das ist rund 50 % günstiger, dauert aber meist bis zu einer Stunde. Die Planung läuft weiterhin sofort. Batch braucht die Proxy-URL (siehe unten).

### Kandidatenzahl

Die Anzahl ist nicht begrenzt (Minimum 2). Mit mehr Kandidaten werden Prompt und Antwort länger, und die Kosten steigen. Die Tester-Antwort ist pro Agent ungefähr proportional zur Kandidatenzahl.

## Sicherheit: Wo der Key liegt

Es gibt keinen Server. Deshalb wird dein API-Key **im localStorage deines Browsers** gespeichert und direkt an `api.anthropic.com` gesendet.

- Jeder, der diesen Browser-Zugriff hat (oder Schadcode auf der Seite), kann den Key auslesen.
- Nutze einen Key, den du jederzeit in der Anthropic Console widerrufen kannst. Setze am besten ein Ausgabenlimit.
- Verwende die Seite nicht an fremden Rechnern.

## Batch-Proxy (nur für Batch nötig)

Die Batch-Endpunkte von Anthropic liefern keine CORS-Header. Der Browser blockiert sie deshalb direkt. Der Ordner `proxy/` enthält einen Cloudflare Worker, der nur die Batch-Pfade weiterleitet und die CORS-Header setzt.

Einrichtung (kostenloser Plan reicht):

1. Cloudflare-Konto anlegen, dann **Workers & Pages → Create → Worker**.
2. Den Inhalt von [proxy/worker.js](proxy/worker.js) einfügen und deployen.
3. In `worker.js` die Konstante `ALLOWED_ORIGIN` auf deine Pages-URL setzen (z. B. `https://jtg-code.github.io`).
4. Die Worker-URL (z. B. `https://dein-name.workers.dev`) unter **Einstellungen → Proxy-URL** eintragen.

Der Worker speichert keinen Key. Er leitet die Anfrage mit dem Key aus deinem Browser weiter.

## Auf GitHub Pages veröffentlichen

1. Repository auf GitHub pushen.
2. **Settings → Pages → Build and deployment**: Source „Deploy from a branch“, Branch `main`, Ordner `/docs`.
3. Nach ca. einer Minute ist die Seite unter `https://<user>.github.io/<repo>/` erreichbar.

`docs/.nojekyll` sorgt dafür, dass GitHub die Dateien unverändert ausliefert.

## Lokal ausprobieren

ES-Module brauchen einen HTTP-Server (ein Doppelklick auf `index.html` reicht nicht):

```bash
cd docs
npx --yes serve .
```

Oder mit Python: `python -m http.server 8000 --directory docs`.

## Tests

```bash
npm test
```

`tests/core.test.mjs` prüft die Kernlogik (Planung, Instant- und Batch-Pfad, Fortsetzung, Validierung, Report-Escaping, Browser-Client).

## Struktur

| Pfad | Inhalt |
| --- | --- |
| `docs/index.html`, `docs/app.js`, `docs/styles.css` | Oberfläche |
| `docs/lib/core.js` | Kernlogik: Prompts, Validierung, Instant/Batch, API-Client |
| `docs/lib/store.js` | Einstellungen und Archiv im localStorage |
| `docs/lib/jobs.js` | Testläufe starten, Fortsetzung nach Neuladen, Report erzeugen |
| `docs/config/agents.json` | Die 20 Personas und die gemeinsame Anweisung |
| `docs/assets/report-template.html` | Vorlage für den Report |
| `proxy/worker.js` | Cloudflare Worker für Batch (CORS) |

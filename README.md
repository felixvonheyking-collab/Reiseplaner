# Reiseplaner

Web-App für Route, Tagesplan, Buchungen, Kosten und Packliste. Sie lässt sich auf dem Home-Bildschirm ablegen und läuft auch ohne Internet.

- Alle Reisen, Fotos und Dokumente bleiben auf dem Gerät. In diesem Repository liegt nur die leere App.
- **Sicherungsdateien nie hier hochladen**, denn das Repository ist öffentlich.
- Kein Bauschritt: GitHub Pages liefert die Dateien so aus, wie sie hier liegen.
- Bei Änderungen `VERSION` in `sw.js` erhöhen. Ändert sich `lokal.js`, `pdf.js` oder `pdf-worker.js`, auch das `?v=` hinter `lokal.js` in `index.html` und die drei Einträge in `sw.js` anpassen. Alle vier müssen gleich lauten.
- Reisesong: Jede Reise hat höchstens einen Song, als Feld `song` an der Reise. Die MP3-Datei liegt wie alle Dateien nur auf dem Gerät. Die Funktion wurde direkt hier eingebaut, nicht in der Fassung auf claude.ai. Wer die App von dort neu baut, muss sie übernehmen.

Schriften und PDF.js: siehe `lizenzen/`.

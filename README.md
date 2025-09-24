# bioladen*/Weiling Händler-Extractor — v3.5.0 (iframe/Frame fix)

- Erkennt Ergebnisse **innerhalb von iframes** und wählt automatisch den Kontext (Page/Frame) mit den meisten `DETAILS`/Rows.
- `GET` → wenn leer: **Form-Fallback** (ZIP+Radius ausfüllen, Finden klicken).
- **Auto-Scroll** im gewählten Kontext.
- **DETAILS**-Klick inkl. `text=`-Fallback; wenn keine Modals: **Card-Fallback**.

**Run-Input**
```json
{ "radiusKm": 50, "delayMsBetweenZips": 15 }
```

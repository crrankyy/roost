# Roost web

Roost is the hub for reports built by the report-builder skill: home, projects, triage (confirm, reclassify, quarantine), lists and search, settings, and each report shown as its own page under Roost's bar. Vite + React 18 + TypeScript, built only from the Roost design system in `ui/`.

```
npm install
npm run dev         # http://localhost:5173, proxying /api, /p/, /_fonts and /triage/preview to `wrangler dev` (repo root: npm run dev)
npm run typecheck
npm run build       # type-checks, then builds to dist/, which the Worker serves
npm run preview     # serves dist/
```

## Layout

| Path | What it is |
|---|---|
| `index.html`, `src/main.tsx` | The hub app's entry: mounts `App` and loads `ui/bundle.css` once |
| `src/App.tsx` | The shell: the HubBar and its breadcrumbs, Settings, the filter sheet, the publish dialog, toasts |
| `src/screens.tsx` | Home, all reports / search / archive, project, triage |
| `src/router.ts` | Path routes: `/`, `/reports`, `/pinned`, `/archive`, `/triage[/<id>]`, `/p/<project>/[stream/<s>/ or kind/<k>/]`, `/kind/<k>/` |
| `src/store.tsx` | Session state: triage decisions and filings, pins, archive, read marks, filters, search; palette and mode are saved to the Worker |
| `src/data.ts` | Loads `GET /api/hub` once before the first render and derives lists from it |
| `src/api.ts`, `src/title.ts`, `src/raw.d.ts` | The POST helper shared with the report bar, a title lookup, `?raw` typings |
| `src/report-bar.tsx` | The second build entry (`_app/report-bar.js` and `.css`): the HubBar and any Banner the Worker injects into a served report |
| `ui/src/` | The design system's components (imported as `@roost/ui`) and `roost.css`, the hub layer |
| `ui/bundle.css` | One stylesheet: the report-builder's six palettes, its `report.css` and `charts.css`, then `roost.css` |
| `ui/README.md`, `ui/index.d.ts`, `ui/tokens.json` | The design system's guide, its component types, its tokens |

## Notes

- **Reports are never rewritten.** A report's link is its id and version only; project, stream and kind are metadata, so reclassifying never breaks a link. The Worker serves each report at `/p/<project>/r/<slug>/` and injects the bar built from `src/report-bar.tsx`.
- **Changing the hub's look:** edit `ui/src/roost.css`, then rebuild `ui/bundle.css`: it is the six theme files from the report-builder's `assets/themes/` (each `:root {` selector rewritten to `.roost-scope[data-palette="<name>"] {`, Catppuccin also keeping `:root`), then `assets/report.css`, `assets/charts.css` and `ui/src/roost.css`, concatenated in that order.
- **Charts** in `Chart` and `Spark` are drawn by the report-builder's `charts.js` (`window.ReportCharts`). The app itself does not need it; the reports carry their own.
- **Fonts:** none are bundled. Body text uses Coolvetica where installed, then the system sans.
- **Data** comes from the Worker's `/api/hub`; `npm run dev` needs `wrangler dev` running, and `npm run seed:local` in the repo root fills it with sample reports.

# Performance Baseline (Pre-B2)

Measured on `feature/checkpoint-b2` before removing `stories.json` duplication or lazy-loading reading corpora (`vite build` + Node `zlib.gzipSync`):

- **Total `dist/assets/`**: `83` files, `18,077,623` raw bytes (`17.24 MiB`), `3,608,308` gzip bytes (`3.44 MiB`).
- **Top chunks**:
  - `index-bESdXFAq.js`: `6,906,659` raw bytes (`6.59 MiB`), `955,022` gzip bytes (`932.6 KiB`) — includes all 5 reading story JSON files (`n5..n1_stories.json`) statically imported via `src/data/reading/n5_stories.js`.
  - `provider-CNWpaM3y.js`: `4,749,283` raw bytes (`4.53 MiB`), `979,329` gzip bytes (`956.4 KiB`).
  - `KanjiPage-CcAe77vY.js`: `1,718,787` raw bytes (`1.64 MiB`), `452,986` gzip bytes (`442.4 KiB`).
  - `three-BqSFPYrN.js`: `734,020` raw bytes (`716.8 KiB`), `189,994` gzip bytes (`185.5 KiB`).
  - `SenseiPage-BAc84kDi.js`: `472,155` raw bytes (`461.1 KiB`), `122,668` gzip bytes (`119.8 KiB`).
- **Duplicated reading corpus**:
  - `src/data/reading/stories.json` (`6,246,192` bytes, `250` entries) duplicates `n1_stories.json` (`1,438,604`), `n2_stories.json` (`1,356,385`), `n3_stories.json` (`1,356,890`), `n4_stories.json` (`1,107,675`), and `n5_stories.json` (`1,112,764`).

---

## After Checkpoint B2 (`feature/checkpoint-b2`)
- **Removed**: `src/data/reading/stories.json` (`-6,246,192` bytes duplicate).
- **Moved to versioned static CDN (`public/data/reading/v1/n{1..5}_stories.json`)** with `Cache-Control: public, max-age=31536000, immutable` in `vercel.json` and lazy-loaded per JLPT level via `src/data/reading/loader.ts`.
- **Total `dist/assets/`**: `85` files, `14,189,576` raw bytes (`13.53 MiB`), `3,396,056` gzip bytes (`3.24 MiB`) (**-3.89 MB raw**).
- **Main `index-*.js` chunk**: `3,017,975` raw bytes (`2.88 MiB`), **`742,349` gzip bytes (`724.9 KiB`)** — down from `6,906,659` raw / `955,022` gzip (**-56.3% raw**, well under the `1.5 MB` gzip target).
- **Access Control Note**: Static level JSON files under `public/data/reading/v1/` are public CDN assets for bundle-size reduction and **are not access control**; level-unlock authorization is enforced server-side (`assertContentUnlocked` in backend progress/reading routes).


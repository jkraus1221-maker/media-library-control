# Media Library Control — project status

_Last updated: 2026-12-16T22:05Z (session: bobby / Hermes)_

This started life as a Plex subtitle-coverage scanner. It is now a LAN control plane for
the media library: subtitle coverage reporting **plus** the ability to drive Sonarr, Radarr,
Lidarr and SABnzbd from the same UI, and a per-library dashboard (Movies / TV / Music).

- **Location:** `/opt/media-library-control` on **CT 101 "media" (10.10.1.165, Node2)** — migrated off VM 106 (Hermes) 2026-12-16. The old copy at `/home/chuck/code/media-library-control` on VM 106 is kept as rollback only — do NOT run it (two servers on one DB corrupts history)
- **Git:** repo initialized 2026-12-14; `data/subtitles.db` intentionally untracked (working copy on disk)
- **Served at:** `http://10.10.1.165:4311` (binds `0.0.0.0:4311` — exposed on the LAN)
- **Runtime:** Node v22.24.0 (NodeSource repo on CT 101 — `node:sqlite` needs >=22.5; Debian 12 stock Node 18 is too old), `npm install --omit=dev` for the MCP SDK; ffprobe from apt ffmpeg
- **Service:** `mlc.service` (systemd, `Restart=always`, logs `/var/log/mlc.log`, env from `/opt/media-library-control/.env` holding the ARR_* keys)
- **MCP:** Hermes `config.yaml` sets `mcp_servers.media-library-control.env.MLC_API_BASE=http://10.10.1.165:4311` and `MLC_ENV_FILE=/dev/null`; `mcp-server.js` `isUp()` fixed 2026-12-16 (commit ef50a12) to probe the API host from `MLC_API_BASE` instead of hardcoded 127.0.0.1
- **Status:** running and verified against the live \*arr stack and real media

---

## 1. What the UI does today

Four tabs — Dashboard, Movies, TV Shows, Music — choice remembered in `localStorage`.

### Dashboard (control centre)
- KPI cards: overall subtitle coverage, TV episodes on disk, per-library coverage
  (Movies / TV) with per-language have/missing counts.
- **Attention panels**: "TV — missing files" (grab from Sonarr, per-show Grab buttons) and
  "Movies — missing subtitles" (top offenders), plus **"Music — incomplete artists"**
  (from Lidarr, top 12 by track gap).
- **Downloads** section: one card per app (Sonarr, Radarr, SABnzbd, Lidarr) with live
  up/down status, queue item counts, and a **per-app Clear button** (removes queue items
  and deletes leftover files via `deleteFiles=true`). Toolbar: "Refresh queues" and
  "Block bad grabs" (re-asserts the Sonarr release profile that hard-rejects known bad
  release groups, e.g. AndreMor samples).
- **Scanning & automation**: auto-sync schedule, "Run sync now".
- **Libraries, scan history & maintenance** (collapsible): connect a folder, scan history
  with coverage trend, warnings.

### Movies tab
- Independent filters: search, status, missing-language, sort.
- Table: checkbox, coverage badge, title+year, missing langs, present langs (with
  "also has:" line for optional languages), file path, **Add to \*arr** button on every
  non-covered row.
- Own pager.
- 1,684 movie items.

### TV Shows tab
- Same layout, Sonarr as the owning app for per-row adds.
- **Show status** rollup: per-series episodes on disk vs Sonarr's expectation (fuzzy title
  + folder-basename matching); "not in Sonarr" list; per-row Grab for missing episodes.
- "Search Sonarr for TV shows" + "Add show to Sonarr" panels.

### Music tab (added 2026-12-16, Lidarr-driven)
- **Artists** sub-tab: every artist Lidarr tracks with album count, track completion
  (`files / total`), completion badge, size on disk, **on-disk check** (via `arr.musicRemap`
  translating Lidarr's `/mnt/music/…` container path to the host `/mnt/kraushouse/Plex/Music/…`),
  and monitored status. Search + filters (all / incomplete / complete / not on disk).
  Snapshot: 155 artists, 46 complete, 107 incomplete, 10,675 tracks missing, 30 not on disk.
- **Find Artists** sub-tab: search Lidarr metadata and **add** artists to the library
  (root folder + default profiles taken from Lidarr's own rootfolder config).
- Music is intentionally **not** subtitle-scanned — the scanner skips `music`-type libraries.

Header (all tabs): Resync Movies / Resync TV buttons.

---

## 2. Files

```
config.json          libraries, arr block (sonarr/radarr/lidarr/sabnzbd/bazarr,
                     rootMappings, downloadRemap, musicRemap), server/db settings
server.js   ~1,290 L  HTTP server + routes (incl. /api/arr/*, /api/lidarr/*, /api/shows/*)
src/scan.js   ~670 L  library walk, subtitle discovery, ffprobe, classification
                     (skips music-type libraries)
src/db.js     282 L   SQLite (node:sqlite), saveScan/queryItems/history/trend
src/probe.js  149 L   ffprobe wrapper + probe cache
src/languages.js 138 L ISO language codes -> names
src/cli.js    197 L   headless CLI (--no-db, --history, --prune)
src/arr.js    ~250 L  Sonarr/Radarr/Lidarr/SABnzbd client (status, queue, clearQueue,
                     clearSabQueue, lookup, lidarrArtists, lidarrRootFolders, hostPathFor)
public/index.html ~420 L | public/app.js ~1,700 L | public/style.css ~750 L
data/subtitles.db (working copy on disk, untracked)
data/probe-cache.json ~1.4 MB
```

`src/arr.js` header documents the `config.json` → `arr` contract. **API keys are never stored
in config.json** — they are read from the environment (`ARR_SONARR_KEY`, `ARR_RADARR_KEY`,
`ARR_SABNZBD_KEY`, `ARR_LIDARR_KEY`) because config.json is served by the app. Lidarr uses
API v1 (`/api/v1/...`); Sonarr/Radarr use v3; SABnzbd authenticates with an `apikey` query
parameter (handled inside `arrFetch()`).

---

## 3. HTTP API

Existing: `GET /api/config`, `GET /api/state`, `GET /api/items`, `GET|POST /api/libraries`,
`POST /api/libraries/remove`, `POST /api/scan`, `GET /api/item/<id>`,
`GET /api/history`, `GET /api/history/items`, `GET /api/history/scan`.

Added this session:

| Route | Purpose |
|---|---|
| `GET /api/arr/status` | per-app up/down probe |
| `GET /api/arr/queue?app=sonarr\|radarr\|sabnzbd` | download queue (502 on upstream error) |
| `GET /api/arr/lookup?app=&term=` | title search, 10 results, mapped to `{title,year,tmdbId,tvdbId,path}` |
| `GET /api/arr/item/<id>` | match one scanned item to its \*arr record (404 if not found) |
| `POST /api/arr/add` | add a lookup result to Radarr/Sonarr (monitored, searches on add) |
| `POST /api/arr/lookup-add` | one-shot: scanned item → match in owning app → add it |

`GET /api/items` gained **`libraryType=movie\|show`** this session (see issue 6.1).

---

## 4. config.json shape

```jsonc
{
  "libraries": [
    { "name": "Movies", "type": "movie", "path": "/mnt/kraushouse/Plex/Movies",
      "requiredLanguages": ["eng","spa"], "optionalLanguages": ["fre","ger","ita","por"] },
    { "name": "TV", "type": "show", "path": "/mnt/kraushouse/Plex/TV",
      "requiredLanguages": ["eng","spa"], "optionalLanguages": [...], "probeEmbedded": false },
    { "name": "Music", "type": "music", "path": "/mnt/kraushouse/Plex/Music",
      "requiredLanguages": [], "optionalLanguages": [] }
  ],
  "probeEmbedded": true, "probeConcurrency": 8, "probeCache": "data/probe-cache.json",
  "database": "data/subtitles.db", "keepScans": 30,
  "server": { "host": "0.0.0.0", "port": 4311 },
  "arr": {
    "enabled": true,
    "sonarr":  { "url": "http://10.10.1.165:8083" },
    "radarr":  { "url": "http://10.10.1.165:8082" },
    "lidarr":  { "url": "http://10.10.1.165:8686" },
    "sabnzbd": { "url": "http://10.10.1.165:8084" },
    "bazarr":  { "url": "http://10.10.1.165:6767" },
    "rootMappings": [
      { "root": "/mnt/kraushouse/Plex/Movies", "app": "radarr" },
      { "root": "/mnt/kraushouse/Plex/TV",     "app": "sonarr" },
      { "root": "/mnt/kraushouse/Plex/Music",  "app": "lidarr" }
    ],
    "musicRemap": { "from": "/mnt/music", "to": "/mnt/kraushouse/Plex/Music" }
  }
}
```

Paths here are the **NAS paths this host sees**. The \*arr apps (CT 101) see the same
storage as `/mnt/movies` and `/mnt/tv`; `rootMappings` maps this host's roots onto the
owning app, and item→record matching is by title+year through the app's own lookup API.

---

## 5. How to run

```bash
cd /home/chuck/.hermes/profiles/bobby/cache/scratch
set -a && . /home/chuck/.hermes/profiles/bobby/.env && set +a   # ARR_*_KEY required
node server.js
```

If the keys are not exported, `/api/arr/*` returns upstream 401s and the status row shows
the apps as down. `SUBTITLES_CONFIG` overrides the config path. A rescan runs automatically
on startup.

Current running instance: background pid 2784432 (`proc_1eb6cee9fd71` in the session).

---

## 6. Known issues, worked around or open

1. ~~**Episode classification is unreliable (worked around).** 1,840 files in the TV library~~ **FIXED 2026-12-14:** Added bare-number detection for files inside Season directories. Now 29,429/30,716 TV items correctly typed as `episode` (was 31,280 misclassified). Remaining 1,287 are featurettes/webisodes/specials, not regular episodes.
2. **TV coverage shows 0% and is misleading.** The TV library has `probeEmbedded: false`
   (sidecar `.srt` files only) to keep the scan at ~13 s. Embedded subtitle tracks in the
   MKVs are not counted. Enabling it means ~30,700 ffprobe reads over CIFS, roughly
   45–60 min as a background job — **not started, waiting on a decision**.
3. **Overall percentage dropped 25.7% → 1.3%** when TV was added. That is arithmetic, not
   regression: the denominator went from 1,684 to 32,399 items.
4. **`server.log` is stale** — it still shows `/mnt/romnas/Plex/Movies` from an old run.
   Logs currently go to the process's stdout, not this file.
5. **`reportsDir: "reports"` does not exist** — `POST /api/reports` would fail until the
   directory is created.
6. **Downloader handoff is inert** — `downloader.command` is empty and `dryRun` is true, so
   "Send selection to downloader" only reports what it *would* do.
7. **SABnzbd auth differs** from the other two: `apikey` query parameter vs `X-Api-Key`
   header. Handled inside `arrFetch()`.
8. **No git repo here.** Changes are unversioned; treat this directory as the only copy.
   (The JFK-desktop copy of the project was to be deleted per earlier instruction — not done.)

---

## 7. Verified this session (real output, not claims)

- `GET /api/arr/status` → `sonarr up · radarr up · sabnzbd up`.
- Radarr lookup for "Dune" rendered 10 results in the browser with Add buttons.
- Sonarr queue rendered 60 items; Radarr and SABnzbd queues respond.
- Item match: `8 Mile (2002)` → `{app: radarr, record: {id: 8, title: "8 Mile", year: 2002, tmdbId: 65}}`.
- Movies scan: 1,684 videos, 432 covered, 995 partial, 257 none (25.7%), ~191 s with ffprobe.
- TV scan: 30,715 videos, 4,076 subtitle files, 13.3 s (sidecar-only).
- Tab partition after the `libraryType` fix: 1,684 movies / 30,715 TV, no overlap, sums to 32,399.
- `node --check` passes on `server.js`, `src/arr.js`, `public/app.js`.
- All three tabs exercised in the live browser via the preview pane.

---

## 8. Obvious next steps

1. Decide on embedded probing for TV (item 6.2) — the single biggest accuracy gain.
2. Give the TV tab a show-level rollup (per-series coverage) instead of 30k episode rows.
3. Wire real downloader control: grab/remove queue items, pause/resume SABnzbd, manual
   search on an already-added title.
4. ~~Fix `classify` in `src/scan.js` so item type is trustworthy (item 6.1).~~ **Done 2026-12-14.**
5. Create `reports/`, and point `server.log` at a real log file (items 6.4–6.5).
6. ~~Put the directory under git.~~ Done 2026-12-14 — moved to /home/chuck/code/media-library-control.

---

## 9. Bazarr integration (2026-12-14T14:20Z)

**Completed:** Bazarr coverage integration now live. After each scan, `applyBazarrCoverage()` queries Bazarr's wanted lists and reclassifies items that have managed/embedded subtitles.

### How it works
1. Scanner walks filesystem, detects sidecar `.srt` files → marks items `ok`/`partial`/`missing`
2. `applyBazarrCoverage()` runs after scan:
   - Queries `GET /api/episodes/wanted` and `GET /api/movies/wanted` from Bazarr
   - If an item is NOT in Bazarr's wanted list → Bazarr has subs for it → mark as `ok`
   - Recalculates per-library stats and top-level summary
3. Result: 708 items reclassified as covered on latest scan

### Current coverage (after Bazarr integration)
- **Movies:** 96.8% (1,630 / 1,684) — up from 83.6%
- **TV:** 14.7% (4,517 / 30,716) — up from 13.1%
- **Overall:** 19% (6,147 / 32,400)

### Files changed
- `src/scan.js`: Added `applyBazarrCoverage()` export; recalculates per-library stats after override
- `server.js`: Calls `applyBazarrCoverage()` after `scanAll()` in `rescan()`

### Next steps
- TV coverage is still low (14.7%) — Bazarr only knows about episodes it's tracking. Many TV shows may not be in Sonarr/Bazarr yet.
- Consider adding a "Sync with Bazarr" button to manually trigger coverage refresh without full rescan.

---

## 10. Show status rollup + fuzzy matching (2026-12-15T19:10Z)

**Completed:** Show-level TV rollup with fuzzy title matching and folder-basename lookup.

### What was built
1. **New endpoint `GET /api/shows/status`** — per-show rollup of episodes on disk (ok/partial/missing, coverage %, latest episode) merged with Sonarr's series record (episodeFileCount, totalEpisodeCount, missingVsSonarr).
2. **UI panel** — "Show status" section at top of Find Shows tab with search, filter (all / missing / complete / not in Sonarr), and summary line.
3. **Fuzzy title matching** — `normalizeTitle()` strips punctuation and years, so `Bluey 2018` matches `Bluey (2018)`, `Aaron Rodgers - Enigma` matches `Aaron Rodgers: Enigma`.
4. **Folder-basename matching** — Sonarr series indexed by actual folder path from `series.path`, catching typos like `Batman The Animated Serires` (Sonarr also has the typo).
5. **Scanner season-folder detection** — fixed `Archer Season 1`, `Futurama S08`, `Breaking.Bad.S01-S05`, Gotham's bare `S01.BluRay` folders to roll up under the correct show name instead of becoming fake shows like "S01".

### Results
- **327 shows** rolled up from TV library
- **175 complete** (no missing episodes) · **152 with missing episodes**
- **29,432 episodes** on disk · **7,107 missing** (vs Sonarr's expectations)
- **113 shows** tracked in Sonarr but not on disk (listed separately)
- **"not in Sonarr" dropped from 132 → 9** after fuzzy + folder matching

### The remaining "not in Sonarr" shows (9 → 8 after 2026-12-15 fix)
- **Parks and Recreation 2009** — **FIXED 2026-12-15** (see §11)
- **Total Drama** (4 folders: Action, All Stars, Revenge of the Island, World Tour) — Sonarr tracks as one series "Total Drama" at `/mnt/tv/Total Drama Island (2007)`
- **Dragons - Race to the Edge** — Sonarr has "Dragons" (movie) but disk has the Netflix series
- **Justice League Unlimited** — Sonarr has "Justice League" but not the spinoff
- **Ms Rachel**, **Specials** — need investigation

### Key insight
This was **never a routing problem**. The files are all correctly on the NAS at `/mnt/kraushouse/Plex/TV/...`. Sonarr sees them at `/mnt/tv/...` (different mount point on CT 101, same underlying storage). **No renaming is needed** — Sonarr already has the files (Batman: 89, Breaking Bad: 62, House: 176, Tosh.0: 301).

The "doubles" concern is valid but the fix isn't renaming — it's making sure Sonarr's path configuration matches the actual storage layout. Since Sonarr already has the episode files indexed, it's not downloading doubles.

### Files changed
- `server.js`: Added `normalizeTitle()`, fuzzy matching logic, folder-basename indexing, `/api/shows/status` endpoint
- `src/arr.js`: Added `sonarrSeries()` helper
- `src/scan.js`: Fixed `deriveShow()` to handle season-suffixed parent folders (`Archer Season 1`, `Breaking.Bad.S01-S05`)
- `public/index.html`: Added "Show status" panel to Find Shows tab
- `public/app.js`: Added `loadShowStatus()`, `renderShowStatus()`, filters, and summary rendering

### Git commits
- `efd3481` — Add show status rollup to Find Shows tab
- `bef0f0a` — Fuzzy title matching + scanner season-folder fixes
- `e46c329` — Ignore stray corrupted db file
- `c9eb2ec` — Match Sonarr by folder basename, not just title

### Next steps
- Investigate the remaining 9 "not in Sonarr" shows (Total Drama structure mismatch, missing series in Sonarr)
- Decide on embedded probing for TV (item 6.2) — the single biggest accuracy gain
- Wire real downloader control: grab/remove queue items, pause/resume SABnzbd, manual search on an already-added title

---

## 11. Parks and Rec Sonarr fix (2026-12-15T21:30Z)

**Completed:** Parks and Recreation registered in Sonarr; phantom series removed.

### What was wrong
- Sonarr series id 163, "Special 7: Special Crime Investigation Unit" (2019 Japanese anime, tvdb 368757), was registered with `path: /mnt/tv/Parks and Recreation (2009) Season 1-7` — a folder that contains zero Special 7 files (verified: nothing named Special 7 exists anywhere on the NAS).
- Sonarr had imported Parks and Rec S01E01–E06 as Special 7's episode files (6 files, ~4.6 GB).
- Its grab history was full of unrelated shows (Sesame Street, Below Deck, CoComelon, Pokémon, The Simpsons) — the record was tangled; treat as a mis-registration, not a library decision.
- Consequence: adding the real Parks and Rec failed with "Path already configured for another series" (SeriesPathValidator), which is why the rollup showed `inSonarr: false`.

### Disk verification (all on NAS, complete)
- `/mnt/kraushouse/Plex/TV/Parks and Recreation (2009) Season 1-7/` — 7 seasons, all 125 official episodes present: S1 6, S2 24, S3 16, S4 22, S5 22, S6 22 (two double-episode files: S06E01-E02, S06E21-E22), S7 13 (finale S07E12-E13 is one double file) → 122 episode files.
- Plus 3 extras in `Featurettes/Specials/` (reunion special, PaleyFest 10th Anniversary, Paley Center salute).
- 100% subtitle coverage per the app's rollup.

### Actions taken
1. `DELETE /api/v3/series/163?deleteFiles=false` — phantom removed (no files deleted).
2. `POST /api/v3/series` — added Parks and Recreation (2009), tvdbId 84912, qualityProfileId 1 ("Any", used by 307/308 series), path `/mnt/tv/Parks and Recreation (2009) Season 1-7`, monitored, no search triggered. → **series id 314**.
3. `POST /api/v3/command` RescanSeries for series 314.

### Verified results
- Sonarr: series 314, 122 episode files indexed, percentOfEpisodes 100, seasons 1–7 monitored.
- App rollup `/api/shows/status`: Parks and Rec 2009 now `inSonarr: true`, coveragePct 100.
- "not in Sonarr" count: **9 → 8**. Remaining: Total Drama (4), Dragons, Justice League Unlimited, Ms Rachel, Specials.

### Known cosmetic gap — FIXED (commit cfb8dd7)
- Rollup previously reported `latestOnDisk: {season: 7, episode: 12}` because `src/scan.js` didn't parse double-episode filenames (`S07E12-E13`).
- Fixed 2026-12-15: double-episode pattern added to `EPISODE_PATTERNS`; `episodesOf()` emits every episode a file covers; pass 3 writes one item per episode (id suffixed for multi-episode files); sidecar matching accepts any episode of a double file.
- Verified: Parks and Rec rollup now `latestOnDisk: S07E13`, 125 episodes, 100% coverage; full scan clean (30,353 TV episodes).
- Follow-up fix (`c1153bd`): the double-episode regex initially false-matched episode *titles* like Action's "S01E05 - 3-10 to Crazytown" as a range (Action showed 28 eps from 26 files). Replaced with three precise patterns that require an `E` before the second episode number (`S01E05-E06`, `S01E05 to E06`, `S01E05E06`); 9/9 parser unit tests pass; rescan confirms Action = 26.

---

## 12. Total Drama merge + renumber (2026-12-15T23:10Z)

**Completed:** The four orphan Total Drama folders merged into one series folder with
TVDB-correct season numbering; Sonarr and Plex now see a single "Total Drama" show.

### What was wrong
- Sonarr tracks the whole 2007 franchise as **one series** (id 271, tvdb 83294, 138 eps)
  but its path pointed only at `Total Drama Island (2007)` → 27/138 files, and the other
  four folders rolled up as separate "not in Sonarr" shows.
- The four folders each used per-season `S01E##` numbering, which Sonarr parses as season 1
  (colliding with Island's S1) — so they could not be added as separate series anyway
  (and every lookup resolves to the same tvdbId 83294, which Sonarr keys on).

### TVDB/Sonarr season map (verified against Sonarr's episode list for series 271)
| Old folder | New location | Files |
|---|---|---|
| Total Drama Island (2007) | Total Drama/Season 1 (S01 unchanged) | 27 |
| Total Drama Action | Total Drama/Season 2 (S01→S02) | 26 |
| Total Drama World Tour | Total Drama/Season 3 (S01→S03) | 26 |
| Total Drama Revenge of the Island | Total Drama/Season 4 (S01→S04) | 13 |
| Total Drama All Stars S1+S2 (All-Stars + Pahkitew) | Total Drama/Season 5 (S01→E01-E13, S02→E14-E26) | 26 |

- New naming: `Total Drama - S<nn>E<nn> - <title> <quality>.<ext>`; All Stars S2 episodes
  renumbered +13 (So, Uh This Is My Team → S05E14, matching Sonarr exactly).
- 118 files moved in one transaction-style script (`os.rename`, CIFS-safe); script had
  pre-flight checks (count == 118, no destination collisions, unique SxxExx tokens) and a
  dry-run mode. Old folders removed after move. `Total Drama Island (2023)` untouched.

### Sonarr actions
1. `PUT /api/v3/series/271` — path → `/mnt/tv/Total Drama`, seasons 1–5 monitored (S0 specials left unmonitored).
2. `POST /api/v3/command` RescanSeries → **118 files, 99.2%** of 138.

### Verified results
- Sonarr per-season file counts match disk exactly: S1 27, S2 26, S3 26, S4 13, S5 26 (118 total).
- The only episode Sonarr reports missing is **S02E27 "Celebrity Manhunt's TDA Reunion Show"** — genuinely never on the NAS (Action has 26 of 27 official episodes). Left monitored so a search can grab it later.
- App rollup after fresh scan: single **"Total Drama"** entry, `inSonarr: true`, 118 eps on disk, 87 matched; "not in Sonarr" dropped **8 → 4** (Dragons - Race to the Edge, Justice League Unlimited, Ms Rachel, Specials).
- Total Drama Island 2023 (series 272) remains separate and correct.

### Next steps
- Remaining "not in Sonarr" shows: Dragons - Race to the Edge, Justice League Unlimited, Specials.
- Optionally grab the missing Action finale S02E27 via Sonarr search.
- Decide on embedded probing for TV (item 6.2) — the single biggest accuracy gain.
- Wire real downloader control: grab/remove queue items, pause/resume SABnzbd, manual search on an already-added title.

---

## 13. Ms Rachel fix (2026-12-15T23:55Z)

**Completed:** "Ms. Rachel" now rolls up as inSonarr; "not in Sonarr" dropped 4 → 3.

### What was wrong
- Sonarr had the series (id 298, tvdb 433067 "Ms Rachel - Songs for Littles - Toddler
  Learning Videos") but pointed at a **nonexistent** folder
  (`/mnt/tv/Ms Rachel - Songs for Littles - Toddler Learning Videos`); the real files
  live in `/mnt/kraushouse/Plex/TV/Ms. Rachel`.
- The 4 files on disk are TVDB's **Netflix Order** S01E01-E04 (Jan 2025 compilations:
  Learn to Talk / Baby Learning / Learn to Read / Hop Little Bunnies). Durations match
  TVDB's Netflix Order page exactly (37/49/36/60 min).
- The standalone 2025 "Ms. Rachel" series (tvdb 484561) was **removed from TVDB**, so it
  cannot be added (Sonarr add-by-ID returns "series not found"; lookup never surfaces it).
- Sonarr tracks **Aired Order** only, where S01E01-E04 are different 2019 YouTube videos.

### Action taken
1. `PUT /api/v3/series/298` — path → `/mnt/tv/Ms. Rachel`.
2. `POST /api/v3/command` RescanSeries → 4 files imported, 100% of tracked slots.
3. Kept series **unmonitored** deliberately: monitoring would spawn 29 phantom "missing"
   episodes (Aired Order S01 has 33 different videos). Files still import on rescan.

### Verified results
- Sonarr series 298: 4/4 files, path correct.
- App rollup after fresh scan: "Ms. Rachel" gone from "not in Sonarr" (now 3: Dragons -
  Race to the Edge, Justice League Unlimited, Specials).
- Trade-off: Sonarr displays the Aired Order titles for those 4 slots; Plex reads the
  folder directly and matches the correct Netflix titles. Fully reversible via one API call.

---

## 14. Justice League Unlimited merge (2026-12-16T00:10Z)

**Completed:** "Justice League Unlimited" merged into "Justice League" as seasons 3-5;
"not in Sonarr" dropped 3 -> 2 (only Dragons - Race to the Edge and Specials remain).

### What was wrong
- Sonarr tracks **Justice League** (id 117, tvdb 76320) as ONE series with 110 episodes:
  S1-S2 = the 2001-04 series (52 eps), S3-S5 = **Justice League Unlimited** (39 eps),
  plus 19 S0 specials. JLU is the continuation, not a separate show (lookup confirms
  tvdb 76320 is the only Justice League series).
- Sonarr had S1/S2 (52 files) but JLU lived in its own top-level folder with per-season
  `S01/S02/S03` numbering, so its 39 episodes were invisible to Sonarr (S3/S4/S5 = 0 files).

### Season map (verified: all 39 JLU titles match Sonarr S3/S4/S5 with a +2 offset)
| Old folder | New location | Files |
|---|---|---|
| Justice League/Season 1 | unchanged (S1) | 26 |
| Justice League/Season 2 | unchanged (S2) | 26 |
| Justice League Unlimited/Season 1 | Justice League/Season 3 (S01->S03) | 13 |
| Justice League Unlimited/Season 2 | Justice League/Season 4 (S02->S04) | 13 |
| Justice League Unlimited/Season 3 | Justice League/Season 5 (S03->S05) | 13 |

- Each video moved with its `-thumb.jpg` (78 files total). New naming:
  `Justice League - S<nn>E<nn> - <title> Bluray-1080p.mkv`. JLU folder removed after move.
- Same transaction-style script as the Total Drama merge (dry-run + collision checks).

### Sonarr actions
1. `PUT /api/v3/series/117` — enabled monitoring for seasons 3/4/5 (path already correct).
2. `POST /api/v3/command` RescanSeries -> **91 files, 100%** of the 91 aired episodes.

### Verified results
- Sonarr per-season file counts: S1 26, S2 26, S3 13, S4 13, S5 13 (91 total).
- **Zero** monitored episodes missing a file. (Sonarr's 110 total includes 19 unmonitored S0 specials.)
- App rollup after fresh scan: "Justice League Unlimited" gone from "not in Sonarr" (now 2:
  Dragons - Race to the Edge, Specials).
- Note: this show has real .srt sidecars, so it also benefits the subtitle-coverage scan.

---

## 15. Dragons: Race to the Edge merge (2026-12-16T00:20Z)

**Completed:** "Dragons - Race to the Edge" merged into "Dragons" as seasons 3-8;
"not in Sonarr" dropped 2 -> 1 (only "Specials" remains, which is a phantom folder).

### What was wrong
- Sonarr tracks **Dragons** (id 80, tvdb 261202) as ONE series with 128 episodes:
  S0 specials (10), S1-S2 the 2012 series (40 eps), S3-S8 = **Race to the Edge** (78 eps).
  RTTE is the sequel, not a separate show (lookup confirms tvdb 261202 is the only match).
- Sonarr had S1/S2 (40 files) but RTTE lived in its own top-level folder with per-season
  `S01..S06` numbering, so its 78 episodes were invisible (S3-S8 = 0 files).

### Season map (verified: all 78 RTTE titles match Sonarr S3-S8 with a +2 offset)
| Old folder | New location | Files |
|---|---|---|
| Dragons/Season 1 | unchanged (S1) | 20 |
| Dragons/Season 2 | unchanged (S2) | 20 |
| Race to the Edge/Season 1 | Dragons/Season 3 (S01->S03) | 13 |
| Race to the Edge/Season 2 | Dragons/Season 4 (S02->S04) | 13 |
| Race to the Edge/Season 3 | Dragons/Season 5 (S03->S05) | 13 |
| Race to the Edge/Season 4 | Dragons/Season 6 (S04->S06) | 13 |
| Race to the Edge/Season 5 | Dragons/Season 7 (S05->S07) | 13 |
| Race to the Edge/Season 6 | Dragons/Season 8 (S06->S08) | 13 |

- Each video moved with its `-thumb.jpg` (156 files total). Two files carry a "Proper"
  suffix, preserved. New naming: `Dragons - S<nn>E<nn> - <title>[ Proper] WEBRip-1080p.mkv`.
  RTTE folder removed after move. Same transaction-style script as the JLU/TD merges.

### Sonarr actions
1. `PUT /api/v3/series/80` — enabled monitoring for seasons 3-8 (path already correct).
2. `POST /api/v3/command` RescanSeries -> **118 files, 100%** of the 118 aired episodes.

### Verified results
- Sonarr per-season file counts: S1 20, S2 20, S3-S8 13 each (118 total).
- **Zero** monitored episodes missing a file. (128 total includes 10 unmonitored S0 specials.)
- App rollup after fresh scan: "Dragons - Race to the Edge" gone from "not in Sonarr"
  (now 1: Specials — a phantom folder, next target).

---

## 16. Phantom "Specials" shows fixed (2026-12-16T00:30Z)

**Completed:** code fix in `deriveShow()` (src/scan.js); "not in Sonarr" now **empty**.
All 4 remaining targets (Total Drama, Ms Rachel, Justice League Unlimited, Dragons RTTE)
plus the Specials phantom are resolved.

### What was wrong
- The rollup listed a show called "Specials" (6 episodes, 100%) that didn't exist on the NAS.
- Cause: `deriveShow()` walked up the directory tree for a season folder; when none was found
  it used the **immediate parent** directory name. For
  `Mickey Mouse Funhouse/Specials/...` and `Euphoria (US)/Specials/...` the parent is
  "Specials", so each spawned a phantom show entry instead of attributing the files to the
  parent show. `Parks and Recreation (2009) Season 1-7/Featurettes/Specials/...` had the
  same problem via the season-named top-level folder path.

### Fix (src/scan.js, `deriveShow`)
1. New `EXTRA_DIR_RE` matches extras-style folder names (specials, featurettes, extras,
   bonus, behind the scenes / bts, shorts, clips, trailers, making-of, interviews).
   When the fallback parent is an extras folder, walk up to the next real directory.
2. When a season-ish directory sits at the TOP of the library (e.g.
   "Parks and Recreation (2009) Season 1-7"), use the show-name prefix instead of falling
   through to the parent naming.

### Verified
- 12/12 isolated `deriveShow` unit tests pass, including regressions (Total Drama,
  Breaking Bad, Archer, Extras/Behind-the-Scenes/Trailers subfolders all unchanged).
- Server restarted (proc_feebb96fa634, pid 3681427) + full rescan:
  - "Specials" phantom entry **GONE** from the rollup.
  - Euphoria (US): 26 eps (absorbed its 2 specials), Mickey Mouse Funhouse: 90 eps
    (absorbed its 4 specials), both `inSonarr=true`.
  - Shows 300 -> 299; "not in Sonarr" is now **empty**.
- Committed `fe7ee08`, pushed.
- Optionally grab the missing Action finale S02E27 via Sonarr search.
- Decide on embedded probing for TV (item 6.2) — the single biggest accuracy gain.
- Wire real downloader control: grab/remove queue items, pause/resume SABnzbd, manual search on an already-added title.

---

## 17. Dashboard rebuild + per-app download cards (2026-12-16T20:00Z)

**Completed:** dashboard rebuilt around KPI cards, attention panels, and a per-app
Downloads section.

### What was built
1. **KPI cards** — overall subtitle coverage, TV episodes on disk, per-library coverage
   meters with per-language have/missing counts.
2. **Attention panels** — "TV — missing files" (top shows by missing-episode count with
   per-show **Grab** buttons driving Sonarr) and "Movies — missing subtitles" (top offenders).
3. **Downloads section** — one card per app with live status and queue viewer. Initially a
   single combined view; reworked into **per-app cards** (Sonarr, Radarr, SABnzbd) after
   the per-app Clear request (§18).
4. **Scanning & automation panel** — auto-sync schedule toggle/interval, "Run sync now".
5. **Libraries, scan history & maintenance** — collapsible panel with the old
   connect-a-folder / scan-history / warnings UI moved out of the main dashboard flow.

### Key decisions
- Grab is **Sonarr-only** in the Find Shows / TV attention panel (user directive: "in that
  tab we only want it for sonarr we dont want it for both things") — no Bazarr subtitle-fetch
  path on Grab buttons.
- Per-app download cards: each queue card carries its own status/count/Clear (see §18).

### Git commits
- `ff92c08` — dashboard rebuild (KPI cards, attention panels, downloads)
- `08dd5ba` — per-app download cards
- `09fcfde` — episodesOf() range cap 5 → 30 (fixes truncated episode lists)

---

## 18. Downloads: Clear queues + Block bad grabs, then per-app (2026-12-16T21:00Z)

**Completed:** durable "block bad grabs" control and per-app queue Clear buttons.

### Block bad grabs
- Sonarr's custom-format score (Reject AndreMor samples, -100) only **deprioritizes**; with a
  single indexer (NZBgeek, id 1) there is no competing release, so samples still got grabbed.
- Fix: Sonarr **release profile** id 2 "block AndreMor samples", `ignored: ["AndreMor"]`,
  enabled — a hard pre-grab rejection. `POST /api/arr/block` re-asserts it idempotently
  (creates if missing, merges extra terms, re-enables). Verified: `0 reports downloaded`
  since enabling; a 270 MB AndreMor "episode" that was 157 s long (ffprobe) is now rejected.
- Custom format id 1 kept as defense-in-depth.

### Per-app Clear buttons
- User directive (verbatim): "for the clear ques button we will need one for each app i dont
  want it doing it to everyone" — each `.queue-head` has its own Clear button; the global
  button was removed outright.
- `POST /api/arr/queue/clear` honours `apps: [app]`:
  - Sonarr/Radarr/Lidarr: `DELETE /api/v{3,1}/queue/{id}?deleteFiles=true` per item (v4's
    collection DELETE returns 405, RemoveQueue command 500). **Empirically proven** that
    `deleteFiles=true` removes the output directory too (Santa.Paws queue item cleared and
    its folder deleted from `/mnt/downloads-local`).
  - SABnzbd: `GET/POST /api?mode=delete&name=<nzo_id>&delcat=1&output=json` via
    `clearSabQueue()` (its queue API is entirely different).
- File-gone verification (`filesStillPresent`) is gated on a configured `downloadRemap` —
  container paths (`/mnt/downloads/...`) don't exist on the host otherwise.
- UI: `clearQueuesFor(app)` with per-app confirm, button disable, and `#dash-queue-msg`
  feedback. Verified all three (later four incl. Lidarr) clears independently via API and
  browser.

### Git commits
- `0f5bcfb` — Downloads: Clear queues button (removes items + leftover files) and Block bad grabs button
- `eadffc4` — Downloads: per-app Clear buttons (one per queue card, not all-at-once)

---

## 19. Lidarr + Music tab (2026-12-16T22:00Z)

**Completed:** Lidarr integrated end-to-end; new Music tab; dashboard gains a Lidarr queue
card and an incomplete-artists panel.

### What was built
1. **`src/arr.js`** — Lidarr support throughout: `DEFAULTS.lidarr` (`:8686`), `arrCfg`
   url map, `keyFor()` → `ARR_LIDARR_KEY`, v1 status/queue paths (`/api/v1/system/status`,
   `/api/v1/queue`), version-aware queue DELETE (`clearQueue` uses `/api/v1` for lidarr),
   `lidarrArtists()`, `lidarrRootFolders()`, lookup endpoint `/api/v1/artist/lookup`.
2. **`server.js`** — new endpoints:
   - `GET /api/lidarr/artists` — all artists with stats (albumCount, trackFileCount/
     totalTrackCount, percentOfTracks, sizeOnDisk), `hostPath` via `arr.musicRemap`,
     `onDisk` cross-check, plus a summary block (complete/incomplete/tracksMissing/
     sizeOnDisk/notOnDisk).
   - `GET /api/lidarr/lookup?term=` — artist metadata search (12 results).
   - `GET /api/lidarr/rootfolders` — Lidarr's root folder config (used by add).
   - `POST /api/lidarr/add` — add artist (foreignArtistId + artistName; root folder and
     default profiles from `/api/v1/rootfolder`).
   - `/api/arr/status`, `/api/arr/queue`, `/api/arr/queue/clear` now include `lidarr`.
3. **`public/index.html` / `app.js`** — Music tab (Artists + Find Artists sub-tabs),
   dashboard "Music — incomplete artists" panel, fourth queue card with its own Clear
   button, `music` option in the add-library type dropdown.
4. **`src/scan.js`** — `music` library type recognized in `normalizeLibrary()`; `scanAll()`
   **skips** music-type libraries (subtitle scanning is meaningless for audio; the Music
   tab is Lidarr-driven).

### Path namespace fix
Lidarr reports artist paths as `/mnt/music/…` (its container view) while the host sees
`/mnt/kraushouse/Plex/Music/…`. New config key **`arr.musicRemap: {from, to}`** translates
so the on-disk cross-check works (same pattern as `downloadRemap` for downloads).

### Production changes (CT 101)
- `.env`: `ARR_LIDARR_URL` + `ARR_LIDARR_KEY` appended. (First attempt through nested shell
  quoting wrote **empty values** — caught by the 401s, fixed by piping values through a
  pushed temp file. Lesson: don't pass secrets through multi-level `ssh … bash -c` quoting.)
- `config.json`: `arr.lidarr.url`, `arr.musicRemap`, Music rootMapping, and a `Music`
  library entry (`type: music`).

### Verified (live, not claims)
- `/api/arr/status` → lidarr `{ok: true, status: 200}`.
- `/api/lidarr/artists` → 155 artists; summary: 46 complete, 107 incomplete, 10,675 tracks
  missing, 428 GB on disk, 30 not on disk. First artist maps `/mnt/music/10 Years` →
  `/mnt/kraushouse/Plex/Music/10 Years`, `onDisk: true`.
- `/api/lidarr/lookup?term=Daft Punk` → 10 results. `/api/lidarr/rootfolders` → Music
  (`/mnt/music`). `/api/arr/queue?app=lidarr` → 27 records.
- Browser: Music tab renders all 155 artists; search filter works ("abbath" → Black
  Sabbath); Find Artists search + Add buttons render (Add not clicked — would modify the
  real library); dashboard shows the Lidarr card (UP, 27 items) and incomplete-artists panel.
- Lidarr version **3.1.6.5079** (build 2026-09-14), API v1.

### Git commit
- `4f4b2cd` — Lidarr + Music tab: artists endpoint, dashboard queue card + incomplete-artists
  panel, Music tab with search/add

### Next steps
- Music library is registered but deliberately not subtitle-scanned; a filesystem-vs-Lidarr
  disk cross-check is a possible small add-on (the `onDisk` column already hints at it).
- Decide on embedded probing for TV (item 6.2) — still the single biggest accuracy gain.
- Wire real downloader control beyond queue clear: pause/resume SABnzbd, manual search on
  an already-added title.

## 2026-12-28 — Full code review; downloads-history wiring landed (issue 2)
- Whole-codebase review produced ~19 issues (details in Bobby's report). Headline unfixed:
  `saveConfig()` drops the `arr` block from config.json on schedule/library saves.
- Fix (this commit): `fetchSubtitles()` records every Bazarr fetch attempt (ok + failed)
  into `downloads` via `recordDownloads()` against `state.lastScanId`; write failures now
  surface as EBAZ004 instead of vanishing. `pruneScans()` prunes `downloads` with their scans.
- Root cause: commit 1f6643f (downloader handoff removal) deleted the only call site; the
  Bazarr-era fetch path was never re-wired, so the table stayed empty (0 rows despite
  5,928 triggers per scheduled run).
- Sandbox-verified: fake Bazarr + scratch DB — 2/2 matched, correct PATCH bodies, 2 rows
  landed against the exact production `downloads` schema.
- Deploy status: see consolidated note below (production not yet restarted).

## 2026-12-28 — saveConfig no longer drops unknown config keys (issue 1)
- `saveConfig()` rebuilt config.json from a fixed key whitelist, silently deleting the whole
  `arr` block (Sonarr/Radarr/Lidarr URLs, Bazarr URL, rootMappings, downloadRemap, musicRemap)
  on any schedule/library save — Music tab and *arr/Bazarr integration would break on restart.
- Fix: `saveConfig()` now reads the current file and merges the managed keys over it, so
  unknown keys survive. `loadConfig()` also tolerates `probeCache: false` (disables the cache
  instead of crashing the server at startup).
- Verified against a copy of the production config.json: 9/9 checks pass — arr/Lidarr/remaps/
  Music library survive a schedule change + addLibrary; `probeCache:false` loads cleanly.
- Deployed 2026-12-28 16:34 UTC to CT 101 (rollback copies: *.bak-20261228): first run recorded
  5,927 rows in `downloads` — first data the table has ever had.

## 2026-12-28 — fetch cooldown stops the scheduler churn (issue 3)
- Every scheduled run re-triggered the same 5,928 items every 6 hours: Bazarr's wanted lists
  barely drain between runs, so coverage stayed flat while Bazarr was hammered 4x/day.
- `fetchSubtitles()` now skips items already triggered within `arr.fetchCooldownHours` (new
  config key, default 24h), using `recentlyTriggeredItemIds()` built on the downloads history
  from the issue-2 fix. Cooldown skips are reported in a separate `cooldown` count and are
  NOT logged as attempts. `POST /api/scan` accepts `forceFetch:true` to bypass; the
  scheduler never bypasses. With triggered=0 the post-fetch re-scan is skipped too, so a
  scheduled cycle is now one scan instead of two.

## 2026-12-28 — client allowlist groundwork (issue 4, step 1: observe mode)
- Audit finding: media-library-control is NOT in Authentik at all — the authentik DB has 30
  proxy providers (sonarr, radarr, bazarr, budget, gitea, …) and none targets
  10.10.1.165:4311; no application entry or property mapping either. The app has been
  accessed directly, bypassing Authentik on both LAN and public sides.
- New config keys under `server`: `allowFrom` (list of IPs or IPv4 CIDRs) and
  `enforceAllowFrom`. Observe mode (enforce false/unset): unknown clients are served but
  logged once as ESEC001 so the real allowlist can be discovered. Enforce mode: 403 for
  anything not listed. Key absent: behavior unchanged.
- Production now runs OBSERVE mode with `allowFrom: ["127.0.0.1","10.10.1.170"]`
  (on-box + MCP/agent host). MCP, CLI and agent deploys are unaffected in both modes.
- Sandbox verified: enforce+unknown=403, exact IP allowed, CIDR allowed, observe logs
  ESEC001 while still serving, absent key = unchanged.
- Next step (James, Authentik side): register the app as a `forward_single` proxy provider
  (internal `http://10.10.1.165:4311`, external e.g. `https://media.kraushouse.uk`, policy
  like the other apps). Once observe mode logs the proxy's source IP, flip
  `enforceAllowFrom: true` to close the direct-access bypass.

## 2026-12-28 — query indexes measured and added (issue 5)
- Correction to the 12-14 audit: the five declared indexes DO exist in the live DB (that
  finding was about the orphaned old file). The real problem was coverage: hot queryItems
  paths sorted through temp B-trees because no index matched the sort keys.
- Measured on a live 1.7 GB snapshot (VACUUM INTO copy; EXPLAIN + timing, best of 3):
  sort-title 24.8ms -> 0.9ms; language-filter 52.7ms -> 2.2ms; library-sort 2.7ms -> 0.8ms;
  text search 1.5ms; status filter 0.9ms. One-time build cost ~3s total.
- Added to SCHEMA (CREATE INDEX IF NOT EXISTS, applied automatically at next openDb):
  idx_items_scan_title, idx_items_scan_lib_title, idx_dl_scan, idx_dl_ran.
- Skipped: idx_lang_scan_code (3.6s build, ~100 MB, planner didn't use it once the items
  composite indexes fixed the join direction).
- Not indexable as-is: the default "priority" sort (~25ms) orders by a CASE expression;
  it would need a stored status_rank column — not worth it at current sizes.
- DB growth is bounded by pruneScans(keep=30): ~1.0M items / ~4.4M item_lang rows steady
  state, 1.7 GB + new indexes. Delta-based snapshots remain a possible future change.

## 2026-12-28 — Authentik/edge reality corrected + edge shared secret (issue 4, step 2)
- CORRECTION to the client-allowlist section above: media-library-control IS SSO-gated. The NPM
  edge (CT 113, 10.10.1.181) proxy host 67 `media.kraushouse.uk` -> `http://10.10.1.165:4311`
  carries the full Authentik forward-auth gate (`auth_request` to the embedded outpost at
  10.10.1.96:9000, "always gated, no LAN bypass" variant). Authentik's proxy-provider table has
  no row for this app because the gate lives in NPM's advanced_config, not in an Authentik proxy
  provider. The earlier "accessed directly, bypassing Authentik" claim described the raw-IP path
  only; the named path was protected all along.
- Second gate layer — edge shared secret (same pattern as budget's X-Budget-SSO): config keys
  `server.edgeSharedSecret`, `server.edgeSecretHeader` (default `X-Media-SSO`),
  `server.edgeSecretObserve` (rollout mode: log misses instead of 403) and `server.directAdminFrom`
  (default `127.0.0.1` + `10.10.1.170`; exempt). Any request from a non-direct IP must carry the
  header the edge injects, so spoofing the edge IP without the secret is 403 (ESEC002).
- Edge change: `proxy_set_header X-Media-SSO <secret>;` injected into proxy host 67's location /
  (NPM advanced_config); npm container restarted to regenerate nginx conf. Host 67's DB row text
  saved in this repo's scratch tooling only, not in git.
- Production config now: allowFrom [127.0.0.1, 10.10.1.170, 10.10.1.181], enforceAllowFrom true,
  edgeSharedSecret set, edgeSecretObserve true until a live SSO visit confirms the header lands,
  then it flips false and direct-IP access is closed from every other LAN device.
- Sandbox: 9 variants verified — unknown IP 403; exact IP and CIDR allowed; observe logs ESEC001;
  missing secret 403 logs ESEC002; correct secret 200; observe-secret 200+log; direct-admin exempt.

## 2026-12-28 — single-flight job lock closes the scan/fetch race (issue 6)
- The old guard (`state.scanning`) covered scans only. During the Bazarr FETCH phase —
  the long one, thousands of triggers — `scanning` was false, so a manual scan, "Run now",
  a scheduler tick, or a library add/remove could start a second pipeline: double Bazarr
  triggers (cooldown was the only accidental brake) and `recordDownloads()` attributing
  fetches to whichever `lastScanId` won the race.
- Fix: one `activeJob` lock spanning the whole scan->fetch->rescan pipeline, acquired
  synchronously in every entry point (scheduled tick, POST /api/scan, POST /api/schedule/run,
  POST /api/libraries[/remove], lazy /api/items init). Busy callers get 409 (`jobBusyBody`) or
  scheduler skip-log; /api/items before first result gets 503. `/api/health` and `/api/state`
  now expose `busy` + `job:{kind,startedAt}`.
- Sandbox (`conc-test.sh` with slow fake Bazarr): mid-fetch health showed `scanning:false,
  busy:true` — the exact old hole; all three concurrent POSTs answered 409, job completed
  200, downloads landed on exactly one existing scan, idle run accepted 202 after.
  Regression harness and the 9-variant gate suite unchanged.

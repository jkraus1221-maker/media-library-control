'use strict';

/* ---------- state ---------- */
const state = {
  summary: null,
  warnings: [],
  recentErrors: [],
  bazarrProgress: null,
  scanning: false,
  schedule: null,
  languages: {},
  tab: 'dashboard',
  lists: {
    movies: { type: 'movie', items: [], total: 0, offset: 0, limit: 500 },
    tv: { type: 'episode', items: [], total: 0, offset: 0, limit: 500, groupedByShow: {}, showsPerPage: 500 },
  },
};

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const langName = (code) => (state.languages[code] && state.languages[code].name) || code;

async function api(path, options) {
  const res = await fetch(path, options);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

/* ---------- tabs ---------- */
function showTab(name) {
  state.tab = name;
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`));
  try { localStorage.setItem('mlc-tab', name); } catch (e) { /* ignore */ }
  if (name === 'movies' || name === 'tv') loadList(name);
  if (name === 'movies') loadUntagged();
  if (name === 'tv') loadShowStatus();
  if (name === 'music') loadLidarrArtists();
  if (name === 'dashboard') loadDashExtras();
}

/* ---------- summary ---------- */
function renderSummary() {
  const s = state.summary;
  const box = $('#dash-kpis');
  if (!box) return;
  const live = state.liveCoverage;
  const display = state.scanning && live ? live : s;
  if (!display) { box.innerHTML = '<div class="card"><div class="k">Coverage</div><div class="v muted">No scan yet</div></div>'; return; }
  const cards = [];
  cards.push(`
    <div class="card big">
      <div class="k">Subtitle coverage${state.scanning ? ' (live)' : ''}</div>
      <div class="v">${display.coveragePct}%</div>
      <div class="meter"><span style="width:${display.coveragePct}%"></span></div>
      <div class="sub">${display.ok} covered · ${display.partial} partial · ${display.missing} none · ${display.total} items</div>
    </div>`);
  const tv = state.showsSummary;
  if (tv) {
    cards.push(`
      <div class="card">
        <div class="k">TV episodes on disk</div>
        <div class="v">${tv.episodes}</div>
        <div class="sub">${tv.complete}/${tv.shows} shows complete · <b class="${tv.episodesMissing ? 'bad' : 'good'}">${tv.episodesMissing}</b> episode(s) missing</div>
      </div>`);
  }
  for (const lib of (s && s.libraries) || []) {
    const langs = Object.entries(lib.byLanguage || {})
      .map(([code, t]) => `<li>${esc(langName(code))}: <b>${t.present}</b> have / <b class="${t.missing ? 'bad' : 'good'}">${t.missing}</b> missing</li>`)
      .join('');
    cards.push(`
      <div class="card">
        <div class="k">${esc(lib.name)} <span class="tag">${esc(lib.type)}</span></div>
        <div class="v">${lib.coveragePct}%</div>
        <div class="meter"><span style="width:${lib.coveragePct}%"></span></div>
        <div class="sub">${lib.ok}/${lib.total} items · requires ${lib.requiredLanguages.map((c) => esc(langName(c))).join(', ')}</div>
        <ul class="langs">${langs}</ul>
      </div>`);
  }
  box.innerHTML = cards.join('');
}

/* ---------- dashboard: attention lists + queues ---------- */
async function loadDashExtras() {
  loadDashAttention();
  loadDashQueues();
  loadDashMusic();
}

async function loadDashAttention() {
  const tvBox = $('#dash-tv-attention');
  const movieBox = $('#dash-movie-attention');
  try {
    const data = await api('/api/shows/status');
    state.showsSummary = data.summary || null;
    renderSummary();
    const rows = (data.shows || [])
      .filter((s) => s.inSonarr && s.sonarr && typeof s.sonarr.missingVsSonarr === 'number' && s.sonarr.missingVsSonarr > 0)
      .sort((a, b) => b.sonarr.missingVsSonarr - a.sonarr.missingVsSonarr)
      .slice(0, 12);
    if (!tvBox) return;
    if (!rows.length) {
      tvBox.innerHTML = '<p class="good">No shows with missing episode files — everything Sonarr tracks is on disk.</p>';
    } else {
      tvBox.innerHTML = `<table class="dash-table"><thead><tr><th>Show</th><th>Missing</th><th></th></tr></thead><tbody>` +
        rows.map((s) => `<tr>
          <td class="title">${esc(s.show)}${s.year ? ` <span class="muted">(${s.year})</span>` : ''}</td>
          <td><span class="bad">${s.sonarr.missingVsSonarr}</span></td>
          <td><button class="btn-sm grab-btn" onclick="grabMissing(${JSON.stringify(s.show).replace(/"/g, '&quot;')}, null, this)" title="Grab ${s.sonarr.missingVsSonarr} missing episode file(s)">Grab</button></td>
        </tr>`).join('') + '</tbody></table>';
    }
  } catch (err) {
    if (tvBox) tvBox.innerHTML = `<span class="bad">${esc(err.message)}</span>`;
  }
  try {
    const data = await api('/api/items?libraryType=movie&status=missing&limit=15&sort=problems');
    if (!movieBox) return;
    const items = data.items || [];
    movieBox.innerHTML = items.length
      ? `<table class="dash-table"><tbody>` + items.map((i) => `<tr>
          <td class="title">${esc(i.displayTitle)}${i.year ? ` <span class="muted">(${i.year})</span>` : ''}</td>
          <td class="bad small">${i.missingLanguages.map((c) => esc(langName(c))).join(', ')}</td>
        </tr>`).join('') + '</tbody></table>'
      : '<p class="good">No movies missing subtitles.</p>';
  } catch (err) {
    if (movieBox) movieBox.innerHTML = `<span class="bad">${esc(err.message)}</span>`;
  }
}

async function loadDashQueues() {
  const boxes = { sonarr: $('#queue-sonarr'), radarr: $('#queue-radarr'), sabnzbd: $('#queue-sabnzbd'), lidarr: $('#queue-lidarr') };
  for (const el of Object.values(boxes)) if (el) el.innerHTML = '<p class="muted">Loading…</p>';
  try {
    const st = await api('/api/arr/status');
    if (!st.enabled) {
      for (const el of Object.values(boxes)) if (el) el.innerHTML = '<p class="muted">*arr integration is disabled.</p>';
      return;
    }
    for (const [app, s] of Object.entries(st.apps || {})) {
      const tag = $(`#queue-status-${app}`);
      if (tag) {
        tag.className = `tag ${s.ok ? 'good' : 'bad'}`;
        tag.textContent = s.ok ? 'up' : 'down';
        tag.title = s.ok ? '' : (s.error || 'status ' + s.status);
      }
    }
    for (const app of ['sonarr', 'radarr', 'sabnzbd', 'lidarr']) {
      const box = boxes[app];
      const countEl = $(`#queue-count-${app}`);
      if (!box) continue;
      try {
        const data = await api(`/api/arr/queue?app=${app}`);
        if (app === 'sabnzbd') {
          const q = data.queue || {};
          if (countEl) countEl.textContent = `${q.noofslots || 0} item(s) · ${q.status || ''}${q.speed ? ' · ' + q.speed : ''}`;
          const slots = (q.slots || []).slice(0, 8);
          box.innerHTML = slots.length
            ? `<table class="dash-table"><tbody>${slots.map((s) => `<tr><td>${esc(s.filename || s.name)}</td><td>${esc(s.status)}</td><td>${s.percentage}%</td></tr>`).join('')}</tbody></table>`
            : '<p class="muted">empty</p>';
        } else {
          const recs = data.records || [];
          if (countEl) countEl.textContent = `${data.totalRecords || 0} item(s)`;
          box.innerHTML = recs.length
            ? `<table class="dash-table"><tbody>${recs.slice(0, 8).map((r) => `<tr><td>${esc(r.title || r.artistName || '—')}</td><td>${esc(r.status || '')}</td><td>${Math.round((r.size || 0) > 0 ? (100 - (r.sizeleft || 0) / r.size * 100) : 0)}%</td></tr>`).join('')}</tbody></table>`
            : '<p class="muted">empty</p>';
        }
      } catch (err) {
        if (countEl) countEl.textContent = '';
        box.innerHTML = `<p class="bad">${esc(err.message)}</p>`;
      }
    }
  } catch (err) {
    for (const el of Object.values(boxes)) if (el) el.innerHTML = `<span class="bad">${esc(err.message)}</span>`;
  }
}

/* ---------- Downloads: clear queues + block bad grabs ---------- */
function dashMsg(text, cls) {
  const el = $('#dash-queue-msg');
  if (el) { el.textContent = text || ''; el.className = cls ? `small ${cls}` : 'muted small'; }
}

async function clearQueuesFor(app) {
  const btn = $(`#queue-clear-${app}`);
  if (!btn) return;
  const label = { sonarr: 'Sonarr', radarr: 'Radarr', sabnzbd: 'SABnzbd', lidarr: 'Lidarr' }[app] || app;
  const extra = app === 'sabnzbd' ? ' and its category folder' : ' and delete the leftover download files';
  if (!confirm(`Clear the ${label} queue${extra}? This cannot be undone.`)) return;
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = 'Clearing…';
  dashMsg(`Clearing the ${label} queue…`, 'muted small');
  try {
    const res = await api('/api/arr/queue/clear', { method: 'POST', body: JSON.stringify({ deleteFiles: true, apps: [app] }) });
    if (res.enabled === false) { dashMsg('*arr integration is disabled.', 'bad'); return; }
    const r = (res.apps || {})[app] || {};
    if (r.error) { dashMsg(`${label}: error ${r.error}`, 'bad'); return; }
    let summary = `${label}: removed ${r.removed}/${r.total}`;
    if (r.remaining && r.remaining !== 0) summary += ` (${r.remaining} still queued)`;
    const stillGone = (res.filesStillPresent || []).length;
    if (stillGone > 0) summary += ` · ${stillGone} file path(s) still on disk`;
    else if (r.removed > 0 && app !== 'sabnzbd') summary += ' · old files removed';
    dashMsg(summary, (r.remaining && r.remaining !== 0) || stillGone > 0 ? 'bad' : 'good');
    await loadDashQueues();
  } catch (err) {
    dashMsg(`Clear failed: ${err.message}`, 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

async function blockBadGrabs() {
  const btn = $('#dash-block-bad');
  if (!btn) return;
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = 'Blocking…';
  dashMsg('Re-asserting the bad-grab block…', 'muted small');
  try {
    const res = await api('/api/arr/block', { method: 'POST', body: JSON.stringify({}) });
    if (res.enabled === false) { dashMsg('*arr integration is disabled.', 'bad'); return; }
    if (res.error) { dashMsg(`Block failed: ${res.error}`, 'bad'); return; }
    dashMsg(`✓ ${res.message}${res.enabled === false ? ' (but the profile is DISABLED — re-enable it in Sonarr)' : ''}`, res.enabled === false ? 'bad' : 'good');
  } catch (err) {
    dashMsg(`Block failed: ${err.message}`, 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

/* ---------- Music (Lidarr) ---------- */
let lidarrState = { artists: [], summary: null, q: '', filter: 'all' };
let lidarrAlbumsState = { albums: [], artistId: '' };
let lidarrExpanded = new Set();
let lidarrAlbumCache = new Map(); // artistId -> albums[] (null = loading)

async function loadLidarrArtists() {
  const meta = $('#lidarr-meta');
  if (meta) meta.textContent = 'Loading Lidarr artists…';
  try {
    const data = await api('/api/lidarr/artists');
    if (data.enabled === false) { if (meta) meta.textContent = '*arr integration is disabled.'; return; }
    lidarrState.artists = data.artists || [];
    lidarrState.summary = data.summary || null;
    renderLidarrArtists();
    fillLidarrArtistDropdown();
  } catch (err) {
    if (meta) meta.textContent = `Error: ${err.message}`;
  }
}

function renderLidarrArtists() {
  setLidarrView();
  const tbody = $('#lidarr-table tbody');
  if (!tbody) return;
  const q = lidarrState.q.trim().toLowerCase();
  const rows = lidarrState.artists.filter((a) => {
    if (q && !(a.artistName || '').toLowerCase().includes(q)) return false;
    if (lidarrState.filter === 'incomplete') return a.percentOfTracks !== null && a.percentOfTracks < 100;
    if (lidarrState.filter === 'complete') return a.percentOfTracks === 100;
    if (lidarrState.filter === 'notondisk') return a.onDisk === false;
    return true;
  });
  tbody.innerHTML = rows.map((a) => {
    const pct = a.percentOfTracks;
    const badge = pct === null ? '' : pct >= 80 ? 'high' : pct >= 40 ? 'mid' : 'low';
    const tracks = a.trackFileCount !== null && a.totalTrackCount !== null ? `${a.trackFileCount} / ${a.totalTrackCount}` : '—';
    const size = a.sizeOnDisk ? `${(a.sizeOnDisk / 1024 / 1024 / 1024).toFixed(1)} GB` : '—';
    const onDisk = a.onDisk === null ? '<span class="muted">—</span>' : a.onDisk ? '<span class="good">yes</span>' : '<span class="bad">no</span>';
    const isExpanded = lidarrExpanded.has(String(a.id));
    const caret = `<span class="muted" style="cursor:pointer" onclick="toggleLidarrAlbums(${a.id})" title="${isExpanded ? 'Hide' : 'Show'} albums">${isExpanded ? '▾' : '▸'}</span> `;
    const subRows = lidarrExpandedSubRows(a.id);
    return `<tr>
      <td class="title" style="cursor:pointer" onclick="toggleLidarrAlbums(${a.id})" title="Click to show/hide this artist's albums">${caret}<b>${esc(a.artistName)}</b><div class="muted small mono">${esc(a.hostPath || a.path || '')}</div></td>
      <td>${a.albumCount ?? '—'}</td>
      <td>${tracks}</td>
      <td>${pct === null ? '—' : `<span class="coverage-badge ${badge}">${pct}%</span>`}</td>
      <td>${size}</td>
      <td>${onDisk}</td>
      <td>${a.monitored ? '<span class="tag good">monitored</span>' : '<span class="tag warn">unmonitored</span>'}</td>
      <td><button class="btn-sm lidarr-row-sync" data-id="${a.id}" data-name="${esc(a.artistName)}" title="Search for ${esc(a.artistName)}'s missing albums">Sync</button></td>
    </tr>${subRows}`;
  }).join('');
  tbody.querySelectorAll('.lidarr-row-sync').forEach((btn) => {
    btn.addEventListener('click', () => lidarrSync(btn.dataset.id, btn));
  });
  const meta = $('#lidarr-meta');
  if (meta) meta.textContent = `${rows.length} artist(s)`;
  const s = lidarrState.summary;
  const sum = $('#lidarr-summary');
  if (sum && s) {
    sum.textContent = `${s.artists} artists · ${s.complete} complete · ${s.incomplete} incomplete · ${s.tracksMissing} track(s) missing` + (s.notOnDisk ? ` · ${s.notOnDisk} not on disk` : '');
  }
}

function lidarrExpandedSubRows(id) {
  if (!lidarrExpanded.has(String(id))) return '';
  const albums = lidarrAlbumCache.get(String(id));
  if (albums === undefined || albums === null) {
    ensureLidarrAlbums(id);
    return '<tr class="season-row"><td class="title" colspan="8">Loading albums…</td></tr>';
  }
  if (!albums.length) return '<tr class="season-row"><td class="title" colspan="8"><span class="muted">No albums tracked</span></td></tr>';
  // Missing tracks first, then newest.
  const sorted = albums.slice().sort((a, b) => {
    const am = (a.totalTrackCount || 0) - (a.trackFileCount || 0);
    const bm = (b.totalTrackCount || 0) - (b.trackFileCount || 0);
    if (bm !== am) return bm - am;
    return (b.releaseDate || '').localeCompare(a.releaseDate || '');
  });
  return sorted.map(lidarrAlbumRowHtml).join('');
}

function lidarrAlbumRowHtml(al) {
  const pct = al.percentOfTracks;
  const badge = pct === null ? '' : pct >= 80 ? 'high' : pct >= 40 ? 'mid' : 'low';
  const missing = al.totalTrackCount !== null && al.trackFileCount !== null ? Math.max(0, al.totalTrackCount - al.trackFileCount) : null;
  const tracks = al.trackFileCount !== null && al.totalTrackCount !== null ? `${al.trackFileCount} / ${al.totalTrackCount}` : '—';
  const size = al.sizeOnDisk ? `${(al.sizeOnDisk / 1024 / 1024).toFixed(0)} MB` : '—';
  const year = al.releaseDate ? esc(String(al.releaseDate).slice(0, 4)) : '—';
  const note = missing === null ? '<span class="muted">—</span>' : missing > 0 ? `<span class="bad">${missing} track(s) missing</span>` : '<span class="good">complete</span>';
  return `<tr class="season-row">
      <td class="title">${esc(al.title)}</td>
      <td>${year}</td>
      <td>${tracks}</td>
      <td>${pct === null ? '—' : `<span class="coverage-badge ${badge}">${pct}%</span>`}</td>
      <td>${size}</td>
      <td colspan="2" class="muted small" title="Tracks missing vs total">${note}</td>
      <td></td>
    </tr>`;
}

function toggleLidarrAlbums(id) {
  id = String(id);
  if (lidarrExpanded.has(id)) lidarrExpanded.delete(id);
  else lidarrExpanded.add(id);
  renderLidarrArtists();
}

function ensureLidarrAlbums(id) {
  id = String(id);
  if (lidarrAlbumCache.has(id)) return;
  lidarrAlbumCache.set(id, null);
  api(`/api/lidarr/albums?artistId=${encodeURIComponent(id)}`)
    .then((data) => { lidarrAlbumCache.set(id, data.albums || []); renderLidarrArtists(); })
    .catch(() => { lidarrAlbumCache.set(id, []); renderLidarrArtists(); });
}

async function lidarrSync(scopeArtistId, btn) {
  btn = btn || $('#lidarr-sync');
  const artistId = scopeArtistId !== undefined
    ? (scopeArtistId && scopeArtistId !== 'all' ? String(scopeArtistId) : null)
    : (lidarrAlbumsState.artistId && lidarrAlbumsState.artistId !== 'all' ? lidarrAlbumsState.artistId : null);
  const orig = btn ? btn.textContent : 'Sync';
  if (btn) { btn.disabled = true; btn.textContent = 'Syncing…'; }
  try {
    const res = await api('/api/lidarr/sync', {
      method: 'POST',
      body: JSON.stringify(artistId ? { artistId } : {}),
    });
    if (res.enabled === false) { if (btn) btn.textContent = 'No *arr'; return; }
    const msg = `Search queued for ${res.searched}/${res.targets} missing album(s)` + (res.errors && res.errors.length ? ` — ${res.errors.length} error(s)` : '');
    if (btn) { btn.textContent = `✓ ${res.searched}`; btn.title = msg; }
    if (artistId) { lidarrAlbumCache.delete(String(artistId)); if (lidarrExpanded.has(String(artistId))) ensureLidarrAlbums(artistId); }
    const meta = $('#lidarr-meta');
    if (meta) meta.textContent = msg;
    // Refresh the view so queue/counts settle.
    setTimeout(() => loadLidarrAlbums(), 3000);
  } catch (err) {
    if (btn) { btn.textContent = 'Error'; btn.title = err.message; }
    const meta = $('#lidarr-meta');
    if (meta) meta.textContent = `Sync error: ${err.message}`;
  }
  setTimeout(() => { if (btn) { btn.disabled = false; btn.textContent = orig; } }, 5000);
}

function fillLidarrArtistDropdown() {
  const sel = $('#lidarr-artist-pick');
  if (!sel) return;
  const current = lidarrAlbumsState.artistId || 'all';
  const opts = ['<option value="all">All artists</option>'].concat(
    lidarrState.artists
      .slice()
      .sort((a, b) => (a.artistName || '').localeCompare(b.artistName || ''))
      .map((a) => `<option value="${a.id}"${String(a.id) === String(current) ? ' selected' : ''}>${esc(a.artistName)}</option>`)
  );
  sel.innerHTML = opts.join('');
  if (!sel.querySelector(`option[value="${CSS.escape(current)}"]`)) { sel.value = 'all'; lidarrAlbumsState.artistId = 'all'; }
}

function setLidarrView() {
  const pick = lidarrAlbumsState.artistId && lidarrAlbumsState.artistId !== 'all';
  const artistView = $('#lidarr-artist-view');
  const albumView = $('#lidarr-album-view');
  if (artistView) artistView.style.display = pick ? 'none' : '';
  if (albumView) albumView.style.display = pick ? '' : 'none';
  return pick;
}

async function loadLidarrAlbums() {
  const meta = $('#lidarr-meta');
  const artistId = lidarrAlbumsState.artistId;
  if (!artistId || artistId === 'all') { setLidarrView(); renderLidarrArtists(); return; }
  setLidarrView();
  if (meta) meta.textContent = 'Loading albums…';
  try {
    const data = await api(`/api/lidarr/albums?artistId=${encodeURIComponent(artistId)}`);
    if (data.enabled === false) { if (meta) meta.textContent = '*arr integration is disabled.'; return; }
    lidarrAlbumsState.albums = data.albums || [];
    renderLidarrAlbums();
  } catch (err) {
    if (meta) meta.textContent = `Error: ${err.message}`;
  }
}

function renderLidarrAlbums() {
  const tbody = $('#lidarr-album-table tbody');
  if (!tbody) return;
  const artist = lidarrState.artists.find((a) => String(a.id) === String(lidarrAlbumsState.artistId));
  let rows = lidarrAlbumsState.albums.slice();
  // Default: show what's missing first (incomplete albums on top).
  rows.sort((a, b) => {
    const am = (a.totalTrackCount || 0) - (a.trackFileCount || 0);
    const bm = (b.totalTrackCount || 0) - (b.trackFileCount || 0);
    if (bm !== am) return bm - am;
    return (b.releaseDate || '').localeCompare(a.releaseDate || '');
  });
  tbody.innerHTML = rows.map((al) => {
    const pct = al.percentOfTracks;
    const badge = pct === null ? '' : pct >= 80 ? 'high' : pct >= 40 ? 'mid' : 'low';
    const missing = al.totalTrackCount !== null && al.trackFileCount !== null ? Math.max(0, al.totalTrackCount - al.trackFileCount) : null;
    const tracks = al.trackFileCount !== null && al.totalTrackCount !== null ? `${al.trackFileCount} / ${al.totalTrackCount}` : '—';
    const size = al.sizeOnDisk ? `${(al.sizeOnDisk / 1024 / 1024).toFixed(0)} MB` : '—';
    const year = al.releaseDate ? esc(String(al.releaseDate).slice(0, 4)) : '—';
    return `<tr>
      <td class="title"><b>${esc(al.title)}</b></td>
      <td>${year}</td>
      <td>${tracks}</td>
      <td>${missing === null ? '—' : missing > 0 ? `<span class="bad">${missing}</span>` : '<span class="good">0</span>'}</td>
      <td>${pct === null ? '—' : `<span class="coverage-badge ${badge}">${pct}%</span>`}</td>
      <td>${size}</td>
      <td>${al.monitored ? '<span class="tag good">monitored</span>' : '<span class="tag warn">unmonitored</span>'}</td>
    </tr>`;
  }).join('');
  const meta = $('#lidarr-meta');
  const missingCount = rows.filter((al) => al.totalTrackCount !== null && al.trackFileCount !== null && al.totalTrackCount > al.trackFileCount).length;
  if (meta) meta.textContent = artist
    ? `${artist.artistName} — ${rows.length} album(s), ${missingCount} with missing tracks`
    : `${rows.length} album(s)`;
}

async function loadDashMusic() {
  const box = $('#dash-music-attention');
  try {
    const data = await api('/api/lidarr/artists');
    if (data.enabled === false) { if (box) box.innerHTML = '<span class="muted">*arr integration is disabled.</span>'; return; }
    const rows = (data.artists || [])
      .filter((a) => a.percentOfTracks !== null && a.percentOfTracks < 100)
      .sort((a, b) => ((b.totalTrackCount || 0) - (b.trackFileCount || 0)) - ((a.totalTrackCount || 0) - (a.trackFileCount || 0)))
      .slice(0, 12);
    if (!box) return;
    box.innerHTML = rows.length
      ? `<table class="dash-table"><tbody>` + rows.map((a) => `<tr>
          <td class="title">${esc(a.artistName)}</td>
          <td><span class="bad">${Math.max(0, (a.totalTrackCount || 0) - (a.trackFileCount || 0))}</span> track(s)</td>
          <td>${a.percentOfTracks}%</td>
        </tr>`).join('') + '</tbody></table>'
      : '<p class="good">Every Lidarr artist is 100% complete.</p>';
  } catch (err) {
    if (box) box.innerHTML = `<span class="bad">${esc(err.message)}</span>`;
  }
}

async function lidarrSearchArtists() {
  const input = $('#music-arr-search');
  const out = $('#music-arr-results');
  const term = (input && input.value || '').trim();
  if (!term) { if (out) out.textContent = 'Type something to search.'; return; }
  if (out) out.textContent = `Searching Lidarr for "${term}"…`;
  try {
    const data = await api(`/api/lidarr/lookup?term=${encodeURIComponent(term)}`);
    if (data.enabled === false) { if (out) out.textContent = '*arr integration is not enabled.'; return; }
    const results = data.results || [];
    if (!results.length) { if (out) out.textContent = 'No matches found.'; return; }
    if (out) out.innerHTML = results.map((r, idx) => `
      <div class="arr-result" style="display:flex;align-items:center;gap:10px;padding:6px 0;border-bottom:1px solid var(--border);">
        <div style="flex:1;">
          <div><b>${esc(r.artistName)}</b>${r.disambiguation ? ` <span class="muted small">${esc(r.disambiguation)}</span>` : ''}</div>
        </div>
        <button class="arr-add-btn" data-idx="${idx}">Add</button>
      </div>`).join('');
    out.querySelectorAll('.arr-add-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const r = results[Number(btn.dataset.idx)];
        btn.disabled = true;
        btn.textContent = 'Adding…';
        try {
          const res = await api('/api/lidarr/add', {
            method: 'POST',
            body: JSON.stringify({ foreignArtistId: r.foreignArtistId, artistName: r.artistName }),
          });
          if (res.error) { btn.textContent = 'Failed'; btn.title = `${res.error} ${res.detail || ''}`; return; }
          btn.textContent = '✓ Added';
        } catch (err) {
          btn.textContent = 'Error';
          btn.title = err.message;
        }
      });
    });
  } catch (err) {
    if (out) out.textContent = `Error: ${err.message}`;
  }
}

/* ---------- auto-sync schedule ---------- */
/* ---------- Untagged subtitles ---------- */
let untaggedState = { page: 0, total: 0, items: [] };

async function loadUntagged() {
  try {
    const q = ($('#untagged-q')?.value || '').trim();
    const url = `/api/untagged?limit=500&offset=${untaggedState.page * 500}${q ? `&q=${encodeURIComponent(q)}` : ''}`;
    const data = await api(url);
    untaggedState.items = data.items || [];
    untaggedState.total = data.total || 0;
    renderUntagged();
  } catch (err) {
    const meta = $('#untagged-meta');
    if (meta) meta.textContent = `Error: ${err.message}`;
  }
}

function renderUntagged() {
  const meta = $('#untagged-meta');
  const tbody = $('#untagged-table tbody');
  if (!meta || !tbody) return;
  meta.textContent = `${untaggedState.total} movie(s) with untagged subtitles`;
  tbody.innerHTML = untaggedState.items.map((i) => `
    <tr>
      <td>${esc(i.title)}</td>
      <td>${i.year || '—'}</td>
      <td>${esc(i.library)}</td>
      <td class="muted small">${(i.untaggedFiles || []).map((f) => `<span class="mono">${esc(f)}</span>`).join(', ')}</td>
    </tr>
  `).join('');
  const info = $('#untagged-page-info');
  if (info) info.textContent = `Page ${untaggedState.page + 1} of ${Math.max(1, Math.ceil(untaggedState.total / 500))}`;
}

async function fixUntagged() {
  const out = $('#untagged-fetch-out');
  if (out) out.textContent = 'Triggering Bazarr…';
  try {
    const res = await api('/api/scan', {
      method: 'POST',
      body: JSON.stringify({ libraryType: 'movie', fetchSubtitles: true, onlyUntagged: true }),
    });
    if (res.fetch && res.fetch.triggered > 0) {
      if (out) out.textContent = `✓ Triggered ${res.fetch.triggered} downloads for ${res.fetch.matched} movies`;
      startBazarrPolling();
    } else if (res.fetch && res.fetch.errors.length) {
      if (out) out.textContent = `Error: ${res.fetch.errors[0]}`;
    } else {
      if (out) out.textContent = 'No untagged movies found to fix';
    }
  } catch (err) {
    if (out) out.textContent = `Error: ${err.message}`;
  }
}

/* ---------- Find Movies / Find Shows ---------- */
async function arrSearch(app, term, outEl) {
  if (!term) { outEl.textContent = 'Type something to search.'; return; }
  outEl.textContent = `Searching ${app}…`;
  try {
    const data = await api(`/api/arr/lookup?app=${app}&term=${encodeURIComponent(term)}`);
    if (data.enabled === false) { outEl.textContent = '*arr integration is not enabled.'; return; }
    const results = data.results || [];
    if (!results.length) { outEl.textContent = 'No matches found.'; return; }
    if (app === 'sonarr') {
      // TV: pick a result, then use the Add show form below.
      outEl.innerHTML = results.map((r, idx) => `
        <div class="arr-result" style="display:flex;align-items:center;gap:10px;padding:6px 0;border-bottom:1px solid var(--border);">
          <div style="flex:1;">
            <div>${esc(r.title)} ${r.year ? `<span class="muted">(${r.year})</span>` : ''}</div>
          </div>
          <button class="arr-pick-btn" data-idx="${idx}">Select</button>
        </div>
      `).join('');
      outEl.querySelectorAll('.arr-pick-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          tvPendingShow = results[Number(btn.dataset.idx)];
          const addBtn = $('#tv-arr-add');
          if (addBtn) { addBtn.disabled = false; addBtn.textContent = `Add "${tvPendingShow.title}" to Sonarr`; }
          const out = $('#tv-arr-add-out');
          if (out) { out.classList.remove('hidden'); out.innerHTML = `Selected: <b>${esc(tvPendingShow.title)}</b>${tvPendingShow.year ? ` (${tvPendingShow.year})` : ''} — choose a root folder and press Add.`; }
        });
      });
      return;
    }
    outEl.innerHTML = results.map((r) => `
      <div class="arr-result" style="display:flex;align-items:center;gap:10px;padding:6px 0;border-bottom:1px solid var(--border);">
        <div style="flex:1;">
          <div>${esc(r.title)} ${r.year ? `<span class="muted">(${r.year})</span>` : ''}</div>
          <div class="muted small mono">${esc(r.path || '—')}</div>
        </div>
        <button class="arr-add-btn" data-app="${app}" data-tmdb="${r.tmdbId || ''}" data-title="${esc(r.title)}" data-year="${r.year || ''}">Add</button>
      </div>
    `).join('');
    outEl.querySelectorAll('.arr-add-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = 'Adding…';
        try {
          const res = await api('/api/arr/add', {
            method: 'POST',
            body: JSON.stringify({
              app: btn.dataset.app,
              title: btn.dataset.title,
              year: btn.dataset.year ? Number(btn.dataset.year) : null,
              tmdbId: btn.dataset.tmdb ? Number(btn.dataset.tmdb) : null,
            }),
          });
          if (res.error) { btn.textContent = 'Failed'; btn.title = res.error; return; }
          btn.textContent = '✓ Added';
        } catch (err) {
          btn.textContent = 'Error';
        }
      });
    });
  } catch (err) {
    outEl.textContent = `Error: ${err.message}`;
  }
}

$('#movies-arr-search-btn')?.addEventListener('click', () => arrSearch('radarr', ($('#movies-arr-search')?.value || '').trim(), $('#movies-arr-results')));
$('#movies-arr-search')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') arrSearch('radarr', ($('#movies-arr-search')?.value || '').trim(), $('#movies-arr-results')); });
$('#tv-arr-search-btn')?.addEventListener('click', () => arrSearch('sonarr', ($('#tv-arr-search')?.value || '').trim(), $('#tv-arr-results')));
$('#tv-arr-search')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') arrSearch('sonarr', ($('#tv-arr-search')?.value || '').trim(), $('#tv-arr-results')); });

/* Find Shows: root folder + quality profile dropdowns, add-to-Sonarr */
let tvPendingShow = null;

async function loadSonarrQualityProfiles() {
  const sel = $('#tv-arr-quality-profile');
  if (!sel) return;
  try {
    const data = await api('/api/arr/qualityprofiles');
    if (!data.enabled || !(data.profiles || []).length) {
      sel.innerHTML = '<option value="">No quality profiles</option>';
      return;
    }
    sel.innerHTML = '<option value="">Default profile</option>' + data.profiles.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  } catch (err) {
    sel.innerHTML = '<option value="">Error loading profiles</option>';
  }
}

async function loadSonarrRootFolders() {
  const sel = $('#tv-arr-path');
  if (!sel) return;
  try {
    const data = await api('/api/arr/rootfolders');
    if (!data.enabled || !(data.folders || []).length) {
      sel.innerHTML = '<option value="">No Sonarr root folders</option>';
      return;
    }
    sel.innerHTML = data.folders.map((f) => `<option value="${esc(f.path)}">${esc(f.path)}</option>`).join('');
  } catch (err) {
    sel.innerHTML = '<option value="">Error loading paths</option>';
  }
}

function wireFindShowsAdd() {
  const btn = $('#tv-arr-add');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    if (!tvPendingShow) return;
    btn.disabled = true;
    btn.textContent = 'Adding…';
    const out = $('#tv-arr-add-out');
    try {
      const res = await api('/api/arr/add', {
        method: 'POST',
        body: JSON.stringify({
          app: 'sonarr',
          title: tvPendingShow.title,
          year: tvPendingShow.year ? Number(tvPendingShow.year) : null,
          tvdbId: tvPendingShow.tvdbId ? Number(tvPendingShow.tvdbId) : null,
          rootFolderPath: $('#tv-arr-path').value || null,
          qualityProfileId: $('#tv-arr-quality-profile').value || null,
          monitored: $('#tv-arr-monitored').checked,
        }),
      });
      if (out) {
        out.classList.remove('hidden');
        out.innerHTML = res.error
          ? `<span class="bad">Add failed: ${esc(res.error)}</span>`
          : `<span class="good">Added "${esc(tvPendingShow.title)}" to Sonarr.</span>`;
      }
      btn.textContent = res.error ? 'Failed' : '✓ Added';
    } catch (err) {
      if (out) { out.classList.remove('hidden'); out.innerHTML = `<span class="bad">Add failed: ${esc(err.message)}</span>`; }
      btn.textContent = 'Failed';
    }
    btn.disabled = false;
  });
}

/* ---------- Show status (Find Shows tab) ---------- */
let showsState = { items: [], sonarrOnly: [], q: '', filter: 'all', season: 'all', expanded: new Set() };

async function loadShowStatus() {
  const meta = $('#shows-meta');
  if (meta) meta.textContent = 'Loading show status…';
  try {
    const data = await api('/api/shows/status');
    showsState.items = data.shows || [];
    showsState.sonarrOnly = data.onSonarrOnly || [];
    showsState.summary = data.summary || null;
    populateSeasonFilter();
    if (data.sonarrError) {
      const s = $('#shows-summary');
      if (s) s.innerHTML = `<span class="bad">Sonarr error: ${esc(data.sonarrError)}</span>`;
    }
    renderShowStatus();
  } catch (err) {
    if (meta) meta.textContent = `Error: ${err.message}`;
  }
}

function populateSeasonFilter() {
  const sel = $('#shows-season');
  if (!sel) return;
  const current = sel.value || 'all';
  const counts = new Map();
  for (const s of showsState.items) {
    for (const st of (s.seasonStats || [])) {
      if (!st.hasGaps) continue;
      counts.set(st.season, (counts.get(st.season) || 0) + 1);
    }
  }
  const seasons = [...counts.keys()].sort((a, b) => a - b);
  sel.innerHTML = '<option value="all"' + (current === 'all' ? ' selected' : '') + '>All seasons</option>'
    + seasons.map((n) => `<option value="${n}"${String(n) === current ? ' selected' : ''}>Season ${n} with gaps (${counts.get(n)})</option>`).join('');
  if (current !== 'all' && !seasons.includes(Number(current))) { sel.value = 'all'; showsState.season = 'all'; }
}

function toggleShowSeasons(show) {
  if (showsState.expanded.has(show)) showsState.expanded.delete(show);
  else showsState.expanded.add(show);
  renderShowStatus();
}

async function grabMissing(show, season, btn) {
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = '…';
  try {
    const res = await api('/api/arr/grab', {
      method: 'POST',
      body: JSON.stringify({ show, season: season !== undefined ? season : null }),
    });
    if (res.enabled === false) { btn.textContent = 'No *arr'; return; }
    if (!res.matched) { btn.textContent = 'Not in Sonarr'; btn.title = res.reason || ''; return; }
    if (res.grabbed === 0) { btn.textContent = res.message || 'Nothing to grab'; }
    else { btn.textContent = `✓ ${res.grabbed}`; btn.title = res.message || ''; btn.classList.add('good'); }
  } catch (err) {
    btn.textContent = 'Error';
    btn.title = err.message;
  }
  setTimeout(() => { btn.disabled = false; btn.textContent = orig; btn.classList.remove('good'); btn.title = ''; }, 4000);
}

function seasonRowHtml(st, showName) {
  const badge = st.coveragePct >= 80 ? 'high' : st.coveragePct >= 40 ? 'mid' : 'low';
  const expected = st.expected !== null && st.expected !== undefined ? st.expected : '—';
  const gap = st.gapVsSonarr !== null && st.gapVsSonarr !== undefined
    ? (st.gapVsSonarr > 0 ? `<span class="bad">${st.gapVsSonarr}</span>` : '<span class="good">0</span>')
    : '—';
  // File gaps = episodes Sonarr expects that aren't on disk (what Grab fetches).
  const fileGap = (st.gapVsSonarr !== null && st.gapVsSonarr !== undefined) ? st.gapVsSonarr : 0;
  const subGap = st.missing + st.partial;
  const note = fileGap > 0
    ? `<span class="bad">${fileGap}</span> file(s) missing`
    : subGap > 0
      ? `<span class="muted small">${subGap} subtitle gap(s) — files all present</span>`
      : '<span class="good">complete</span>';
  const grabBtn = fileGap > 0
    ? `<button class="btn-sm grab-btn" onclick="grabMissing(${JSON.stringify(showName)}, ${st.season}, this)" title="Grab ${fileGap} missing episode file(s) for season ${st.season}">Grab</button>`
    : '';
  return `<tr class="season-row">
      <td class="title">　S${String(st.season).padStart(2, '0')}</td>
      <td>${st.episodes} / ${expected}</td>
      <td><span class="coverage-badge ${badge}">${st.coveragePct}%</span></td>
      <td>${st.missing > 0 ? `<span class="bad">${st.missing}</span>` : '<span class="good">0</span>'}</td>
      <td>${gap}</td>
      <td colspan="2" class="muted small">${note}</td>
      <td>${grabBtn}</td>
    </tr>`;
}

function renderShowStatus() {
  const tbody = $('#shows-table tbody');
  if (!tbody) return;
  const q = showsState.q.trim().toLowerCase();
  let rows = showsState.items.filter((s) => {
    if (q && !s.show.toLowerCase().includes(q)) return false;
    if (showsState.filter === 'missing') return s.missing > 0;
    if (showsState.filter === 'complete') return s.missing === 0 && s.episodes > 0;
    if (showsState.filter === 'notsonarr') return !s.inSonarr;
    if (showsState.season !== 'all') {
      const n = Number(showsState.season);
      const st = (s.seasonStats || []).find((x) => x.season === n && x.hasGaps);
      if (!st) return false;
    }
    return true;
  });
  const total = rows.length;
  tbody.innerHTML = rows.map((s) => {
    const pct = s.coveragePct;
    const badge = pct >= 80 ? 'high' : pct >= 40 ? 'mid' : 'low';
    const latest = s.latestOnDisk ? `S${String(s.latestOnDisk.season).padStart(2, '0')}E${String(s.latestOnDisk.episode).padStart(2, '0')}` : '—';
    const sonarrCell = s.inSonarr
      ? `<span class="tag good">in Sonarr</span>${s.sonarr && s.sonarr.monitored === false ? ' <span class="tag warn">unmonitored</span>' : ''}`
      : '<span class="tag warn">not in Sonarr</span>';
    const wantedCell = s.sonarr && s.sonarr.wanted !== null && s.sonarr.wanted !== undefined
      ? `${s.sonarr.wanted}`
      : (s.sonarr && s.sonarr.wantedError ? `<span class="bad" title="${esc(s.sonarr.wantedError)}">error</span>` : '—');
    // Files missing = what Sonarr expects but is not on disk (what Grab fetches).
    const fileMissing = (s.sonarr && typeof s.sonarr.missingVsSonarr === 'number') ? s.sonarr.missingVsSonarr : null;
    const seasonStats = s.seasonStats || [];
    const hasSeasonData = seasonStats.length > 0;
    const expanded = showsState.expanded.has(s.show);
    const caret = hasSeasonData ? `<span class="muted" style="cursor:pointer" onclick="toggleShowSeasons(${JSON.stringify(s.show).replace(/"/g, '&quot;')})" title="Show season breakdown">${expanded ? '▾' : '▸'}</span> ` : '';
    const seasonRows = (expanded && hasSeasonData) ? seasonStats.map((st) => seasonRowHtml(st, s.show)).join('') : '';
    return `
      <tr>
        <td class="title"${hasSeasonData ? ' style="cursor:pointer" onclick="toggleShowSeasons(' + JSON.stringify(s.show).replace(/"/g, '&quot;') + ')" title="Click to show/hide this show\'s seasons"' : ''}>${caret}<b>${esc(s.show)}</b>${s.year ? ` <span class="muted">(${s.year})</span>` : ''}<div class="muted small">${s.seasons.length ? `seasons: ${s.seasons.join(', ')}` : ''}</div></td>
        <td>${s.episodes}</td>
        <td><span class="coverage-badge ${badge}">${pct}%</span></td>
        <td title="Episodes on disk that have no English subtitle">${s.missing > 0 ? `<span class="bad">${s.missing}</span>` : '<span class="good">0</span>'}</td>
        <td title="Episode files Sonarr expects that are not on disk">${fileMissing > 0 ? `<span class="bad">${fileMissing}</span>` : '<span class="good">0</span>'}</td>
        <td>${latest}</td>
        <td>${sonarrCell}</td>
        <td>${wantedCell}</td>
        <td>${s.inSonarr && fileMissing !== null && fileMissing > 0
          ? `<button class="btn-sm grab-btn" onclick="grabMissing(${JSON.stringify(s.show).replace(/"/g, '&quot;')}, null, this)" title="Grab ${fileMissing} missing episode file(s) for ${esc(s.show)}">Grab all</button>`
          : (s.inSonarr && s.missing > 0 ? `<span class="muted small" title="These are subtitle gaps — Grab only fetches missing episode files">subs only</span>` : '')}</td>
      </tr>${seasonRows}`;
  }).join('');
  const meta = $('#shows-meta');
  if (meta) meta.textContent = `${total} show(s)${total !== showsState.items.length ? ` (of ${showsState.items.length})` : ''}`;
  const sum = $('#shows-summary');
  if (sum && showsState.summary) {
    const s = showsState.summary;
    sum.textContent = `${s.shows} shows on disk · ${s.complete} complete · ${s.withMissing} with missing episodes · ${s.episodes} episodes (${s.episodesMissing} missing)`;
  }
  const so = $('#shows-sonarr-only');
  if (so) {
    so.innerHTML = showsState.sonarrOnly.length
      ? `<h3>Tracked in Sonarr but not on disk (${showsState.sonarrOnly.length})</h3><ul class="muted small">${showsState.sonarrOnly.slice(0, 200).map((s) => `<li>${esc(s.show)}${s.year ? ` (${s.year})` : ''}${s.wanted ? ` — ${s.wanted} wanted episode(s)` : ''}</li>`).join('')}</ul>`
      : '';
  }
}

/* ---------- Database maintenance ---------- */
async function loadDbStats() {
  try {
    const data = await api('/api/db/stats');
    const el = $('#db-stats');
    if (!el) return;
    if (!data.available) {
      el.textContent = 'Database not configured';
      return;
    }
    const s = data.stats;
    el.innerHTML = `${s.scans} scans · ${s.items} item rows · ${s.itemLang} language rows · ${(s.sizeBytes / 1024 / 1024).toFixed(1)} MB`;
  } catch (err) {
    const el = $('#db-stats');
    if (el) el.textContent = `Error: ${err.message}`;
  }
}

async function pruneDb() {
  const out = $('#db-out');
  const keep = Number($('#db-keep')?.value || 30);
  if (out) out.textContent = 'Pruning…';
  try {
    const res = await api('/api/db/prune', { method: 'POST', body: JSON.stringify({ keep }) });
    if (out) out.textContent = `✓ Pruned: ${res.before} → ${res.after} scans (kept ${res.kept})`;
    loadDbStats();
  } catch (err) {
    if (out) out.textContent = `Error: ${err.message}`;
  }
}

async function vacuumDb() {
  const out = $('#db-out');
  if (out) out.textContent = 'Vacuuming (may take a moment)…';
  try {
    const res = await api('/api/db/vacuum', { method: 'POST' });
    if (out) {
      const saved = (res.savedBytes / 1024 / 1024).toFixed(1);
      out.textContent = `✓ VACUUM complete: ${(res.beforeBytes / 1024 / 1024).toFixed(1)} → ${(res.afterBytes / 1024 / 1024).toFixed(1)} MB (${saved} MB saved)`;
    }
    loadDbStats();
  } catch (err) {
    if (out) out.textContent = `Error: ${err.message}`;
  }
}

/* ---------- Bazarr fetch progress ---------- */
let bazarrPollTimer = null;

function renderBazarrProgress() {
  const panel = $('#bazarr-progress-panel');
  if (!panel) return;
  const p = state.bazarrProgress;
  if (!p || !p.active) {
    panel.style.display = 'none';
    if (bazarrPollTimer) { clearInterval(bazarrPollTimer); bazarrPollTimer = null; }
    return;
  }
  panel.style.display = 'block';
  const pct = p.total > 0 ? Math.round((p.triggered / p.total) * 100) : 0;
  const fill = $('#bazarr-progress-fill');
  if (fill) fill.style.width = `${pct}%`;
  const text = $('#bazarr-progress-text');
  if (text) {
    const parts = [`Triggered ${p.triggered}/${p.total} (${pct}%) · matched ${p.matched} · ${p.errors} error(s)`];
    if (p.wantedMoviesBefore !== null && p.wantedMoviesNow !== null) {
      parts.push(`Bazarr wanted movies: ${p.wantedMoviesBefore} → ${p.wantedMoviesNow} (${p.wantedMoviesBefore - p.wantedMoviesNow} resolved)`);
    }
    if (p.wantedEpisodesBefore !== null && p.wantedEpisodesNow !== null) {
      parts.push(`wanted episodes: ${p.wantedEpisodesBefore} → ${p.wantedEpisodesNow} (${p.wantedEpisodesBefore - p.wantedEpisodesNow} resolved)`);
    }
    text.textContent = parts.join(' · ');
  }
  const nib = $('#bazarr-notinbazarr');
  if (nib && p.notInBazarr && p.notInBazarr.length) {
    nib.innerHTML = `<b>${p.notInBazarrTotal} item(s) not in Bazarr</b> (no matching record in its wanted lists): ${p.notInBazarr.slice(0, 10).map((i) => esc(i.title)).join(', ')}${p.notInBazarrTotal > 10 ? ` … and ${p.notInBazarrTotal - 10} more` : ''}`;
  } else if (nib) {
    nib.textContent = '';
  }
}

async function pollBazarrProgress() {
  try {
    const p = await api('/api/bazarr/progress');
    state.bazarrProgress = p;
    renderBazarrProgress();
    if (!p.active && bazarrPollTimer) {
      clearInterval(bazarrPollTimer);
      bazarrPollTimer = null;
    }
  } catch { /* server unreachable — keep the panel as-is */ }
}

function startBazarrPolling() {
  if (bazarrPollTimer) clearInterval(bazarrPollTimer);
  bazarrPollTimer = setInterval(pollBazarrProgress, 15000);
  pollBazarrProgress();
}

function renderSchedule() {
  const s = state.schedule;
  const statusEl = $('#sched-status');
  if (!statusEl) return;
  const enabledEl = $('#sched-enabled');
  const intervalEl = $('#sched-interval');
  if (!enabledEl || !intervalEl) return;
  if (!s) { statusEl.textContent = 'schedule state unavailable'; return; }
  enabledEl.checked = s.enabled === true;
  if ([...intervalEl.options].some((o) => Number(o.value) === Number(s.intervalHours))) {
    intervalEl.value = String(s.intervalHours);
  }
  const parts = [];
  parts.push(s.enabled ? `enabled — every ${s.intervalHours}h` : 'disabled');
  if (s.lastRunAt) {
    const last = new Date(s.lastRunAt);
    parts.push(`last run ${last.toLocaleString()}`);
    if (s.lastResult) {
      if (s.lastResult.error) parts.push(`<span class="bad">last run failed: ${esc(s.lastResult.error)}</span>`);
      else parts.push(`last run triggered ${s.lastResult.triggered} subtitle fetch(es), coverage ${s.lastResult.coveragePct}%`);
    }
  } else {
    parts.push('has not run yet');
  }
  statusEl.innerHTML = parts.join(' · ');
}

async function saveSchedule() {
  const enabled = $('#sched-enabled').checked;
  const intervalHours = Number($('#sched-interval').value);
  const statusEl = $('#sched-status');
  try {
    const res = await api('/api/schedule', {
      method: 'POST',
      body: JSON.stringify({ enabled, intervalHours }),
    });
    state.schedule = res;
    renderSchedule();
    statusEl.innerHTML = `<span class="good">saved — ${res.enabled ? `auto-sync every ${res.intervalHours}h` : 'auto-sync disabled'}</span>`;
  } catch (err) {
    statusEl.innerHTML = `<span class="bad">save failed: ${esc(err.message)}</span>`;
  }
}

async function runSyncNow() {
  const statusEl = $('#sched-status');
  const btn = $('#sched-run-now');
  btn.disabled = true;
  btn.textContent = 'Syncing…';
  try {
    const res = await api('/api/schedule/run', { method: 'POST' });
    if (res.error) {
      statusEl.innerHTML = `<span class="bad">${esc(res.error)}</span>`;
    } else {
      statusEl.innerHTML = '<span class="muted">sync started — watch the Status panel below for progress</span>';
    }
  } catch (err) {
    statusEl.innerHTML = `<span class="bad">run failed: ${esc(err.message)}</span>`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Run sync now';
  }
}

/* ---------- item lists (movies / tv) ---------- */
function prefix(tab) { return tab === 'movies' ? 'movies' : 'tv'; }

function statusBadge(status) {
  const label = status === 'ok' ? 'covered' : status === 'partial' ? 'partial' : 'missing';
  return `<span class="badge ${status}">${label}</span>`;
}

function optionalLine(item) {
  const extra = item.subtitles
    .filter((s) => s.code && !item.requiredLanguages.includes(s.code))
    .map((s) => s.code);
  const uniq = [...new Set(extra)];
  if (!uniq.length) return '';
  return `<div class="muted small">also has: ${uniq.map((c) => esc(langName(c))).join(', ')}</div>`;
}


function groupByShow(items) {
  const grouped = {};
  for (const item of items) {
    const show = item.show || 'Unknown Show';
    if (!grouped[show]) grouped[show] = [];
    grouped[show].push(item);
  }
  return grouped;
}

function renderShowGroup(showName, episodes, st) {
  const okCount = episodes.filter(e => e.status === 'ok').length;
  const missingCount = episodes.filter(e => e.status === 'missing').length;
  const coveragePct = Math.round((okCount / episodes.length) * 100);
  
  // Group episodes by season
  const bySeason = {};
  episodes.forEach(ep => {
    const season = ep.season || 0;
    if (!bySeason[season]) bySeason[season] = [];
    bySeason[season].push(ep);
  });
  
  // Sort seasons numerically
  const seasonNums = Object.keys(bySeason).map(Number).sort((a, b) => a - b);
  
  // Render each season
  let seasonHtml = '';
  seasonNums.forEach(seasonNum => {
    const seasonEps = bySeason[seasonNum];
    const seasonOk = seasonEps.filter(e => e.status === 'ok').length;
    const seasonMissing = seasonEps.filter(e => e.status === 'missing').length;
    const seasonPct = Math.round((seasonOk / seasonEps.length) * 100);
    
    // Sort episodes by episode number
    const sortedEps = seasonEps.sort((a, b) => (a.episode || 0) - (b.episode || 0));
    
    // Render episode rows (limit to 100 per season)
    const rows = sortedEps.slice(0, 100).map((item) => {
      const season = String(item.season).padStart(2, '0');
      const ep = String(item.episode).padStart(2, '0');
      const statusClass = item.status === 'ok' ? 'status-ok' : item.status === 'partial' ? 'status-partial' : 'status-missing';
      const statusText = item.status === 'ok' ? '✓' : item.status === 'partial' ? '◐' : '✗';
      
      return `
        <tr class="episode-row ${statusClass}" data-id="${item.id}">
          <td class="episode-cell episode-num">S${season}E${ep}</td>
          <td class="episode-cell episode-status">${statusText}</td>
          <td class="episode-cell episode-title" title="${esc(item.title)}">${esc(item.title)}</td>
          <td class="episode-cell episode-subs">
            ${item.subtitles && item.subtitles.length > 0 ? 
              `${item.subtitles.length} subtitle(s)` : 
              '<span class="muted">none</span>'}
          </td>
          ${item.hasUntaggedSubtitles ? '<td class="episode-cell"><span class="tag warn">untagged</span></td>' : ''}
        </tr>`;
    }).join('');
    
    const moreCount = sortedEps.length - 100;
    
    seasonHtml += `
      <div class="season-group" data-season="${seasonNum}">
        <div class="season-header" data-season="${seasonNum}">
          <span class="season-toggle">▶</span>
          <b class="season-name">Season ${seasonNum}</b>
          <span class="season-stats">
            ${seasonEps.length} episode(s) · 
            <span class="good">${seasonOk} covered</span>${seasonMissing > 0 ? ` · <span class="bad">${seasonMissing} missing</span>` : ''} · 
            <span class="coverage-badge ${seasonPct >= 80 ? 'high' : seasonPct >= 40 ? 'mid' : 'low'}">${seasonPct}%</span>
          </span>
        </div>
        <div class="episode-list" style="display:none">
          <table class="episode-table">
            <thead>
              <tr>
                <th>Ep</th>
                <th>Status</th>
                <th>Title</th>
                <th>Subs</th>
              </tr>
            </thead>
            <tbody>
              ${rows}
              ${moreCount > 0 ? `<tr><td colspan="4" class="muted">+ ${moreCount} more episodes</td></tr>` : ''}
            </tbody>
          </table>
        </div>
      </div>`;
  });
  
  return `
    <div class="show-group">
      <div class="show-header" data-show="${esc(showName)}">
        <span class="show-toggle">▶</span>
        <b class="show-name">${esc(showName)}</b>
        <span class="show-stats">
          ${episodes.length} episode(s) · 
          <span class="good">${okCount} covered</span>${missingCount > 0 ? ` · <span class="bad">${missingCount} missing</span>` : ''} · 
          <span class="coverage-badge ${coveragePct >= 80 ? 'high' : coveragePct >= 40 ? 'mid' : 'low'}">${coveragePct}%</span>
        </span>
      </div>
      <div class="season-list" style="display:none">
        ${seasonHtml}
      </div>
    </div>`;
}



function renderList(tab) {
  const p = prefix(tab);
  const st = state.lists[tab];
  const container = $(`#${p}-table`);
  if (!container) return;

  if (!st.items.length) {
    container.innerHTML = `<p class="muted">${tab === 'movies' ? 'No movies match these filters.' : 'No episodes match these filters. Add a TV library on the Dashboard if you have not yet.'}</p>`;
  } else if (tab === 'tv') {
    // Group by show
    const grouped = groupByShow(st.items);
    st.groupedByShow = grouped;
    
    // Paginate by show count (500 shows per page)
    const showNames = Object.keys(grouped).sort();
    const showsPerPage = st.showsPerPage || 500;
    const startIdx = st.offset;
    const endIdx = startIdx + showsPerPage;
    const showsOnPage = showNames.slice(startIdx, endIdx);
    
    container.innerHTML = showsOnPage.map((showName) => 
      renderShowGroup(showName, grouped[showName], st)
    ).join('');
    
    st.showsOnPage = showsOnPage.length;
    st.totalShows = showNames.length;
  } else {
    // Movies: render into tbody
    const tbody = container.querySelector('tbody');
    if (tbody) {
      tbody.innerHTML = st.items.map((item) => `
        <tr class="row ${item.status}">
          <td>${statusBadge(item.status)}</td>
          <td class="title">
            ${esc(item.displayTitle)}
            ${item.year ? `<span class="muted">(${item.year})</span>` : ''}
            ${item.hasUntaggedSubtitles ? '<span class="tag warn" title="A subtitle file with no language tag was found">untagged subs</span>' : ''}
          </td>
          <td class="bad">${item.missingLanguages.map((c) => esc(langName(c))).join(', ') || '<span class="good">—</span>'}</td>
          <td>${item.presentLanguages.map((c) => esc(langName(c))).join(', ') || '<span class="muted">none</span>'}
              ${optionalLine(item)}</td>
          <td class="path" title="${esc(item.path)}">${esc(item.relPath)}</td>
          <td>${item.status !== 'ok' ? `<button class="mini arr-add" data-id="${item.id}">Add to *arr</button>` : ''}</td>
        </tr>`).join('');
    }
  }

  container.querySelectorAll('button.arr-add').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true; btn.textContent = '…';
      await addToArr(btn.dataset.id);
      btn.disabled = false; btn.textContent = 'Add to *arr';
    });
  });

  // Wire show toggles for TV
  if (tab === 'tv') {
    container.querySelectorAll('.show-header').forEach((header) => {
      header.addEventListener('click', (e) => {
        const seasonList = header.nextElementSibling;
        const toggle = header.querySelector('.show-toggle');
        if (seasonList.style.display === 'none') {
          seasonList.style.display = 'block';
          toggle.textContent = '▼';
        } else {
          seasonList.style.display = 'none';
          toggle.textContent = '▶';
        }
      });
    });
    
    // Wire season toggles
    container.querySelectorAll('.season-header').forEach((header) => {
      header.addEventListener('click', (e) => {
        const episodeList = header.nextElementSibling;
        const toggle = header.querySelector('.season-toggle');
        if (episodeList.style.display === 'none') {
          episodeList.style.display = 'block';
          toggle.textContent = '▼';
        } else {
          episodeList.style.display = 'none';
          toggle.textContent = '▶';
        }
      });
    });
  }

  const from = st.total ? st.offset + 1 : 0;
  const to = st.offset + st.items.length;
  if (tab === 'tv') {
    $(`#${p}-meta`).textContent = `${st.showsOnPage || 0} show(s) on this page · ${st.totalShows || 0} total shows · ${st.total} total episodes`;
    const totalPages = st.totalShows ? Math.ceil(st.totalShows / (st.showsPerPage || 500)) : 0;
    $(`#${p}-page-info`).textContent = st.totalShows ? `Page ${Math.floor(st.offset / (st.showsPerPage || 500)) + 1} of ${totalPages} · showing ${from}–${to} of ${st.total} episodes` : 'nothing to show';
  } else {
    $(`#${p}-meta`).textContent = `${st.items.length} item(s) on this page · ${st.total} total`;
    $(`#${p}-page-info`).textContent = st.total ? `Page ${Math.floor(st.offset / st.limit) + 1} of ${Math.ceil(st.total / st.limit)} · showing ${from}–${to} of ${st.total}` : 'nothing to show';
  }
}

async function loadList(tab) {
  const p = prefix(tab);
  const st = state.lists[tab];
  
  if (tab === 'tv') {
    // TV: fetch all episodes in batches and paginate client-side by show
    let allItems = [];
    const batchSize = 2000;
    const totalToFetch = st.total || 30000;
    let fetched = 0;
    
    while (fetched < totalToFetch) {
      const params = new URLSearchParams({
        q: ($(`#${p}-q`) || {}).value || '',
        lang: ($(`#${p}-lang`) || {}).value || 'all',
        sort: ($(`#${p}-sort`) || {}).value || 'problems',
        libraryType: 'show',
        offset: String(fetched),
        limit: String(batchSize),
      });
      
      try {
        const data = await api(`/api/items?${params}`);
        allItems = allItems.concat(data.items);
        fetched += data.items.length;
        
        if (data.total) st.total = data.total;
        
        if (data.items.length < batchSize) break;
      } catch (err) {
        console.error('Failed to fetch batch:', err);
        break;
      }
    }
    
    st.items = allItems;
  } else {
    // Movies: simple offset/limit pagination
    const params = new URLSearchParams({
      q: $(`#${p}-q`).value,
      status: $(`#${p}-status`).value,
      lang: $(`#${p}-lang`).value,
      sort: $(`#${p}-sort`).value,
      libraryType: 'movie',
      offset: String(st.offset),
      limit: String(st.limit),
    });
    
    try {
      const data = await api(`/api/items?${params}`);
      st.items = data.items;
      st.total = data.total;
    } catch (err) {
      st.items = [];
      st.total = 0;
      $(`#${p}-meta`).textContent = `could not load items: ${err.message}`;
    }
  }
  
  renderList(tab);
}


function fillLanguageSelects(summary) {
  state.languages = summary ? summary.languages : {};
  ['#movies-lang', '#tv-lang'].forEach((sel) => {
    const el = $(sel);
    if (!el) return;
    const current = el.value || 'all';
    el.innerHTML = '<option value="all">Any missing language</option>'
      + Object.entries(state.languages).map(([code, t]) => `<option value="${code}">Missing ${esc(t.name)}</option>`).join('');
    el.value = [...el.options].some((o) => o.value === current) ? current : 'all';
  });
}

/* ---------- libraries / warnings / history ---------- */
function renderLibraries(libraries) {
  const box = $('#lib-list');
  if (!box) return;
  if (!libraries || !libraries.length) { box.textContent = 'No folders connected yet.'; return; }
  box.innerHTML = libraries.map((l) => `
    <div class="librow">
      <b>${esc(l.name)}</b> <span class="tag">${esc(l.type)}</span>
      <span class="mono">${esc(l.path)}</span>
      <span class="muted">requires ${l.requiredLanguages.map((c) => esc(langName(c))).join(', ')}${l.probeEmbedded === false ? ' · sidecar files only' : ''}</span>
      <button class="mini" data-path="${esc(l.path)}">remove</button>
    </div>`).join('');
  box.querySelectorAll('button.mini').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api('/api/libraries/remove', { method: 'POST', body: JSON.stringify({ path: btn.dataset.path, save: $('#new-save').checked }) });
      await loadState();
      loadList('movies'); loadList('tv');
    });
  });
}

async function addLibrary() {
  const pathValue = $('#new-path').value.trim();
  const out = $('#add-lib-out');
  if (!pathValue) {
    out.classList.remove('hidden');
    out.innerHTML = '<p class="bad">Enter a folder path first.</p>';
    return;
  }
  $('#add-lib').disabled = true;
  $('#add-lib').textContent = 'Scanning…';
  out.classList.remove('hidden');
  out.innerHTML = '<p class="muted">Scanning this folder… large libraries can take a minute while subtitle tracks are read.</p>';
  try {
    const body = {
      path: pathValue,
      name: $('#new-name').value.trim() || undefined,
      type: $('#new-type').value,
      languages: $('#new-langs').value.split(',').map((s) => s.trim()).filter(Boolean),
      probeEmbedded: !$('#new-noprobe').checked,
      save: $('#new-save').checked,
    };
    const res = await api('/api/libraries', { method: 'POST', body: JSON.stringify(body) });
    if (res.error) {
      out.innerHTML = `<p class="bad">Could not add folder: ${esc(res.error)}</p>`;
      return;
    }
    out.innerHTML = `<p class="good">Added ${esc(res.added.name)} (${res.added.path}) · ${
      res.summary ? `${res.summary.ok}/${res.summary.total} covered (${res.summary.coveragePct}%)` : 'no items found'
    }${res.saved ? ' · saved to config.json' : ' · not saved (tick "keep in config.json" to persist)'}</p>`;
    $('#new-path').value = '';
    await loadState();
    loadList('movies'); loadList('tv');
  } finally {
    $('#add-lib').disabled = false;
    $('#add-lib').textContent = 'Scan this folder';
  }
}

function renderWarnings() {
  const warningsEl = $('#warnings');
  if (!warningsEl) return; // Element doesn't exist, skip
  warningsEl.innerHTML = state.warnings.length
    ? state.warnings.map((w) => `<li>${esc(w)}</li>`).join('')
    : '<li class="muted">none</li>';
}

function renderRecentErrors(errors) {
  state.recentErrors = errors;
  const errorsEl = $('#recent-errors');
  if (!errorsEl) return;
  if (!errors.length) {
    errorsEl.innerHTML = '<p class="muted">No errors recorded.</p>';
    return;
  }
  errorsEl.innerHTML = errors.map((e) => `
    <div class="error-entry">
      <span class="error-code">${esc(e.code)}</span>
      <span class="error-time">${esc(new Date(e.timestamp).toLocaleString())}</span>
      <div class="error-msg">${esc(e.message)}</div>
      ${e.description ? `<div class="error-desc muted">${esc(e.description)}</div>` : ''}
    </div>
  `).join('');
}

async function loadHistory() {
  let h;
  try { h = await api('/api/history?limit=12'); } catch (err) { return; }
  const meta = $('#history-meta');
  const body = $('#history tbody');
  if (!h.available) {
    meta.textContent = 'History is off — set "database" in config.json to store scans in SQLite.';
    body.innerHTML = '';
    return;
  }
  meta.textContent = `${h.database.scans} stored scan(s), ${h.database.items} item rows in ${h.database.file} (${(h.database.sizeBytes / 1024 / 1024).toFixed(0)} KB)`
    + (h.trend && h.trend.deltaPct !== null
      ? ` · coverage ${h.trend.previous.coverage_pct}% → ${h.trend.latest.coverage_pct}% (${h.trend.deltaPct > 0 ? '+' : ''}${h.trend.deltaPct} pts)`
      : '');
  body.innerHTML = (h.scans || []).map((s) => `
    <tr>
      <td class="mono">#${s.id}</td>
      <td>${esc(new Date(s.started_at).toLocaleString())}</td>
      <td><b>${s.coverage_pct}%</b></td>
      <td>${s.ok}</td><td>${s.partial}</td><td>${s.missing}</td><td>${s.total}</td>
      <td class="muted">${(s.duration_ms / 1000).toFixed(1)}s</td>
    </tr>`).join('') || '<tr><td colspan="8" class="muted">No scans stored yet</td></tr>';
  const langs = h.missingByLanguage || [];
  $('#history-langs').textContent = langs.length
    ? `Still missing in the newest scan: ${langs.map((l) => `${l.name || l.code} ${l.missing}`).join(' · ')}`
    : '';
}

async function loadState() {
  const data = await api('/api/state');
  loadDbStats();
  state.summary = data.summary;
  state.warnings = data.warnings || [];
  state.scanning = data.scanning;
  state.liveCoverage = data.liveCoverage;  // Live coverage during scan
  if (data.schedule) state.schedule = data.schedule;
  fillLanguageSelects(data.summary);
  renderLibraries(data.libraries);
  renderSummary();
  renderWarnings();
  renderRecentErrors(data.recentErrors || []);
  renderSchedule();
  loadDashExtras();
  const scanMeta = $('#scan-meta');
  if (scanMeta) {
    scanMeta.textContent = data.lastScanAt
      ? `last scan ${new Date(data.lastScanAt).toLocaleString()} (${(data.lastScanMs / 1000).toFixed(1)}s)${data.scanning && data.progress ? ` · ${data.progress.message}` : data.scanning ? ' · scanning…' : ''}`
      : 'no scan yet';
  }
  if (data.errors && data.errors.length) state.warnings = [...data.errors, ...state.warnings];
  loadHistory();
  
  // Show/hide progress bar based on scan state
  const progressEl = $('#scan-progress');
  if (progressEl) {
    if (data.scanning) {
      progressEl.classList.remove('hidden');
      pollScanProgress();
    } else {
      progressEl.classList.add('hidden');
    }
  }
  
  // Also hide the TV resync panel if not scanning
  const tvPanel = $('#tv-resync-status');
  if (tvPanel && !data.scanning) {
    tvPanel.style.display = 'none';
  }
  
  // Ensure buttons are enabled if not scanning
  if (!data.scanning) {
    $('#rescan-movies').disabled = false;
    $('#rescan-movies').textContent = 'Resync Movies';
    $('#rescan-tv').disabled = false;
    $('#rescan-tv').textContent = 'Resync TV';
  }
}

function pollScanProgress() {
  // Clear any existing interval
  if (window.progressInterval) clearInterval(window.progressInterval);
  
  window.progressInterval = setInterval(async () => {
    try {
      const st = await api('/api/state');
      
      if (!st.scanning) {
        // Scan finished, stop polling and refresh
        clearInterval(window.progressInterval);
        $('#scan-progress').classList.add('hidden');
        await loadState();
        await loadList('movies');
        await loadList('tv');
        return;
      }
      
      // Update progress bar
      const fillEl = $('#scan-progress-fill');
      const textEl = $('#scan-progress-text');
      const logEl = $('#scan-log');
      
      if (st.progress) {
        // Parse progress message for percentage
        const match = st.progress.message.match(/(\d+)\/(\d+)/);
        if (match) {
          const current = parseInt(match[1]);
          const total = parseInt(match[2]);
          const pct = (current / total) * 100;
          fillEl.style.width = pct + '%';
          textEl.textContent = `${current} / ${total} (${pct.toFixed(1)}%)`;
        } else {
          textEl.textContent = st.progress.message;
        }
      }
      
      // Update log
      if (st.log && st.log.length > 0) {
        logEl.innerHTML = st.log.map(line => `<div>${line}</div>`).join('');
        logEl.scrollTop = logEl.scrollHeight;
      }
      
      // Update TV resync status panel if visible
      const tvPanel = $('#tv-resync-status');
      if (tvPanel && tvPanel.style.display !== 'none') {
        const tvFill = $('#tv-resync-progress');
        const tvText = $('#tv-resync-text');
        const tvLog = $('#tv-resync-log');
        
        if (st.progress) {
          const match = st.progress.message.match(/(\d+)\/(\d+)/);
          if (match) {
            const current = parseInt(match[1]);
            const total = parseInt(match[2]);
            const pct = (current / total) * 100;
            tvFill.style.width = pct + '%';
            tvText.textContent = `Searching for missing subtitles… ${current} / ${total} (${pct.toFixed(1)}%)`;
          } else {
            tvText.textContent = st.progress.message;
          }
        }
        
        if (tvLog && st.log && st.log.length > 0) {
          tvLog.innerHTML = st.log.map(line => `<div>${line}</div>`).join('');
          tvLog.scrollTop = tvLog.scrollHeight;
        }
      }
      
      // Update Movies resync status panel if visible
      const moviesPanel = $('#movies-resync-status');
      if (moviesPanel && moviesPanel.style.display !== 'none') {
        const moviesFill = $('#movies-resync-progress');
        const moviesText = $('#movies-resync-text');
        const moviesLog = $('#movies-resync-log');
        
        if (st.progress) {
          const match = st.progress.message.match(/(\d+)\/(\d+)/);
          if (match) {
            const current = parseInt(match[1]);
            const total = parseInt(match[2]);
            const pct = (current / total) * 100;
            moviesFill.style.width = pct + '%';
            moviesText.textContent = `Searching for missing subtitles… ${current} / ${total} (${pct.toFixed(1)}%)`;
          } else {
            moviesText.textContent = st.progress.message;
          }
        }
        
        if (moviesLog && st.log && st.log.length > 0) {
          moviesLog.innerHTML = st.log.map(line => `<div>${line}</div>`).join('');
          moviesLog.scrollTop = moviesLog.scrollHeight;
        }
      }
    } catch (err) {
      console.error('Progress poll error:', err);
    }
  }, 2000); // Poll every 2 seconds
}

/* ---------- *arr ---------- */
async function renderArrStatus() {
  const box = $('#arr-status');
  if (!box) return; // Element doesn't exist, skip
  try {
    const s = await api('/api/arr/status');
    if (!s.enabled) { box.textContent = '*arr integration is disabled in config.json'; return; }
    box.innerHTML = Object.entries(s.apps).map(([app, st]) =>
      `<span class="tag ${st.ok ? 'good' : 'bad'}">${esc(app)}</span> ${st.ok ? 'up' : esc(st.error || 'status ' + st.status)}`
    ).join(' · ');
  } catch (err) {
    box.textContent = `could not reach *arr apps: ${err.message}`;
  }
}

async function addToArr(itemId) {
  try {
    const res = await api('/api/arr/lookup-add', { method: 'POST', body: JSON.stringify({ id: itemId }) });
    if (res.enabled === false) return alert('*arr integration is disabled.');
    if (!res.matched) return alert(`No *arr match: ${res.reason}`);
    if (res.added) return alert(`Added "${res.record.title}" to ${res.app}.`);
    return alert(`${res.app} matched "${res.record.title}" but the add returned ${res.status}. ${res.detail || res.error || ''}`);
  } catch (err) {
    alert(`Add failed: ${err.message}`);
  }
}

/* ---------- rescan ---------- */
async function rescanMovies() {
  // Show the movies resync status panel
  const statusPanel = $('#movies-resync-status');
  const progressBar = $('#movies-resync-progress');
  const statusText = $('#movies-resync-text');
  const statusLog = $('#movies-resync-log');
  
  statusPanel.style.display = 'block';
  progressBar.style.width = '0%';
  statusText.textContent = 'Scanning Movies…';
  statusLog.textContent = '';
  
  $('#rescan-movies').disabled = true;
  $('#rescan-movies').textContent = 'Scanning Movies…';
  try {
    const res = await api('/api/scan', { method: 'POST', body: JSON.stringify({ libraryType: 'movie', fetchSubtitles: true }) });
    await loadState();
    loadList('movies');
    // Show Bazarr fetch result if any
    if (res.fetch && res.fetch.triggered > 0) {
      statusText.textContent = `Bazarr: triggered ${res.fetch.triggered} subtitle downloads`;
      let msg = `<div class="good">Triggered ${res.fetch.triggered} downloads for ${res.fetch.matched} matched movies.</div>`;
      if (res.fetch.notInBazarrTotal > 0) {
        msg += `<div class="bad">${res.fetch.notInBazarrTotal} movie(s) not in Bazarr: ${res.fetch.notInBazarr.slice(0, 5).map((i) => esc(i.title)).join(', ')}${res.fetch.notInBazarrTotal > 5 ? ' …' : ''}</div>`;
      }
      statusLog.innerHTML = msg;
      startBazarrPolling();
    } else if (res.fetch && res.fetch.errors.length > 0) {
      statusText.textContent = 'Scan complete';
      statusLog.innerHTML = `<div class="bad">Bazarr errors: ${esc(res.fetch.errors.slice(0, 3).join('; '))}</div>`;
    }
  } finally {
    $('#rescan-movies').disabled = false;
    $('#rescan-movies').textContent = 'Resync Movies';
    // Hide the status panel after completion
    setTimeout(() => {
      statusPanel.style.display = 'none';
    }, 5000);
  }
}

async function rescanTv() {
  // Show the TV resync status panel
  const statusPanel = $('#tv-resync-status');
  const progressBar = $('#tv-resync-progress');
  const statusText = $('#tv-resync-text');
  const statusLog = $('#tv-resync-log');
  
  statusPanel.style.display = 'block';
  progressBar.style.width = '0%';
  statusText.textContent = 'Scanning TV…';
  statusLog.textContent = '';
  
  $('#rescan-tv').disabled = true;
  $('#rescan-tv').textContent = 'Scanning TV…';
  try {
    const res = await api('/api/scan', { method: 'POST', body: JSON.stringify({ libraryType: 'show', fetchSubtitles: true }) });
    await loadState();
    loadList('tv');
    // Show Bazarr fetch result if any
    if (res.fetch && res.fetch.triggered > 0) {
      statusText.textContent = `Bazarr: triggered ${res.fetch.triggered} subtitle downloads`;
      let msg = `<div class="good">Triggered ${res.fetch.triggered} downloads for ${res.fetch.matched} matched episodes.</div>`;
      if (res.fetch.notInBazarrTotal > 0) {
        msg += `<div class="bad">${res.fetch.notInBazarrTotal} show(s) not in Bazarr: ${res.fetch.notInBazarr.slice(0, 5).map((i) => esc(i.title)).join(', ')}${res.fetch.notInBazarrTotal > 5 ? ' …' : ''}</div>`;
      }
      statusLog.innerHTML = msg;
      startBazarrPolling();
    } else if (res.fetch && res.fetch.errors.length > 0) {
      statusText.textContent = 'Scan complete';
      statusLog.innerHTML = `<div class="bad">Bazarr errors: ${esc(res.fetch.errors.slice(0, 3).join('; '))}</div>`;
    }
  } finally {
    $('#rescan-tv').disabled = false;
    $('#rescan-tv').textContent = 'Resync TV';
    // Hide the status panel after completion
    setTimeout(() => {
      statusPanel.style.display = 'none';
    }, 5000);
  }
}

/* ---------- wiring ---------- */
function wireList(tab) {
  const p = prefix(tab);
  const st = state.lists[tab];
  const filterSelectors = tab === 'tv' 
    ? [`#${p}-q`, `#${p}-lang`, `#${p}-sort`]
    : [`#${p}-q`, `#${p}-status`, `#${p}-lang`, `#${p}-sort`];
  
  filterSelectors.forEach((sel) => {
    const el = $(sel);
    if (!el) return;
    el.addEventListener('change', () => { st.offset = 0; loadList(tab); });
    if (el.type === 'search') el.addEventListener('input', () => { st.offset = 0; loadList(tab); });
  });
  const prevBtn = $(`#${p}-prev`);
  const nextBtn = $(`#${p}-next`);
  
  if (prevBtn) {
    prevBtn.addEventListener('click', () => {
      if (tab === 'tv') {
        st.offset = Math.max(0, st.offset - (st.showsPerPage || 500));
      } else {
        st.offset = Math.max(0, st.offset - st.limit);
      }
      loadList(tab);
    });
  }
  
  if (nextBtn) {
    nextBtn.addEventListener('click', () => {
      if (tab === 'tv') {
        const showsPerPage = st.showsPerPage || 500;
        const totalPages = st.totalShows ? Math.ceil(st.totalShows / showsPerPage) : 0;
        if (st.offset / showsPerPage + 1 < totalPages) {
          st.offset += showsPerPage;
          loadList(tab);
        }
      } else {
        if (st.offset + st.limit < st.total) { st.offset += st.limit; loadList(tab); }
      }
    });
  }
}

function wire() {
  /* Untagged tab events */
  $('#untagged-q')?.addEventListener('input', () => { untaggedState.page = 0; loadUntagged(); });
  $('#untagged-refresh')?.addEventListener('click', () => loadUntagged());
  $('#untagged-prev')?.addEventListener('click', () => { if (untaggedState.page > 0) { untaggedState.page--; loadUntagged(); } });
  $('#untagged-next')?.addEventListener('click', () => { if ((untaggedState.page + 1) * 500 < untaggedState.total) { untaggedState.page++; loadUntagged(); } });
  $('#untagged-fetch')?.addEventListener('click', fixUntagged);

  /* Database maintenance events */
  $('#db-prune')?.addEventListener('click', pruneDb);
  $('#db-vacuum')?.addEventListener('click', vacuumDb);

  /* Find Shows: root folders + quality profiles + add button */
  loadSonarrRootFolders();
  loadSonarrQualityProfiles();
  wireFindShowsAdd();

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => showTab(btn.dataset.tab));
  });

  /* Show status (Find Shows tab) */
  $('#shows-refresh')?.addEventListener('click', loadShowStatus);
  $('#shows-q')?.addEventListener('input', () => { showsState.q = $('#shows-q').value; renderShowStatus(); });
  $('#shows-filter')?.addEventListener('change', () => { showsState.filter = $('#shows-filter').value; renderShowStatus(); });
  $('#shows-season')?.addEventListener('change', () => { showsState.season = $('#shows-season').value; renderShowStatus(); });

  // Sub-tabs
  document.querySelectorAll('.sub-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const parentPanel = btn.closest('.tab-panel');
      parentPanel.querySelectorAll('.sub-tab-btn').forEach((b) => b.classList.remove('active'));
      parentPanel.querySelectorAll('.sub-tab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      parentPanel.querySelector(`#${btn.dataset.subtab}`).classList.add('active');
    });
  });

  wireList('movies');
  wireList('tv');

  $('#rescan-movies').addEventListener('click', rescanMovies);
  $('#rescan-tv').addEventListener('click', rescanTv);
  const schedSave = $('#sched-save');
  if (schedSave) schedSave.addEventListener('click', saveSchedule);
  const schedRun = $('#sched-run-now');
  if (schedRun) schedRun.addEventListener('click', runSyncNow);
  $('#add-lib').addEventListener('click', addLibrary);
  $('#dash-queue-refresh')?.addEventListener('click', loadDashQueues);
  $('#queue-clear-sonarr')?.addEventListener('click', () => clearQueuesFor('sonarr'));
  $('#queue-clear-radarr')?.addEventListener('click', () => clearQueuesFor('radarr'));
  $('#queue-clear-sabnzbd')?.addEventListener('click', () => clearQueuesFor('sabnzbd'));
  $('#dash-block-bad')?.addEventListener('click', blockBadGrabs);
  $('#queue-clear-lidarr')?.addEventListener('click', () => clearQueuesFor('lidarr'));
  $('#lidarr-refresh')?.addEventListener('click', loadLidarrArtists);
  $('#lidarr-q')?.addEventListener('input', () => { lidarrState.q = $('#lidarr-q').value; renderLidarrArtists(); });
  $('#lidarr-filter')?.addEventListener('change', () => { lidarrState.filter = $('#lidarr-filter').value; renderLidarrArtists(); });
  $('#lidarr-artist-pick')?.addEventListener('change', () => { lidarrAlbumsState.artistId = $('#lidarr-artist-pick').value; loadLidarrAlbums(); });
  $('#lidarr-sync')?.addEventListener('click', lidarrSync);
  $('#music-arr-search-btn')?.addEventListener('click', lidarrSearchArtists);
  $('#music-arr-search')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') lidarrSearchArtists(); });
}

/* ---------- init ---------- */
(async function init() {
  wire();
  try {
    const cfg = await api('/api/config');
    const configInfo = $('#config-info');
    if (configInfo) {
      configInfo.textContent = `config: ${cfg.configPath}`;
    }
  } catch (err) {
    const configInfo = $('#config-info');
    if (configInfo) {
      configInfo.textContent = `config: unavailable (${err.message})`;
    }
  }
  await loadState();
  renderArrStatus();

  let saved = 'dashboard';
  try { saved = localStorage.getItem('mlc-tab') || 'dashboard'; } catch (e) { /* ignore */ }
  showTab(['dashboard', 'movies', 'tv', 'music'].includes(saved) ? saved : 'dashboard');
  if (state.tab === 'dashboard') {
    loadList('movies');
    loadList('tv');
  }
})();
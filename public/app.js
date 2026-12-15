'use strict';

/* ---------- state ---------- */
const state = {
  summary: null,
  warnings: [],
  scanning: false,
  languages: {},
  tab: 'dashboard',
  lists: {
    movies: { type: 'movie', items: [], total: 0, offset: 0, limit: 100, selected: new Set() },
    tv: { type: 'episode', items: [], total: 0, offset: 0, limit: 500, selected: new Set(), groupedByShow: {}, showsPerPage: 500 },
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
}

/* ---------- summary ---------- */
function renderSummary() {
  const s = state.summary;
  const box = $('#summary');
  if (!box) return; // Element doesn't exist, skip
  if (!s) { box.innerHTML = '<p class="muted">No scan yet.</p>'; return; }
  const cards = [];
  cards.push(`
    <div class="card big">
      <div class="k">Overall coverage</div>
      <div class="v">${s.coveragePct}%</div>
      <div class="meter"><span style="width:${s.coveragePct}%"></span></div>
      <div class="sub">${s.ok} covered · ${s.partial} partial · ${s.missing} none · ${s.total} items</div>
    </div>`);
  for (const lib of s.libraries) {
    const langs = Object.entries(lib.byLanguage)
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
    container.innerHTML = st.items.map((item) => `
      <tr class="row ${item.status}">
        <td><input type="checkbox" data-id="${item.id}" ${st.selected.has(item.id) ? 'checked' : ''}></td>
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

  // Wire checkboxes
  container.querySelectorAll('input[type=checkbox]').forEach((cb) => {
    cb.addEventListener('change', () => {
      if (cb.checked) st.selected.add(cb.dataset.id); else st.selected.delete(cb.dataset.id);
    });
  });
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
  
  // For TV, we fetch all episodes in batches and paginate by show client-side
  let limit = st.limit;
  let offset = 0;
  let allItems = [];
  
  if (tab === 'tv') {
    // API caps at 2000 per request, so fetch in batches
    const batchSize = 2000;
    const totalToFetch = st.total || 30000; // Assume ~30k if not known yet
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
        
        // If we got fewer than batchSize, we're done
        if (data.items.length < batchSize) break;
        
        // Update total if we got it
        if (data.total) st.total = data.total;
      } catch (err) {
        console.error('Failed to fetch batch:', err);
        break;
      }
    }
    
    st.items = allItems;
  } else {
    const params = new URLSearchParams({
      q: $(`#${p}-q`).value,
      status: $(`#${p}-status`).value,
      lang: $(`#${p}-lang`).value,
      sort: $(`#${p}-sort`).value,
      libraryType: 'movie',
      offset: String(st.offset),
      limit: String(limit),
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

async function handoff(tab) {
  const p = prefix(tab);
  const st = state.lists[tab];
  const ids = [...st.selected];
  const box = $(`#${p}-handoff-out`);
  box.classList.remove('hidden');
  box.innerHTML = '<p class="muted">Running…</p>';
  try {
    const out = await api('/api/download', { method: 'POST', body: JSON.stringify({ ids: ids.length ? ids : undefined }) });
    renderHandoff(out, box);
  } catch (err) {
    box.innerHTML = `<p class="bad">Downloader failed: ${esc(err.message)}</p>`;
  }
}

function renderHandoff(out, box) {
  box.classList.remove('hidden');
  const rows = (out.results || []).slice(0, 30).map((r) => `
    <li class="${r.ran ? (r.ok ? 'good' : 'bad') : ''}">
      <b>${esc(r.title)}</b> → ${esc(r.planned || r.message || '')}
      ${r.ran ? (r.ok ? '<span class="tag good">ran</span>' : `<span class="tag bad">exit ${esc(r.exitCode)}</span>`) : '<span class="tag">planned</span>'}
    </li>`).join('');
  box.innerHTML = `<h3>Downloader handoff</h3>
    <p class="muted">${out.configured ? (out.dryRun ? 'Dry run — nothing was executed.' : 'Commands were executed.') : 'No downloader command configured. Use missing.json with your subtitle tool.'}</p>
    <ul>${rows}</ul>`;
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
  state.summary = data.summary;
  state.warnings = data.warnings || [];
  state.scanning = data.scanning;
  fillLanguageSelects(data.summary);
  renderLibraries(data.libraries);
  renderSummary();
  renderWarnings();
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

async function arrLookup() {
  const app = $('#arr-lookup-app').value;
  const term = $('#arr-lookup-term').value.trim();
  const out = $('#arr-lookup-out');
  out.classList.remove('hidden');
  if (!term) { out.innerHTML = '<p class="bad">Type a title to search.</p>'; return; }
  out.innerHTML = '<p class="muted">Searching…</p>';
  try {
    const data = await api(`/api/arr/lookup?app=${encodeURIComponent(app)}&term=${encodeURIComponent(term)}`);
    if (data.enabled === false) { out.innerHTML = '<p class="bad">*arr integration is disabled.</p>'; return; }
    if (!data.results.length) { out.innerHTML = `<p class="muted">No ${esc(app)} results for "${esc(term)}".</p>`; return; }
    out.innerHTML = `<h3>${esc(app)} results</h3><ul>` + data.results.map((r) => `
      <li>
        <b>${esc(r.title)}</b> ${r.year ? `<span class="muted">(${r.year})</span>` : ''}
        <button class="mini primary" data-app="${esc(app)}" data-title="${esc(r.title)}" data-year="${r.year || ''}" data-tmdb="${r.tmdbId || ''}" data-tvdb="${r.tvdbId || ''}">Add</button>
      </li>`).join('') + '</ul>';
    out.querySelectorAll('button.mini').forEach((btn) => {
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
              tvdbId: btn.dataset.tvdb ? Number(btn.dataset.tvdb) : null,
            }),
          });
          if (res.error) { out.insertAdjacentHTML('beforeend', `<p class="bad">Add failed: ${esc(res.error)} ${res.detail ? esc(res.detail) : ''}</p>`); btn.disabled = false; btn.textContent = 'Add'; return; }
          btn.textContent = 'Added ✓';
          out.insertAdjacentHTML('beforeend', `<p class="good">Added "<b>${esc(btn.dataset.title)}</b>" to ${esc(btn.dataset.app)}.</p>`);
        } catch (err) {
          out.insertAdjacentHTML('beforeend', `<p class="bad">Add failed: ${esc(err.message)}</p>`);
          btn.disabled = false; btn.textContent = 'Add';
        }
      });
    });
  } catch (err) {
    out.innerHTML = `<p class="bad">Lookup failed: ${esc(err.message)}</p>`;
  }
}

async function arrQueue() {
  const app = $('#arr-queue-app').value;
  const out = $('#arr-queue-out');
  out.classList.remove('hidden');
  out.innerHTML = '<p class="muted">Loading queue…</p>';
  try {
    const data = await api(`/api/arr/queue?app=${encodeURIComponent(app)}`);
    if (data.enabled === false) { out.innerHTML = '<p class="bad">*arr integration is disabled.</p>'; return; }
    if (data.error) { out.innerHTML = `<p class="bad">${esc(data.error)}</p>`; return; }
    let rows = [];
    if (app === 'sabnzbd') {
      const q = data.queue || {};
      const slots = q.slots || [];
      rows = slots.map((s) => `<tr><td>${esc(s.filename || s.name)}</td><td>${esc(s.status)}</td><td>${s.percentage}%</td><td>${esc(s.size || '')}</td></tr>`).join('');
      out.innerHTML = `<h3>SABnzbd queue — ${esc(q.status || '')}</h3><p class="muted">Speed ${esc(q.speed || '')} · ${esc(q.noofslots || 0)} item(s) · ${esc(q.sizeleft || '')} left</p>
        <table><thead><tr><th>Name</th><th>Status</th><th>%</th><th>Size</th></tr></thead><tbody>${rows || '<tr><td colspan="4" class="muted">empty</td></tr>'}</tbody></table>`;
    } else {
      const recs = data.records || [];
      rows = recs.map((r) => `<tr><td>${esc(r.title)}</td><td>${esc(r.status || '')}</td><td>${r.sizeleft ? esc(r.sizeleft) : ''}</td><td>${Math.round((r.size || 0) > 0 ? (100 - (r.sizeleft || 0) / r.size * 100) : 0)}%</td></tr>`).join('');
      out.innerHTML = `<h3>${esc(app)} queue — ${data.totalRecords || 0} item(s)</h3>
        <table><thead><tr><th>Title</th><th>Status</th><th>Left</th><th>%</th></tr></thead><tbody>${rows || '<tr><td colspan="4" class="muted">empty</td></tr>'}</tbody></table>`;
    }
  } catch (err) {
    out.innerHTML = `<p class="bad">Queue failed: ${esc(err.message)}</p>`;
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
  $('#rescan-movies').disabled = true;
  $('#rescan-movies').textContent = 'Scanning Movies…';
  try {
    await api('/api/scan', { method: 'POST', body: JSON.stringify({ libraryType: 'movie' }) });
    await loadState();
    loadList('movies');
  } finally {
    $('#rescan-movies').disabled = false;
    $('#rescan-movies').textContent = 'Resync Movies';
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
    await api('/api/scan', { method: 'POST', body: JSON.stringify({ libraryType: 'show' }) });
    await loadState();
    loadList('tv');
  } finally {
    $('#rescan-tv').disabled = false;
    $('#rescan-tv').textContent = 'Resync TV';
    // Hide the status panel after completion
    setTimeout(() => {
      statusPanel.style.display = 'none';
    }, 3000);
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
  const selectAll = $(`#${p}-selectAll`);
  if (selectAll) {
    selectAll.addEventListener('change', (e) => {
      if (e.target.checked) st.items.forEach((i) => st.selected.add(i.id));
      else st.items.forEach((i) => st.selected.delete(i.id));
      renderList(tab);
    });
  }
  // Handoff buttons removed - downloader functionality removed
  // $(`#${p}-handoff`).addEventListener('click', () => handoff(tab));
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
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => showTab(btn.dataset.tab));
  });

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
  $('#add-lib').addEventListener('click', addLibrary);
  $('#arr-lookup').addEventListener('click', arrLookup);
  $('#arr-lookup-term').addEventListener('keydown', (e) => { if (e.key === 'Enter') arrLookup(); });
  $('#arr-queue-refresh').addEventListener('click', arrQueue);
  $('#arr-queue-app').addEventListener('change', arrQueue);
}

/* ---------- init ---------- */
(async function init() {
  wire();
  try {
    const cfg = await api('/api/config');
    const configInfo = $('#config-info');
    if (configInfo) {
      configInfo.textContent = `config: ${cfg.configPath} · downloader: ${cfg.downloader && cfg.downloader.command ? cfg.downloader.command + (cfg.downloader.dryRun ? ' (dry run)' : '') : 'not configured'}`;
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
  showTab(['dashboard', 'movies', 'tv'].includes(saved) ? saved : 'dashboard');
  if (state.tab === 'dashboard') {
    loadList('movies');
    loadList('tv');
  }
})();
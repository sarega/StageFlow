import {
  ConcertStore,
  PALETTE,
  parseDurationToSec,
  formatSecToMMSS,
  formatSecToHuman,
  addSecondsToClock,
} from './store.js';
import { createTranslator } from './i18n.js';
import {
  exportProjectJSON,
  exportProjectCSV,
  generateLineSummary,
  generateBackingTrackList,
} from './export.js';
import {
  LiveAudioPlayer,
  isFolderPickerSupported,
  formatPlayerTime,
} from './player.js';

const store = new ConcertStore();
const player = new LiveAudioPlayer(store);

// Track which song is being attached via the hidden single-audio file input
let pendingSingleAudioSongId = null;

// Drag state (in-memory for reliable cross-event dragover checks)
let currentDrag = null; // { kind: 'pool-song'|'pool-tag'|'canvas-item', ... }

// DOM refs
const elAppShell = document.getElementById('app');
const elTopbar = document.getElementById('topbar');
const elSidebar = document.getElementById('sidebar');
const elCanvas = document.getElementById('canvas-pane');
const elMultiBar = document.getElementById('multiselect-bar');
const elPlayerDock = document.getElementById('player-dock');
const elModalRoot = document.getElementById('modal-root');
const elToastRoot = document.getElementById('toast-root');
const elImportInput = document.getElementById('json-import-input');
const elSingleAudioInput = document.getElementById('single-audio-input');

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function showToast(message) {
  const div = document.createElement('div');
  div.className = 'toast';
  div.textContent = message;
  elToastRoot.appendChild(div);
  setTimeout(() => {
    div.style.opacity = '0';
    div.style.transition = 'opacity 0.2s';
    setTimeout(() => div.remove(), 220);
  }, 2400);
}

function getLinkMeta(url, label) {
  const lower = (url || '').toLowerCase();
  let icon = '🔗';
  let kindClass = 'link-chip-default';
  let defaultLabel = 'Audio Link';

  if (lower.includes('youtube.com') || lower.includes('youtu.be')) {
    icon = '▶';
    kindClass = 'link-chip-youtube';
    defaultLabel = 'YouTube';
  } else if (lower.includes('drive.google.com') || lower.includes('docs.google.com')) {
    icon = '☁️';
    kindClass = 'link-chip-cloud';
    defaultLabel = 'Google Drive';
  } else if (lower.includes('dropbox.com')) {
    icon = '☁️';
    kindClass = 'link-chip-cloud';
    defaultLabel = 'Dropbox';
  } else if (lower.includes('onedrive.live.com') || lower.includes('1drv.ms') || lower.includes('sharepoint.com')) {
    icon = '☁️';
    kindClass = 'link-chip-cloud';
    defaultLabel = 'OneDrive';
  } else if (lower.includes('icloud.com')) {
    icon = '☁️';
    kindClass = 'link-chip-cloud';
    defaultLabel = 'iCloud';
  } else if (lower.includes('soundcloud.com')) {
    icon = '🔊';
    kindClass = 'link-chip-cloud';
    defaultLabel = 'SoundCloud';
  }

  return {
    icon,
    kindClass,
    displayLabel: (label || '').trim() || defaultLabel,
  };
}

// ============================================================
// RENDERING
// ============================================================

function renderAll() {
  const t = createTranslator(store.ui.lang);
  document.documentElement.lang = store.ui.lang;
  document.documentElement.dataset.theme = store.ui.theme;

  player.ensureStandby();
  renderTopbar(t);
  renderSidebar(t);
  renderCanvas(t);
  renderMultiSelectBar(t);
  renderPlayerDock(t);
}

function getItemSummary(itemId) {
  if (!itemId) return null;
  const flat = store.getFlatItems();
  const entry = flat.find((x) => x.item.id === itemId);
  if (!entry) return null;
  const { item, songNumber } = entry;
  const artistMap = new Map(store.project.assets.artists.map((a) => [a.id, a.name]));
  const specMap = new Map(store.project.assets.specs.map((s) => [s.id, s.name]));

  if (item.type === 'song') {
    const song = store.getSongById(item.songId);
    if (!song) return null;
    const artists = (song.artistIds || []).map((id) => artistMap.get(id)).filter(Boolean);
    const specs = (song.specIds || []).map((id) => specMap.get(id)).filter(Boolean);
    const audioStatus = player.getSongAudioStatus(song);
    return {
      item,
      song,
      badge: `#${songNumber}`,
      title: song.title,
      meta: [
        artists.length ? `🎤 ${artists.join(' + ')}` : '',
        specs.length ? `⚙️ ${specs.slice(0, 3).join(', ')}` : '',
        audioStatus.playable ? `🎵 ${audioStatus.fileName}` : '',
      ]
        .filter(Boolean)
        .join('  •  '),
      audioStatus,
    };
  }
  return {
    item,
    song: null,
    badge: item.type === 'mc' ? 'MC' : 'BRK',
    title: item.title || (item.type === 'mc' ? 'MC Segment' : 'Break / Changeover'),
    meta: (item.notes || '').split('\n')[0] || '',
    audioStatus: { playable: false, source: 'none', fileName: '' },
  };
}

function renderTopbar(t) {
  const { project, ui } = store;
  const stats = store.getStats();
  const targetSec = (project.meta.targetMinutes || 180) * 60;
  const overTarget = stats.totalSec > targetSec;
  const isShowMode = ui.mode === 'show';

  const folderDotClass =
    player.folderPermission === 'granted'
      ? 'connected'
      : player.folderHandle
      ? 'prompt'
      : '';
  const folderBtnTitle =
    player.folderPermission === 'granted'
      ? t('audioFolderConnected', { name: player.folderName, n: player.folderFiles.size })
      : player.folderHandle
      ? t('audioFolderReconnect', { name: player.folderName })
      : t('audioFolderBtn');

  elTopbar.innerHTML = `
    <div class="topbar-left">
      ${
        !isShowMode
          ? `<button class="btn btn-icon" data-action="toggle-sidebar" title="${esc(ui.sidebarCollapsed ? t('toggleSidebarShow') : t('toggleSidebarHide'))}">
              ${ui.sidebarCollapsed ? '☰' : '◧'}
            </button>`
          : ''
      }
      <div class="brand-badge" title="${esc(t('appName'))}">SF</div>
      <div class="project-heading" data-action="open-settings" title="${esc(project.meta.title)}${project.meta.subtitle ? ' — ' + esc(project.meta.subtitle) : ''} (${esc(t('projectSettings'))})">
        <div class="project-title">${esc(project.meta.title)}</div>
        <div class="project-subtitle">${esc(project.meta.subtitle || t('appSubtitle'))}</div>
      </div>

      <div class="mode-switcher">
        <button class="mode-btn ${!isShowMode ? 'active' : ''}" data-action="set-mode" data-mode="edit">📝 ${esc(t('modeEdit'))}</button>
        <button class="mode-btn show-btn ${isShowMode ? 'active' : ''}" data-action="set-mode" data-mode="show">🎛 ${esc(t('modeShow'))}</button>
      </div>
    </div>

    <div class="topbar-stats">
      <div class="stat-pill" title="${esc(t('totalSongs'))}: ${stats.queuedSongs}${stats.unplacedSongs > 0 ? ' • ' + stats.unplacedSongs + ' ' + esc(t('unplacedSongs')) : ''}">
        <span>🎵</span>
        <strong>${stats.queuedSongs}</strong>
        ${!isShowMode && stats.unplacedSongs > 0 ? `<span class="stat-muted">(+${stats.unplacedSongs})</span>` : ''}
      </div>
      <div class="stat-pill ${overTarget ? 'warn' : ''}" title="${esc(t('totalDuration'))}: ${esc(formatSecToHuman(stats.totalSec, ui.lang))} / ${esc(formatSecToHuman(targetSec, ui.lang))}">
        <span>⏱</span>
        <strong>${esc(formatSecToHuman(stats.totalSec, ui.lang))}</strong>
        <span class="stat-muted">/ ${esc(formatSecToHuman(targetSec, ui.lang))}</span>
        ${stats.estimatedEnd ? `<span class="stat-end">→ ${esc(stats.estimatedEnd)}</span>` : ''}
      </div>
    </div>

    <div class="topbar-actions">
      ${
        !isShowMode
          ? `<div class="btn-group-tight">
               <button class="btn btn-icon" data-action="undo" ${store.history.length === 0 ? 'disabled' : ''} title="${esc(t('undo'))} (Ctrl/Cmd+Z)">↶</button>
               <button class="btn btn-icon" data-action="redo" ${store.future.length === 0 ? 'disabled' : ''} title="${esc(t('redo'))} (Ctrl/Cmd+Shift+Z)">↷</button>
             </div>`
          : ''
      }
      <button class="btn btn-compact" data-action="open-audio-manager" title="${esc(folderBtnTitle)}">
        <span class="folder-status-dot ${folderDotClass}"></span>
        <span>🎧</span>
        <span class="btn-label-md">${esc(t('audioFolderBtn'))}</span>
      </button>
      <button class="btn btn-compact" data-action="open-projects" title="${esc(t('projectsBtn'))}">
        <span>📁</span>
        <span class="btn-label-md">${esc(t('projectsBtn'))}</span>
      </button>
      <button class="btn btn-primary btn-compact" data-action="open-export" title="${esc(t('exportBtn'))}">
        <span>⬇</span>
        <span>${esc(t('exportBtn'))}</span>
      </button>
      <button class="btn btn-icon lang-toggle" data-action="toggle-lang" title="Switch Thai / English">${ui.lang.toUpperCase()}</button>
      <button class="btn btn-icon" data-action="toggle-theme" title="${esc(ui.theme === 'light' ? t('themeDark') : t('themeLight'))}">${ui.theme === 'light' ? '🌙' : '☀️'}</button>
    </div>
  `;
}

function renderSidebar(t) {
  const { project, ui } = store;
  const shouldHide = Boolean(ui.sidebarCollapsed) || ui.mode === 'show';
  elSidebar.classList.toggle('collapsed', shouldHide);
  if (shouldHide) {
    elSidebar.innerHTML = '';
    return;
  }
  const placedIds = store.getPlacedSongIds();
  const q = ui.assetSearch.trim().toLowerCase();

  const tabs = [
    { id: 'songs', label: t('tabSongs'), count: project.assets.songs.length },
    { id: 'artists', label: t('tabArtists'), count: project.assets.artists.length },
    { id: 'musicians', label: t('tabMusicians'), count: project.assets.musicians.length },
    { id: 'specs', label: t('tabSpecs'), count: project.assets.specs.length },
  ];

  const placeholderMap = {
    songs: t('addSongPlaceholder'),
    artists: t('addArtistPlaceholder'),
    musicians: t('addMusicianPlaceholder'),
    specs: t('addSpecPlaceholder'),
  };

  let listHtml = '';

  if (ui.activeTab === 'songs') {
    const songs = project.assets.songs.filter((s) => {
      if (!ui.showPlacedSongs && placedIds.has(s.id)) return false;
      if (q && !s.title.toLowerCase().includes(q)) return false;
      return true;
    });

    if (songs.length === 0) {
      listHtml = `<div class="empty-state">${esc(t('emptySongsPool'))}</div>`;
    } else {
      const artistMap = new Map(project.assets.artists.map((a) => [a.id, a]));
      listHtml = songs
        .map((song) => {
          const isPlaced = placedIds.has(song.id);
          const artistNames = (song.artistIds || [])
            .map((id) => artistMap.get(id)?.name)
            .filter(Boolean);
          return `
            <div class="pool-song-card ${isPlaced ? 'placed' : ''}" draggable="true" data-drag-kind="pool-song" data-song-id="${esc(song.id)}">
              <span class="drag-grip">⋮⋮</span>
              <div class="pool-song-info">
                <div class="pool-song-title" title="${esc(song.title)}">${esc(song.title)}</div>
                <div class="pool-song-meta">
                  ${isPlaced ? `<span class="mini-badge">${esc(t('placedBadge'))}</span>` : ''}
                  ${song.durationSec ? `<span>${esc(formatSecToMMSS(song.durationSec))}</span>` : ''}
                  ${artistNames.length ? `<span>🎤 ${esc(artistNames.join(', '))}</span>` : ''}
                </div>
              </div>
              ${
                !isPlaced
                  ? `<button class="btn btn-sm btn-ghost" data-action="quick-place-song" data-song-id="${esc(song.id)}" title="Add to last section">＋</button>`
                  : ''
              }
              <button class="icon-delete" data-action="delete-pool-song" data-song-id="${esc(song.id)}" title="${esc(t('deleteItem'))}">×</button>
            </div>
          `;
        })
        .join('');
    }
  } else {
    const items = project.assets[ui.activeTab] || [];
    const filtered = items.filter((item) => !q || item.name.toLowerCase().includes(q));
    listHtml = filtered
      .map(
        (asset) => `
          <div class="pool-tag-chip" style="--chip-color:${esc(asset.color)}" draggable="true" data-drag-kind="pool-tag" data-category="${esc(ui.activeTab)}" data-asset-id="${esc(asset.id)}">
            <div class="pool-tag-left">
              <span class="drag-grip">⋮⋮</span>
              <span class="color-dot" style="background:${esc(asset.color)}"></span>
              <span class="pool-tag-name" title="${esc(asset.name)}">${esc(asset.name)}</span>
            </div>
            <button class="icon-delete" data-action="delete-tag-asset" data-category="${esc(ui.activeTab)}" data-asset-id="${esc(asset.id)}" title="${esc(t('deleteItem'))}">×</button>
          </div>
        `
      )
      .join('');
  }

  // Preserve search focus AND scroll position of the asset list
  const prevList = elSidebar.querySelector('.asset-list');
  const savedListScroll = prevList ? prevList.scrollTop : 0;
  const activeEl = document.activeElement;
  const wasSearchFocused = activeEl && activeEl.id === 'asset-search-input';
  const searchCursor = wasSearchFocused ? activeEl.selectionStart : null;

  elSidebar.innerHTML = `
    <div class="sidebar-header">
      <div class="sidebar-title-row">
        <div class="sidebar-title">${esc(t('assetPoolTitle'))}</div>
        <button class="btn btn-sm btn-ghost" data-action="toggle-sidebar" title="${esc(t('toggleSidebarHide'))}">«</button>
      </div>
      <div class="asset-tabs">
        ${tabs
          .map(
            (tab) => `
            <button class="asset-tab ${ui.activeTab === tab.id ? 'active' : ''}" data-action="switch-tab" data-tab="${tab.id}">
              <span>${esc(tab.label)}</span>
              <span class="asset-tab-count">${tab.count}</span>
            </button>
          `
          )
          .join('')}
      </div>
    </div>

    <div class="sidebar-controls">
      ${
        ui.activeTab === 'songs'
          ? `<button class="btn btn-primary" data-action="open-bulk-paste">📋 ${esc(t('bulkPasteBtn'))}</button>`
          : ''
      }
      <form class="inline-add-form" id="quick-add-asset-form">
        <input class="input" id="quick-add-asset-input" type="text" placeholder="${esc(placeholderMap[ui.activeTab])}" autocomplete="off" />
        <button class="btn" type="submit">${esc(t('addBtn'))}</button>
      </form>
      <input class="input" id="asset-search-input" type="search" value="${esc(ui.assetSearch)}" placeholder="${esc(t('searchAssets'))}" />
      ${
        ui.activeTab === 'songs'
          ? `<label class="checkbox-row">
              <input type="checkbox" id="toggle-show-placed" ${ui.showPlacedSongs ? 'checked' : ''} />
              <span>${esc(t('showPlacedSongs'))} (${placedIds.size})</span>
            </label>`
          : ''
      }
      <div class="sidebar-tip">
        💡 ${esc(ui.activeTab === 'songs' ? t('dragSongTip') : t('dragTagTip'))}
      </div>
    </div>

    <div class="asset-list">${listHtml}</div>
  `;

  const newList = elSidebar.querySelector('.asset-list');
  if (newList) {
    newList.scrollTop = savedListScroll;
  }

  if (wasSearchFocused) {
    const newInput = document.getElementById('asset-search-input');
    if (newInput) {
      newInput.focus();
      if (searchCursor !== null) newInput.setSelectionRange(searchCursor, searchCursor);
    }
  }
}

function itemMatchesRoleView(item, song, ui) {
  if (ui.roleView === 'all') return true;
  if (ui.roleView === 'mc') return item.type === 'mc' || item.type === 'break';
  if (ui.roleView === 'tech') return true;
  if (ui.roleView === 'artist') {
    if (ui.artistFilterId === 'all') return item.type === 'song';
    return item.type === 'song' && song && (song.artistIds || []).includes(ui.artistFilterId);
  }
  return true;
}

function renderCanvas(t) {
  const { project, ui } = store;
  const stats = store.getStats();
  const artistMap = new Map(project.assets.artists.map((a) => [a.id, a]));
  const musicianMap = new Map(project.assets.musicians.map((m) => [m.id, m]));
  const specMap = new Map(project.assets.specs.map((s) => [s.id, s]));

  // Precompute global song numbers & running clock offsets
  const flatMeta = new Map();
  let songNo = 0;
  let runningSec = 0;
  for (const sec of project.sections) {
    for (const item of sec.items) {
      const startOffsetSec = runningSec;
      let dur = null;
      let num = null;
      if (item.type === 'song') {
        songNo += 1;
        num = songNo;
        const song = store.getSongById(item.songId);
        dur = song?.durationSec ?? null;
      } else {
        dur = item.durationSec ?? null;
      }
      if (dur) runningSec += dur;
      flatMeta.set(item.id, { songNo: num, startOffsetSec, durationSec: dur });
    }
  }

  const roleTabs = [
    { id: 'all', label: t('viewAll') },
    { id: 'mc', label: t('viewMC') },
    { id: 'tech', label: t('viewTech') },
    { id: 'artist', label: t('viewArtist') },
  ];

  const isShowMode = ui.mode === 'show';
  const showArtistsCol = ui.roleView !== 'mc';
  const showBandCol = ui.roleView !== 'mc';
  const showTechCol = ui.roleView !== 'mc';
  const showBktCol = ui.roleView !== 'mc';
  const totalCols = 4 + (showArtistsCol ? 1 : 0) + (showBandCol ? 1 : 0) + (showTechCol ? 1 : 0) + (showBktCol ? 1 : 0) + 1;
  // Columns: No | Song/Cue | [Artists] | [Band] | [Tech] | [BKT] | Time | Notes | Actions(no-print)

  const activeSummary = getItemSummary(player.state.activeItemId);
  const standbySummary = getItemSummary(player.state.standbyItemId);
  const nowClockStr = new Date().toLocaleTimeString('en-GB', { hour12: false });

  const showBannerHtml = isShowMode
    ? `
      <div class="show-console-banner no-print" id="show-console-banner">
        <div class="show-clock-box">
          <div class="show-clock-time" id="live-wall-clock">${esc(nowClockStr)}</div>
          <div class="show-clock-sub">${esc(t('showBannerLocked').split('(')[0].trim())}</div>
        </div>

        <div class="show-cue-box on-air">
          <div class="show-cue-label">🟢 ${esc(t('onAirLabel'))}</div>
          <div class="show-cue-title">${activeSummary ? `${esc(activeSummary.badge)} ${esc(activeSummary.title)}` : esc(t('noActiveCue'))}</div>
          <div class="show-cue-meta">${activeSummary ? esc(activeSummary.meta || t('liveCueBadge')) : ''}</div>
        </div>

        <div class="show-cue-box standby">
          <div class="show-cue-label">🟡 ${esc(t('standbyLabel'))}</div>
          <div class="show-cue-title">${standbySummary ? `${esc(standbySummary.badge)} ${esc(standbySummary.title)}` : '—'}</div>
          <div class="show-cue-meta">${standbySummary ? esc(standbySummary.meta) : ''}</div>
        </div>

        <button class="btn-go-live" data-action="player-go" ${!standbySummary ? 'disabled' : ''}>
          <span>▶ ${esc(t('goBtn'))}</span>
          <span style="font-size:11px;font-weight:500;opacity:.9;">${standbySummary ? esc(standbySummary.badge) : ''}</span>
        </button>
      </div>
    `
    : '';

  const tableBodiesHtml = project.sections
    .map((sec, secIdx) => {
      let secSongs = 0;
      let secSec = 0;
      for (const it of sec.items) {
        const meta = flatMeta.get(it.id);
        if (it.type === 'song') secSongs += 1;
        if (meta?.durationSec) secSec += meta.durationSec;
      }

      const visibleItems = sec.items.filter((it) => {
        const song = it.type === 'song' ? store.getSongById(it.songId) : null;
        return itemMatchesRoleView(it, song, ui);
      });

      const sectionHeaderRow = `
        <tr class="section-row" style="--sec-color:${esc(sec.color)}" data-section-id="${esc(sec.id)}">
          <td colspan="${totalCols}">
            <div class="section-row-inner">
              <div class="section-header-left">
                <button class="collapse-btn no-print" data-action="toggle-section-collapse" data-section-id="${esc(sec.id)}">
                  ${sec.collapsed ? '▸' : '▾'}
                </button>
                ${
                  !isShowMode
                    ? `<span class="color-dot no-print" style="background:${esc(sec.color)};cursor:pointer;width:11px;height:11px" data-action="cycle-section-color" data-section-id="${esc(sec.id)}" title="${esc(t('sectionColor'))}"></span>`
                    : `<span class="color-dot" style="background:${esc(sec.color)};width:11px;height:11px"></span>`
                }
                <input class="section-title-input" type="text" value="${esc(sec.title)}" ${isShowMode ? 'readonly' : ''} data-edit-section-title="${esc(sec.id)}" />
              </div>

              <div class="section-meta">
                <span>${secSongs} ${esc(t('sectionSongsCount'))}</span>
                ${secSec > 0 ? `<span>• ⏱ ${esc(formatSecToHuman(secSec, ui.lang))}</span>` : ''}
                ${
                  !isShowMode
                    ? `<div class="no-print" style="display:flex;gap:3px;margin-left:4px;">
                        <button class="btn btn-sm btn-ghost" data-action="add-mc-in-section" data-section-id="${esc(sec.id)}" title="${esc(t('addMCBtn'))}">🎤</button>
                        <button class="btn btn-sm btn-ghost" data-action="add-break-in-section" data-section-id="${esc(sec.id)}" title="${esc(t('addBreakBtn'))}">⏸</button>
                        <button class="btn btn-sm btn-ghost" data-action="move-section-up" data-section-id="${esc(sec.id)}" ${secIdx === 0 ? 'disabled' : ''} title="${esc(t('moveSectionUp'))}">↑</button>
                        <button class="btn btn-sm btn-ghost" data-action="move-section-down" data-section-id="${esc(sec.id)}" ${secIdx === project.sections.length - 1 ? 'disabled' : ''} title="${esc(t('moveSectionDown'))}">↓</button>
                        <button class="btn btn-sm btn-ghost btn-danger" data-action="delete-section" data-section-id="${esc(sec.id)}" title="${esc(t('deleteSection'))}">✕</button>
                      </div>`
                    : ''
                }
              </div>
            </div>
          </td>
        </tr>
      `;

      if (sec.collapsed) {
        return `<tbody data-section-id="${esc(sec.id)}">${sectionHeaderRow}</tbody>`;
      }

      const itemsHtml =
        visibleItems.length === 0
          ? `<tr class="empty-section-row" data-section-dropzone="${esc(sec.id)}"><td colspan="${totalCols}">${esc(t('dropHereHint'))}</td></tr>`
          : visibleItems
              .map((item) => {
                const meta = flatMeta.get(item.id);
                const clock = addSecondsToClock(project.meta.startTime, meta.startOffsetSec);
                const isSelected = !isShowMode && ui.selectedItemIds.has(item.id);
                const isOnAir = player.state.activeItemId === item.id && player.state.status !== 'idle';
                const isStandby = player.state.standbyItemId === item.id;
                const rowStateClass = isOnAir ? 'is-on-air' : isStandby ? 'is-standby' : '';

                if (item.type === 'song') {
                  const song = store.getSongById(item.songId);
                  if (!song) return '';

                  const artists = (song.artistIds || []).map((id) => artistMap.get(id)).filter(Boolean);
                  const musicians = (song.musicianIds || []).map((id) => musicianMap.get(id)).filter(Boolean);
                  const specs = (song.specIds || []).map((id) => specMap.get(id)).filter(Boolean);
                  const links = song.links || [];
                  const audioStatus = player.getSongAudioStatus(song);
                  const isThisPlaying = isOnAir && player.state.hasAudio && (player.state.status === 'playing' || player.state.status === 'fading');

                  const isAssignOpen = !isShowMode && ui.openAssignItemId === item.id;
                  const isLinkOpen = !isShowMode && ui.openLinkItemId === item.id;
                  const isAudioOpen = !isShowMode && ui.openAudioItemId === item.id;

                  let audioChipHtml = '';
                  if (audioStatus.playable) {
                    const shortName = audioStatus.fileName.split('/').pop();
                    audioChipHtml = `
                      <span class="audio-chip ${isThisPlaying ? 'playing' : ''}" title="${esc(audioStatus.fileName)} (${esc(audioStatus.source === 'folder' ? t('audioSourceFolder') : t('audioSourceBlob'))})">
                        <button type="button" class="audio-play-mini no-print" data-action="play-cue-item" data-item-id="${esc(item.id)}" title="${esc(t('playCueBtn'))}">
                          ${isThisPlaying ? '⏸' : '▶'}
                        </button>
                        <span class="audio-file-name">🎵 ${esc(shortName)}</span>
                        ${
                          !isShowMode
                            ? `<button type="button" class="chip-remove no-print" data-action="detach-song-audio" data-song-id="${esc(song.id)}">×</button>`
                            : ''
                        }
                      </span>
                    `;
                  } else if (audioStatus.source === 'needs_permission' || audioStatus.source === 'missing') {
                    const shortName = audioStatus.fileName.split('/').pop();
                    audioChipHtml = `
                      <span class="audio-chip warn" title="${esc(audioStatus.source === 'needs_permission' ? t('audioNeedsPerm') : t('audioMissingFile'))}">
                        <button type="button" class="audio-play-mini no-print" data-action="open-audio-manager">🔓</button>
                        <span class="audio-file-name">${esc(shortName)}</span>
                        ${
                          !isShowMode
                            ? `<button type="button" class="chip-remove no-print" data-action="detach-song-audio" data-song-id="${esc(song.id)}">×</button>`
                            : ''
                        }
                      </span>
                    `;
                  }

                  const mainRow = `
                    <tr class="cue-row type-song ${isSelected ? 'selected' : ''} ${rowStateClass}"
                        draggable="${isShowMode ? 'false' : 'true'}"
                        data-drag-kind="${isShowMode ? '' : 'canvas-item'}"
                        data-item-id="${esc(item.id)}"
                        data-song-id="${esc(song.id)}"
                        data-section-id="${esc(sec.id)}">
                      <td class="col-no">
                        <div class="cell-no-wrap">
                          <div class="cue-select-row">
                            ${
                              !isShowMode
                                ? `<input type="checkbox" class="cue-checkbox no-print" data-action="toggle-select" data-item-id="${esc(item.id)}" ${isSelected ? 'checked' : ''} />
                                   <span class="drag-grip no-print">⋮⋮</span>`
                                : ''
                            }
                            <span class="cue-number">${esc(t('songNumberPrefix'))}${meta.songNo}</span>
                          </div>
                          ${isOnAir ? `<span class="live-pill on-air">ON AIR</span>` : ''}
                          ${!isOnAir && isStandby && isShowMode ? `<span class="live-pill standby">NEXT</span>` : ''}
                          ${clock ? `<div class="cue-clock">${esc(clock)}</div>` : ''}
                        </div>
                      </td>

                      <td class="col-title">
                        <input class="cue-title-input"
                               type="text"
                               value="${esc(song.title)}"
                               ${isShowMode ? 'readonly' : ''}
                               data-edit-song-title="${esc(song.id)}" />
                      </td>

                      ${
                        showArtistsCol
                          ? `<td class="col-artists" data-drop-category="artists">
                              <div class="cell-chips">
                                ${artists
                                  .map(
                                    (a) => `
                                    <span class="chip chip-artist" style="--chip-color:${esc(a.color)}">
                                      <span title="${esc(a.name)}">${esc(a.name)}</span>
                                      ${!isShowMode ? `<button class="chip-remove no-print" data-action="remove-song-tag" data-song-id="${esc(song.id)}" data-category="artists" data-asset-id="${esc(a.id)}">×</button>` : ''}
                                    </span>
                                  `
                                  )
                                  .join('')}
                                ${!isShowMode ? `<button class="cell-add-mini no-print" data-action="toggle-assign-popover" data-item-id="${esc(item.id)}">+</button>` : ''}
                              </div>
                            </td>`
                          : ''
                      }

                      ${
                        showBandCol
                          ? `<td class="col-band" data-drop-category="musicians">
                              <div class="cell-chips">
                                ${musicians
                                  .map(
                                    (m) => `
                                    <span class="chip chip-musician" style="--chip-color:${esc(m.color)}">
                                      <span title="${esc(m.name)}">${esc(m.name)}</span>
                                      ${!isShowMode ? `<button class="chip-remove no-print" data-action="remove-song-tag" data-song-id="${esc(song.id)}" data-category="musicians" data-asset-id="${esc(m.id)}">×</button>` : ''}
                                    </span>
                                  `
                                  )
                                  .join('')}
                                ${!isShowMode ? `<button class="cell-add-mini no-print" data-action="toggle-assign-popover" data-item-id="${esc(item.id)}">+</button>` : ''}
                              </div>
                            </td>`
                          : ''
                      }

                      ${
                        showTechCol
                          ? `<td class="col-tech" data-drop-category="specs">
                              <div class="cell-chips">
                                ${specs
                                  .map(
                                    (s) => `
                                    <span class="chip chip-spec" style="--chip-color:${esc(s.color)}">
                                      <span title="${esc(s.name)}">${esc(s.name)}</span>
                                      ${!isShowMode ? `<button class="chip-remove no-print" data-action="remove-song-tag" data-song-id="${esc(song.id)}" data-category="specs" data-asset-id="${esc(s.id)}">×</button>` : ''}
                                    </span>
                                  `
                                  )
                                  .join('')}
                                ${!isShowMode ? `<button class="cell-add-mini no-print" data-action="toggle-assign-popover" data-item-id="${esc(item.id)}">+</button>` : ''}
                              </div>
                            </td>`
                          : ''
                      }

                      ${
                        showBktCol
                          ? `<td class="col-bkt">
                              <div class="links-area">
                                ${audioChipHtml}
                                ${links
                                  .map((lnk) => {
                                    const lm = getLinkMeta(lnk.url, lnk.label);
                                    return `
                                      <span class="link-chip ${lm.kindClass}">
                                        <a href="${esc(lnk.url)}" target="_blank" rel="noopener noreferrer" title="${esc(t('openLink'))}: ${esc(lnk.url)}">
                                          <span>${lm.icon}</span>
                                          <span>${esc(lm.displayLabel)}</span>
                                          <span class="link-ext">↗</span>
                                        </a>
                                        ${!isShowMode ? `<button class="chip-remove no-print" data-action="remove-song-link" data-song-id="${esc(song.id)}" data-link-id="${esc(lnk.id)}">×</button>` : ''}
                                      </span>
                                    `;
                                  })
                                  .join('')}
                                ${
                                  !isShowMode
                                    ? `<div class="cell-chips-row no-print">
                                        <button class="cell-add-mini" data-action="toggle-audio-popover" data-item-id="${esc(item.id)}">${esc(t('attachAudioBtn'))}</button>
                                        <button class="cell-add-mini" data-action="toggle-link-popover" data-item-id="${esc(item.id)}">${esc(t('addLinkBtn'))}</button>
                                      </div>`
                                    : ''
                                }
                              </div>
                            </td>`
                          : ''
                      }

                      <td class="col-time">
                        <input class="cue-duration-input"
                               type="text"
                               value="${esc(formatSecToMMSS(song.durationSec))}"
                               placeholder="${esc(t('noDuration'))}"
                               title="${esc(t('durationPlaceholder'))}"
                               ${isShowMode ? 'readonly' : ''}
                               data-edit-song-duration="${esc(song.id)}" />
                      </td>

                      <td class="col-notes">
                        <textarea class="cue-notes-input"
                                  rows="2"
                                  placeholder="${esc(t('vocalistNotePlaceholder'))}"
                                  ${isShowMode ? 'readonly' : ''}
                                  data-edit-song-notes="${esc(song.id)}">${esc(song.notes || '')}</textarea>
                      </td>

                      <td class="col-actions no-print">
                        <div class="cue-row-actions">
                          ${
                            isShowMode
                              ? `<button class="btn btn-sm btn-primary" data-action="play-cue-item" data-item-id="${esc(item.id)}" title="${esc(t('playCueBtn'))}">▶</button>
                                 <button class="btn btn-sm btn-ghost" data-action="set-standby-item" data-item-id="${esc(item.id)}" title="${esc(t('setStandbyBtn'))}">◎</button>`
                              : `<button class="btn btn-sm btn-ghost" data-action="toggle-assign-popover" data-item-id="${esc(item.id)}" title="${esc(t('assignTagBtn'))}">＋</button>
                                 <button class="btn btn-sm btn-ghost" data-action="return-to-pool" data-item-id="${esc(item.id)}" title="${esc(t('returnToPool'))}">↩</button>`
                          }
                        </div>
                      </td>
                    </tr>
                  `;

                  const folderFiles = player.getFolderFileNames();
                  const popoverRow =
                    isAssignOpen || isLinkOpen || isAudioOpen
                      ? `<tr class="popover-row no-print">
                          <td colspan="${totalCols}">
                            ${isAssignOpen ? renderAssignPopover(song, project.assets, t) : ''}
                            ${
                              isLinkOpen
                                ? `<form class="link-popover" data-add-link-form="${esc(song.id)}">
                                    <input class="input" type="text" name="url" placeholder="${esc(t('linkUrlPlaceholder'))}" required autocomplete="off" />
                                    <input class="input" type="text" name="label" placeholder="${esc(t('linkLabelPlaceholder'))}" style="max-width:210px;" autocomplete="off" />
                                    <button class="btn btn-sm btn-primary" type="submit">${esc(t('addLinkSave'))}</button>
                                  </form>`
                                : ''
                            }
                            ${
                              isAudioOpen
                                ? `<div class="audio-popover">
                                    <button type="button" class="btn btn-sm btn-primary" data-action="pick-single-audio" data-song-id="${esc(song.id)}">
                                      🎵 ${esc(t('pickSingleAudioBtn'))}
                                    </button>
                                    ${
                                      folderFiles.length > 0
                                        ? `<span style="font-size:12px;color:var(--text-secondary);">${esc(t('pickFromFolderLabel'))}</span>
                                           <select class="input" style="max-width:260px;padding:4px 8px;font-size:12.5px;" data-select-folder-audio="${esc(song.id)}">
                                             <option value="">${esc(t('pickFromFolderNone'))}</option>
                                             ${folderFiles
                                               .map(
                                                 (fn) =>
                                                   `<option value="${esc(fn)}" ${song.audioFileName === fn ? 'selected' : ''}>${esc(fn)}</option>`
                                               )
                                               .join('')}
                                           </select>`
                                        : `<button type="button" class="btn btn-sm" data-action="open-audio-manager">📂 ${esc(t('linkFolderBtn'))}</button>`
                                    }
                                  </div>`
                                : ''
                            }
                          </td>
                        </tr>`
                      : '';

                  return mainRow + popoverRow;
                }

                // MC or Break row
                const isMC = item.type === 'mc';
                const midSpan =
                  (showArtistsCol ? 1 : 0) +
                  (showBandCol ? 1 : 0) +
                  (showTechCol ? 1 : 0) +
                  (showBktCol ? 1 : 0);

                return `
                  <tr class="cue-row ${isMC ? 'type-mc' : 'type-break'} ${isSelected ? 'selected' : ''} ${rowStateClass}"
                      draggable="${isShowMode ? 'false' : 'true'}"
                      data-drag-kind="${isShowMode ? '' : 'canvas-item'}"
                      data-item-id="${esc(item.id)}"
                      data-section-id="${esc(sec.id)}">
                    <td class="col-no">
                      <div class="cell-no-wrap">
                        <div class="cue-select-row">
                          ${
                            !isShowMode
                              ? `<input type="checkbox" class="cue-checkbox no-print" data-action="toggle-select" data-item-id="${esc(item.id)}" ${isSelected ? 'checked' : ''} />
                                 <span class="drag-grip no-print">⋮⋮</span>`
                              : ''
                          }
                          <span class="cue-number ${isMC ? 'mc-num' : 'break-num'}">${isMC ? 'MC' : 'BRK'}</span>
                        </div>
                        ${isOnAir ? `<span class="live-pill on-air">ON AIR</span>` : ''}
                        ${!isOnAir && isStandby && isShowMode ? `<span class="live-pill standby">NEXT</span>` : ''}
                        ${clock ? `<div class="cue-clock">${esc(clock)}</div>` : ''}
                      </div>
                    </td>

                    <td class="col-title">
                      <input class="cue-title-input"
                             type="text"
                             value="${esc(item.title || '')}"
                             placeholder="${esc(isMC ? t('mcTitlePlaceholder') : t('breakTitlePlaceholder'))}"
                             ${isShowMode ? 'readonly' : ''}
                             data-edit-item-title="${esc(item.id)}" />
                    </td>

                    ${
                      midSpan > 0
                        ? `<td colspan="${midSpan}">
                            <textarea class="cue-notes-input"
                                      rows="${isMC ? '3' : '2'}"
                                      placeholder="${esc(isMC ? t('mcScriptPlaceholder') : t('breakNotePlaceholder'))}"
                                      ${isShowMode ? 'readonly' : ''}
                                      data-edit-item-notes="${esc(item.id)}">${esc(item.notes || '')}</textarea>
                          </td>`
                        : ''
                    }

                    <td class="col-time">
                      <input class="cue-duration-input"
                             type="text"
                             value="${esc(formatSecToMMSS(item.durationSec))}"
                             placeholder="${esc(t('noDuration'))}"
                             title="${esc(t('durationPlaceholder'))}"
                             ${isShowMode ? 'readonly' : ''}
                             data-edit-item-duration="${esc(item.id)}" />
                    </td>

                    <td class="col-notes">
                      ${
                        midSpan === 0
                          ? `<textarea class="cue-notes-input"
                                       rows="${isMC ? '3' : '2'}"
                                       placeholder="${esc(isMC ? t('mcScriptPlaceholder') : t('breakNotePlaceholder'))}"
                                       ${isShowMode ? 'readonly' : ''}
                                       data-edit-item-notes="${esc(item.id)}">${esc(item.notes || '')}</textarea>`
                          : `<span class="no-tags-hint">${esc(isMC ? t('mcBadge') : t('breakBadge'))}</span>`
                      }
                    </td>

                    <td class="col-actions no-print">
                      <div class="cue-row-actions">
                        ${
                          isShowMode
                            ? `<button class="btn btn-sm btn-primary" data-action="play-cue-item" data-item-id="${esc(item.id)}" title="${esc(t('playCueBtn'))}">▶</button>
                               <button class="btn btn-sm btn-ghost" data-action="set-standby-item" data-item-id="${esc(item.id)}" title="${esc(t('setStandbyBtn'))}">◎</button>`
                            : `<button class="btn btn-sm btn-ghost btn-danger" data-action="delete-canvas-item" data-item-id="${esc(item.id)}" title="${esc(t('deleteItem'))}">✕</button>`
                        }
                      </div>
                    </td>
                  </tr>
                `;
              })
              .join('');

      return `<tbody data-section-id="${esc(sec.id)}" data-section-dropzone="${esc(sec.id)}">${sectionHeaderRow}${itemsHtml}</tbody>`;
    })
    .join('');

  // Preserve vertical & horizontal scroll positions of canvas before re-rendering
  const savedCanvasScrollTop = elCanvas.scrollTop;
  const prevTableWrap = elCanvas.querySelector('.table-scroll-wrap');
  const savedTableScrollLeft = prevTableWrap ? prevTableWrap.scrollLeft : 0;

  elCanvas.innerHTML = `
    <div class="print-only-header">
      <h1 style="margin:0 0 4px;font-size:18px;">${esc(project.meta.title)}</h1>
      <div style="font-size:12px;color:#444;">
        ${esc(project.meta.subtitle || '')} • ${stats.queuedSongs} ${esc(t('sectionSongsCount'))} • ${esc(formatSecToHuman(stats.totalSec, ui.lang))}
        ${stats.estimatedEnd ? ` (${esc(project.meta.startTime)}–${esc(stats.estimatedEnd)})` : ''}
      </div>
    </div>

    ${showBannerHtml}

    <div class="canvas-toolbar no-print">
      <div class="role-tabs">
        ${roleTabs
          .map(
            (rt) => `
            <button class="role-tab ${ui.roleView === rt.id ? 'active' : ''}" data-action="switch-role-view" data-view="${rt.id}">
              ${esc(rt.label)}
            </button>
          `
          )
          .join('')}
        ${
          ui.roleView === 'artist'
            ? `<select class="artist-filter-select" id="artist-filter-select">
                <option value="all" ${ui.artistFilterId === 'all' ? 'selected' : ''}>${esc(t('allArtistsFilter'))}</option>
                ${project.assets.artists
                  .map(
                    (a) =>
                      `<option value="${esc(a.id)}" ${ui.artistFilterId === a.id ? 'selected' : ''}>${esc(a.name)}</option>`
                  )
                  .join('')}
              </select>`
            : ''
        }
      </div>

      ${
        !isShowMode
          ? `<div class="canvas-actions">
              <button class="btn btn-sm" data-action="add-section">${esc(t('addSectionBtn'))}</button>
              <button class="btn btn-sm" data-action="add-mc">${esc(t('addMCBtn'))}</button>
              <button class="btn btn-sm" data-action="add-break">${esc(t('addBreakBtn'))}</button>
              <button class="btn btn-sm btn-ghost" data-action="expand-all" title="${esc(t('expandAll'))}">⊞</button>
              <button class="btn btn-sm btn-ghost" data-action="collapse-all" title="${esc(t('collapseAll'))}">⊟</button>
            </div>`
          : `<div class="canvas-actions">
              <button class="btn btn-sm btn-ghost" data-action="expand-all" title="${esc(t('expandAll'))}">⊞ ${esc(t('expandAll'))}</button>
              <button class="btn btn-sm btn-ghost" data-action="collapse-all" title="${esc(t('collapseAll'))}">⊟ ${esc(t('collapseAll'))}</button>
            </div>`
      }
    </div>

    <div class="sections-stack">
      <div class="table-scroll-wrap">
        <table class="cue-table">
          <thead>
            <tr>
              <th class="col-no">${esc(t('colNo'))}</th>
              <th class="col-title">${esc(t('colItem'))}</th>
              ${showArtistsCol ? `<th class="col-artists">🎤 ${esc(t('colArtists'))}</th>` : ''}
              ${showBandCol ? `<th class="col-band">🎸 ${esc(t('colBand'))}</th>` : ''}
              ${showTechCol ? `<th class="col-tech">⚙️ ${esc(t('colTech'))}</th>` : ''}
              ${showBktCol ? `<th class="col-bkt">🎧 ${esc(t('colBkt'))}</th>` : ''}
              <th class="col-time">⏱ ${esc(t('colTime'))}</th>
              <th class="col-notes">📝 ${esc(t('colNotes'))}</th>
              <th class="col-actions no-print"></th>
            </tr>
          </thead>
          ${tableBodiesHtml}
        </table>
      </div>
    </div>
  `;

  elCanvas.scrollTop = savedCanvasScrollTop;
  const newTableWrap = elCanvas.querySelector('.table-scroll-wrap');
  if (newTableWrap) {
    newTableWrap.scrollLeft = savedTableScrollLeft;
  }
}

function renderAssignPopover(song, assets, t) {
  const renderGroup = (title, category, list, selectedIds) => {
    const selSet = new Set(selectedIds || []);
    return `
      <div>
        <div class="assign-group-title">${esc(title)}</div>
        <div class="assign-options">
          ${list
            .map(
              (a) => `
              <button type="button"
                      class="assign-pill ${selSet.has(a.id) ? 'active' : ''}"
                      data-action="toggle-song-tag"
                      data-song-id="${esc(song.id)}"
                      data-category="${category}"
                      data-asset-id="${esc(a.id)}">
                ${esc(a.name)}
              </button>
            `
            )
            .join('')}
        </div>
      </div>
    `;
  };

  return `
    <div class="assign-popover no-print">
      ${renderGroup(t('assignArtists'), 'artists', assets.artists, song.artistIds)}
      ${renderGroup(t('assignMusicians'), 'musicians', assets.musicians, song.musicianIds)}
      ${renderGroup(t('assignSpecs'), 'specs', assets.specs, song.specIds)}
    </div>
  `;
}

function renderMultiSelectBar(t) {
  const count = store.ui.mode === 'show' ? 0 : store.ui.selectedItemIds.size;
  if (count === 0) {
    elMultiBar.classList.add('hidden');
    elMultiBar.innerHTML = '';
    return;
  }
  elMultiBar.classList.remove('hidden');
  elMultiBar.innerHTML = `
    <span class="multiselect-count">${esc(t('selectedCount', { n: count }))}</span>
    <button class="btn btn-sm" data-action="nudge-selected-up">↑ ${esc(t('moveSelectedUp'))}</button>
    <button class="btn btn-sm" data-action="nudge-selected-down">↓ ${esc(t('moveSelectedDown'))}</button>
    <span style="font-size:12px;opacity:.8;">${esc(t('moveToSection'))}</span>
    <select id="multi-move-section-select">
      <option value="">—</option>
      ${store.project.sections
        .map((s) => `<option value="${esc(s.id)}">${esc(s.title)}</option>`)
        .join('')}
    </select>
    <button class="btn btn-sm" data-action="remove-selected">↩ ${esc(t('removeSelectedToPool'))}</button>
    <button class="btn btn-sm" data-action="clear-selection">${esc(t('clearSelection'))}</button>
  `;
}

function renderPlayerDock(t = createTranslator(store.ui.lang)) {
  const ps = player.state;
  const shouldShow = store.ui.mode === 'show' || ps.activeItemId !== null;
  elAppShell.classList.toggle('has-player', shouldShow);
  if (!shouldShow) {
    elPlayerDock.classList.add('hidden');
    elPlayerDock.innerHTML = '';
    return;
  }

  elPlayerDock.classList.remove('hidden');
  const active = getItemSummary(ps.activeItemId);
  const isPlaying = ps.status === 'playing' || ps.status === 'live_cue' || ps.status === 'fading';
  const duration = ps.duration > 0 ? ps.duration : 0;
  const elapsed = ps.currentTime || 0;
  const remaining = duration > 0 ? Math.max(0, duration - elapsed) : null;
  const remainClass =
    remaining !== null && isPlaying
      ? remaining <= 10
        ? 'danger'
        : remaining <= 30
        ? 'warn'
        : ''
      : '';

  const statusTag =
    ps.status === 'fading'
      ? '<span class="live-pill standby">FADING...</span>'
      : ps.status === 'playing'
      ? '<span class="live-pill on-air">PLAYING</span>'
      : ps.status === 'live_cue'
      ? '<span class="live-pill on-air">LIVE CUE</span>'
      : ps.status === 'ended'
      ? '<span class="live-pill standby">ENDED • READY NEXT</span>'
      : ps.status === 'paused'
      ? '<span class="live-pill standby">PAUSED</span>'
      : '';

  elPlayerDock.innerHTML = `
    <div class="player-progress-row">
      <div class="player-time-readout" title="${esc(t('elapsedLabel'))}">${esc(formatPlayerTime(elapsed))}</div>
      <input type="range"
             class="player-seek"
             id="player-seek-slider"
             min="0"
             max="${duration > 0 ? duration.toFixed(1) : 100}"
             step="0.2"
             value="${duration > 0 ? Math.min(elapsed, duration).toFixed(1) : 0}"
             ${!ps.hasAudio || duration <= 0 ? 'disabled' : ''} />
      <div class="player-time-readout remaining ${remainClass}" title="${esc(t('remainingLabel'))}">
        ${remaining !== null ? `-${esc(formatPlayerTime(remaining))}` : '--:--'}
      </div>
    </div>

    <div class="player-controls-row">
      <div class="player-track-info">
        <div class="player-track-title">
          ${statusTag}
          <span>${active ? `${esc(active.badge)} ${esc(active.title)}` : esc(t('noActiveCue'))}</span>
        </div>
        <div class="player-track-sub">
          ${ps.error ? `⚠️ ${esc(ps.error)}` : active && active.meta ? esc(active.meta) : esc(t('autoStopNote'))}
        </div>
      </div>

      <div class="player-transport">
        <button type="button" class="deck-btn deck-btn-play" data-action="player-toggle">
          ${isPlaying ? `⏸ ${esc(t('pauseBtn'))}` : `▶ ${esc(t('playBtn'))}`}
        </button>
        <button type="button" class="deck-btn" data-action="player-stop" ${!ps.activeItemId ? 'disabled' : ''}>
          ⏹ ${esc(t('stopBtn'))}
        </button>
        <button type="button" class="deck-btn deck-btn-fade" data-action="player-fade" ${!ps.hasAudio || !isPlaying ? 'disabled' : ''}>
          🔉 ${esc(t('fadeOutBtn'))}
        </button>
        <button type="button" class="deck-btn" data-action="player-go" ${!ps.standbyItemId ? 'disabled' : ''}>
          ⏭ ${esc(t('goBtn'))}
        </button>
      </div>

      <div class="player-right">
        ${
          ps.hasAudio
            ? `<label class="vol-group">
                <span>${esc(t('songVolLabel'))}</span>
                <input type="range" class="vol-slider" id="player-song-vol" min="0" max="1" step="0.02" value="${ps.songVolume.toFixed(2)}" />
                <span>${Math.round(ps.songVolume * 100)}%</span>
              </label>`
            : ''
        }
        <label class="vol-group">
          <span>🔊 ${esc(t('masterVolLabel'))}</span>
          <input type="range" class="vol-slider" id="player-master-vol" min="0" max="1" step="0.02" value="${ps.masterVolume.toFixed(2)}" />
          <span>${Math.round(ps.masterVolume * 100)}%</span>
        </label>
        <label class="checkbox-row" style="color:#cbd5e1;font-size:11.5px;">
          <input type="checkbox" id="player-spacebar-arm" ${ps.spacebarArmed ? 'checked' : ''} />
          <span>${esc(t('spacebarArmLabel'))}</span>
        </label>
      </div>
    </div>
  `;
}

function openAudioManagerModal() {
  const t = createTranslator(store.ui.lang);
  const supported = isFolderPickerSupported();
  const files = player.getFolderFileNames();

  elModalRoot.innerHTML = `
    <div class="modal-backdrop">
      <div class="modal-card" style="max-width:620px;">
        <div class="modal-header">
          <h3 class="modal-title">🎧 ${esc(t('audioManagerTitle'))}</h3>
          <button type="button" class="btn btn-sm btn-ghost" data-modal-close-btn>✕</button>
        </div>
        <p class="modal-desc">${esc(t('audioManagerDesc'))}</p>

        ${
          !supported
            ? `<div class="sidebar-tip">⚠️ ${esc(t('folderUnsupportedNotice'))}</div>`
            : `<div class="project-quick-actions">
                <button type="button" class="btn btn-primary" id="am-link-folder">${esc(t('linkFolderBtn'))}</button>
                ${
                  player.folderHandle && player.folderPermission !== 'granted'
                    ? `<button type="button" class="btn" id="am-reconnect-folder">${esc(t('reconnectFolderBtn'))}</button>`
                    : ''
                }
                ${
                  files.length > 0
                    ? `<button type="button" class="btn" id="am-auto-match">${esc(t('autoMatchBtn'))}</button>
                       <button type="button" class="btn btn-danger" id="am-unlink-folder">${esc(t('unlinkFolderBtn'))}</button>`
                    : ''
                }
              </div>`
        }

        <div class="form-field">
          <label>
            ${
              player.folderPermission === 'granted'
                ? `✅ ${esc(t('audioFolderConnected', { name: player.folderName, n: files.length }))}`
                : player.folderHandle
                ? `🔒 ${esc(t('audioFolderReconnect', { name: player.folderName }))}`
                : esc(t('noFolderLinked'))
            }
          </label>
          ${
            files.length > 0
              ? `<div class="folder-file-list">
                  ${files
                    .map(
                      (fn) => `<div class="folder-file-item"><span>🎵 ${esc(fn)}</span></div>`
                    )
                    .join('')}
                </div>`
              : ''
          }
        </div>

        <div class="modal-footer">
          <button type="button" class="btn" data-modal-close-btn>${esc(t('close'))}</button>
        </div>
      </div>
    </div>
  `;

  const btnLink = document.getElementById('am-link-folder');
  if (btnLink) {
    btnLink.addEventListener('click', async () => {
      try {
        const count = await player.linkLocalFolder();
        showToast(t('toastFolderLinked', { n: count }));
        openAudioManagerModal();
      } catch (err) {
        if (err?.name !== 'AbortError') {
          showToast(t('folderUnsupportedNotice'));
        }
      }
    });
  }

  const btnReconnect = document.getElementById('am-reconnect-folder');
  if (btnReconnect) {
    btnReconnect.addEventListener('click', async () => {
      const ok = await player.reconnectLocalFolder();
      if (ok) {
        showToast(t('toastFolderLinked', { n: player.folderFiles.size }));
        openAudioManagerModal();
      }
    });
  }

  const btnAutoMatch = document.getElementById('am-auto-match');
  if (btnAutoMatch) {
    btnAutoMatch.addEventListener('click', () => {
      const matched = player.autoMatchFolderFiles();
      showToast(t('toastAutoMatched', { n: matched }));
    });
  }

  const btnUnlink = document.getElementById('am-unlink-folder');
  if (btnUnlink) {
    btnUnlink.addEventListener('click', async () => {
      await player.unlinkLocalFolder();
      openAudioManagerModal();
    });
  }
}

// ============================================================
// MODALS
// ============================================================

function closeModal() {
  elModalRoot.innerHTML = '';
}

function parseBulkLines(rawText, stripNumbers, parseTime) {
  const lines = rawText.split(/\r?\n/);
  const result = [];
  for (let line of lines) {
    line = line.trim();
    if (!line) continue;
    if (stripNumbers) {
      line = line.replace(/^(\d+[\.\)\-\:]\s*|[\-\•\*]\s*)/, '').trim();
    }
    let durationSec = null;
    if (parseTime) {
      const m = line.match(/[\(\[]\s*(\d{1,2}:\d{2})\s*[\)\]]\s*$/);
      if (m) {
        durationSec = parseDurationToSec(m[1]);
        line = line.slice(0, m.index).trim();
      }
    }
    if (line) result.push({ title: line, durationSec });
  }
  return result;
}

function openBulkPasteModal() {
  const t = createTranslator(store.ui.lang);
  elModalRoot.innerHTML = `
    <div class="modal-backdrop">
      <div class="modal-card">
        <div class="modal-header">
          <h3 class="modal-title">📋 ${esc(t('bulkPasteTitle'))}</h3>
          <button type="button" class="btn btn-sm btn-ghost" data-modal-close-btn>✕</button>
        </div>
        <p class="modal-desc">${esc(t('bulkPasteDesc'))}</p>
        <textarea class="textarea-bulk" id="bulk-paste-textarea" placeholder="${esc(t('bulkPastePlaceholder'))}"></textarea>
        <label class="checkbox-row">
          <input type="checkbox" id="bulk-strip-numbers" checked />
          <span>${esc(t('bulkStripNumbers'))}</span>
        </label>
        <label class="checkbox-row">
          <input type="checkbox" id="bulk-parse-time" checked />
          <span>${esc(t('bulkParseTime'))}</span>
        </label>
        <div class="form-field">
          <label>${esc(t('bulkAddToCanvas'))}</label>
          <select class="input" id="bulk-target-section">
            <option value="">${esc(t('bulkKeepInPool'))}</option>
            ${store.project.sections
              .map((s) => `<option value="${esc(s.id)}">${esc(s.title)}</option>`)
              .join('')}
          </select>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn" data-modal-close-btn>${esc(t('cancel'))}</button>
          <button type="button" class="btn btn-primary" id="bulk-submit-btn" disabled>${esc(t('bulkSubmit', { n: 0 }))}</button>
        </div>
      </div>
    </div>
  `;

  const ta = document.getElementById('bulk-paste-textarea');
  const cbStrip = document.getElementById('bulk-strip-numbers');
  const cbTime = document.getElementById('bulk-parse-time');
  const selSec = document.getElementById('bulk-target-section');
  const btnSubmit = document.getElementById('bulk-submit-btn');

  const updateCount = () => {
    const parsed = parseBulkLines(ta.value, cbStrip.checked, cbTime.checked);
    btnSubmit.textContent = t('bulkSubmit', { n: parsed.length });
    btnSubmit.disabled = parsed.length === 0;
  };

  ta.addEventListener('input', updateCount);
  cbStrip.addEventListener('change', updateCount);
  cbTime.addEventListener('change', updateCount);
  ta.focus();

  btnSubmit.addEventListener('click', () => {
    const parsed = parseBulkLines(ta.value, cbStrip.checked, cbTime.checked);
    if (!parsed.length) return;
    const count = store.bulkAddSongs(parsed, selSec.value || null);
    closeModal();
    showToast(t('toastBulkAdded', { n: count }));
  });
}

function openSettingsModal() {
  const t = createTranslator(store.ui.lang);
  const { meta } = store.project;
  const currentTheme = store.ui.theme;
  elModalRoot.innerHTML = `
    <div class="modal-backdrop">
      <div class="modal-card">
        <div class="modal-header">
          <h3 class="modal-title">⚙️ ${esc(t('projectSettings'))}</h3>
          <button type="button" class="btn btn-sm btn-ghost" data-modal-close-btn>✕</button>
        </div>
        <form id="settings-form" style="display:flex;flex-direction:column;gap:12px;">
          <div class="form-field">
            <label>${esc(t('concertTitleLabel'))}</label>
            <input class="input" id="set-title" type="text" value="${esc(meta.title)}" required />
          </div>
          <div class="form-field">
            <label>${esc(t('concertSubtitleLabel'))}</label>
            <input class="input" id="set-subtitle" type="text" value="${esc(meta.subtitle || '')}" />
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
            <div class="form-field">
              <label>${esc(t('startTimeLabel'))}</label>
              <input class="input" id="set-start" type="text" value="${esc(meta.startTime || '')}" placeholder="19:00" />
            </div>
            <div class="form-field">
              <label>${esc(t('targetMinutesLabel'))}</label>
              <input class="input" id="set-target" type="number" min="15" max="600" value="${esc(meta.targetMinutes || 180)}" />
            </div>
          </div>
          <div class="form-field">
            <label>${esc(t('themeLabel'))}</label>
            <div class="theme-segmented">
              <button type="button" class="theme-opt ${currentTheme === 'light' ? 'active' : ''}" data-set-theme="light">☀️ ${esc(t('themeLight'))}</button>
              <button type="button" class="theme-opt ${currentTheme === 'dark' ? 'active' : ''}" data-set-theme="dark">🌙 ${esc(t('themeDark'))}</button>
            </div>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn" data-modal-close-btn>${esc(t('cancel'))}</button>
            <button type="submit" class="btn btn-primary">${esc(t('save'))}</button>
          </div>
        </form>
      </div>
    </div>
  `;

  elModalRoot.querySelectorAll('[data-set-theme]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextTheme = btn.dataset.setTheme;
      store.setUI({ theme: nextTheme });
      elModalRoot.querySelectorAll('[data-set-theme]').forEach((b) => {
        b.classList.toggle('active', b.dataset.setTheme === nextTheme);
      });
    });
  });

  document.getElementById('settings-form').addEventListener('submit', (e) => {
    e.preventDefault();
    store.updateMeta({
      title: document.getElementById('set-title').value.trim() || 'Concert Run-of-Show',
      subtitle: document.getElementById('set-subtitle').value.trim(),
      startTime: document.getElementById('set-start').value.trim(),
      targetMinutes: Number(document.getElementById('set-target').value) || 180,
    });
    closeModal();
  });

  const titleInput = document.getElementById('set-title');
  if (titleInput) titleInput.focus();
}

function openProjectsModal() {
  const t = createTranslator(store.ui.lang);
  const saved = store.savedProjects.length ? store.savedProjects : [store.project];

  const formatTime = (ts) => {
    if (!ts) return '';
    try {
      return new Date(ts).toLocaleString(store.ui.lang === 'th' ? 'th-TH' : 'en-US', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  };

  elModalRoot.innerHTML = `
    <div class="modal-backdrop">
      <div class="modal-card" style="max-width:640px;">
        <div class="modal-header">
          <h3 class="modal-title">📁 ${esc(t('projectManagerTitle'))}</h3>
          <button type="button" class="btn btn-sm btn-ghost" data-modal-close-btn>✕</button>
        </div>
        <p class="modal-desc">${esc(t('projectManagerDesc'))}</p>

        <div class="project-quick-actions">
          <button type="button" class="btn btn-primary" id="pm-new-blank">📄 ${esc(t('newProject'))}</button>
          <button type="button" class="btn" id="pm-new-sample">✨ ${esc(t('resetSample'))}</button>
          <button type="button" class="btn" id="pm-save-file">💾 ${esc(t('saveFileBtn'))}</button>
          <button type="button" class="btn" id="pm-open-file">📂 ${esc(t('importBtn'))}</button>
        </div>

        <div class="form-field">
          <label>${esc(t('savedProjectsList'))} (${saved.length})</label>
          <div class="project-list">
            ${saved
              .map((proj) => {
                const isActive = proj.id === store.project.id;
                const songCount = (proj.sections || []).reduce(
                  (acc, s) => acc + (s.items || []).filter((i) => i.type === 'song').length,
                  0
                );
                return `
                  <div class="project-row ${isActive ? 'active' : ''}">
                    <div class="project-row-info">
                      <div class="project-row-title">
                        <span>${esc(proj.meta?.title || 'Untitled')}</span>
                        ${isActive ? `<span class="mini-badge">${esc(t('currentActiveBadge'))}</span>` : ''}
                      </div>
                      <div class="project-row-meta">
                        <span>🎵 ${songCount} ${esc(t('sectionSongsCount'))}</span>
                        ${proj.updatedAt ? `<span>• ${esc(t('lastUpdated'))}: ${esc(formatTime(proj.updatedAt))}</span>` : ''}
                      </div>
                    </div>
                    <div class="project-row-actions">
                      ${
                        !isActive
                          ? `<button type="button" class="btn btn-sm btn-primary" data-pm-open="${esc(proj.id)}">${esc(t('openProjectBtn'))}</button>`
                          : `<button type="button" class="btn btn-sm" id="pm-duplicate">${esc(t('duplicateProjectBtn'))}</button>`
                      }
                      <button type="button" class="btn btn-sm btn-danger" data-pm-delete="${esc(proj.id)}" data-pm-name="${esc(proj.meta?.title || '')}">${esc(t('deleteProjectBtn'))}</button>
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>

        <div class="modal-footer">
          <button type="button" class="btn" data-modal-close-btn>${esc(t('close'))}</button>
        </div>
      </div>
    </div>
  `;

  document.getElementById('pm-new-blank').addEventListener('click', async () => {
    await store.createBlank();
    closeModal();
    showToast(t('toastNewProject'));
  });

  document.getElementById('pm-new-sample').addEventListener('click', async () => {
    await store.loadSample();
    closeModal();
    showToast(t('toastResetSample'));
  });

  document.getElementById('pm-save-file').addEventListener('click', () => {
    exportProjectJSON(store);
    showToast(t('toastProjectSaved'));
  });

  document.getElementById('pm-open-file').addEventListener('click', () => {
    closeModal();
    elImportInput.value = '';
    elImportInput.click();
  });

  const dupBtn = document.getElementById('pm-duplicate');
  if (dupBtn) {
    dupBtn.addEventListener('click', async () => {
      await store.duplicateCurrentProject();
      openProjectsModal();
      showToast(t('toastProjectDuplicated'));
    });
  }

  elModalRoot.querySelectorAll('[data-pm-open]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await store.openSavedProject(btn.dataset.pmOpen);
      closeModal();
      showToast(t('toastProjectOpened', { name: store.project.meta.title }));
    });
  });

  elModalRoot.querySelectorAll('[data-pm-delete]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm(t('confirmDeleteProject', { name: btn.dataset.pmName }))) return;
      await store.deleteSavedProject(btn.dataset.pmDelete);
      openProjectsModal();
    });
  });
}

function openExportModal() {
  const t = createTranslator(store.ui.lang);
  const linePreview = generateLineSummary(store, t);
  const bktPreview = generateBackingTrackList(store, t);

  elModalRoot.innerHTML = `
    <div class="modal-backdrop">
      <div class="modal-card" style="max-width:680px;">
        <div class="modal-header">
          <h3 class="modal-title">⬇ ${esc(t('exportTitle'))}</h3>
          <button type="button" class="btn btn-sm btn-ghost" data-modal-close-btn>✕</button>
        </div>

        <div class="export-grid">
          <div class="export-option">
            <div>
              <h4>🖨 ${esc(t('exportPrintTitle'))}</h4>
              <p>${esc(t('exportPrintDesc'))}</p>
            </div>
            <button type="button" class="btn btn-primary" id="exp-print">${esc(t('exportPrintAction'))}</button>
          </div>

          <div class="export-option">
            <div>
              <h4>📊 ${esc(t('exportCsvTitle'))}</h4>
              <p>${esc(t('exportCsvDesc'))}</p>
            </div>
            <button type="button" class="btn" id="exp-csv">${esc(t('exportCsvAction'))}</button>
          </div>

          <div class="export-option">
            <div>
              <h4>🎧 ${esc(t('exportBktTitle'))}</h4>
              <p>${esc(t('exportBktDesc'))}</p>
            </div>
            <button type="button" class="btn" id="exp-bkt">${esc(t('exportBktAction'))}</button>
          </div>

          <div class="export-option">
            <div>
              <h4>💬 ${esc(t('exportLineTitle'))}</h4>
              <p>${esc(t('exportLineDesc'))}</p>
            </div>
            <button type="button" class="btn" id="exp-line">${esc(t('exportLineAction'))}</button>
          </div>

          <div class="export-option" style="grid-column: 1 / -1;">
            <div>
              <h4>💾 ${esc(t('exportJsonTitle'))}</h4>
              <p>${esc(t('exportJsonDesc'))}</p>
            </div>
            <button type="button" class="btn" id="exp-json" style="align-self:flex-start;">${esc(t('exportJsonAction'))}</button>
          </div>
        </div>

        <div class="form-field">
          <label>Preview</label>
          <textarea class="textarea-bulk" id="export-preview-ta" style="min-height:130px;font-size:12px;" readonly>${esc(linePreview)}</textarea>
        </div>

        <div class="modal-footer">
          <button type="button" class="btn" data-modal-close-btn>${esc(t('close'))}</button>
        </div>
      </div>
    </div>
  `;

  const previewTa = document.getElementById('export-preview-ta');

  const copyText = async (text) => {
    previewTa.value = text;
    try {
      await navigator.clipboard.writeText(text);
      showToast(t('copiedSuccess'));
    } catch {
      previewTa.select();
      document.execCommand('copy');
      showToast(t('copiedSuccess'));
    }
  };

  document.getElementById('exp-print').addEventListener('click', () => {
    closeModal();
    setTimeout(() => window.print(), 100);
  });

  document.getElementById('exp-csv').addEventListener('click', () => {
    exportProjectCSV(store, t);
  });

  document.getElementById('exp-bkt').addEventListener('click', () => {
    copyText(bktPreview);
  });

  document.getElementById('exp-line').addEventListener('click', () => {
    copyText(linePreview);
  });

  document.getElementById('exp-json').addEventListener('click', () => {
    exportProjectJSON(store);
  });
}

// ============================================================
// EVENT DELEGATION (Clicks, Inputs, Forms)
// ============================================================

let modalBackdropMouseDown = false;

document.addEventListener('mousedown', (e) => {
  modalBackdropMouseDown = e.target.classList.contains('modal-backdrop');
});

document.addEventListener('click', (e) => {
  if (e.target.closest('[data-modal-close-btn]')) {
    modalBackdropMouseDown = false;
    closeModal();
    return;
  }
  if (modalBackdropMouseDown && e.target.classList.contains('modal-backdrop')) {
    modalBackdropMouseDown = false;
    closeModal();
    return;
  }
  modalBackdropMouseDown = false;

  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  const t = createTranslator(store.ui.lang);

  switch (action) {
    case 'set-mode':
      store.setUI({
        mode: btn.dataset.mode === 'show' ? 'show' : 'edit',
        openAssignItemId: null,
        openLinkItemId: null,
        openAudioItemId: null,
      });
      break;
    case 'open-audio-manager':
      openAudioManagerModal();
      break;
    case 'play-cue-item': {
      const itemId = btn.dataset.itemId;
      if (player.state.activeItemId === itemId && (player.state.status === 'playing' || player.state.status === 'live_cue' || player.state.status === 'paused')) {
        player.togglePlayPause();
      } else {
        player.triggerCue(itemId);
      }
      break;
    }
    case 'set-standby-item':
      player.setStandby(btn.dataset.itemId);
      break;
    case 'player-go':
      player.goStandby();
      break;
    case 'player-toggle':
      player.togglePlayPause();
      break;
    case 'player-stop':
      player.stop();
      break;
    case 'player-fade':
      player.fadeOut(3);
      break;
    case 'toggle-audio-popover':
      store.setUI({
        openAudioItemId:
          store.ui.openAudioItemId === btn.dataset.itemId ? null : btn.dataset.itemId,
        openAssignItemId: null,
        openLinkItemId: null,
      });
      break;
    case 'pick-single-audio':
      pendingSingleAudioSongId = btn.dataset.songId;
      elSingleAudioInput.value = '';
      elSingleAudioInput.click();
      break;
    case 'detach-song-audio':
      player.detachAudioFromSong(btn.dataset.songId);
      break;
    case 'toggle-sidebar':
      store.setUI({ sidebarCollapsed: !store.ui.sidebarCollapsed });
      break;
    case 'undo':
      store.undo();
      break;
    case 'redo':
      store.redo();
      break;
    case 'toggle-lang':
      store.setUI({ lang: store.ui.lang === 'th' ? 'en' : 'th' });
      break;
    case 'toggle-theme':
      store.setUI({ theme: store.ui.theme === 'light' ? 'dark' : 'light' });
      break;
    case 'open-settings':
      openSettingsModal();
      break;
    case 'open-projects':
      openProjectsModal();
      break;
    case 'open-export':
      openExportModal();
      break;
    case 'import-json':
      elImportInput.value = '';
      elImportInput.click();
      break;
    case 'reset-sample':
      if (confirm(t('confirmReset'))) {
        store.loadSample();
        showToast(t('toastResetSample'));
      }
      break;
    case 'new-project':
      if (confirm(t('confirmNew'))) {
        store.createBlank();
        showToast(t('toastNewProject'));
      }
      break;
    case 'switch-tab':
      store.setUI({ activeTab: btn.dataset.tab });
      break;
    case 'open-bulk-paste':
      openBulkPasteModal();
      break;
    case 'quick-place-song': {
      const lastSec = store.project.sections[store.project.sections.length - 1];
      if (lastSec) store.placeSongInSection(btn.dataset.songId, lastSec.id, null);
      break;
    }
    case 'delete-pool-song': {
      const song = store.getSongById(btn.dataset.songId);
      if (song && confirm(t('confirmDeleteAsset', { name: song.title }))) {
        store.deleteSongFromPool(song.id);
      }
      break;
    }
    case 'delete-tag-asset': {
      const cat = btn.dataset.category;
      const asset = (store.project.assets[cat] || []).find((a) => a.id === btn.dataset.assetId);
      if (asset && confirm(t('confirmDeleteAsset', { name: asset.name }))) {
        store.deleteTagAsset(cat, asset.id);
      }
      break;
    }
    case 'switch-role-view':
      store.setUI({ roleView: btn.dataset.view });
      break;
    case 'add-section':
      store.addSection(`${t('sectionUntitled')} ${store.project.sections.length + 1}`);
      break;
    case 'add-mc':
      store.addSpecialBlock('mc');
      break;
    case 'add-break':
      store.addSpecialBlock('break');
      break;
    case 'add-mc-in-section':
      store.addSpecialBlock('mc', btn.dataset.sectionId);
      break;
    case 'add-break-in-section':
      store.addSpecialBlock('break', btn.dataset.sectionId);
      break;
    case 'expand-all':
      store.setAllSectionsCollapsed(false);
      break;
    case 'collapse-all':
      store.setAllSectionsCollapsed(true);
      break;
    case 'toggle-section-collapse': {
      const sec = store.project.sections.find((s) => s.id === btn.dataset.sectionId);
      if (sec) store.updateSection(sec.id, { collapsed: !sec.collapsed }, { recordHistory: false });
      break;
    }
    case 'cycle-section-color': {
      const sec = store.project.sections.find((s) => s.id === btn.dataset.sectionId);
      if (sec) {
        const idx = PALETTE.indexOf(sec.color);
        const next = PALETTE[(idx + 1) % PALETTE.length];
        store.updateSection(sec.id, { color: next });
      }
      break;
    }
    case 'move-section-up':
      store.moveSection(btn.dataset.sectionId, -1);
      break;
    case 'move-section-down':
      store.moveSection(btn.dataset.sectionId, 1);
      break;
    case 'delete-section': {
      const sec = store.project.sections.find((s) => s.id === btn.dataset.sectionId);
      if (sec && confirm(t('confirmDeleteSection', { name: sec.title }))) {
        store.deleteSection(sec.id);
      }
      break;
    }
    case 'toggle-select':
      store.toggleSelectItem(btn.dataset.itemId, e.shiftKey);
      break;
    case 'toggle-assign-popover':
      store.setUI({
        openAssignItemId:
          store.ui.openAssignItemId === btn.dataset.itemId ? null : btn.dataset.itemId,
        openLinkItemId: null,
        openAudioItemId: null,
      });
      break;
    case 'toggle-link-popover':
      store.setUI({
        openLinkItemId:
          store.ui.openLinkItemId === btn.dataset.itemId ? null : btn.dataset.itemId,
        openAssignItemId: null,
        openAudioItemId: null,
      });
      setTimeout(() => {
        const input = elCanvas.querySelector('.link-popover input[name="url"]');
        if (input) input.focus();
      }, 0);
      break;
    case 'remove-song-link':
      store.removeLinkFromSong(btn.dataset.songId, btn.dataset.linkId);
      break;
    case 'toggle-song-tag':
      store.toggleTagOnSong(btn.dataset.songId, btn.dataset.category, btn.dataset.assetId);
      break;
    case 'remove-song-tag':
      store.removeTagFromSong(btn.dataset.songId, btn.dataset.category, btn.dataset.assetId);
      break;
    case 'return-to-pool':
    case 'delete-canvas-item':
      store.removeItemFromCanvas(btn.dataset.itemId);
      break;
    case 'nudge-selected-up':
      store.nudgeSelected(-1);
      break;
    case 'nudge-selected-down':
      store.nudgeSelected(1);
      break;
    case 'remove-selected':
      store.removeSelectedFromCanvas();
      break;
    case 'clear-selection':
      store.clearSelection();
      break;
  }
});

// Form submissions (Quick add asset)
document.addEventListener('submit', (e) => {
  if (e.target.id === 'quick-add-asset-form') {
    e.preventDefault();
    const input = document.getElementById('quick-add-asset-input');
    const val = input.value.trim();
    if (!val) return;
    if (store.ui.activeTab === 'songs') {
      store.addSong(val);
    } else {
      store.addTagAsset(store.ui.activeTab, val);
    }
    const newInput = document.getElementById('quick-add-asset-input');
    if (newInput) newInput.focus();
    return;
  }

  if (e.target.dataset.addLinkForm) {
    e.preventDefault();
    const songId = e.target.dataset.addLinkForm;
    const url = e.target.querySelector('input[name="url"]').value;
    const label = e.target.querySelector('input[name="label"]').value;
    if (url.trim()) {
      store.addLinkToSong(songId, url, label);
      store.setUI({ openLinkItemId: null });
    }
  }
});

// Live search, filter & player slider controls
document.addEventListener('input', (e) => {
  if (e.target.id === 'asset-search-input') {
    store.setUI({ assetSearch: e.target.value });
  } else if (e.target.id === 'player-seek-slider') {
    player.seek(Number(e.target.value));
  } else if (e.target.id === 'player-song-vol') {
    player.setSongVolume(Number(e.target.value));
  } else if (e.target.id === 'player-master-vol') {
    player.setMasterVolume(Number(e.target.value));
  }
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'player-spacebar-arm') {
    player.setSpacebarArmed(e.target.checked);
    return;
  }
  if (e.target.dataset.selectFolderAudio) {
    const songId = e.target.dataset.selectFolderAudio;
    store.updateSong(songId, { audioFileName: e.target.value });
    store.setUI({ openAudioItemId: null });
    return;
  }
  if (e.target.id === 'toggle-show-placed') {
    store.setUI({ showPlacedSongs: e.target.checked });
    return;
  }
  if (e.target.id === 'artist-filter-select') {
    store.setUI({ artistFilterId: e.target.value });
    return;
  }
  if (e.target.id === 'multi-move-section-select') {
    const secId = e.target.value;
    if (secId && store.ui.selectedItemIds.size > 0) {
      store.moveItemsTo([...store.ui.selectedItemIds], secId, null);
    }
    return;
  }

  // Inline edits on canvas (commit on change/blur)
  if (e.target.dataset.editSectionTitle) {
    store.updateSection(e.target.dataset.editSectionTitle, { title: e.target.value.trim() || 'Section' });
  } else if (e.target.dataset.editSongTitle) {
    store.updateSong(e.target.dataset.editSongTitle, { title: e.target.value.trim() || 'Untitled' });
  } else if (e.target.dataset.editSongDuration) {
    const sec = parseDurationToSec(e.target.value);
    store.updateSong(e.target.dataset.editSongDuration, { durationSec: sec });
  } else if (e.target.dataset.editSongNotes) {
    store.updateSong(e.target.dataset.editSongNotes, { notes: e.target.value });
  } else if (e.target.dataset.editItemTitle) {
    store.updateItem(e.target.dataset.editItemTitle, { title: e.target.value });
  } else if (e.target.dataset.editItemDuration) {
    const sec = parseDurationToSec(e.target.value);
    store.updateItem(e.target.dataset.editItemDuration, { durationSec: sec });
  } else if (e.target.dataset.editItemNotes) {
    store.updateItem(e.target.dataset.editItemNotes, { notes: e.target.value });
  }
});

// JSON Import handler
elImportInput.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const t = createTranslator(store.ui.lang);
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    await store.importProject(data);
    showToast(t('toastImported'));
  } catch {
    showToast(t('toastImportError'));
  }
});

// Single audio file attachment handler (IndexedDB Blob)
elSingleAudioInput.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  const songId = pendingSingleAudioSongId;
  pendingSingleAudioSongId = null;
  if (!file || !songId) return;
  const t = createTranslator(store.ui.lang);
  await player.attachSingleFileToSong(songId, file);
  store.setUI({ openAudioItemId: null });
  showToast(t('toastAudioAttached', { name: file.name }));
});

// Keyboard shortcuts (Undo / Redo / Escape / Armed Spacebar)
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (elModalRoot.innerHTML) closeModal();
    else if (store.ui.openAssignItemId || store.ui.openLinkItemId || store.ui.openAudioItemId) {
      store.setUI({ openAssignItemId: null, openLinkItemId: null, openAudioItemId: null });
    }
    else if (store.ui.selectedItemIds.size > 0) store.clearSelection();
    return;
  }

  const tag = document.activeElement?.tagName;
  const isEditing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  if (isEditing) return;

  if (e.code === 'Space' && player.state.spacebarArmed && !elModalRoot.innerHTML) {
    e.preventDefault();
    player.togglePlayPause();
    return;
  }

  if (store.ui.mode === 'edit' && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) store.redo();
    else store.undo();
  }
});

// ============================================================
// DRAG & DROP ENGINE (Reorder, Multi-Select Block Move, Tag Assign)
// ============================================================

function clearDragIndicators() {
  document
    .querySelectorAll('.drop-before, .drop-after, .tag-drop-target, .cell-drop-target, .drag-over-empty, .dragging')
    .forEach((el) => {
      el.classList.remove('drop-before', 'drop-after', 'tag-drop-target', 'cell-drop-target', 'drag-over-empty', 'dragging');
    });
}

document.addEventListener('dragstart', (e) => {
  if (store.ui.mode === 'show') {
    e.preventDefault();
    return;
  }
  // Don't start drag when selecting text inside inputs/textareas
  if (['INPUT', 'TEXTAREA', 'BUTTON', 'SELECT'].includes(e.target.tagName)) {
    e.preventDefault();
    return;
  }

  const el = e.target.closest('[data-drag-kind]');
  if (!el) return;

  const kind = el.dataset.dragKind;
  if (kind === 'pool-song') {
    currentDrag = { kind, songId: el.dataset.songId };
  } else if (kind === 'pool-tag') {
    currentDrag = {
      kind,
      category: el.dataset.category,
      assetId: el.dataset.assetId,
    };
  } else if (kind === 'canvas-item') {
    const itemId = el.dataset.itemId;
    const isMulti = store.ui.selectedItemIds.has(itemId) && store.ui.selectedItemIds.size > 1;
    const itemIds = isMulti ? [...store.ui.selectedItemIds] : [itemId];
    currentDrag = { kind, itemIds };
    el.classList.add('dragging');
  }

  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', JSON.stringify(currentDrag));
});

document.addEventListener('dragend', () => {
  currentDrag = null;
  clearDragIndicators();
});

document.addEventListener('dragover', (e) => {
  if (!currentDrag) return;

  // Case 1: Dragging an Artist/Musician/Tech tag onto a Song row -> highlight row & matching column cell!
  if (currentDrag.kind === 'pool-tag') {
    const songRow = e.target.closest('.cue-row.type-song');
    clearDragIndicators();
    if (songRow) {
      e.preventDefault();
      songRow.classList.add('tag-drop-target');
      const targetCell = songRow.querySelector(`td[data-drop-category="${currentDrag.category}"]`);
      if (targetCell) targetCell.classList.add('cell-drop-target');
    }
    return;
  }

  // Case 2: Dragging a pool-song or canvas-item(s) onto a row or section dropzone
  const row = e.target.closest('.cue-row');
  if (row) {
    e.preventDefault();
    clearDragIndicators();
    const rect = row.getBoundingClientRect();
    const before = e.clientY < rect.top + rect.height / 2;
    row.classList.add(before ? 'drop-before' : 'drop-after');
    return;
  }

  const dropzone = e.target.closest('[data-section-dropzone]');
  if (dropzone) {
    e.preventDefault();
    clearDragIndicators();
    dropzone.classList.add('drag-over-empty');
  }
});

document.addEventListener('drop', (e) => {
  if (!currentDrag) return;
  const drag = currentDrag;

  // Drop tag onto song row
  if (drag.kind === 'pool-tag') {
    const songRow = e.target.closest('.cue-row.type-song');
    clearDragIndicators();
    currentDrag = null;
    if (songRow && songRow.dataset.songId) {
      e.preventDefault();
      store.assignTagToSong(songRow.dataset.songId, drag.category, drag.assetId);
    }
    return;
  }

  // Drop song or canvas item(s) onto a row
  const row = e.target.closest('.cue-row');
  if (row) {
    e.preventDefault();
    const sectionId = row.dataset.sectionId;
    const targetItemId = row.dataset.itemId;
    const rect = row.getBoundingClientRect();
    const before = e.clientY < rect.top + rect.height / 2;

    const sec = store.project.sections.find((s) => s.id === sectionId);
    let targetIndex = sec ? sec.items.findIndex((it) => it.id === targetItemId) : 0;
    if (!before) targetIndex += 1;

    clearDragIndicators();
    currentDrag = null;

    if (drag.kind === 'pool-song') {
      store.placeSongInSection(drag.songId, sectionId, targetIndex);
    } else if (drag.kind === 'canvas-item') {
      store.moveItemsTo(drag.itemIds, sectionId, targetIndex);
    }
    return;
  }

  // Drop into section body (end of section)
  const dropzone = e.target.closest('[data-section-dropzone]');
  if (dropzone) {
    e.preventDefault();
    const sectionId = dropzone.dataset.sectionDropzone;
    clearDragIndicators();
    currentDrag = null;

    if (drag.kind === 'pool-song') {
      store.placeSongInSection(drag.songId, sectionId, null);
    } else if (drag.kind === 'canvas-item') {
      store.moveItemsTo(drag.itemIds, sectionId, null);
    }
  }
});

// Subscribe, Init IndexedDB & Live Audio Player
let lastPlayerStructuralKey = '';
player.subscribe(() => {
  const key = [
    player.state.activeItemId,
    player.state.standbyItemId,
    player.state.status,
    player.folderName,
    player.folderPermission,
    player.folderFiles.size,
    player.blobMeta.size,
  ].join('|');

  if (key !== lastPlayerStructuralKey) {
    lastPlayerStructuralKey = key;
    renderAll();
  } else {
    // Fast dock-only update during timeupdate (no full table re-render!)
    renderPlayerDock();
  }
});

// Live wall clock updater for Show Mode
setInterval(() => {
  const clockEl = document.getElementById('live-wall-clock');
  if (clockEl) {
    clockEl.textContent = new Date().toLocaleTimeString('en-GB', { hour12: false });
  }
}, 1000);

store.subscribe(renderAll);
renderAll();
store.initDB().then(() => player.init());

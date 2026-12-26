import { createBackup, restoreBackup } from './backup.js';
import {
  APP_VERSION,
  ConcertStore,
  PALETTE,
  EQ_BAND_DEFAULTS,
  EQ_PRESETS,
  TUNE_PRESETS,
  PORTRAIT_RECOMMENDED_COLS,
  LANDSCAPE_RECOMMENDED_COLS,
  normalizeSongEq,
  hasActiveEqModification,
  createDefaultTune,
  normalizeSongTune,
  getTotalTuneCents,
  getTunePlaybackRate,
  hasActiveTuneModification,
  formatTuneBadge,
  parseDurationToSec,
  formatSecToMMSS,
  formatSecToHuman,
  addSecondsToClock,
  clockToMinutesOfDay,
} from './store.js';
import { createTranslator } from './i18n.js';
import {
  exportProjectJSON,
  exportProjectCSV,
  generateLineSummary,
  generateBackingTrackList,
  buildPrintSheetHtml,
  applyDynamicPrintPageStyle,
} from './export.js';
import {
  LiveAudioPlayer,
  isTauriRuntime,
  isFolderPickerSupported,
  isOutputDeviceSelectionSupported,
  formatPlayerTime,
  gainToDbString,
  computeEqCurveDb,
} from './player.js';

const store = new ConcertStore();
const player = new LiveAudioPlayer(store);

// Track which song is being attached via hidden single-audio file input
let pendingSingleAudioSongId = null;

// Drag state (in-memory for reliable cross-event dragover checks)
let currentDrag = null;
let lastDragIndicatorKey = '';

// Seek / Slider drag guard so tick updates never steal the slider thumb
let isUserSeeking = false;

// VU Meter animation frame handle
let vuRafId = null;

// Active EQ modal songId (so live updates stay synced)
let openEqSongId = null;

// Double-Esc Panic tracker & Live Wi-Fi Monitor server state
let lastPanicEscMs = 0;
let liveServer = { running: false, url: '', ip: '', port: 0, pin: '', qr_svg: '', clients: 0 };
let lastStandbyItemId = null;

function formatHHMMSS(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function buildLiveBroadcastPayload() {
  const { project } = store;
  const computed = store.getComputedView();
  const artistMap = new Map((project.assets.artists || []).map((a) => [a.id, a.name]));
  const musicianMap = new Map((project.assets.musicians || []).map((m) => [m.id, m.name]));
  const specMap = new Map((project.assets.specs || []).map((s) => [s.id, s.name]));
  const secMap = new Map((project.sections || []).map((s) => [s.id, s.title]));

  const cues = computed.flatItems.map((entry) => {
    const { item, songNumber, startOffsetSec } = entry;
    const clock = addSecondsToClock(project.meta.startTime, startOffsetSec);
    if (item.type === 'song') {
      const song = store.getSongById(item.songId);
      return {
        id: item.id,
        type: 'song',
        badge: `#${songNumber}`,
        sectionTitle: secMap.get(entry.sectionId) || '',
        title: song?.title || 'Untitled',
        artists: (song?.artistIds || []).map((id) => artistMap.get(id)).filter(Boolean),
        musicians: (song?.musicianIds || []).map((id) => musicianMap.get(id)).filter(Boolean),
        specs: (song?.specIds || []).map((id) => specMap.get(id)).filter(Boolean),
        notes: song?.notes || '',
        clock,
      };
    }
    return {
      id: item.id,
      type: item.type,
      badge: item.type === 'mc' ? 'MC' : 'BRK',
      sectionTitle: secMap.get(entry.sectionId) || '',
      title: item.title || (item.type === 'mc' ? 'MC' : 'Break'),
      artists: [],
      musicians: [],
      specs: [],
      notes: item.notes || '',
      clock,
    };
  });

  return JSON.stringify({
    projectTitle: project.meta.title,
    artists: (project.assets.artists || []).map((a) => a.name),
    activeItemId: player.state.activeItemId,
    standbyItemId: player.state.standbyItemId,
    fadeTargetItemId: player.state.fadeTargetItemId,
    fadeTargetTitle: player.state.fadeTargetSnapshot
      ? `${player.state.fadeTargetSnapshot.badge} ${player.state.fadeTargetSnapshot.title}`
      : '',
    standbyPreloadState: player.state.standbyPreloadState,
    fadeGoReady: player.isStandbyReadyForFadeGo(player.state.standbyItemId).ready,
    status: player.state.status,
    currentTime: player.state.currentTime,
    duration: player.state.duration,
    showClockRunning: player.state.showClockRunning,
    showElapsedSec: player.state.showElapsedSec,
    cues,
  });
}

function broadcastLiveState() {
  if (!liveServer.running || !isTauriRuntime()) return;
  try {
    window.__TAURI__.core.invoke('broadcast_live_state', {
      stateJson: buildLiveBroadcastPayload(),
    });
  } catch {
    // ignore
  }
}

async function openLiveMonitorModal() {
  const t = createTranslator(store.ui.lang);
  if (isTauriRuntime()) {
    try {
      liveServer = await window.__TAURI__.core.invoke('get_live_server_status');
    } catch {
      // ignore
    }
  }

  elModalRoot.innerHTML = `
    <div class="modal-backdrop">
      <div class="modal-card" style="max-width:520px;">
        <div class="modal-header">
          <h3 class="modal-title">${icon('radio', 17)} ${esc(t('liveMonitorTitle'))}</h3>
          <button type="button" class="btn btn-sm btn-ghost" data-modal-close-btn>✕</button>
        </div>
        <p class="modal-desc">${esc(t('liveMonitorDesc'))}</p>

        ${
          !isTauriRuntime()
            ? `<div class="sidebar-tip">ℹ️ ${esc(t('liveTauriOnlyHint'))}</div>`
            : liveServer.running
            ? `<div class="live-qr-box">
                 <div class="live-qr-svg">${liveServer.qr_svg}</div>
                 <div class="live-qr-details">
                   <div class="live-status-pill">🟢 LIVE • ${esc(t('liveClientsCount', { n: liveServer.clients }))}</div>
                   <div class="live-hint">${esc(t('liveScanHint'))}</div>
                   <div class="live-url-row">
                     <code class="live-url-code">${esc(liveServer.url)}</code>
                     <button type="button" class="btn btn-sm" id="live-copy-url">Copy</button>
                   </div>
                   <div class="live-pin-box">
                     <span>${esc(t('livePinLabel'))}</span>
                     <strong class="live-pin-code">${esc(liveServer.pin)}</strong>
                   </div>
                   <button type="button" class="btn btn-danger" id="live-stop-btn" style="margin-top:6px;">${esc(t('liveStopBtn'))}</button>
                 </div>
               </div>`
            : `<div style="display:flex;justify-content:center;padding:14px 0;">
                 <button type="button" class="btn btn-primary" id="live-start-btn" style="padding:10px 18px;font-size:14px;">
                   ${icon('radio', 15)} ${esc(t('liveStartBtn'))}
                 </button>
               </div>`
        }

        <div class="modal-footer">
          <button type="button" class="btn" data-modal-close-btn>${esc(t('close'))}</button>
        </div>
      </div>
    </div>
  `;

  const startBtn = document.getElementById('live-start-btn');
  if (startBtn) {
    startBtn.addEventListener('click', async () => {
      try {
        liveServer = await window.__TAURI__.core.invoke('start_live_server', { port: 8787 });
        broadcastLiveState();
        render(store, new Set(['canvas']));
        openLiveMonitorModal();
      } catch (err) {
        showToast(String(err || 'Failed to start server'));
      }
    });
  }

  const stopBtn = document.getElementById('live-stop-btn');
  if (stopBtn) {
    stopBtn.addEventListener('click', async () => {
      try {
        liveServer = await window.__TAURI__.core.invoke('stop_live_server');
        render(store, new Set(['canvas']));
        openLiveMonitorModal();
      } catch {
        // ignore
      }
    });
  }

  const copyBtn = document.getElementById('live-copy-url');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(liveServer.url);
        showToast(t('copiedSuccess'));
      } catch {
        // ignore
      }
    });
  }
}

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
const elPrintRoot = document.getElementById('print-sheet-root');
const elYtPlayer = document.getElementById('yt-floating-player');

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// Crisp zero-dependency inline SVG icons (Lucide-style 16px)
const ICONS = {
  sidebar: '<rect x="3" y="3" width="18" height="18" rx="2"/><line x1="9" y1="3" x2="9" y2="21"/>',
  menu: '<line x1="4" y1="7" x2="20" y2="7"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="17" x2="20" y2="17"/>',
  chevDown: '<polyline points="6 9 12 15 18 9"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  radio: '<circle cx="12" cy="12" r="2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49m-8.48-.01a6 6 0 0 1 0-8.49m11.31-2.82a10 10 0 0 1 0 14.14m-14.14 0a10 10 0 0 1 0-14.14"/>',
  music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  undo: '<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/>',
  redo: '<path d="M21 7v6h-6"/><path d="M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3L21 13"/>',
  headphones: '<path d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  folder: '<path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/>',
  sliders: '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
  play: '<polygon points="6 4 20 12 6 20 6 4"/>',
  pause: '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>',
  stop: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
  skipForward: '<polygon points="5 4 15 12 5 20 5 4"/><line x1="19" y1="5" x2="19" y2="19"/>',
  search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
  plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  clipboard: '<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>',
  printer: '<polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/>',
  target: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/><line x1="12" y1="2" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="22"/><line x1="2" y1="12" x2="5" y2="12"/><line x1="19" y1="12" x2="22" y2="12"/>',
  minimize: '<polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/>',
  maximize: '<polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/>',
  volume: '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>',
  lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/>',
  mic: '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  returnPool: '<polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
};

function icon(name, size = 15) {
  const path = ICONS[name] || '';
  return `<svg class="svg-icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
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
  }, 2600);
}

function parseYouTubeUrl(rawUrl) {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`);
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    let videoId = '';

    if (host === 'youtu.be') {
      videoId = u.pathname.split('/').filter(Boolean)[0] || '';
    } else if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
      if (u.pathname === '/watch') {
        videoId = u.searchParams.get('v') || '';
      } else {
        const parts = u.pathname.split('/').filter(Boolean);
        if (['embed', 'shorts', 'live', 'v'].includes(parts[0]) && parts[1]) {
          videoId = parts[1];
        }
      }
    }

    if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return null;

    // Optional start timestamp (?t=90, ?t=1m30s, ?start=45)
    let startSec = 0;
    const tParam = u.searchParams.get('t') || u.searchParams.get('start') || '';
    if (/^\d+s?$/.test(tParam)) {
      startSec = parseInt(tParam, 10) || 0;
    } else if (tParam) {
      const m = tParam.match(/(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/i);
      if (m) {
        startSec = (parseInt(m[1] || '0', 10) * 3600) + (parseInt(m[2] || '0', 10) * 60) + parseInt(m[3] || '0', 10);
      }
    }

    return { videoId, startSec };
  } catch {
    return null;
  }
}

function openYouTubeEmbed({ videoId, startSec = 0, url = '', title = 'YouTube Reference' }) {
  if (!elYtPlayer || !videoId) return;
  const embedSrc = `https://www.youtube.com/embed/${encodeURIComponent(videoId)}?autoplay=1&rel=0${startSec > 0 ? `&start=${startSec}` : ''}`;
  const externalUrl = url || `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;

  elYtPlayer.classList.remove('hidden', 'collapsed');
  elYtPlayer.innerHTML = `
    <div class="yt-player-header">
      <div class="yt-player-title-wrap">
        <span class="yt-badge">▶ YT</span>
        <span class="yt-player-title" title="${esc(title)}">${esc(title)}</span>
      </div>
      <div class="yt-player-actions">
        <a class="yt-hdr-btn" href="${esc(externalUrl)}" target="_blank" rel="noopener noreferrer" title="Open on YouTube">↗</a>
        <button type="button" class="yt-hdr-btn" data-action="toggle-yt-collapse" title="Minimize / Expand">—</button>
        <button type="button" class="yt-hdr-btn yt-hdr-close" data-action="close-yt-embed" title="Close">✕</button>
      </div>
    </div>
    <div class="yt-player-frame-wrap">
      <iframe
        src="${esc(embedSrc)}"
        title="${esc(title)}"
        frameborder="0"
        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
        referrerpolicy="strict-origin-when-cross-origin"
        allowfullscreen></iframe>
    </div>
  `;
}

function closeYouTubeEmbed() {
  if (!elYtPlayer) return;
  elYtPlayer.classList.add('hidden');
  elYtPlayer.classList.remove('collapsed');
  elYtPlayer.innerHTML = '';
}

function getLinkMeta(url, label) {
  const lower = (url || '').toLowerCase();
  let tag = 'LINK';
  let kindClass = 'link-chip-default';
  let defaultLabel = 'Audio Link';
  const youtube = parseYouTubeUrl(url);

  if (youtube || lower.includes('youtube.com') || lower.includes('youtu.be')) {
    tag = 'YT';
    kindClass = 'link-chip-youtube';
    defaultLabel = 'YouTube';
  } else if (lower.includes('drive.google.com') || lower.includes('docs.google.com')) {
    tag = 'GD';
    kindClass = 'link-chip-cloud';
    defaultLabel = 'Google Drive';
  } else if (lower.includes('dropbox.com')) {
    tag = 'DB';
    kindClass = 'link-chip-cloud';
    defaultLabel = 'Dropbox';
  } else if (lower.includes('onedrive.live.com') || lower.includes('1drv.ms') || lower.includes('sharepoint.com')) {
    tag = 'OD';
    kindClass = 'link-chip-cloud';
    defaultLabel = 'OneDrive';
  } else if (lower.includes('icloud.com')) {
    tag = 'iC';
    kindClass = 'link-chip-cloud';
    defaultLabel = 'iCloud';
  } else if (lower.includes('soundcloud.com')) {
    tag = 'SC';
    kindClass = 'link-chip-cloud';
    defaultLabel = 'SoundCloud';
  }

  return {
    tag,
    kindClass,
    youtube,
    displayLabel: (label || '').trim() || defaultLabel,
  };
}

// ============================================================
// GRANULAR RENDERING
// ============================================================

function render(storeInstance, scopes = new Set(['all'])) {
  const t = createTranslator(store.ui.lang);
  document.documentElement.lang = store.ui.lang;
  document.documentElement.dataset.theme = store.ui.theme;
  elAppShell.classList.toggle('stage-zoom', store.ui.mode === 'show' && store.ui.stageZoom);

  const isAll = scopes.has('all');
  const computed = store.getComputedView();

  if (isAll || scopes.has('player') || scopes.has('canvas')) {
    player.ensureStandby();
  }
  if (isAll || scopes.has('topbar')) renderTopbar(t, computed);
  if (isAll || scopes.has('sidebar')) renderSidebar(t, computed);
  if (isAll || scopes.has('canvas')) renderCanvas(t, computed);
  if (isAll || scopes.has('multiselect')) renderMultiSelectBar(t);
  if (isAll || scopes.has('player')) renderPlayerDock(t, computed);
}

function getItemSummary(itemId, computed = null) {
  if (!itemId) return null;
  const view = computed || store.getComputedView();
  const entry = view.flatMap.get(itemId);
  if (!entry) {
    // Fallback to cached snapshot if user switched project/view while audio plays in background!
    if (player.state.activeItemId === itemId && player.state.activeSnapshot) {
      return {
        item: null,
        song: null,
        badge: player.state.activeSnapshot.badge,
        title: player.state.activeSnapshot.title,
        meta: player.state.activeSnapshot.meta,
        startOffsetSec: null,
        audioStatus: { playable: player.state.hasAudio, source: 'active', fileName: '' },
      };
    }
    return null;
  }

  const { item, songNumber, startOffsetSec } = entry;
  const artistMap = new Map((store.project.assets.artists || []).map((a) => [a.id, a.name]));
  const specMap = new Map((store.project.assets.specs || []).map((s) => [s.id, s.name]));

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
      startOffsetSec,
      meta: [
        artists.length ? artists.join(' + ') : '',
        specs.length ? specs.slice(0, 3).join(', ') : '',
        audioStatus.playable ? audioStatus.fileName.split('/').pop() : '',
      ]
        .filter(Boolean)
        .join(' • '),
      audioStatus,
    };
  }
  return {
    item,
    song: null,
    badge: item.type === 'mc' ? 'MC' : 'BRK',
    title: item.title || (item.type === 'mc' ? 'MC Segment' : 'Break / Changeover'),
    startOffsetSec,
    meta: (item.notes || '').split('\n')[0] || '',
    audioStatus: { playable: false, source: 'none', fileName: '' },
  };
}

// ============================================================
// TOPBAR (Clean 3-Zone Architecture)
// ============================================================

function renderTopbar(t, computed) {
  const { project, ui } = store;
  const { stats } = computed;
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

  const preflight = player.getPreflightStats();
  const missingCount = preflight.missing.length + preflight.bktWithoutAudio.length;

  const projectsMenuHtml =
    ui.openTopMenu === 'projects'
      ? `<div class="dropdown-menu dropdown-left">
          <div class="dropdown-section-label">${esc(t('switchProject'))}</div>
          <div class="dropdown-scroll-list">
            ${(store.savedProjects.length ? store.savedProjects : [project])
              .slice(0, 6)
              .map((p) => {
                const active = p.id === project.id;
                return `<button type="button" class="dropdown-item ${active ? 'active' : ''}" data-action="quick-switch-project" data-project-id="${esc(p.id)}">
                  <span class="dropdown-item-text">${esc(p.meta?.title || 'Untitled')}</span>
                  ${active ? `<span class="dropdown-check">${icon('check', 14)}</span>` : ''}
                </button>`;
              })
              .join('')}
          </div>
          <div class="dropdown-divider"></div>
          <button type="button" class="dropdown-item" data-action="open-projects">${icon('folder', 14)} <span>${esc(t('manageProjects'))}</span></button>
          <button type="button" class="dropdown-item" data-action="open-settings">${icon('settings', 14)} <span>${esc(t('projectSettings'))}</span></button>
          <button type="button" class="dropdown-item" data-action="quick-save-json">${icon('save', 14)} <span>${esc(t('saveFileBtn'))}</span></button>
        </div>`
      : '';

  const moreMenuHtml =
    ui.openTopMenu === 'more'
      ? `<div class="dropdown-menu dropdown-right">
          <button type="button" class="dropdown-item" data-action="open-settings">${icon('settings', 14)} <span>${esc(t('projectSettings'))}</span></button>
          <button type="button" class="dropdown-item" data-action="open-projects">${icon('folder', 14)} <span>${esc(t('projectsBtn'))}</span></button>
          <div class="dropdown-divider"></div>
          <div class="dropdown-control-row">
            <span>${esc(t('themeLabel'))}</span>
            <div class="mini-seg">
              <button type="button" class="${ui.theme === 'light' ? 'active' : ''}" data-action="set-theme" data-theme="light">${icon('sun', 13)} ${esc(t('themeLight'))}</button>
              <button type="button" class="${ui.theme === 'dark' ? 'active' : ''}" data-action="set-theme" data-theme="dark">${icon('moon', 13)} ${esc(t('themeDark'))}</button>
            </div>
          </div>
          <div class="dropdown-control-row">
            <span>${esc(t('langLabel'))}</span>
            <div class="mini-seg">
              <button type="button" class="${ui.lang === 'th' ? 'active' : ''}" data-action="set-lang" data-lang="th">ไทย</button>
              <button type="button" class="${ui.lang === 'en' ? 'active' : ''}" data-action="set-lang" data-lang="en">EN</button>
            </div>
          </div>
          <div class="dropdown-divider"></div>
          <div class="dropdown-section-label" style="display:flex;justify-content:space-between;align-items:center;">
            <span>${esc(t('appName'))}</span>
            <span style="font-family:var(--font-mono);opacity:0.85;">v${esc(APP_VERSION)}</span>
          </div>
        </div>`
      : '';

  elTopbar.innerHTML = `
    <div class="topbar-left">
      ${
        !isShowMode
          ? `<button class="btn btn-icon btn-ghost" data-action="toggle-sidebar" title="${esc(ui.sidebarCollapsed ? t('toggleSidebarShow') : t('toggleSidebarHide'))}">
              ${ui.sidebarCollapsed ? icon('menu', 16) : icon('sidebar', 16)}
            </button>`
          : ''
      }
      <div class="brand-badge" title="${esc(t('appName'))} v${esc(APP_VERSION)}">
        <img src="./icons/favicon.svg" alt="StageFlow" class="brand-badge-img" />
      </div>

      <div class="dropdown-anchor">
        <button type="button" class="project-switcher-btn ${ui.openTopMenu === 'projects' ? 'open' : ''}" data-action="toggle-top-menu" data-menu="projects" title="${esc(project.meta.title)}">
          <div class="project-heading">
            <div class="project-title">${esc(project.meta.title)}</div>
            <div class="project-subtitle">${esc(project.meta.subtitle || t('appSubtitle'))}</div>
          </div>
          <span class="switcher-caret">${icon('chevDown', 14)}</span>
        </button>
        ${projectsMenuHtml}
      </div>
    </div>

    <div class="topbar-center">
      <div class="mode-switcher">
        <button class="mode-btn ${!isShowMode ? 'active' : ''}" data-action="set-mode" data-mode="edit">
          ${icon('edit', 13)}
          <span>${esc(t('modeEdit'))}</span>
        </button>
        <button class="mode-btn show-btn ${isShowMode ? 'active' : ''}" data-action="set-mode" data-mode="show">
          ${icon('radio', 13)}
          <span>${esc(t('modeShow'))}</span>
        </button>
      </div>

      <button type="button" class="stat-pill stat-pill-btn ${overTarget ? 'warn' : ''}" data-action="open-settings" title="${esc(t('projectSettings'))}">
        <span class="stat-part">${icon('music', 13)} <strong>${stats.queuedSongs}</strong>${!isShowMode && stats.unplacedSongs > 0 ? `<span class="stat-muted">+${stats.unplacedSongs}</span>` : ''}</span>
        <span class="stat-sep">•</span>
        <span class="stat-part">${icon('clock', 13)} <strong>${esc(formatSecToHuman(stats.totalSec, ui.lang))}</strong><span class="stat-muted">/${esc(formatSecToHuman(targetSec, ui.lang))}</span>${stats.estimatedEnd ? `<span class="stat-end">→ ${esc(stats.estimatedEnd)}</span>` : ''}</span>
      </button>
    </div>

    <div class="topbar-actions">
      <button class="btn btn-compact" data-action="open-audio-manager" title="${esc(folderBtnTitle)}">
        <span class="folder-status-dot ${folderDotClass}"></span>
        ${icon('headphones', 14)}
        <span class="btn-label-md">${esc(t('audioFolderBtn'))}</span>
        ${missingCount > 0 ? `<span class="mini-warn-badge" title="${esc(t('preflightMissing', { n: missingCount }))}">${missingCount}</span>` : ''}
      </button>

      <button class="btn btn-primary btn-compact" data-action="open-export" title="${esc(t('exportBtn'))}">
        ${icon('download', 14)}
        <span>${esc(t('exportBtn'))}</span>
      </button>

      <div class="dropdown-anchor">
        <button type="button" class="btn btn-icon ${ui.openTopMenu === 'more' ? 'active-menu' : ''}" data-action="toggle-top-menu" data-menu="more" title="${esc(t('moreMenu'))}">
          ${icon('more', 16)}
        </button>
        ${moreMenuHtml}
      </div>
    </div>
  `;
}

// ============================================================
// SIDEBAR (Streamlined Asset Pool)
// ============================================================

function renderSidebar(t, computed) {
  const { project, ui } = store;
  const shouldHide = Boolean(ui.sidebarCollapsed) || ui.mode === 'show';
  elSidebar.classList.toggle('collapsed', shouldHide);
  if (shouldHide) {
    elSidebar.innerHTML = '';
    return;
  }

  const placedIds = computed.placedSongIds;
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
  let isEmptyList = false;

  if (ui.activeTab === 'songs') {
    const songs = project.assets.songs.filter((s) => {
      if (!ui.showPlacedSongs && placedIds.has(s.id)) return false;
      if (q && !s.title.toLowerCase().includes(q)) return false;
      return true;
    });

    if (songs.length === 0) {
      isEmptyList = true;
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
                  ${artistNames.length ? `<span>${esc(artistNames.join(', '))}</span>` : ''}
                </div>
              </div>
              ${
                !isPlaced
                  ? `<button class="btn btn-sm btn-ghost" data-action="quick-place-song" data-song-id="${esc(song.id)}" title="Add to last section">${icon('plus', 13)}</button>`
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
    isEmptyList = filtered.length === 0;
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

  // Preserve search focus & scroll position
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
      <form class="inline-add-form" id="quick-add-asset-form">
        <input class="input" id="quick-add-asset-input" type="text" placeholder="${esc(placeholderMap[ui.activeTab])}" autocomplete="off" />
        <button class="btn" type="submit">${esc(t('addBtn'))}</button>
      </form>
      <div class="sidebar-search-row">
        <div class="search-input-wrap">
          <span class="search-icon">${icon('search', 13)}</span>
          <input class="input input-with-icon" id="asset-search-input" type="search" value="${esc(ui.assetSearch)}" placeholder="${esc(t('searchAssets'))}" />
        </div>
        ${
          ui.activeTab === 'songs'
            ? `<button class="btn btn-primary btn-sm" data-action="open-bulk-paste" title="${esc(t('bulkPasteTitle'))}">${icon('clipboard', 13)} <span>${esc(t('bulkPasteBtn'))}</span></button>`
            : ''
        }
      </div>
      ${
        ui.activeTab === 'songs'
          ? `<label class="checkbox-row">
              <input type="checkbox" id="toggle-show-placed" ${ui.showPlacedSongs ? 'checked' : ''} />
              <span>${esc(t('showPlacedSongs'))} (${placedIds.size})</span>
            </label>`
          : ''
      }
      ${
        isEmptyList
          ? `<div class="sidebar-tip">${esc(ui.activeTab === 'songs' ? t('dragSongTip') : t('dragTagTip'))}</div>`
          : ''
      }
    </div>

    <div class="asset-list">${listHtml}</div>
  `;

  const newList = elSidebar.querySelector('.asset-list');
  if (newList) newList.scrollTop = savedListScroll;

  if (wasSearchFocused) {
    const newInput = document.getElementById('asset-search-input');
    if (newInput) {
      newInput.focus();
      if (searchCursor !== null) newInput.setSelectionRange(searchCursor, searchCursor);
    }
  }
}

// ============================================================
// CANVAS & CUE-SHEET TABLE (Sticky Header + Search + Real Role Views)
// ============================================================

function itemMatchesRoleAndSearch(item, song, ui, artistMap, musicianMap, specMap) {
  // 1. Role filter
  if (ui.roleView === 'mc' && item.type !== 'mc' && item.type !== 'break') return false;
  if (ui.roleView === 'artist') {
    if (item.type !== 'song') return false;
    if (ui.artistFilterId !== 'all' && (!song || !(song.artistIds || []).includes(ui.artistFilterId))) {
      return false;
    }
  }

  // 2. Canvas quick search filter
  const q = (ui.canvasSearch || '').trim().toLowerCase();
  if (!q) return true;

  if (item.type === 'song' && song) {
    if ((song.title || '').toLowerCase().includes(q)) return true;
    if ((song.notes || '').toLowerCase().includes(q)) return true;
    if ((song.audioFileName || '').toLowerCase().includes(q)) return true;
    if ((song.artistIds || []).some((id) => (artistMap.get(id)?.name || '').toLowerCase().includes(q))) return true;
    if ((song.musicianIds || []).some((id) => (musicianMap.get(id)?.name || '').toLowerCase().includes(q))) return true;
    if ((song.specIds || []).some((id) => (specMap.get(id)?.name || '').toLowerCase().includes(q))) return true;
    return false;
  }

  if ((item.title || '').toLowerCase().includes(q)) return true;
  if ((item.notes || '').toLowerCase().includes(q)) return true;
  return false;
}

function isItemOnAir(itemId) {
  if (!itemId || player.state.activeItemId !== itemId) return false;
  return ['loading', 'playing', 'paused', 'fading', 'live_cue'].includes(player.state.status);
}

function renderStandbyPreloadPillHtml(t) {
  const st = player.state.standbyPreloadState;
  if (st === 'ready') {
    return `<span class="preloaded-pill ready">${esc(t('standbyReadyBadge'))}</span>`;
  }
  if (st === 'loading') {
    return `<span class="preloaded-pill loading">LOADING...</span>`;
  }
  if (st === 'error') {
    return `<button type="button" class="preloaded-pill error" data-action="retry-standby-preload" title="${esc(player.state.standbyPreloadError || '')}">ERROR • Retry</button>`;
  }
  return '';
}

function getScheduleVarianceBadge(activeSummary, t) {
  if (!activeSummary || activeSummary.startOffsetSec === null || activeSummary.startOffsetSec === undefined) {
    return '';
  }
  const plannedClock = addSecondsToClock(store.project.meta.startTime, activeSummary.startOffsetSec);
  const plannedMin = clockToMinutesOfDay(plannedClock);
  if (plannedMin === null) return '';

  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  let diff = nowMin - plannedMin;
  // Handle midnight rollover nicely
  if (diff < -720) diff += 1440;
  if (diff > 720) diff -= 1440;
  // Only show variance if within +-4 hours of show window (avoid confusing variance during daytime prep)
  if (Math.abs(diff) > 240) return '';

  if (Math.abs(diff) <= 1) {
    return `<span class="variance-pill on-time">${esc(t('onSchedule'))}</span>`;
  }
  if (diff > 1) {
    return `<span class="variance-pill behind">${esc(t('behindSchedule', { m: diff }))}</span>`;
  }
  return `<span class="variance-pill ahead">${esc(t('aheadSchedule', { m: Math.abs(diff) }))}</span>`;
}

function renderCanvas(t, computed) {
  const { project, ui } = store;
  const artistMap = new Map((project.assets.artists || []).map((a) => [a.id, a]));
  const musicianMap = new Map((project.assets.musicians || []).map((m) => [m.id, m]));
  const specMap = new Map((project.assets.specs || []).map((s) => [s.id, s]));
  const flatMap = computed.flatMap;

  const roleTabs = [
    { id: 'all', label: t('viewAll') },
    { id: 'mc', label: t('viewMC') },
    { id: 'tech', label: t('viewTech') },
    { id: 'artist', label: t('viewArtist') },
  ];

  const isShowMode = ui.mode === 'show';

  // Real Role-Specific Column Visibility!
  const showArtistsCol = ui.roleView === 'all' || ui.roleView === 'artist';
  const showBandCol = ui.roleView === 'all' || ui.roleView === 'tech' || ui.roleView === 'artist';
  const showTechCol = ui.roleView === 'all' || ui.roleView === 'tech';
  const showBktCol = ui.roleView === 'all' || ui.roleView === 'tech';
  const totalCols =
    4 +
    (showArtistsCol ? 1 : 0) +
    (showBandCol ? 1 : 0) +
    (showTechCol ? 1 : 0) +
    (showBktCol ? 1 : 0) +
    1;

  const activeSummary = getItemSummary(player.state.activeItemId, computed);
  const standbySummary = getItemSummary(player.state.standbyItemId, computed);
  const nowClockStr = new Date().toLocaleTimeString('en-GB', { hour12: false });
  const varianceHtml = getScheduleVarianceBadge(activeSummary, t);
  const isPlayingAudio = player.state.hasAudio && player.state.status === 'playing';
  const isFadingToTarget = player.state.status === 'fading' && Boolean(player.state.fadeTargetSnapshot);
  const fadeTargetLabel = isFadingToTarget
    ? `FADING → ${player.state.fadeTargetSnapshot.badge} ${player.state.fadeTargetSnapshot.title}`
    : '';

  const showBannerHtml = isShowMode
    ? `
      <div class="show-console-banner" id="show-console-banner">
        <div class="show-clock-box">
          <div class="show-clock-time" id="live-wall-clock">${esc(nowClockStr)}</div>
          <div class="show-stopwatch-row">
            <span class="show-stopwatch-lbl">${esc(t('showStopwatchLabel'))}</span>
            <strong class="show-stopwatch-val" id="live-show-stopwatch">${esc(formatHHMMSS(player.state.showElapsedSec))}</strong>
            <button type="button" class="clock-mini-btn" data-action="toggle-show-clock" title="${esc(player.state.showClockRunning ? t('showClockPause') : t('showClockStart'))}">${player.state.showClockRunning ? '⏸' : '▶'}</button>
            <button type="button" class="clock-mini-btn" data-action="reset-show-clock" title="${esc(t('showClockReset'))}">↺</button>
          </div>
          <div class="show-clock-sub" id="live-schedule-variance">${varianceHtml || esc(t('showBannerLocked').split('(')[0].trim())}</div>
        </div>

        <div class="show-cue-box on-air">
          <div class="show-cue-label-row">
            <span class="show-cue-label">${isFadingToTarget ? `● ${esc(fadeTargetLabel)}` : `● ${esc(t('onAirLabel'))}`}</span>
            <div style="display:flex;align-items:center;gap:5px;">
              <button type="button" class="btn-mini-eq ${liveServer.running ? 'live-on' : ''}" data-action="open-live-monitor" title="${esc(t('liveMonitorTitle'))}">
                ${icon('radio', 12)} ${esc(t('liveMonitorBtn'))}${liveServer.running ? ` • ${liveServer.clients}` : ''}
              </button>
              ${
                player.state.activeSongId
                  ? `<button type="button" class="btn-mini-eq" data-action="open-eq" data-song-id="${esc(player.state.activeSongId)}">${icon('sliders', 12)} EQ</button>`
                  : ''
              }
            </div>
          </div>
          <div class="show-cue-title">${activeSummary ? `${esc(activeSummary.badge)} ${esc(activeSummary.title)}` : esc(t('noActiveCue'))}</div>
          <div class="show-cue-meta">${activeSummary ? esc(activeSummary.meta || t('liveCueBadge')) : ''}</div>
        </div>

        <div class="show-cue-box standby ${isFadingToTarget ? 'is-fade-locked' : ''}">
          <div class="show-cue-label-row">
            <span class="show-cue-label">◎ ${isFadingToTarget ? 'LOCKED TARGET' : esc(t('standbyLabel'))}</span>
            ${renderStandbyPreloadPillHtml(t)}
          </div>
          <div class="show-cue-title">${standbySummary ? `${esc(standbySummary.badge)} ${esc(standbySummary.title)}` : '—'}</div>
          <div class="show-cue-meta">${standbySummary ? esc(standbySummary.meta) : ''}</div>
        </div>

        <div class="show-go-stack">
          <button class="btn-go-live ${(isPlayingAudio && player.state.safeGoLock) || player.isFadeLocked() ? 'is-locked' : ''}" data-action="player-go" ${!standbySummary || player.isFadeLocked() ? 'disabled' : ''}>
            <span class="go-main-text">${icon('play', 15)} ${esc(t('goBtn'))}</span>
            <span class="go-sub-text">${standbySummary ? esc(standbySummary.badge) : ''}</span>
          </button>
          ${
            isPlayingAudio && standbySummary && !player.isFadeLocked()
              ? (() => {
                  const fadeReady = player.isStandbyReadyForFadeGo(player.state.standbyItemId).ready;
                  const fadeTitle = fadeReady
                    ? t('fadeAndGoBtn')
                    : player.state.standbyPreloadError || 'รอเพลงถัดไปโหลดพร้อม (PRELOADED)';
                  return `<button class="btn-fade-go" data-action="player-fade-go" ${fadeReady ? '' : 'disabled'} title="${esc(fadeTitle)}">${esc(t('fadeAndGoBtn'))} (${player.state.fadeDurationSec}s)</button>`;
                })()
              : ''
          }
        </div>
      </div>
    `
    : '';

  const hasSearch = Boolean((ui.canvasSearch || '').trim());
  let totalVisibleRows = 0;

  const tableBodiesHtml = project.sections
    .map((sec, secIdx) => {
      let secSongs = 0;
      let secSec = 0;
      for (const it of sec.items) {
        const meta = flatMap.get(it.id);
        if (it.type === 'song') secSongs += 1;
        if (meta?.durationSec) secSec += meta.durationSec;
      }

      const visibleItems = sec.items.filter((it) => {
        const song = it.type === 'song' ? store.getSongById(it.songId) : null;
        return itemMatchesRoleAndSearch(it, song, ui, artistMap, musicianMap, specMap);
      });
      totalVisibleRows += visibleItems.length;

      if (hasSearch && visibleItems.length === 0) {
        return '';
      }

      const sectionHeaderRow = `
        <tr class="section-row" style="--sec-color:${esc(sec.color)}" data-section-id="${esc(sec.id)}">
          <td colspan="${totalCols}">
            <div class="section-row-inner">
              <div class="section-header-left">
                <button class="collapse-btn" data-action="toggle-section-collapse" data-section-id="${esc(sec.id)}">
                  ${sec.collapsed ? '▸' : '▾'}
                </button>
                ${
                  !isShowMode
                    ? `<span class="color-dot" style="background:${esc(sec.color)};cursor:pointer;width:11px;height:11px" data-action="cycle-section-color" data-section-id="${esc(sec.id)}" title="${esc(t('sectionColor'))}"></span>`
                    : `<span class="color-dot" style="background:${esc(sec.color)};width:11px;height:11px"></span>`
                }
                <input class="section-title-input" type="text" value="${esc(sec.title)}" ${isShowMode ? 'readonly' : ''} data-edit-section-title="${esc(sec.id)}" />
              </div>

              <div class="section-meta">
                <span>${secSongs} ${esc(t('sectionSongsCount'))}</span>
                ${secSec > 0 ? `<span>• ${esc(formatSecToHuman(secSec, ui.lang))}</span>` : ''}
                ${
                  !isShowMode
                    ? `<div class="section-action-btns">
                        <button class="btn btn-sm btn-ghost" data-action="add-mc-in-section" data-section-id="${esc(sec.id)}" title="${esc(t('addMCBtn'))}">${icon('mic', 13)}</button>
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

      if (sec.collapsed && !hasSearch) {
        return `<tbody data-section-id="${esc(sec.id)}">${sectionHeaderRow}</tbody>`;
      }

      const itemsHtml =
        visibleItems.length === 0
          ? `<tr class="empty-section-row" data-section-dropzone="${esc(sec.id)}"><td colspan="${totalCols}">${esc(t('dropHereHint'))}</td></tr>`
          : visibleItems
              .map((item) => {
                const meta = flatMap.get(item.id);
                const clock = addSecondsToClock(project.meta.startTime, meta.startOffsetSec);
                const isSelected = !isShowMode && ui.selectedItemIds.has(item.id);
                const isOnAir = isItemOnAir(item.id);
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
                  const isThisPlaying =
                    isOnAir &&
                    player.state.hasAudio &&
                    (player.state.status === 'playing' || player.state.status === 'fading');

                  const eqActive = hasActiveEqModification(song.audioEq);
                  const tuneBadge = formatTuneBadge(song.audioTune);
                  const volPct = Math.round((song.audioVolume ?? 1) * 100);
                  const hasCustomDsp = eqActive || Boolean(tuneBadge) || volPct !== 100;
                  const dspLabel = [
                    tuneBadge,
                    eqActive ? 'EQ' : '',
                    volPct !== 100 ? `${volPct}%` : '',
                  ]
                    .filter(Boolean)
                    .join(' · ');

                  const isAssignOpen = !isShowMode && ui.openAssignItemId === item.id;
                  const isLinkOpen = !isShowMode && ui.openLinkItemId === item.id;
                  const isAudioOpen = !isShowMode && ui.openAudioItemId === item.id;

                  let audioChipHtml = '';
                  if (audioStatus.playable) {
                    const shortName = audioStatus.fileName.split('/').pop();
                    audioChipHtml = `
                      <span class="audio-chip ${isThisPlaying ? 'playing' : ''}" title="${esc(audioStatus.fileName)} (${esc(audioStatus.source === 'folder' ? t('audioSourceFolder') : t('audioSourceBlob'))})">
                        <button type="button" class="audio-play-mini" data-action="play-cue-item" data-item-id="${esc(item.id)}" title="${esc(t('playCueBtn'))}">
                          ${isThisPlaying ? '⏸' : '▶'}
                        </button>
                        <span class="audio-file-name">${esc(shortName)}</span>
                        ${
                          !isShowMode
                            ? `<button type="button" class="chip-remove" data-action="detach-song-audio" data-song-id="${esc(song.id)}">×</button>`
                            : ''
                        }
                      </span>
                    `;
                  } else if (audioStatus.source === 'needs_permission' || audioStatus.source === 'missing') {
                    const shortName = audioStatus.fileName.split('/').pop();
                    audioChipHtml = `
                      <span class="audio-chip warn" title="${esc(audioStatus.source === 'needs_permission' ? t('audioNeedsPerm') : t('audioMissingFile'))}">
                        <button type="button" class="audio-play-mini" data-action="open-audio-manager">${icon('lock', 10)}</button>
                        <span class="audio-file-name">${esc(shortName)}</span>
                        ${
                          !isShowMode
                            ? `<button type="button" class="chip-remove" data-action="detach-song-audio" data-song-id="${esc(song.id)}">×</button>`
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
                                ? `<input type="checkbox" class="cue-checkbox" data-action="toggle-select" data-item-id="${esc(item.id)}" ${isSelected ? 'checked' : ''} />
                                   <span class="drag-grip">⋮⋮</span>`
                                : ''
                            }
                            <span class="cue-number">${esc(t('songNumberPrefix'))}${meta.songNumber}</span>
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
                                      ${!isShowMode ? `<button class="chip-remove" data-action="remove-song-tag" data-song-id="${esc(song.id)}" data-category="artists" data-asset-id="${esc(a.id)}">×</button>` : ''}
                                    </span>
                                  `
                                  )
                                  .join('')}
                                ${!isShowMode ? `<button class="cell-add-mini" data-action="toggle-assign-popover" data-item-id="${esc(item.id)}">+</button>` : ''}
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
                                      ${!isShowMode ? `<button class="chip-remove" data-action="remove-song-tag" data-song-id="${esc(song.id)}" data-category="musicians" data-asset-id="${esc(m.id)}">×</button>` : ''}
                                    </span>
                                  `
                                  )
                                  .join('')}
                                ${!isShowMode ? `<button class="cell-add-mini" data-action="toggle-assign-popover" data-item-id="${esc(item.id)}">+</button>` : ''}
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
                                      ${!isShowMode ? `<button class="chip-remove" data-action="remove-song-tag" data-song-id="${esc(song.id)}" data-category="specs" data-asset-id="${esc(s.id)}">×</button>` : ''}
                                    </span>
                                  `
                                  )
                                  .join('')}
                                ${!isShowMode ? `<button class="cell-add-mini" data-action="toggle-assign-popover" data-item-id="${esc(item.id)}">+</button>` : ''}
                              </div>
                            </td>`
                          : ''
                      }

                      ${
                        showBktCol
                          ? `<td class="col-bkt">
                              <div class="links-area">
                                ${audioChipHtml}
                                ${
                                  hasCustomDsp
                                    ? `<button type="button" class="dsp-badge-btn active" data-action="open-eq" data-song-id="${esc(song.id)}" title="${esc(t('eqTitle'))}">
                                        ${icon('sliders', 11)} <span>${esc(dspLabel)}</span>
                                      </button>`
                                    : ''
                                }
                                ${links
                                  .map((lnk) => {
                                    const lm = getLinkMeta(lnk.url, lnk.label);
                                    if (lm.youtube) {
                                      return `
                                        <span class="link-chip ${lm.kindClass}">
                                          <button type="button" class="link-yt-play-btn"
                                                  data-action="open-yt-embed"
                                                  data-yt-id="${esc(lm.youtube.videoId)}"
                                                  data-yt-start="${lm.youtube.startSec || 0}"
                                                  data-yt-url="${esc(lnk.url)}"
                                                  data-yt-title="${esc(song.title)} — ${esc(lm.displayLabel)}"
                                                  title="Play YouTube in-app: ${esc(lnk.url)}">
                                            <span class="link-tag-pill">▶ ${lm.tag}</span>
                                            <span>${esc(lm.displayLabel)}</span>
                                          </button>
                                          <a class="link-ext-btn" href="${esc(lnk.url)}" target="_blank" rel="noopener noreferrer" title="${esc(t('openLink'))}">↗</a>
                                          ${!isShowMode ? `<button class="chip-remove" data-action="remove-song-link" data-song-id="${esc(song.id)}" data-link-id="${esc(lnk.id)}">×</button>` : ''}
                                        </span>
                                      `;
                                    }
                                    return `
                                      <span class="link-chip ${lm.kindClass}">
                                        <a href="${esc(lnk.url)}" target="_blank" rel="noopener noreferrer" title="${esc(t('openLink'))}: ${esc(lnk.url)}">
                                          <span class="link-tag-pill">${lm.tag}</span>
                                          <span>${esc(lm.displayLabel)}</span>
                                          <span class="link-ext">↗</span>
                                        </a>
                                        ${!isShowMode ? `<button class="chip-remove" data-action="remove-song-link" data-song-id="${esc(song.id)}" data-link-id="${esc(lnk.id)}">×</button>` : ''}
                                      </span>
                                    `;
                                  })
                                  .join('')}
                                ${
                                  !isShowMode
                                    ? `<div class="cell-chips-row">
                                        <button class="cell-add-mini" data-action="toggle-audio-popover" data-item-id="${esc(item.id)}">${icon('music', 11)} ${esc(t('attachAudioBtn'))}</button>
                                        <button class="cell-add-mini" data-action="open-eq" data-song-id="${esc(song.id)}">${icon('sliders', 11)} ${esc(t('eqBtn'))}</button>
                                        <button class="cell-add-mini" data-action="toggle-link-popover" data-item-id="${esc(item.id)}">${esc(t('addLinkBtn'))}</button>
                                      </div>`
                                    : audioStatus.playable && !hasCustomDsp
                                    ? `<button type="button" class="dsp-badge-btn" data-action="open-eq" data-song-id="${esc(song.id)}">${icon('sliders', 11)} EQ</button>`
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

                      <td class="col-actions">
                        <div class="cue-row-actions">
                          ${
                            isShowMode
                              ? `<button class="btn btn-sm btn-primary" data-action="play-cue-item" data-item-id="${esc(item.id)}" title="${esc(t('playCueBtn'))}">${icon('play', 12)}</button>
                                 <button class="btn btn-sm btn-ghost" data-action="set-standby-item" data-item-id="${esc(item.id)}" title="${esc(t('setStandbyBtn'))}">◎</button>`
                              : `<button class="btn btn-sm btn-ghost" data-action="toggle-assign-popover" data-item-id="${esc(item.id)}" title="${esc(t('assignTagBtn'))}">${icon('plus', 13)}</button>
                                 <button class="btn btn-sm btn-ghost" data-action="return-to-pool" data-item-id="${esc(item.id)}" title="${esc(t('returnToPool'))}">${icon('returnPool', 13)}</button>`
                          }
                        </div>
                      </td>
                    </tr>
                  `;

                  const folderFiles = isAudioOpen ? player.getFolderFileNames() : [];
                  const popoverRow =
                    isAssignOpen || isLinkOpen || isAudioOpen
                      ? `<tr class="popover-row">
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
                                      ${icon('music', 13)} ${esc(t('pickSingleAudioBtn'))}
                                    </button>
                                    <button type="button" class="btn btn-sm" data-action="open-eq" data-song-id="${esc(song.id)}">
                                      ${icon('sliders', 13)} ${esc(t('eqTitle'))}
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
                                        : `<button type="button" class="btn btn-sm" data-action="open-audio-manager">${icon('folder', 13)} ${esc(t('linkFolderBtn'))}</button>`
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
                              ? `<input type="checkbox" class="cue-checkbox" data-action="toggle-select" data-item-id="${esc(item.id)}" ${isSelected ? 'checked' : ''} />
                                 <span class="drag-grip">⋮⋮</span>`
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

                    <td class="col-actions">
                      <div class="cue-row-actions">
                        ${
                          isShowMode
                            ? `<button class="btn btn-sm btn-primary" data-action="play-cue-item" data-item-id="${esc(item.id)}" title="${esc(t('playCueBtn'))}">${icon('play', 12)}</button>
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

  const finalBodiesHtml =
    hasSearch && totalVisibleRows === 0
      ? `<tbody><tr class="empty-section-row"><td colspan="${totalCols}">${esc(t('noSearchMatches'))}</td></tr></tbody>`
      : tableBodiesHtml;

  // Preserve scroll & canvas search focus
  const prevTableWrap = elCanvas.querySelector('.table-scroll-wrap');
  const savedScrollTop = prevTableWrap ? prevTableWrap.scrollTop : 0;
  const savedScrollLeft = prevTableWrap ? prevTableWrap.scrollLeft : 0;
  const activeEl = document.activeElement;
  const wasCanvasSearchFocused = activeEl && activeEl.id === 'canvas-search-input';
  const canvasSearchCursor = wasCanvasSearchFocused ? activeEl.selectionStart : null;

  elCanvas.innerHTML = `
    ${showBannerHtml}

    <div class="canvas-toolbar">
      <div class="canvas-toolbar-left">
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

        <div class="canvas-search-wrap">
          <span class="search-icon">${icon('search', 13)}</span>
          <input class="input input-with-icon canvas-search-input" id="canvas-search-input" type="search" value="${esc(ui.canvasSearch)}" placeholder="${esc(t('searchCanvasPlaceholder'))}" />
          ${
            hasSearch
              ? `<button type="button" class="search-clear-btn" data-action="clear-canvas-search" title="${esc(t('clearSearch'))}">×</button>`
              : ''
          }
        </div>
      </div>

      ${
        !isShowMode
          ? `<div class="canvas-actions">
              <div class="btn-group-tight">
                <button class="btn btn-sm btn-icon" data-action="undo" ${store.history.length === 0 ? 'disabled' : ''} title="${esc(t('undo'))} (Ctrl/Cmd+Z)">${icon('undo', 14)}</button>
                <button class="btn btn-sm btn-icon" data-action="redo" ${store.future.length === 0 ? 'disabled' : ''} title="${esc(t('redo'))} (Ctrl/Cmd+Shift+Z)">${icon('redo', 14)}</button>
              </div>
              <span class="toolbar-divider"></span>
              <button class="btn btn-sm" data-action="add-section">${esc(t('addSectionBtn'))}</button>
              <button class="btn btn-sm" data-action="add-mc">${esc(t('addMCBtn'))}</button>
              <button class="btn btn-sm" data-action="add-break">${esc(t('addBreakBtn'))}</button>
              <button class="btn btn-sm btn-ghost" data-action="expand-all" title="${esc(t('expandAll'))}">⊞</button>
              <button class="btn btn-sm btn-ghost" data-action="collapse-all" title="${esc(t('collapseAll'))}">⊟</button>
            </div>`
          : `<div class="canvas-actions">
              <label class="checkbox-row toolbar-toggle">
                <input type="checkbox" id="toggle-stage-zoom" ${ui.stageZoom ? 'checked' : ''} />
                <span>${esc(t('stageZoomLabel'))}</span>
              </label>
              <button class="btn btn-sm btn-ghost" data-action="expand-all" title="${esc(t('expandAll'))}">⊞</button>
              <button class="btn btn-sm btn-ghost" data-action="collapse-all" title="${esc(t('collapseAll'))}">⊟</button>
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
              ${showArtistsCol ? `<th class="col-artists">${esc(t('colArtists'))}</th>` : ''}
              ${showBandCol ? `<th class="col-band">${esc(t('colBand'))}</th>` : ''}
              ${showTechCol ? `<th class="col-tech">${esc(t('colTech'))}</th>` : ''}
              ${showBktCol ? `<th class="col-bkt">${esc(t('colBkt'))}</th>` : ''}
              <th class="col-time">${esc(t('colTime'))}</th>
              <th class="col-notes">${esc(t('colNotes'))}</th>
              <th class="col-actions"></th>
            </tr>
          </thead>
          ${finalBodiesHtml}
        </table>
      </div>
    </div>
  `;

  const newTableWrap = elCanvas.querySelector('.table-scroll-wrap');
  if (newTableWrap) {
    newTableWrap.scrollTop = savedScrollTop;
    newTableWrap.scrollLeft = savedScrollLeft;
  }

  if (wasCanvasSearchFocused) {
    const inp = document.getElementById('canvas-search-input');
    if (inp) {
      inp.focus();
      if (canvasSearchCursor !== null) inp.setSelectionRange(canvasSearchCursor, canvasSearchCursor);
    }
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
    <div class="assign-popover">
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
    <button class="btn btn-sm" data-action="remove-selected">${icon('returnPool', 13)} ${esc(t('removeSelectedToPool'))}</button>
    <button class="btn btn-sm" data-action="clear-selection">${esc(t('clearSelection'))}</button>
  `;
}

// ============================================================
// PLAYER DOCK & FLOATING MINI-PLAYER (Background Uninterrupted + Zero Slider Drop)
// ============================================================

function formatRemainingInfo(elapsed, duration, isPlaying, t) {
  if (duration <= 0) {
    return { text: '--:--', cls: '' };
  }
  const diff = duration - elapsed;
  if (diff < -0.5) {
    // OVERTIME!
    const overSec = Math.abs(diff);
    return {
      text: `+${formatPlayerTime(overSec)} ${t('overtimeBadge')}`,
      cls: 'overtime',
    };
  }
  const remaining = Math.max(0, diff);
  let cls = '';
  if (isPlaying) {
    if (remaining <= 10) cls = 'danger';
    else if (remaining <= 30) cls = 'warn';
  }
  return {
    text: `-${formatPlayerTime(remaining)}`,
    cls,
  };
}

function renderPlayerDock(t = createTranslator(store.ui.lang), computed = null) {
  const ps = player.state;
  const shouldShow = store.ui.mode === 'show' || ps.activeItemId !== null;
  // Auto behavior: Floating Mini-Player in Edit Mode, Full Deck in Show Mode (user can toggle anytime)
  const showFloatingMini =
    shouldShow &&
    (store.ui.playerCollapsed === null ? store.ui.mode !== 'show' : Boolean(store.ui.playerCollapsed));

  elAppShell.classList.toggle('has-player', shouldShow && !showFloatingMini);
  elPlayerDock.classList.toggle('is-floating-mini', showFloatingMini);

  if (!shouldShow) {
    elPlayerDock.classList.add('hidden');
    elPlayerDock.innerHTML = '';
    stopVuLoop();
    return;
  }

  elPlayerDock.classList.remove('hidden');
  const active = getItemSummary(ps.activeItemId, computed);
  const isPlaying = ps.status === 'playing' || ps.status === 'live_cue' || ps.status === 'fading';
  const duration = ps.duration > 0 ? ps.duration : 0;
  const elapsed = ps.currentTime || 0;
  const rem = formatRemainingInfo(elapsed, duration, isPlaying, t);

  const activeSong = ps.activeSongId ? store.getSongById(ps.activeSongId) : null;
  const eqActive = activeSong ? hasActiveEqModification(activeSong.audioEq) : false;

  const fadeTargetPill =
    ps.status === 'fading' && ps.fadeTargetSnapshot
      ? `FADING → ${esc(ps.fadeTargetSnapshot.badge)} ${esc(ps.fadeTargetSnapshot.title)}`
      : 'FADING...';

  const statusTag =
    ps.status === 'fading'
      ? `<span class="live-pill standby">${fadeTargetPill}</span>`
      : ps.status === 'playing'
      ? '<span class="live-pill on-air">PLAYING</span>'
      : ps.status === 'live_cue'
      ? '<span class="live-pill on-air">LIVE CUE</span>'
      : ps.status === 'ended'
      ? '<span class="live-pill standby">ENDED • READY NEXT</span>'
      : ps.status === 'paused'
      ? '<span class="live-pill standby">PAUSED</span>'
      : '';

  if (showFloatingMini) {
    elPlayerDock.innerHTML = `
      <div class="mini-player-inner">
        <div class="mini-player-top">
          <div class="mini-status-dot ${isPlaying ? 'live' : ''}"></div>
          <button type="button" class="mini-track-jump" data-action="jump-to-active-cue" title="${esc(t('miniPlayerJump'))}">
            <span class="mini-track-badge">${active ? esc(active.badge) : '♪'}</span>
            <span class="mini-track-name">${active ? esc(active.title) : esc(t('noActiveCue'))}</span>
          </button>
          <span class="mini-remaining ${rem.cls}" id="player-remaining-readout">${esc(rem.text)}</span>
        </div>

        <div class="mini-progress-bar">
          <div class="mini-progress-fill" id="mini-progress-fill" style="width:${duration > 0 ? Math.min(100, (elapsed / duration) * 100).toFixed(1) : 0}%"></div>
        </div>

        <div class="mini-player-controls">
          <div class="mini-vu-wrap" title="Output Level">
            <div class="vu-meter-track mini"><div class="vu-meter-fill" id="vu-meter-fill"></div></div>
          </div>

          <div class="mini-btn-group">
            <button type="button" class="deck-btn deck-btn-sm deck-btn-play" data-action="player-toggle" title="${isPlaying ? esc(t('pauseBtn')) : esc(t('playBtn'))}">
              ${isPlaying ? icon('pause', 13) : icon('play', 13)}
            </button>
            <button type="button" class="deck-btn deck-btn-sm deck-btn-fade" data-action="player-fade" ${!ps.hasAudio || !isPlaying ? 'disabled' : ''} title="${esc(t('fadeOutBtn'))} (${ps.fadeDurationSec}s)">
              Fade
            </button>
            <button type="button" class="deck-btn deck-btn-sm" data-action="player-stop" ${!ps.activeItemId ? 'disabled' : ''} title="${esc(t('stopBtn'))}">
              ${icon('stop', 12)}
            </button>
            ${
              ps.activeSongId
                ? `<button type="button" class="deck-btn deck-btn-sm ${eqActive ? 'deck-btn-eq-on' : ''}" data-action="open-eq" data-song-id="${esc(ps.activeSongId)}" title="${esc(t('eqTitle'))}">
                    ${icon('sliders', 12)} EQ
                  </button>`
                : ''
            }
            <button type="button" class="deck-btn deck-btn-sm deck-btn-jump" data-action="jump-to-active-cue" title="${esc(t('miniPlayerJump'))}">
              ${icon('target', 12)} <span>${esc(t('miniPlayerJump'))}</span>
            </button>
            <button type="button" class="deck-btn deck-btn-sm" data-action="toggle-player-collapse" title="${esc(t('miniPlayerExpand'))}">
              ${icon('maximize', 12)}
            </button>
          </div>
        </div>
      </div>
    `;
  } else {
    elPlayerDock.innerHTML = `
      <div class="player-progress-row">
        <div class="player-time-readout" id="player-elapsed-readout" title="${esc(t('elapsedLabel'))}">${esc(formatPlayerTime(elapsed))}</div>
        <input type="range"
               class="player-seek"
               id="player-seek-slider"
               min="0"
               max="${duration > 0 ? duration.toFixed(1) : 100}"
               step="0.2"
               value="${duration > 0 ? Math.min(elapsed, duration).toFixed(1) : 0}"
               ${!ps.hasAudio || duration <= 0 ? 'disabled' : ''} />
        <div class="vu-meter-wrap" title="Output Level">
          <div class="vu-meter-track"><div class="vu-meter-fill" id="vu-meter-fill"></div></div>
        </div>
        <div class="player-time-readout remaining ${rem.cls}" id="player-remaining-readout" title="${esc(t('remainingLabel'))}">
          ${esc(rem.text)}
        </div>
      </div>

      <div class="player-controls-row">
        <div class="player-track-info">
          <div class="player-track-title">
            ${statusTag}
            <button type="button" class="player-title-jump-btn" data-action="jump-to-active-cue" ${!ps.activeItemId ? 'disabled' : ''} title="${esc(t('miniPlayerJump'))}">
              ${active ? `${esc(active.badge)} ${esc(active.title)}` : esc(t('noActiveCue'))}
            </button>
          </div>
          <div class="player-track-sub">
            ${ps.error ? `⚠ ${esc(ps.error)}` : active && active.meta ? esc(active.meta) : esc(t('autoStopNote'))}
          </div>
        </div>

        <div class="player-transport">
          <button type="button" class="deck-btn deck-btn-play" data-action="player-toggle">
            ${isPlaying ? `${icon('pause', 14)} ${esc(t('pauseBtn'))}` : `${icon('play', 14)} ${esc(t('playBtn'))}`}
          </button>
          <button type="button" class="deck-btn" data-action="player-stop" ${!ps.activeItemId ? 'disabled' : ''}>
            ${icon('stop', 13)} ${esc(t('stopBtn'))}
          </button>
          <div class="fade-btn-combo">
            <button type="button" class="deck-btn deck-btn-fade" data-action="player-fade" ${!ps.hasAudio || !isPlaying ? 'disabled' : ''}>
              ${esc(t('fadeOutBtn'))} ${ps.fadeDurationSec}s
            </button>
            <select class="fade-dur-select" id="player-fade-dur" title="Fade duration">
              <option value="2" ${ps.fadeDurationSec === 2 ? 'selected' : ''}>2s</option>
              <option value="3" ${ps.fadeDurationSec === 3 ? 'selected' : ''}>3s</option>
              <option value="5" ${ps.fadeDurationSec === 5 ? 'selected' : ''}>5s</option>
            </select>
          </div>
          <button type="button" class="deck-btn" data-action="player-go" ${!ps.standbyItemId ? 'disabled' : ''}>
            ${icon('skipForward', 13)} ${esc(t('goBtn'))}
          </button>
          ${
            ps.activeSongId
              ? `<button type="button" class="deck-btn ${eqActive ? 'deck-btn-eq-on' : ''}" data-action="open-eq" data-song-id="${esc(ps.activeSongId)}" title="${esc(t('eqTitle'))}">
                  ${icon('sliders', 13)} EQ
                </button>`
              : ''
          }
        </div>

        <div class="player-right">
          ${
            ps.hasAudio
              ? `<label class="vol-group" title="${esc(t('eqTrackVolLabel'))}">
                  <span>${esc(t('songVolLabel'))}</span>
                  <input type="range" class="vol-slider" id="player-song-vol" min="0" max="1.5" step="0.02" value="${ps.songVolume.toFixed(2)}" />
                  <span class="vol-readout" id="player-song-vol-readout">${Math.round(ps.songVolume * 100)}%</span>
                </label>`
              : ''
          }
          <label class="vol-group">
            <span>${icon('volume', 13)} ${esc(t('masterVolLabel'))}</span>
            <input type="range" class="vol-slider" id="player-master-vol" min="0" max="1.25" step="0.02" value="${ps.masterVolume.toFixed(2)}" />
            <span class="vol-readout" id="player-master-vol-readout">${Math.round(ps.masterVolume * 100)}%</span>
          </label>

          <div class="player-safety-toggles">
            <label class="checkbox-row deck-check" title="${esc(t('safeGoLabel'))}">
              <input type="checkbox" id="player-safe-go" ${ps.safeGoLock ? 'checked' : ''} />
              <span>${icon('lock', 11)} ${esc(t('safeGoLabel'))}</span>
            </label>
            <label class="checkbox-row deck-check" title="${esc(t('shortcutsArmLabel'))}">
              <input type="checkbox" id="player-spacebar-arm" ${ps.spacebarArmed ? 'checked' : ''} />
              <span>${esc(t('shortcutsArmLabel'))}</span>
            </label>
          </div>

          <button type="button" class="deck-btn deck-btn-icon" data-action="toggle-player-collapse" title="${esc(t('miniPlayerCollapse'))}">
            ${icon('minimize', 13)}
          </button>
        </div>
      </div>
    `;
  }

  if (ps.hasAudio && (ps.status === 'playing' || ps.status === 'fading')) {
    startVuLoop();
  } else {
    stopVuLoop();
  }
}

// Fast DOM-only patch on timeupdate / volume drag (ZERO innerHTML destruction!)
function patchPlayerDockTick() {
  const ps = player.state;
  const t = createTranslator(store.ui.lang);
  const isPlaying = ps.status === 'playing' || ps.status === 'live_cue' || ps.status === 'fading';
  const duration = ps.duration > 0 ? ps.duration : 0;
  const elapsed = ps.currentTime || 0;
  const rem = formatRemainingInfo(elapsed, duration, isPlaying, t);

  const elElapsed = document.getElementById('player-elapsed-readout');
  if (elElapsed) elElapsed.textContent = formatPlayerTime(elapsed);

  const elRemaining = document.getElementById('player-remaining-readout');
  if (elRemaining) {
    elRemaining.textContent = rem.text;
    elRemaining.classList.remove('warn', 'danger', 'overtime');
    if (rem.cls) elRemaining.classList.add(rem.cls);
  }

  const elSeek = document.getElementById('player-seek-slider');
  if (elSeek && !isUserSeeking && ps.hasAudio && duration > 0) {
    elSeek.max = duration.toFixed(1);
    elSeek.value = Math.min(elapsed, duration).toFixed(1);
  }

  const elMiniProg = document.getElementById('mini-progress-fill');
  if (elMiniProg) {
    elMiniProg.style.width = `${duration > 0 ? Math.min(100, (elapsed / duration) * 100).toFixed(1) : 0}%`;
  }

  const elSongVolRead = document.getElementById('player-song-vol-readout');
  if (elSongVolRead) elSongVolRead.textContent = `${Math.round(ps.songVolume * 100)}%`;

  const elMasterVolRead = document.getElementById('player-master-vol-readout');
  if (elMasterVolRead) elMasterVolRead.textContent = `${Math.round(ps.masterVolume * 100)}%`;
}

function startVuLoop() {
  if (vuRafId) return;
  const tick = () => {
    const fill = document.getElementById('vu-meter-fill');
    if (!fill || !(player.state.status === 'playing' || player.state.status === 'fading')) {
      if (fill) fill.style.width = '0%';
      vuRafId = null;
      return;
    }
    const { peak, clipping } = player.getOutputLevel();
    fill.style.width = `${Math.round(peak * 100)}%`;
    fill.classList.toggle('clipping', clipping);
    vuRafId = requestAnimationFrame(tick);
  };
  vuRafId = requestAnimationFrame(tick);
}

function stopVuLoop() {
  if (vuRafId) {
    cancelAnimationFrame(vuRafId);
    vuRafId = null;
  }
  const fill = document.getElementById('vu-meter-fill');
  if (fill) {
    fill.style.width = '0%';
    fill.classList.remove('clipping');
  }
}

// Jump straight back to the currently playing cue in its playlist!
function jumpToActiveCue(targetItemId = player.state.activeItemId) {
  if (!targetItemId) return;
  const t = createTranslator(store.ui.lang);

  // Close any open modal so user lands right back on the cue sheet
  if (elModalRoot.innerHTML) closeModal();

  // Locate the section & ensure it isn't collapsed or hidden by search/filter
  let foundSec = null;
  let foundEntry = store.getComputedView().flatMap.get(targetItemId);
  if (!foundEntry) return;

  foundSec = store.project.sections.find((s) => s.id === foundEntry.sectionId);
  if (foundSec && foundSec.collapsed) {
    store.updateSection(foundSec.id, { collapsed: false }, { recordHistory: false });
  }

  const needsResetView = store.ui.canvasSearch || store.ui.roleView !== 'all';
  if (needsResetView) {
    store.setUI({ canvasSearch: '', roleView: 'all', openTopMenu: null }, ['canvas', 'topbar']);
  }

  requestAnimationFrame(() => {
    const row = elCanvas.querySelector(`tr.cue-row[data-item-id="${CSS.escape(targetItemId)}"]`);
    if (row) {
      row.scrollIntoView({ behavior: 'smooth', block: 'center' });
      row.classList.remove('jump-highlight');
      void row.offsetWidth;
      row.classList.add('jump-highlight');
      setTimeout(() => row.classList.remove('jump-highlight'), 1400);
    }
  });

  const label = foundEntry.songNumber ? `#${foundEntry.songNumber}` : foundEntry.item.type.toUpperCase();
  showToast(t('toastJumpedToCue', { cue: label }));
}

// ============================================================
// 4-BAND PARAMETRIC EQ & PER-TRACK VOLUME MODAL (Real-Time Canvas)
// ============================================================

function freqToLogSlider(freq) {
  const min = Math.log10(20);
  const max = Math.log10(20000);
  return ((Math.log10(Math.max(20, Math.min(20000, freq))) - min) / (max - min)) * 1000;
}

function logSliderToFreq(val) {
  const min = Math.log10(20);
  const max = Math.log10(20000);
  const f = Math.pow(10, min + (Number(val) / 1000) * (max - min));
  return f >= 1000 ? Math.round(f / 10) * 10 : Math.round(f);
}

function formatFreq(freq) {
  if (freq >= 1000) {
    const k = freq / 1000;
    return `${k >= 10 ? k.toFixed(1) : k.toFixed(2).replace(/\.?0+$/, '')} kHz`;
  }
  return `${Math.round(freq)} Hz`;
}

const BAND_COLORS = ['#38bdf8', '#34d399', '#fbbf24', '#f472b6'];

function drawEqCanvas(canvas, eqObj) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 560;
  const h = canvas.clientHeight || 150;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.save();
  ctx.scale(dpr, dpr);

  // Background
  ctx.fillStyle = '#0b1120';
  ctx.fillRect(0, 0, w, h);

  const padL = 34;
  const padR = 12;
  const padT = 12;
  const padB = 22;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const minLog = Math.log10(20);
  const maxLog = Math.log10(20000);
  const freqToX = (f) => padL + ((Math.log10(f) - minLog) / (maxLog - minLog)) * plotW;
  const dbToY = (db) => padT + ((15 - db) / 30) * plotH; // +15dB top .. -15dB bottom

  // Grid lines (Frequencies)
  const gridFreqs = [30, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 16000];
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
  ctx.lineWidth = 1;
  ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = '#64748b';
  ctx.textAlign = 'center';

  for (const f of gridFreqs) {
    const x = freqToX(f);
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, padT + plotH);
    ctx.stroke();
    if ([50, 100, 200, 500, 1000, 2000, 5000, 10000].includes(f)) {
      ctx.fillText(f >= 1000 ? `${f / 1000}k` : String(f), x, h - 6);
    }
  }

  // Grid lines (dB)
  ctx.textAlign = 'right';
  for (const db of [-12, -6, 0, 6, 12]) {
    const y = dbToY(db);
    ctx.strokeStyle = db === 0 ? 'rgba(148, 163, 184, 0.42)' : 'rgba(148, 163, 184, 0.14)';
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();
    ctx.fillText(`${db > 0 ? '+' : ''}${db}`, padL - 5, y + 3);
  }

  // Compute frequency response curve
  const samples = 220;
  const freqs = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    freqs[i] = Math.pow(10, minLog + (i / (samples - 1)) * (maxLog - minLog));
  }
  const eq = normalizeSongEq(eqObj);
  const magDb = computeEqCurveDb(eq, freqs);

  // Fill area under curve relative to 0 dB
  const zeroY = dbToY(0);
  ctx.beginPath();
  ctx.moveTo(freqToX(freqs[0]), zeroY);
  for (let i = 0; i < samples; i++) {
    ctx.lineTo(freqToX(freqs[i]), dbToY(Math.max(-15, Math.min(15, magDb[i]))));
  }
  ctx.lineTo(freqToX(freqs[samples - 1]), zeroY);
  ctx.closePath();
  ctx.fillStyle = eq.enabled ? 'rgba(99, 102, 241, 0.22)' : 'rgba(148, 163, 184, 0.1)';
  ctx.fill();

  // Stroke main response line
  ctx.beginPath();
  for (let i = 0; i < samples; i++) {
    const x = freqToX(freqs[i]);
    const y = dbToY(Math.max(-15, Math.min(15, magDb[i])));
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = eq.enabled ? '#818cf8' : '#64748b';
  ctx.lineWidth = 2.4;
  ctx.stroke();

  // Plot 4 band anchor points
  eq.bands.forEach((b, idx) => {
    const bx = freqToX(b.freq);
    const by = dbToY(b.type === 'highpass' || b.type === 'lowpass' ? 0 : b.gain);
    ctx.beginPath();
    ctx.arc(bx, by, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = eq.enabled ? BAND_COLORS[idx] : '#475569';
    ctx.fill();
    ctx.strokeStyle = '#0b1120';
    ctx.lineWidth = 1.8;
    ctx.stroke();
  });

  ctx.restore();
}

function openEqModal(songId) {
  const song = store.getSongById(songId);
  if (!song) return;
  openEqSongId = songId;
  const t = createTranslator(store.ui.lang);
  const eq = normalizeSongEq(song.audioEq);
  const tune = normalizeSongTune(song.audioTune);
  const vol = song.audioVolume ?? 1.0;
  const audioStatus = player.getSongAudioStatus(song);
  const isThisPlaying =
    player.state.activeSongId === song.id &&
    (player.state.status === 'playing' || player.state.status === 'fading');

  const bandLabels = [t('eqBandLow'), t('eqBandLoMid'), t('eqBandHiMid'), t('eqBandHigh')];

  const renderBandTypeSelect = (idx, type) => {
    if (idx === 0) {
      return `
        <select class="eq-type-select" data-eq-band="${idx}" data-eq-prop="type">
          <option value="lowshelf" ${type === 'lowshelf' ? 'selected' : ''}>Low Shelf</option>
          <option value="highpass" ${type === 'highpass' ? 'selected' : ''}>High-Pass (HPF)</option>
          <option value="peaking" ${type === 'peaking' ? 'selected' : ''}>Peaking</option>
        </select>
      `;
    }
    if (idx === 3) {
      return `
        <select class="eq-type-select" data-eq-band="${idx}" data-eq-prop="type">
          <option value="highshelf" ${type === 'highshelf' ? 'selected' : ''}>High Shelf</option>
          <option value="lowpass" ${type === 'lowpass' ? 'selected' : ''}>Low-Pass (LPF)</option>
          <option value="peaking" ${type === 'peaking' ? 'selected' : ''}>Peaking</option>
        </select>
      `;
    }
    return `<span class="eq-type-fixed">Peaking</span>`;
  };

  elModalRoot.innerHTML = `
    <div class="modal-backdrop">
      <div class="modal-card eq-modal-card">
        <div class="modal-header">
          <div>
            <h3 class="modal-title">${icon('sliders', 17)} ${esc(t('eqTitle'))}</h3>
            <div class="eq-song-subtitle">${esc(song.title)}${audioStatus.playable ? ` • ${esc(audioStatus.fileName.split('/').pop())}` : ''}</div>
          </div>
          <div class="eq-header-actions">
            ${
              audioStatus.playable
                ? `<button type="button" class="btn btn-sm ${isThisPlaying ? 'btn-danger' : 'btn-primary'}" id="eq-audition-btn">
                    ${isThisPlaying ? `${icon('pause', 13)} ${esc(t('eqAuditionPause'))}` : `${icon('play', 13)} ${esc(t('eqAuditionPlay'))}`}
                  </button>`
                : ''
            }
            <button type="button" class="btn btn-sm btn-ghost" data-modal-close-btn>✕</button>
          </div>
        </div>

        ${!audioStatus.playable ? `<div class="sidebar-tip">${esc(t('eqNoAudioHint'))}</div>` : ''}

        <!-- Track Volume / Trim Strip -->
        <div class="eq-trim-bar">
          <div class="eq-trim-label">
            <span>${icon('volume', 14)} ${esc(t('eqTrackVolLabel'))}</span>
            <strong id="eq-vol-readout">${Math.round(vol * 100)}% (${esc(gainToDbString(vol))})</strong>
          </div>
          <div class="eq-trim-slider-row">
            <input type="range" class="eq-range" id="eq-track-vol" min="0" max="1.5" step="0.01" value="${vol.toFixed(2)}" />
            <button type="button" class="btn btn-sm" id="eq-vol-reset">100%</button>
          </div>
        </div>

        <!-- Pitch & Concert Tuning (A4 Calibration + Semitones + Fine Cents) -->
        <div class="tune-panel">
          <div class="tune-header-row">
            <label class="eq-bypass-toggle">
              <input type="checkbox" id="tune-enabled-cb" ${tune.enabled ? 'checked' : ''} />
              <span>${esc(t('tuneSectionTitle'))}</span>
            </label>
            <div class="tune-readout-wrap">
              <strong id="tune-summary-readout" class="tune-readout"></strong>
              <button type="button" class="btn btn-sm" id="tune-reset-btn">${esc(t('tuneResetBtn'))}</button>
            </div>
          </div>

          <div class="eq-presets-row" style="margin-top:6px;">
            ${TUNE_PRESETS.map(
              (p) =>
                `<button type="button" class="btn btn-sm btn-ghost tune-preset-btn" data-tune-preset="${esc(p.key)}">${esc(store.ui.lang === 'th' ? p.labelTh : p.labelEn)}</button>`
            ).join('')}
          </div>

          <div class="tune-controls-grid">
            <div class="tune-ctrl-box">
              <label class="tune-ctrl-label">${esc(t('tuneSourceA4Label'))} → ${esc(t('tuneTargetA4Label'))}</label>
              <div class="tune-a4-row">
                <input type="number" class="input tune-hz-input" id="tune-source-a4" min="415" max="466" step="0.5" value="${tune.sourceA4}" />
                <span class="tune-arrow">→</span>
                <input type="number" class="input tune-hz-input" id="tune-target-a4" min="415" max="466" step="0.5" value="${tune.targetA4}" />
                <span class="tune-unit">Hz</span>
              </div>
            </div>

            <div class="tune-ctrl-box">
              <label class="tune-ctrl-label">${esc(t('tuneTransposeLabel'))}: <strong id="tune-semi-val">${tune.semitones > 0 ? '+' : ''}${tune.semitones} st</strong></label>
              <div class="tune-semi-row">
                <button type="button" class="btn btn-sm" id="tune-semi-down">−1</button>
                <input type="range" class="eq-range" id="tune-semi-slider" min="-6" max="6" step="1" value="${tune.semitones}" />
                <button type="button" class="btn btn-sm" id="tune-semi-up">+1</button>
              </div>
            </div>

            <div class="tune-ctrl-box">
              <label class="tune-ctrl-label">${esc(t('tuneFineCentsLabel'))}: <strong id="tune-cents-val">${tune.cents > 0 ? '+' : ''}${tune.cents.toFixed(1)} ct</strong></label>
              <div class="tune-semi-row">
                <input type="range" class="eq-range" id="tune-cents-slider" min="-50" max="50" step="0.5" value="${tune.cents}" />
                <button type="button" class="btn btn-sm" id="tune-cents-zero">0</button>
              </div>
            </div>
          </div>

          <div class="tune-note">${esc(t('tuneVarispeedNote'))}</div>
        </div>

        <!-- EQ Master Controls & Presets -->
        <div class="eq-top-controls">
          <label class="eq-bypass-toggle">
            <input type="checkbox" id="eq-enabled-cb" ${eq.enabled ? 'checked' : ''} />
            <span>${esc(t('eqEnableLabel'))}</span>
          </label>
          <div class="eq-presets-row">
            <span class="eq-preset-caption">${esc(t('eqPresetLabel'))}</span>
            ${Object.entries(EQ_PRESETS)
              .map(
                ([key, p]) =>
                  `<button type="button" class="eq-preset-pill" data-eq-preset="${key}">${esc(store.ui.lang === 'th' ? p.labelTh : p.labelEn)}</button>`
              )
              .join('')}
          </div>
        </div>

        <!-- Live Frequency Response Graph -->
        <div class="eq-canvas-wrap">
          <canvas id="eq-curve-canvas" class="eq-curve-canvas"></canvas>
        </div>

        <!-- 4 Parametric Band Strips -->
        <div class="eq-bands-grid">
          ${eq.bands
            .map((b, idx) => {
              const noGain = b.type === 'highpass' || b.type === 'lowpass';
              return `
                <div class="eq-band-card" style="--band-color:${BAND_COLORS[idx]}">
                  <div class="eq-band-head">
                    <span class="eq-band-name">${esc(bandLabels[idx])}</span>
                    ${renderBandTypeSelect(idx, b.type)}
                  </div>

                  <div class="eq-param">
                    <div class="eq-param-head">
                      <span>Freq</span>
                      <strong id="eq-freq-val-${idx}">${esc(formatFreq(b.freq))}</strong>
                    </div>
                    <input type="range" class="eq-range" min="0" max="1000" step="1"
                           value="${Math.round(freqToLogSlider(b.freq))}"
                           data-eq-band="${idx}" data-eq-prop="freq" />
                  </div>

                  <div class="eq-param">
                    <div class="eq-param-head">
                      <span>Gain</span>
                      <strong id="eq-gain-val-${idx}">${noGain ? '—' : `${b.gain > 0 ? '+' : ''}${b.gain.toFixed(1)} dB`}</strong>
                    </div>
                    <input type="range" class="eq-range" min="-12" max="12" step="0.5"
                           value="${b.gain}" ${noGain ? 'disabled' : ''}
                           id="eq-gain-slider-${idx}"
                           data-eq-band="${idx}" data-eq-prop="gain" />
                  </div>

                  <div class="eq-param">
                    <div class="eq-param-head">
                      <span>Q</span>
                      <strong id="eq-q-val-${idx}">${b.q.toFixed(2)}</strong>
                    </div>
                    <input type="range" class="eq-range" min="0.3" max="10" step="0.1"
                           value="${b.q}"
                           data-eq-band="${idx}" data-eq-prop="q" />
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>

        <div class="modal-footer eq-modal-footer">
          <span class="eq-limiter-note">${icon('lock', 12)} ${esc(t('eqLimiterNote'))}</span>
          <div style="display:flex;gap:8px;">
            <button type="button" class="btn" id="eq-reset-flat">${esc(t('eqResetBtn'))}</button>
            <button type="button" class="btn btn-primary" data-modal-close-btn>${esc(t('close'))}</button>
          </div>
        </div>
      </div>
    </div>
  `;

  const canvas = document.getElementById('eq-curve-canvas');
  let localEq = normalizeSongEq(eq);
  drawEqCanvas(canvas, localEq);

  const syncAllBandInputs = () => {
    document.getElementById('eq-enabled-cb').checked = localEq.enabled;
    localEq.bands.forEach((b, idx) => {
      const noGain = b.type === 'highpass' || b.type === 'lowpass';
      const typeSel = elModalRoot.querySelector(`select[data-eq-band="${idx}"][data-eq-prop="type"]`);
      if (typeSel) typeSel.value = b.type;
      const freqSlider = elModalRoot.querySelector(`input[data-eq-band="${idx}"][data-eq-prop="freq"]`);
      if (freqSlider) freqSlider.value = Math.round(freqToLogSlider(b.freq));
      const gainSlider = document.getElementById(`eq-gain-slider-${idx}`);
      if (gainSlider) {
        gainSlider.value = b.gain;
        gainSlider.disabled = noGain;
      }
      const qSlider = elModalRoot.querySelector(`input[data-eq-band="${idx}"][data-eq-prop="q"]`);
      if (qSlider) qSlider.value = b.q;

      document.getElementById(`eq-freq-val-${idx}`).textContent = formatFreq(b.freq);
      document.getElementById(`eq-gain-val-${idx}`).textContent = noGain
        ? '—'
        : `${b.gain > 0 ? '+' : ''}${b.gain.toFixed(1)} dB`;
      document.getElementById(`eq-q-val-${idx}`).textContent = b.q.toFixed(2);
    });
    drawEqCanvas(canvas, localEq);
  };

  const commitEq = () => {
    player.setSongEq(song.id, localEq);
    drawEqCanvas(canvas, localEq);
  };

  // Track volume slider
  const volSlider = document.getElementById('eq-track-vol');
  const volReadout = document.getElementById('eq-vol-readout');
  volSlider.addEventListener('input', () => {
    const v = Number(volSlider.value);
    volReadout.textContent = `${Math.round(v * 100)}% (${gainToDbString(v)})`;
    player.setSongVolume(v, song.id);
  });
  document.getElementById('eq-vol-reset').addEventListener('click', () => {
    volSlider.value = '1.00';
    volReadout.textContent = `100% (0.0 dB)`;
    player.setSongVolume(1.0, song.id);
  });

  // EQ Enable toggle
  document.getElementById('eq-enabled-cb').addEventListener('change', (e) => {
    localEq.enabled = e.target.checked;
    commitEq();
  });

  // ---- Pitch & Concert Tuning Controls ----
  let localTune = normalizeSongTune(song.audioTune);
  const elTuneEnabled = document.getElementById('tune-enabled-cb');
  const elTuneSummary = document.getElementById('tune-summary-readout');
  const elTuneSourceA4 = document.getElementById('tune-source-a4');
  const elTuneTargetA4 = document.getElementById('tune-target-a4');
  const elTuneSemiSlider = document.getElementById('tune-semi-slider');
  const elTuneSemiVal = document.getElementById('tune-semi-val');
  const elTuneCentsSlider = document.getElementById('tune-cents-slider');
  const elTuneCentsVal = document.getElementById('tune-cents-val');

  const syncTuneUI = () => {
    elTuneEnabled.checked = localTune.enabled;
    elTuneSourceA4.value = localTune.sourceA4;
    elTuneTargetA4.value = localTune.targetA4;
    elTuneSemiSlider.value = localTune.semitones;
    elTuneSemiVal.textContent = `${localTune.semitones > 0 ? '+' : ''}${localTune.semitones} st`;
    elTuneCentsSlider.value = localTune.cents;
    elTuneCentsVal.textContent = `${localTune.cents > 0 ? '+' : ''}${localTune.cents.toFixed(1)} ct`;

    const totalCents = getTotalTuneCents(localTune);
    const rate = getTunePlaybackRate(localTune);
    const speedPct = (rate * 100).toFixed(2);
    if (!localTune.enabled || Math.abs(totalCents) < 0.05) {
      elTuneSummary.textContent = `0.0 ct • 100.00%`;
      elTuneSummary.classList.remove('active');
    } else {
      elTuneSummary.textContent = `${totalCents > 0 ? '+' : ''}${totalCents.toFixed(1)} ct • ${speedPct}%`;
      elTuneSummary.classList.add('active');
    }
  };

  const commitTune = () => {
    syncTuneUI();
    player.setSongTune(song.id, localTune);
  };

  syncTuneUI();

  elTuneEnabled.addEventListener('change', (e) => {
    localTune.enabled = e.target.checked;
    commitTune();
  });

  const onA4Change = () => {
    const src = Number(elTuneSourceA4.value);
    const tgt = Number(elTuneTargetA4.value);
    if (Number.isFinite(src) && src >= 415 && src <= 466) localTune.sourceA4 = src;
    if (Number.isFinite(tgt) && tgt >= 415 && tgt <= 466) localTune.targetA4 = tgt;
    if (localTune.sourceA4 !== localTune.targetA4) localTune.enabled = true;
    commitTune();
  };
  elTuneSourceA4.addEventListener('change', onA4Change);
  elTuneTargetA4.addEventListener('change', onA4Change);

  elTuneSemiSlider.addEventListener('input', (e) => {
    localTune.semitones = Math.round(Number(e.target.value));
    if (localTune.semitones !== 0) localTune.enabled = true;
    commitTune();
  });

  document.getElementById('tune-semi-down').addEventListener('click', () => {
    localTune.semitones = Math.max(-6, localTune.semitones - 1);
    if (localTune.semitones !== 0) localTune.enabled = true;
    commitTune();
  });

  document.getElementById('tune-semi-up').addEventListener('click', () => {
    localTune.semitones = Math.min(6, localTune.semitones + 1);
    if (localTune.semitones !== 0) localTune.enabled = true;
    commitTune();
  });

  elTuneCentsSlider.addEventListener('input', (e) => {
    localTune.cents = Number(e.target.value);
    if (Math.abs(localTune.cents) >= 0.1) localTune.enabled = true;
    commitTune();
  });

  document.getElementById('tune-cents-zero').addEventListener('click', () => {
    localTune.cents = 0;
    commitTune();
  });

  elModalRoot.querySelectorAll('[data-tune-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = TUNE_PRESETS.find((x) => x.key === btn.dataset.tunePreset);
      if (!p) return;
      localTune = {
        enabled: p.enabled,
        sourceA4: p.sourceA4,
        targetA4: p.targetA4,
        semitones: p.semitones,
        cents: p.cents,
      };
      commitTune();
    });
  });

  document.getElementById('tune-reset-btn').addEventListener('click', () => {
    localTune = createDefaultTune();
    commitTune();
  });

  // Band sliders & type selectors
  elModalRoot.querySelectorAll('[data-eq-band]').forEach((ctrl) => {
    const idx = Number(ctrl.dataset.eqBand);
    const prop = ctrl.dataset.eqProp;
    const handler = () => {
      if (!localEq.enabled && prop !== 'type') {
        localEq.enabled = true;
        document.getElementById('eq-enabled-cb').checked = true;
      }
      if (prop === 'freq') {
        const f = logSliderToFreq(ctrl.value);
        localEq.bands[idx].freq = f;
        document.getElementById(`eq-freq-val-${idx}`).textContent = formatFreq(f);
      } else if (prop === 'gain') {
        const g = Number(ctrl.value);
        localEq.bands[idx].gain = g;
        document.getElementById(`eq-gain-val-${idx}`).textContent = `${g > 0 ? '+' : ''}${g.toFixed(1)} dB`;
      } else if (prop === 'q') {
        const q = Number(ctrl.value);
        localEq.bands[idx].q = q;
        document.getElementById(`eq-q-val-${idx}`).textContent = q.toFixed(2);
      } else if (prop === 'type') {
        localEq.bands[idx].type = ctrl.value;
        const noGain = ctrl.value === 'highpass' || ctrl.value === 'lowpass';
        const gSlider = document.getElementById(`eq-gain-slider-${idx}`);
        if (gSlider) gSlider.disabled = noGain;
        document.getElementById(`eq-gain-val-${idx}`).textContent = noGain
          ? '—'
          : `${localEq.bands[idx].gain > 0 ? '+' : ''}${localEq.bands[idx].gain.toFixed(1)} dB`;
        if (noGain) {
          localEq.enabled = true;
          document.getElementById('eq-enabled-cb').checked = true;
        }
      }
      commitEq();
    };
    ctrl.addEventListener(prop === 'type' ? 'change' : 'input', handler);
  });

  // Presets
  elModalRoot.querySelectorAll('[data-eq-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const presetKey = btn.dataset.eqPreset;
      const preset = EQ_PRESETS[presetKey];
      if (!preset) return;
      localEq = {
        enabled: presetKey !== 'flat',
        bands: preset.bands.map((b) => ({ ...b })),
      };
      syncAllBandInputs();
      player.setSongEq(song.id, localEq);
    });
  });

  document.getElementById('eq-reset-flat').addEventListener('click', () => {
    localEq = {
      enabled: false,
      bands: EQ_BAND_DEFAULTS.map((b) => ({ type: b.type, freq: b.freq, gain: 0, q: b.q })),
    };
    syncAllBandInputs();
    player.setSongEq(song.id, localEq);
  });

  const auditionBtn = document.getElementById('eq-audition-btn');
  if (auditionBtn) {
    auditionBtn.addEventListener('click', async () => {
      await player.auditionSongById(song.id);
      const nowPlaying =
        player.state.activeSongId === song.id &&
        (player.state.status === 'playing' || player.state.status === 'fading');
      auditionBtn.className = `btn btn-sm ${nowPlaying ? 'btn-danger' : 'btn-primary'}`;
      auditionBtn.innerHTML = nowPlaying
        ? `${icon('pause', 13)} ${esc(t('eqAuditionPause'))}`
        : `${icon('play', 13)} ${esc(t('eqAuditionPlay'))}`;
    });
  }
}

// ============================================================
// AUDIO MANAGER MODAL (Preflight Check + Batch Duration Scan + Output Device)
// ============================================================

async function openAudioManagerModal() {
  const t = createTranslator(store.ui.lang);
  const supported = isFolderPickerSupported();
  const files = player.getFolderFileNames();
  const preflight = player.getPreflightStats();
  const outputSupported = isOutputDeviceSelectionSupported();
  const outputDevices = outputSupported ? await player.listOutputDevices() : [];

  elModalRoot.innerHTML = `
    <div class="modal-backdrop">
      <div class="modal-card" style="max-width:650px;">
        <div class="modal-header">
          <h3 class="modal-title">${icon('headphones', 17)} ${esc(t('audioManagerTitle'))}</h3>
          <button type="button" class="btn btn-sm btn-ghost" data-modal-close-btn>✕</button>
        </div>
        <p class="modal-desc">${esc(t('audioManagerDesc'))}</p>

        <!-- Show Audio Preflight Summary -->
        <div class="preflight-box">
          <div class="preflight-title">${esc(t('preflightTitle'))}</div>
          <div class="preflight-pills">
            <span class="pf-pill ok">${esc(t('preflightReady', { ready: preflight.playable, total: preflight.totalSongs }))}</span>
            ${preflight.missing.length > 0 ? `<span class="pf-pill warn">${esc(t('preflightMissing', { n: preflight.missing.length }))}</span>` : ''}
            ${preflight.bktWithoutAudio.length > 0 ? `<span class="pf-pill info">${esc(t('preflightBktUnattached', { n: preflight.bktWithoutAudio.length }))}</span>` : ''}
          </div>
          ${
            preflight.missing.length > 0 || preflight.bktWithoutAudio.length > 0
              ? `<div class="preflight-issues">
                  ${[...preflight.missing, ...preflight.bktWithoutAudio]
                    .slice(0, 6)
                    .map(
                      (m) => `<button type="button" class="pf-issue-btn" data-pf-jump="${esc(m.itemId)}">
                        <span>#${m.songNo} ${esc(m.title)}</span>
                        <span>${icon('target', 12)}</span>
                      </button>`
                    )
                    .join('')}
                </div>`
              : ''
          }
        </div>

        ${
          !supported
            ? `<div class="sidebar-tip">${esc(t('folderUnsupportedNotice'))}</div>`
            : `<div class="project-quick-actions">
                <button type="button" class="btn btn-primary" id="am-link-folder">${icon('folder', 14)} ${esc(t('linkFolderBtn'))}</button>
                ${
                  player.folderHandle && player.folderPermission !== 'granted'
                    ? `<button type="button" class="btn" id="am-reconnect-folder">${icon('lock', 14)} ${esc(t('reconnectFolderBtn'))}</button>`
                    : ''
                }
                ${
                  files.length > 0
                    ? `<button type="button" class="btn" id="am-auto-match">${esc(t('autoMatchBtn'))}</button>
                       <button type="button" class="btn" id="am-scan-dur">${icon('clock', 14)} ${esc(t('scanDurationsBtn'))}</button>
                       <button type="button" class="btn btn-danger" id="am-unlink-folder">${esc(t('unlinkFolderBtn'))}</button>`
                    : ''
                }
              </div>`
        }

        ${
          outputSupported && outputDevices.length > 0
            ? `<div class="form-field">
                <label>${esc(t('outputDeviceLabel'))}</label>
                <select class="input" id="am-output-device">
                  <option value="">${esc(t('outputDeviceDefault'))}</option>
                  ${outputDevices
                    .map(
                      (d, i) =>
                        `<option value="${esc(d.deviceId)}" ${player.outputDeviceId === d.deviceId ? 'selected' : ''}>${esc(d.label || `Audio Output ${i + 1}`)}</option>`
                    )
                    .join('')}
                </select>
              </div>`
            : ''
        }

        <div class="form-field">
          <label>
            ${
              player.folderPermission === 'granted'
                ? esc(t('audioFolderConnected', { name: player.folderName, n: files.length }))
                : player.folderHandle
                ? esc(t('audioFolderReconnect', { name: player.folderName }))
                : esc(t('noFolderLinked'))
            }
          </label>
          ${
            files.length > 0
              ? `<div class="folder-file-list">
                  ${files
                    .map((fn) => `<div class="folder-file-item"><span>${esc(fn)}</span></div>`)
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

  elModalRoot.querySelectorAll('[data-pf-jump]').forEach((btn) => {
    btn.addEventListener('click', () => {
      jumpToActiveCue(btn.dataset.pfJump);
    });
  });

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
      openAudioManagerModal();
    });
  }

  const btnScanDur = document.getElementById('am-scan-dur');
  if (btnScanDur) {
    btnScanDur.addEventListener('click', async () => {
      btnScanDur.disabled = true;
      const origText = btnScanDur.innerHTML;
      const count = await player.scanMissingDurations((cur, total) => {
        btnScanDur.textContent = `${cur}/${total}...`;
      });
      btnScanDur.disabled = false;
      btnScanDur.innerHTML = origText;
      showToast(count > 0 ? t('toastScannedDurations', { n: count }) : t('toastNoMissingDurations'));
    });
  }

  const btnUnlink = document.getElementById('am-unlink-folder');
  if (btnUnlink) {
    btnUnlink.addEventListener('click', async () => {
      await player.unlinkLocalFolder();
      openAudioManagerModal();
    });
  }

  const selOut = document.getElementById('am-output-device');
  if (selOut) {
    selOut.addEventListener('change', async () => {
      await player.setOutputDevice(selOut.value);
    });
  }
}

// ============================================================
// EXPORT STUDIO & PAGE SETUP MODAL (Portrait / Landscape + Live Preview)
// ============================================================

let activeExportTab = 'print'; // print | csv | text | json
let exportTextKind = 'line';   // line | bkt
let exportTextOpts = {
  includeNotes: true,
  includeSpecs: true,
  includeLinks: true,
  includeTime: true,
};

function preparePrintSheet() {
  const t = createTranslator(store.ui.lang);
  applyDynamicPrintPageStyle(store.printPrefs);
  elPrintRoot.innerHTML = buildPrintSheetHtml(store, t, store.printPrefs);
}

function openExportModal() {
  const t = createTranslator(store.ui.lang);
  const prefs = store.printPrefs;

  const colList = [
    { key: 'no', label: t('colNo') },
    { key: 'title', label: t('colItem') },
    { key: 'artists', label: t('colArtists') },
    { key: 'band', label: t('colBand') },
    { key: 'tech', label: t('colTech') },
    { key: 'bkt', label: t('colBkt') },
    { key: 'time', label: t('colTime') },
    { key: 'notes', label: t('colNotes') },
  ];

  const isPortrait = prefs.orientation === 'portrait';

  elModalRoot.innerHTML = `
    <div class="modal-backdrop">
      <div class="modal-card export-studio-card">
        <div class="modal-header">
          <h3 class="modal-title">${icon('download', 17)} ${esc(t('exportTitle'))}</h3>
          <button type="button" class="btn btn-sm btn-ghost" data-modal-close-btn>✕</button>
        </div>

        <div class="export-tabs">
          <button type="button" class="export-tab ${activeExportTab === 'print' ? 'active' : ''}" data-exp-tab="print">${icon('printer', 14)} ${esc(t('exportTabPrint'))}</button>
          <button type="button" class="export-tab ${activeExportTab === 'csv' ? 'active' : ''}" data-exp-tab="csv">${esc(t('exportTabCsv'))}</button>
          <button type="button" class="export-tab ${activeExportTab === 'text' ? 'active' : ''}" data-exp-tab="text">${esc(t('exportTabText'))}</button>
          <button type="button" class="export-tab ${activeExportTab === 'json' ? 'active' : ''}" data-exp-tab="json">${icon('save', 14)} ${esc(t('exportTabJson'))}</button>
        </div>

        ${
          activeExportTab === 'print'
            ? `<div class="export-studio-body">
                <div class="page-setup-panel">
                  <div class="setup-group">
                    <label class="setup-label">${esc(t('orientationLabel'))}</label>
                    <div class="orient-grid">
                      <button type="button" class="orient-card ${isPortrait ? 'active' : ''}" data-ps-orient="portrait">
                        <span class="page-icon portrait"></span>
                        <span>${esc(t('orientPortrait'))}</span>
                      </button>
                      <button type="button" class="orient-card ${!isPortrait ? 'active' : ''}" data-ps-orient="landscape">
                        <span class="page-icon landscape"></span>
                        <span>${esc(t('orientLandscape'))}</span>
                      </button>
                    </div>
                  </div>

                  <div class="setup-row-3">
                    <div class="form-field">
                      <label>${esc(t('paperSizeLabel'))}</label>
                      <select class="input" id="ps-paper">
                        <option value="A4" ${prefs.paperSize === 'A4' ? 'selected' : ''}>A4</option>
                        <option value="Letter" ${prefs.paperSize === 'Letter' ? 'selected' : ''}>Letter</option>
                        <option value="A3" ${prefs.paperSize === 'A3' ? 'selected' : ''}>A3</option>
                      </select>
                    </div>
                    <div class="form-field">
                      <label>${esc(t('marginLabel'))}</label>
                      <select class="input" id="ps-margin">
                        <option value="8" ${prefs.marginMm === 8 ? 'selected' : ''}>${esc(t('marginNarrow'))}</option>
                        <option value="10" ${prefs.marginMm === 10 ? 'selected' : ''}>${esc(t('marginNormal'))}</option>
                        <option value="16" ${prefs.marginMm === 16 ? 'selected' : ''}>${esc(t('marginWide'))}</option>
                      </select>
                    </div>
                    <div class="form-field">
                      <label>${esc(t('densityLabel'))}</label>
                      <select class="input" id="ps-density">
                        <option value="compact" ${prefs.density === 'compact' ? 'selected' : ''}>${esc(t('densityCompact'))}</option>
                        <option value="normal" ${prefs.density === 'normal' ? 'selected' : ''}>${esc(t('densityNormal'))}</option>
                        <option value="stage" ${prefs.density === 'stage' ? 'selected' : ''}>${esc(t('densityStage'))}</option>
                      </select>
                    </div>
                  </div>

                  <div class="setup-row-2">
                    <div class="form-field">
                      <label>${esc(t('exportScopeLabel'))}</label>
                      <select class="input" id="ps-preset">
                        <option value="current" ${prefs.preset === 'current' ? 'selected' : ''}>${esc(t('scopeCurrent'))}</option>
                        <option value="all" ${prefs.preset === 'all' ? 'selected' : ''}>${esc(t('viewAll'))}</option>
                        <option value="mc" ${prefs.preset === 'mc' ? 'selected' : ''}>${esc(t('viewMC'))}</option>
                        <option value="tech" ${prefs.preset === 'tech' ? 'selected' : ''}>${esc(t('viewTech'))}</option>
                        <option value="artist" ${prefs.preset === 'artist' ? 'selected' : ''}>${esc(t('viewArtist'))}</option>
                      </select>
                    </div>
                    ${
                      prefs.preset === 'artist'
                        ? `<div class="form-field">
                            <label>${esc(t('colArtists'))}</label>
                            <select class="input" id="ps-artist">
                              <option value="all" ${prefs.artistId === 'all' ? 'selected' : ''}>${esc(t('allArtistsFilter'))}</option>
                              ${store.project.assets.artists
                                .map(
                                  (a) =>
                                    `<option value="${esc(a.id)}" ${prefs.artistId === a.id ? 'selected' : ''}>${esc(a.name)}</option>`
                                )
                                .join('')}
                            </select>
                          </div>`
                        : '<div></div>'
                    }
                  </div>

                  <div class="setup-group">
                    <div class="setup-label-row">
                      <label class="setup-label">${esc(t('columnsLabel'))}</label>
                      <div style="display:flex;gap:4px;">
                        <button type="button" class="btn btn-sm btn-ghost" id="ps-cols-portrait">${esc(t('presetColsPortrait'))}</button>
                        <button type="button" class="btn btn-sm btn-ghost" id="ps-cols-landscape">${esc(t('presetColsLandscape'))}</button>
                      </div>
                    </div>
                    <div class="col-toggles-grid">
                      ${colList
                        .map(
                          (c) => `<label class="col-toggle-pill ${prefs.columns[c.key] ? 'active' : ''}">
                            <input type="checkbox" data-ps-col="${c.key}" ${prefs.columns[c.key] ? 'checked' : ''} />
                            <span>${esc(c.label)}</span>
                          </label>`
                        )
                        .join('')}
                    </div>
                  </div>

                  <div class="setup-checks">
                    <label class="checkbox-row"><input type="checkbox" id="ps-clock" ${prefs.showClock ? 'checked' : ''} /><span>${esc(t('optShowClock'))}</span></label>
                    <label class="checkbox-row"><input type="checkbox" id="ps-summary" ${prefs.showSummary ? 'checked' : ''} /><span>${esc(t('optShowSummary'))}</span></label>
                    <label class="checkbox-row"><input type="checkbox" id="ps-break" ${prefs.pageBreakPerSection ? 'checked' : ''} /><span>${esc(t('optPageBreak'))}</span></label>
                    <label class="checkbox-row"><input type="checkbox" id="ps-ink" ${prefs.inkSaver ? 'checked' : ''} /><span>${esc(t('optInkSaver'))}</span></label>
                  </div>
                </div>

                <div class="paper-preview-pane">
                  <div class="paper-preview-header">
                    <span>${esc(t('livePreviewLabel'))}</span>
                    <span class="mini-badge">${esc(prefs.paperSize)} • ${esc(isPortrait ? t('orientPortrait') : t('orientLandscape'))}</span>
                  </div>
                  <div class="paper-preview-stage">
                    <div class="paper-sheet-frame ${isPortrait ? 'portrait' : 'landscape'}" id="live-paper-preview">
                      ${buildPrintSheetHtml(store, t, prefs)}
                    </div>
                  </div>
                </div>
              </div>
              <div class="modal-footer">
                <button type="button" class="btn" data-modal-close-btn>${esc(t('close'))}</button>
                <button type="button" class="btn btn-primary" id="exp-print-now">${icon('printer', 15)} ${esc(t('exportPrintAction'))}</button>
              </div>`
            : activeExportTab === 'csv'
            ? `<div class="export-simple-pane">
                <p class="modal-desc">${esc(t('exportCsvDesc'))}</p>
                <div class="setup-group">
                  <label class="setup-label">${esc(t('exportScopeLabel'))}</label>
                  <select class="input" id="ps-preset" style="max-width:280px;">
                    <option value="current" ${prefs.preset === 'current' ? 'selected' : ''}>${esc(t('scopeCurrent'))}</option>
                    <option value="all" ${prefs.preset === 'all' ? 'selected' : ''}>${esc(t('viewAll'))}</option>
                    <option value="mc" ${prefs.preset === 'mc' ? 'selected' : ''}>${esc(t('viewMC'))}</option>
                    <option value="tech" ${prefs.preset === 'tech' ? 'selected' : ''}>${esc(t('viewTech'))}</option>
                    <option value="artist" ${prefs.preset === 'artist' ? 'selected' : ''}>${esc(t('viewArtist'))}</option>
                  </select>
                </div>
                <div class="setup-group">
                  <label class="setup-label">${esc(t('columnsLabel'))}</label>
                  <div class="col-toggles-grid">
                    ${colList
                      .map(
                        (c) => `<label class="col-toggle-pill ${prefs.columns[c.key] ? 'active' : ''}">
                          <input type="checkbox" data-ps-col="${c.key}" ${prefs.columns[c.key] ? 'checked' : ''} />
                          <span>${esc(c.label)}</span>
                        </label>`
                      )
                      .join('')}
                  </div>
                </div>
                <div class="modal-footer">
                  <button type="button" class="btn" data-modal-close-btn>${esc(t('close'))}</button>
                  <button type="button" class="btn btn-primary" id="exp-csv-now">${icon('download', 14)} ${esc(t('exportCsvAction'))}</button>
                </div>
              </div>`
            : activeExportTab === 'text'
            ? `<div class="export-simple-pane">
                <div class="text-kind-bar">
                  <div class="theme-segmented" style="max-width:360px;">
                    <button type="button" class="theme-opt ${exportTextKind === 'line' ? 'active' : ''}" data-text-kind="line">${esc(t('exportLineTitle'))}</button>
                    <button type="button" class="theme-opt ${exportTextKind === 'bkt' ? 'active' : ''}" data-text-kind="bkt">${esc(t('exportBktTitle'))}</button>
                  </div>
                  ${
                    exportTextKind === 'line'
                      ? `<div class="text-opt-checks">
                          <label class="checkbox-row"><input type="checkbox" data-txt-opt="includeTime" ${exportTextOpts.includeTime ? 'checked' : ''} /><span>${esc(t('textOptTime'))}</span></label>
                          <label class="checkbox-row"><input type="checkbox" data-txt-opt="includeSpecs" ${exportTextOpts.includeSpecs ? 'checked' : ''} /><span>${esc(t('textOptSpecs'))}</span></label>
                          <label class="checkbox-row"><input type="checkbox" data-txt-opt="includeLinks" ${exportTextOpts.includeLinks ? 'checked' : ''} /><span>${esc(t('textOptLinks'))}</span></label>
                          <label class="checkbox-row"><input type="checkbox" data-txt-opt="includeNotes" ${exportTextOpts.includeNotes ? 'checked' : ''} /><span>${esc(t('textOptNotes'))}</span></label>
                        </div>`
                      : ''
                  }
                </div>
                <textarea class="textarea-bulk" id="export-preview-ta" style="min-height:260px;font-size:12.5px;font-family:var(--font-mono);" readonly>${esc(
                  exportTextKind === 'line'
                    ? generateLineSummary(store, t, { ...exportTextOpts, printPrefs: prefs })
                    : generateBackingTrackList(store, t)
                )}</textarea>
                <div class="modal-footer">
                  <button type="button" class="btn" data-modal-close-btn>${esc(t('close'))}</button>
                  <button type="button" class="btn btn-primary" id="exp-copy-text">${esc(
                    exportTextKind === 'line' ? t('exportLineAction') : t('exportBktAction')
                  )}</button>
                </div>
              </div>`
            : `<div class="export-simple-pane">
                <div class="export-option">
                  <div>
                    <h4>${esc(t('exportJsonTitle'))}</h4>
                    <p>${esc(t('exportJsonDesc'))} • JSON ไม่รวมเสียง</p>
                    <button type="button" class="btn" id="exp-backup">สำรองโปรเจกต์พร้อมเสียง (.stageflow)</button>
                  </div>
                  <div style="display:flex;gap:8px;flex-wrap:wrap;">
                    <button type="button" class="btn btn-primary" id="exp-json-now">${icon('save', 14)} ${esc(t('exportJsonAction'))}</button>
                    <button type="button" class="btn" id="exp-import-json">${icon('folder', 14)} ${esc(t('importBtn'))}</button>
                  </div>
                </div>
                <div class="modal-footer">
                  <button type="button" class="btn" data-modal-close-btn>${esc(t('close'))}</button>
                </div>
              </div>`
        }
      </div>
    </div>
  `;

  // Tab switching
  elModalRoot.querySelectorAll('[data-exp-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeExportTab = btn.dataset.expTab;
      openExportModal();
    });
  });

  // Page setup controls
  const refreshLivePreview = () => {
    const frame = document.getElementById('live-paper-preview');
    if (frame) {
      frame.classList.toggle('portrait', store.printPrefs.orientation === 'portrait');
      frame.classList.toggle('landscape', store.printPrefs.orientation !== 'portrait');
      frame.innerHTML = buildPrintSheetHtml(store, t, store.printPrefs);
    }
  };

  elModalRoot.querySelectorAll('[data-ps-orient]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextOrient = btn.dataset.psOrient;
      const wasPortrait = store.printPrefs.orientation === 'portrait';
      const colsPatch =
        nextOrient === 'portrait' && !wasPortrait
          ? { ...PORTRAIT_RECOMMENDED_COLS }
          : nextOrient === 'landscape' && wasPortrait
          ? { ...LANDSCAPE_RECOMMENDED_COLS }
          : store.printPrefs.columns;
      store.setPrintPrefs({ orientation: nextOrient, columns: colsPatch });
      openExportModal();
    });
  });

  const bindSelect = (id, key, isNum = false, reRenderModal = false) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('change', () => {
      store.setPrintPrefs({ [key]: isNum ? Number(el.value) : el.value });
      if (reRenderModal) openExportModal();
      else refreshLivePreview();
    });
  };
  bindSelect('ps-paper', 'paperSize', false, true);
  bindSelect('ps-margin', 'marginMm', true, false);
  bindSelect('ps-density', 'density', false, false);
  bindSelect('ps-preset', 'preset', false, true);
  bindSelect('ps-artist', 'artistId', false, false);

  const bindCheck = (id, key) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('change', () => {
      store.setPrintPrefs({ [key]: el.checked });
      refreshLivePreview();
    });
  };
  bindCheck('ps-clock', 'showClock');
  bindCheck('ps-summary', 'showSummary');
  bindCheck('ps-break', 'pageBreakPerSection');
  bindCheck('ps-ink', 'inkSaver');

  elModalRoot.querySelectorAll('[data-ps-col]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const key = cb.dataset.psCol;
      const nextCols = { ...store.printPrefs.columns, [key]: cb.checked };
      // Ensure at least 1 column stays checked
      if (!Object.values(nextCols).some(Boolean)) {
        cb.checked = true;
        return;
      }
      cb.closest('.col-toggle-pill')?.classList.toggle('active', cb.checked);
      store.setPrintPrefs({ columns: nextCols });
      refreshLivePreview();
    });
  });

  const btnColsPortrait = document.getElementById('ps-cols-portrait');
  if (btnColsPortrait) {
    btnColsPortrait.addEventListener('click', () => {
      store.setPrintPrefs({ columns: { ...PORTRAIT_RECOMMENDED_COLS } });
      openExportModal();
    });
  }
  const btnColsLandscape = document.getElementById('ps-cols-landscape');
  if (btnColsLandscape) {
    btnColsLandscape.addEventListener('click', () => {
      store.setPrintPrefs({ columns: { ...LANDSCAPE_RECOMMENDED_COLS } });
      openExportModal();
    });
  }

  const btnPrint = document.getElementById('exp-print-now');
  if (btnPrint) {
    btnPrint.addEventListener('click', () => {
      preparePrintSheet();
      closeModal();
      setTimeout(() => window.print(), 80);
    });
  }

  const btnCsv = document.getElementById('exp-csv-now');
  if (btnCsv) {
    btnCsv.addEventListener('click', () => {
      exportProjectCSV(store, t, store.printPrefs);
    });
  }

  elModalRoot.querySelectorAll('[data-text-kind]').forEach((btn) => {
    btn.addEventListener('click', () => {
      exportTextKind = btn.dataset.textKind;
      openExportModal();
    });
  });

  elModalRoot.querySelectorAll('[data-txt-opt]').forEach((cb) => {
    cb.addEventListener('change', () => {
      exportTextOpts[cb.dataset.txtOpt] = cb.checked;
      const ta = document.getElementById('export-preview-ta');
      if (ta) {
        ta.value = generateLineSummary(store, t, { ...exportTextOpts, printPrefs: store.printPrefs });
      }
    });
  });

  const btnCopyText = document.getElementById('exp-copy-text');
  if (btnCopyText) {
    btnCopyText.addEventListener('click', async () => {
      const ta = document.getElementById('export-preview-ta');
      const text = ta ? ta.value : '';
      try {
        await navigator.clipboard.writeText(text);
        showToast(t('copiedSuccess'));
      } catch {
        if (ta) {
          ta.select();
          document.execCommand('copy');
          showToast(t('copiedSuccess'));
        }
      }
    });
  }

  document.getElementById('exp-backup')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      if (player.isActivelyPlaying()) throw Error('กรุณาหยุดเล่นก่อนสำรองเสียง');
      const link = document.createElement('a');
      link.download = (store.project.meta.title || 'StageFlow') + '.stageflow';
      link.href = URL.createObjectURL(await createBackup(store.project, player));
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    } catch (error) { showToast(error.message); }
    finally { button.disabled = false; }
  });
  const btnJson = document.getElementById('exp-json-now');
  if (btnJson) {
    btnJson.addEventListener('click', () => {
      exportProjectJSON(store);
      showToast(t('toastProjectSaved'));
    });
  }

  const btnImportJson = document.getElementById('exp-import-json');
  if (btnImportJson) {
    btnImportJson.addEventListener('click', () => {
      closeModal();
      elImportInput.value = '';
      elImportInput.click();
    });
  }
}

// ============================================================
// OTHER MODALS (Bulk Paste, Settings, Projects)
// ============================================================

function closeModal() {
  openEqSongId = null;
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
          <h3 class="modal-title">${icon('clipboard', 17)} ${esc(t('bulkPasteTitle'))}</h3>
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
          <h3 class="modal-title">${icon('settings', 17)} ${esc(t('projectSettings'))}</h3>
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
              <button type="button" class="theme-opt ${currentTheme === 'light' ? 'active' : ''}" data-set-theme="light">${icon('sun', 14)} ${esc(t('themeLight'))}</button>
              <button type="button" class="theme-opt ${currentTheme === 'dark' ? 'active' : ''}" data-set-theme="dark">${icon('moon', 14)} ${esc(t('themeDark'))}</button>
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
      store.setUI({ theme: nextTheme }, ['topbar']);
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

async function openProjectsModal() {
  await store.refreshSavedProjects();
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
          <h3 class="modal-title">${icon('folder', 17)} ${esc(t('projectManagerTitle'))}</h3>
          <button type="button" class="btn btn-sm btn-ghost" data-modal-close-btn>✕</button>
        </div>
        <p class="modal-desc">${esc(t('projectManagerDesc'))}</p>

        <div class="project-quick-actions">
          <button type="button" class="btn btn-primary" id="pm-new-blank">${icon('plus', 14)} ${esc(t('newProject'))}</button>
          <button type="button" class="btn" id="pm-new-sample">${esc(t('resetSample'))}</button>
          <button type="button" class="btn" id="pm-save-file">${icon('save', 14)} ${esc(t('saveFileBtn'))}</button>
          <button type="button" class="btn" id="pm-open-file">${icon('folder', 14)} ${esc(t('importBtn'))}</button>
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
                        <span>${songCount} ${esc(t('sectionSongsCount'))}</span>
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

  const guardSwitch = () => {
    if (player.isActivelyPlaying()) {
      return confirm(t('confirmSwitchWhilePlaying'));
    }
    return true;
  };

  document.getElementById('pm-new-blank').addEventListener('click', async () => {
    if (!guardSwitch()) return;
    await store.createBlank();
    closeModal();
    showToast(t('toastNewProject'));
  });

  document.getElementById('pm-new-sample').addEventListener('click', async () => {
    if (!guardSwitch()) return;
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
      if (!guardSwitch()) return;
      await store.duplicateCurrentProject();
      await player.refreshBlobMeta();
      openProjectsModal();
      showToast(t('toastProjectDuplicated'));
    });
  }

  elModalRoot.querySelectorAll('[data-pm-open]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!guardSwitch()) return;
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

// ============================================================
// EVENT DELEGATION (Clicks, Inputs, Forms, Keyboard)
// ============================================================

let modalBackdropMouseDown = false;

document.addEventListener('mousedown', (e) => {
  modalBackdropMouseDown = e.target.classList.contains('modal-backdrop');
  if (e.target.id === 'player-seek-slider') isUserSeeking = true;
});

document.addEventListener('mouseup', () => {
  isUserSeeking = false;
});
document.addEventListener('touchend', () => {
  isUserSeeking = false;
});

document.addEventListener('click', async (e) => {
  // Close topbar dropdown if clicking outside it
  if (store.ui.openTopMenu && !e.target.closest('.dropdown-anchor')) {
    store.setUI({ openTopMenu: null }, ['topbar']);
  }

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
    case 'toggle-top-menu': {
      const next = store.ui.openTopMenu === btn.dataset.menu ? null : btn.dataset.menu;
      store.setUI({ openTopMenu: next }, ['topbar']);
      break;
    }
    case 'quick-switch-project': {
      const pid = btn.dataset.projectId;
      store.setUI({ openTopMenu: null }, ['topbar']);
      if (pid && pid !== store.project.id) {
        if (player.isActivelyPlaying() && !confirm(t('confirmSwitchWhilePlaying'))) break;
        await store.openSavedProject(pid);
        showToast(t('toastProjectOpened', { name: store.project.meta.title }));
      }
      break;
    }
    case 'quick-save-json':
      store.setUI({ openTopMenu: null }, ['topbar']);
      exportProjectJSON(store);
      showToast(t('toastProjectSaved'));
      break;
    case 'set-theme':
      store.setUI({ theme: btn.dataset.theme === 'dark' ? 'dark' : 'light' }, ['topbar']);
      break;
    case 'set-lang':
      store.setUI({ lang: btn.dataset.lang === 'en' ? 'en' : 'th', openTopMenu: null }, 'all');
      break;
    case 'set-mode': {
      const nextMode = btn.dataset.mode === 'show' ? 'show' : 'edit';
      elAppShell.classList.toggle('is-show-mode', nextMode === 'show');
      store.setUI({
        mode: nextMode,
        openAssignItemId: null,
        openLinkItemId: null,
        openAudioItemId: null,
        openTopMenu: null,
        playerCollapsed: null,
      });
      player.setSpacebarArmed(nextMode === 'show');
      player.setWakeLock(nextMode === 'show' || player.isActivelyPlaying());
      if (btn.blur) btn.blur();
      break;
    }
    case 'toggle-show-clock':
      player.toggleShowClock();
      if (btn.blur) btn.blur();
      break;
    case 'reset-show-clock':
      player.resetShowClock();
      if (btn.blur) btn.blur();
      break;
    case 'open-live-monitor':
      openLiveMonitorModal();
      if (btn.blur) btn.blur();
      break;
    case 'toggle-player-collapse': {
      const currentlyMini =
        store.ui.playerCollapsed === null ? store.ui.mode !== 'show' : Boolean(store.ui.playerCollapsed);
      store.setUI({ playerCollapsed: !currentlyMini }, ['player']);
      break;
    }
    case 'jump-to-active-cue':
      jumpToActiveCue(player.state.activeItemId);
      break;
    case 'open-eq':
      openEqModal(btn.dataset.songId);
      break;
    case 'open-audio-manager':
      store.setUI({ openTopMenu: null }, ['topbar']);
      openAudioManagerModal();
      break;
    case 'play-cue-item': {
      const itemId = btn.dataset.itemId;
      if (
        player.state.activeItemId === itemId &&
        (player.state.status === 'playing' || player.state.status === 'live_cue' || player.state.status === 'paused')
      ) {
        player.togglePlayPause();
      } else {
        const result = await player.triggerCue(itemId);
        if (result.reason === 'playing_locked') showToast(t('safeGoBlockedToast'));
      }
      break;
    }
    case 'retry-standby-preload':
      player.retryStandbyPreload();
      if (btn.blur) btn.blur();
      break;
    case 'set-standby-item':
      player.setStandby(btn.dataset.itemId);
      break;
    case 'player-go': {
      const res = await player.goStandby();
      if (!res.ok && res.reason === 'playing_locked') {
        showToast(t('safeGoBlockedToast'));
      }
      if (btn.blur) btn.blur();
      break;
    }
    case 'player-fade-go':
      await player.fadeAndGo(player.state.fadeDurationSec);
      if (btn.blur) btn.blur();
      break;
    case 'player-toggle':
      player.togglePlayPause();
      break;
    case 'player-stop':
      player.stop();
      break;
    case 'player-fade':
      player.fadeOut(player.state.fadeDurationSec);
      break;
    case 'toggle-audio-popover':
      store.setUI(
        {
          openAudioItemId:
            store.ui.openAudioItemId === btn.dataset.itemId ? null : btn.dataset.itemId,
          openAssignItemId: null,
          openLinkItemId: null,
        },
        ['canvas']
      );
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
      store.setUI({ sidebarCollapsed: !store.ui.sidebarCollapsed }, ['topbar', 'sidebar']);
      break;
    case 'undo':
      store.undo();
      break;
    case 'redo':
      store.redo();
      break;
    case 'open-settings':
      store.setUI({ openTopMenu: null }, ['topbar']);
      openSettingsModal();
      break;
    case 'open-projects':
      store.setUI({ openTopMenu: null }, ['topbar']);
      openProjectsModal();
      break;
    case 'open-export':
      store.setUI({ openTopMenu: null }, ['topbar']);
      openExportModal();
      break;
    case 'switch-tab':
      store.setUI({ activeTab: btn.dataset.tab }, ['sidebar']);
      break;
    case 'open-bulk-paste':
      openBulkPasteModal();
      break;
    case 'clear-canvas-search':
      store.setUI({ canvasSearch: '' }, ['canvas']);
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
      store.setUI({ roleView: btn.dataset.view }, ['canvas']);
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
      store.setUI(
        {
          openAssignItemId:
            store.ui.openAssignItemId === btn.dataset.itemId ? null : btn.dataset.itemId,
          openLinkItemId: null,
          openAudioItemId: null,
        },
        ['canvas']
      );
      break;
    case 'toggle-link-popover':
      store.setUI(
        {
          openLinkItemId:
            store.ui.openLinkItemId === btn.dataset.itemId ? null : btn.dataset.itemId,
          openAssignItemId: null,
          openAudioItemId: null,
        },
        ['canvas']
      );
      setTimeout(() => {
        const input = elCanvas.querySelector('.link-popover input[name="url"]');
        if (input) input.focus();
      }, 0);
      break;
    case 'open-yt-embed':
      openYouTubeEmbed({
        videoId: btn.dataset.ytId,
        startSec: Number(btn.dataset.ytStart) || 0,
        url: btn.dataset.ytUrl || '',
        title: btn.dataset.ytTitle || 'YouTube Reference',
      });
      break;
    case 'toggle-yt-collapse':
      if (elYtPlayer) elYtPlayer.classList.toggle('collapsed');
      break;
    case 'close-yt-embed':
      closeYouTubeEmbed();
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

// Form submissions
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
      const ok = store.addLinkToSong(songId, url, label);
      if (ok) store.setUI({ openLinkItemId: null }, ['canvas']);
    }
  }
});

// Live search & smooth slider inputs (Granular — NEVER destroys Canvas or Player Dock!)
document.addEventListener('input', (e) => {
  if (e.target.id === 'asset-search-input') {
    store.setUI({ assetSearch: e.target.value }, ['sidebar']);
  } else if (e.target.id === 'canvas-search-input') {
    store.setUI({ canvasSearch: e.target.value }, ['canvas']);
  } else if (e.target.id === 'player-seek-slider') {
    isUserSeeking = true;
    player.seek(Number(e.target.value));
  } else if (e.target.id === 'player-song-vol') {
    player.setSongVolume(Number(e.target.value));
  } else if (e.target.id === 'player-master-vol') {
    player.setMasterVolume(Number(e.target.value));
  }
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'player-seek-slider') {
    isUserSeeking = false;
    return;
  }
  if (e.target.id === 'player-spacebar-arm') {
    player.setSpacebarArmed(e.target.checked);
    return;
  }
  if (e.target.id === 'player-safe-go') {
    player.setSafeGoLock(e.target.checked);
    return;
  }
  if (e.target.id === 'player-fade-dur') {
    player.setFadeDuration(Number(e.target.value));
    return;
  }
  if (e.target.id === 'toggle-stage-zoom') {
    store.setUI({ stageZoom: e.target.checked }, ['canvas']);
    return;
  }
  if (e.target.dataset.selectFolderAudio) {
    const songId = e.target.dataset.selectFolderAudio;
    store.updateSong(songId, { audioFileName: e.target.value, preferAttached: false }, { scopes: ['canvas'] });
    store.setUI({ openAudioItemId: null }, ['canvas']);
    player._preloadStandby();
    return;
  }
  if (e.target.id === 'toggle-show-placed') {
    store.setUI({ showPlacedSongs: e.target.checked }, ['sidebar']);
    return;
  }
  if (e.target.id === 'artist-filter-select') {
    store.setUI({ artistFilterId: e.target.value }, ['canvas']);
    return;
  }
  if (e.target.id === 'multi-move-section-select') {
    const secId = e.target.value;
    if (secId && store.ui.selectedItemIds.size > 0) {
      store.moveItemsTo([...store.ui.selectedItemIds], secId, null);
    }
    return;
  }

  // Inline edits on canvas
  if (e.target.dataset.editSectionTitle) {
    store.updateSection(e.target.dataset.editSectionTitle, { title: e.target.value.trim() || 'Section' });
  } else if (e.target.dataset.editSongTitle) {
    store.updateSong(e.target.dataset.editSongTitle, { title: e.target.value.trim() || 'Untitled' });
  } else if (e.target.dataset.editSongDuration) {
    const sec = parseDurationToSec(e.target.value);
    store.updateSong(e.target.dataset.editSongDuration, { durationSec: sec });
  } else if (e.target.dataset.editSongNotes) {
    store.updateSong(e.target.dataset.editSongNotes, { notes: e.target.value }, { scopes: ['canvas'] });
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
    if (player.isActivelyPlaying()) return showToast('กรุณาหยุดเล่นก่อนนำเข้า');
    if (/\.stageflow$/i.test(file.name)) {
      await restoreBackup(file, store);
      await player.refreshBlobMeta();
      player.setStandby(store.getFlatItems()[0]?.item.id || null);
    } else await store.importProject(JSON.parse(await file.text()));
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
  try { await player.attachSingleFileToSong(songId, file); }
  catch { showToast('บันทึกไฟล์เสียงไม่สำเร็จ'); return; }
  store.setUI({ openAudioItemId: null }, ['canvas']);
  showToast(t('toastAudioAttached', { name: file.name }));
});

// In Show Mode: single-click any cue row to set Standby; double-click to trigger GO!
elCanvas.addEventListener('click', (e) => {
  if (store.ui.mode !== 'show') return;
  if (e.target.closest('button, a, input[type="checkbox"], select')) return;
  const row = e.target.closest('tr.cue-row[data-item-id]');
  if (row) {
    player.setStandby(row.dataset.itemId);
  }
});

elCanvas.addEventListener('dblclick', async (e) => {
  if (store.ui.mode !== 'show') return;
  if (e.target.closest('button, a, input, select')) return;
  const row = e.target.closest('tr.cue-row[data-item-id]');
  if (row) {
    const t = createTranslator(store.ui.lang);
    if (player.state.safeGoLock && player.state.hasAudio && player.state.status === 'playing') {
      showToast(t('safeGoBlockedToast'));
      return;
    }
    await player.triggerCue(row.dataset.itemId);
  }
});

// Keyboard shortcuts (Undo/Redo, QLab Show Control Keys: Space=GO, Shift+Space=Fade&GO, P=Pause, Esc=Panic Fade/Stop, ↑↓=Standby)
document.addEventListener('keydown', async (e) => {
  const t = createTranslator(store.ui.lang);

  if (e.key === 'Escape') {
    if (e.repeat) return;
    // QLab PANIC on Escape in Show Mode (or armed shortcuts): 1st press = Fade Out, Double press = Hard Stop!
    if ((store.ui.mode === 'show' || player.state.spacebarArmed) && player.isActivelyPlaying()) {
      e.preventDefault();
      const now = Date.now();
      if (now - lastPanicEscMs < 1200 || ['loading','fading'].includes(player.state.status) || !player.state.hasAudio) {
        lastPanicEscMs = 0;
        player.stop();
        showToast(t('panicStopToast'));
      } else {
        lastPanicEscMs = now;
        player.fadeOut(player.state.fadeDurationSec);
        showToast(t('panicFadeToast'));
      }
      return;
    }
    if (elModalRoot.innerHTML) {
      closeModal();
      return;
    }
    if (store.ui.openTopMenu) {
      store.setUI({ openTopMenu: null }, ['topbar']);
      return;
    }
    if (store.ui.openAssignItemId || store.ui.openLinkItemId || store.ui.openAudioItemId) {
      store.setUI({ openAssignItemId: null, openLinkItemId: null, openAudioItemId: null }, ['canvas']);
      return;
    }
    if (store.ui.selectedItemIds.size > 0) {
      store.clearSelection();
      return;
    }
    return;
  }

  const tag = document.activeElement?.tagName;
  const isEditing =
    (tag === 'INPUT' && !document.activeElement.readOnly) ||
    (tag === 'TEXTAREA' && !document.activeElement.readOnly) ||
    tag === 'SELECT';
  if (isEditing) return;
  if (e.repeat && player.state.spacebarArmed && ['Space','Enter','KeyP','KeyF'].includes(e.code)) {
    e.preventDefault();
    return;
  }

  // Armed QLab Live Show Control Shortcuts
  if (player.state.spacebarArmed && !elModalRoot.innerHTML) {
    if (e.code === 'Space') {
      e.preventDefault();
      if (e.shiftKey) {
        await player.fadeAndGo(player.state.fadeDurationSec);
      } else {
        const res = await player.goStandby();
        if (!res.ok && res.reason === 'playing_locked') {
          showToast(t('safeGoBlockedToast'));
        }
      }
      return;
    }
    if (e.code === 'Enter') {
      e.preventDefault();
      const res = await player.goStandby();
      if (!res.ok && res.reason === 'playing_locked') {
        showToast(t('safeGoBlockedToast'));
      }
      return;
    }
    if (e.key.toLowerCase() === 'p') {
      e.preventDefault();
      player.togglePlayPause();
      return;
    }
    if (e.key.toLowerCase() === 'f') {
      e.preventDefault();
      player.fadeOut(player.state.fadeDurationSec);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      player.stepStandby(-1);
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      player.stepStandby(1);
      return;
    }
  }

  if (store.ui.mode === 'edit' && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) store.redo();
    else store.undo();
  }
});

// ============================================================
// DRAG & DROP ENGINE (Optimized — Zero Redundant DOM Thrashing)
// ============================================================

function clearDragIndicators() {
  lastDragIndicatorKey = '';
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

  if (currentDrag.kind === 'pool-tag') {
    const songRow = e.target.closest('.cue-row.type-song');
    const key = songRow ? `tag:${songRow.dataset.itemId}:${currentDrag.category}` : 'none';
    if (songRow) e.preventDefault();
    if (key === lastDragIndicatorKey) return;
    clearDragIndicators();
    lastDragIndicatorKey = key;
    if (songRow) {
      songRow.classList.add('tag-drop-target');
      const targetCell = songRow.querySelector(`td[data-drop-category="${currentDrag.category}"]`);
      if (targetCell) targetCell.classList.add('cell-drop-target');
    }
    return;
  }

  const row = e.target.closest('.cue-row');
  if (row) {
    e.preventDefault();
    const rect = row.getBoundingClientRect();
    const before = e.clientY < rect.top + rect.height / 2;
    const key = `row:${row.dataset.itemId}:${before ? 'before' : 'after'}`;
    if (key === lastDragIndicatorKey) return;
    clearDragIndicators();
    lastDragIndicatorKey = key;
    row.classList.add(before ? 'drop-before' : 'drop-after');
    return;
  }

  const dropzone = e.target.closest('[data-section-dropzone]');
  if (dropzone) {
    e.preventDefault();
    const key = `zone:${dropzone.dataset.sectionDropzone}`;
    if (key === lastDragIndicatorKey) return;
    clearDragIndicators();
    lastDragIndicatorKey = key;
    dropzone.classList.add('drag-over-empty');
  }
});

document.addEventListener('drop', (e) => {
  if (!currentDrag) return;
  const drag = currentDrag;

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

// ============================================================
// SUBSCRIPTIONS, AUTO-SCROLL, BEFOREPRINT & BEFOREUNLOAD SAFETY
// ============================================================

let lastActiveItemId = null;
let lastStandbyStepMs = 0;

// Smoothly scroll a cue row into the comfortable visible band of .table-scroll-wrap
// without ever resetting scrollTop or fighting rapid ArrowUp/ArrowDown repeats.
function scrollCueRowIntoComfortZone(row, { preferInstant = false } = {}) {
  if (!row) return;
  const scroller = row.closest('.table-scroll-wrap') || elCanvas;
  if (!scroller) return;

  const scrollerRect = scroller.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();

  // Account for sticky table header at top of .table-scroll-wrap
  const thead = scroller.querySelector('.cue-table thead');
  const topGuard = thead ? Math.max(38, thead.getBoundingClientRect().height + 12) : 44;
  const bottomGuard = 18;

  const visibleTop = scrollerRect.top + topGuard;
  const visibleBottom = scrollerRect.bottom - bottomGuard;

  // Row is already comfortably inside the visible table viewport — don't wobble!
  if (rowRect.top >= visibleTop && rowRect.bottom <= visibleBottom) {
    return;
  }

  let delta = 0;
  if (rowRect.top < visibleTop) {
    delta = rowRect.top - visibleTop - 10;
  } else if (rowRect.bottom > visibleBottom) {
    delta = rowRect.bottom - visibleBottom + 10;
  }

  if (Math.abs(delta) < 2) return;
  const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const targetTop = Math.max(0, Math.min(maxScroll, scroller.scrollTop + delta));
  scroller.scrollTo({
    top: targetTop,
    behavior: preferInstant ? 'auto' : 'smooth',
  });
}

// Zero-rebuild in-place DOM patch when Standby changes (ArrowUp/ArrowDown/Row Click/Preload).
// Uses the exact same isItemOnAir() rule as renderCanvas() and keeps Fade & GO synchronized!
function patchStandbyInPlace(prevStandbyId, nextStandbyId, { shouldScroll = false } = {}) {
  const isShowMode = store.ui.mode === 'show';

  // 1. Clear ALL existing Standby highlights/pills (prevents duplicate NEXT highlights in any edge case)
  elCanvas.querySelectorAll('tr.cue-row.is-standby').forEach((r) => r.classList.remove('is-standby'));
  elCanvas.querySelectorAll('tr.cue-row .live-pill.standby').forEach((p) => p.remove());

  // 2. Apply Standby highlight & NEXT pill to the new row (using unified isItemOnAir rule!)
  let newRow = null;
  if (nextStandbyId) {
    newRow = elCanvas.querySelector(`tr.cue-row[data-item-id="${CSS.escape(nextStandbyId)}"]`);
    if (newRow && !isItemOnAir(nextStandbyId)) {
      newRow.classList.add('is-standby');
      if (isShowMode) {
        const wrap = newRow.querySelector('.cell-no-wrap');
        if (wrap) {
          const pill = document.createElement('span');
          pill.className = 'live-pill standby';
          pill.textContent = 'NEXT';
          const clockEl = wrap.querySelector('.cue-clock');
          if (clockEl) wrap.insertBefore(pill, clockEl);
          else wrap.appendChild(pill);
        }
      }
    }
  }

  // 3. Patch Show Console STANDBY card + Preload status + GO + Fade & GO buttons in place
  const banner = document.getElementById('show-console-banner');
  if (banner) {
    const t = createTranslator(store.ui.lang);
    const standbySummary = getItemSummary(nextStandbyId);
    const isPlayingAudio = player.state.hasAudio && player.state.status === 'playing';
    const isLocked = player.isFadeLocked();

    const standbyBox = banner.querySelector('.show-cue-box.standby');
    if (standbyBox) {
      standbyBox.classList.toggle('is-fade-locked', isLocked);
      const titleEl = standbyBox.querySelector('.show-cue-title');
      const metaEl = standbyBox.querySelector('.show-cue-meta');
      const labelRow = standbyBox.querySelector('.show-cue-label-row');
      if (titleEl) {
        titleEl.textContent = standbySummary ? `${standbySummary.badge} ${standbySummary.title}` : '—';
      }
      if (metaEl) {
        metaEl.textContent = standbySummary ? standbySummary.meta : '';
      }
      if (labelRow) {
        labelRow.querySelectorAll('.preloaded-pill').forEach((el) => el.remove());
        const pillHtml = renderStandbyPreloadPillHtml(t);
        if (pillHtml) labelRow.insertAdjacentHTML('beforeend', pillHtml);
      }
    }

    const goStack = banner.querySelector('.show-go-stack');
    if (goStack) {
      const goBtn = goStack.querySelector('.btn-go-live');
      if (goBtn) {
        goBtn.disabled = !standbySummary || isLocked;
        goBtn.classList.toggle('is-locked', (isPlayingAudio && player.state.safeGoLock) || isLocked);
        const sub = goBtn.querySelector('.go-sub-text');
        if (sub) sub.textContent = standbySummary ? standbySummary.badge : '';
      }

      const shouldShowFadeGo = isPlayingAudio && Boolean(standbySummary) && !isLocked;
      const fadeReady = shouldShowFadeGo ? player.isStandbyReadyForFadeGo(nextStandbyId).ready : false;
      let fadeGoBtn = goStack.querySelector('.btn-fade-go');
      if (shouldShowFadeGo) {
        if (!fadeGoBtn) {
          fadeGoBtn = document.createElement('button');
          fadeGoBtn.className = 'btn-fade-go';
          fadeGoBtn.dataset.action = 'player-fade-go';
          goStack.appendChild(fadeGoBtn);
        }
        fadeGoBtn.disabled = !fadeReady;
        fadeGoBtn.title = fadeReady
          ? t('fadeAndGoBtn')
          : player.state.standbyPreloadError || 'รอเพลงถัดไปโหลดพร้อม (PRELOADED)';
        fadeGoBtn.textContent = `${t('fadeAndGoBtn')} (${player.state.fadeDurationSec}s)`;
      } else if (fadeGoBtn) {
        fadeGoBtn.remove();
      }
    }
  }

  // 4. Patch Player Dock Next/GO button disabled state
  const dockGoBtn = elPlayerDock?.querySelector('[data-action="player-go"]');
  if (dockGoBtn) {
    dockGoBtn.disabled = !nextStandbyId || player.isFadeLocked();
  }

  // 5. Smooth comfort-zone scroll ONLY when standby actually moved
  if (shouldScroll && isShowMode && newRow) {
    const now = Date.now();
    const isRapidRepeat = now - lastStandbyStepMs < 160;
    lastStandbyStepMs = now;
    scrollCueRowIntoComfortZone(newRow, { preferInstant: isRapidRepeat });
  }
}

window.addEventListener('stageflow-save-error', () => showToast('บันทึกไม่สำเร็จ กรุณาสำรองโปรเจกต์ทันที'));
player.subscribe((p, kind) => {
  if (kind === 'structural' && p.state.error) showToast(p.state.error);
  if (kind === 'tick' || kind === 'volume') {
    patchPlayerDockTick();
    const swEl = document.getElementById('live-show-stopwatch');
    if (swEl) swEl.textContent = formatHHMMSS(p.state.showElapsedSec);
    return;
  }
  if (kind === 'eq') {
    // Only refresh player dock EQ highlight without touching open EQ modal
    if (!openEqSongId) {
      render(store, new Set(['player', 'canvas']));
    }
    return;
  }
  if (kind === 'standby') {
    const prevStandby = lastStandbyItemId;
    const standbyChanged = p.state.standbyItemId !== prevStandby;
    lastStandbyItemId = p.state.standbyItemId;
    patchStandbyInPlace(prevStandby, p.state.standbyItemId, { shouldScroll: standbyChanged });
    if (standbyChanged) broadcastLiveState();
    return;
  }

  // Structural change (active cue, status, folder)
  const activeChanged = p.state.activeItemId !== lastActiveItemId;
  lastActiveItemId = p.state.activeItemId;
  lastStandbyItemId = p.state.standbyItemId;

  // Keep Wake Lock engaged while actively playing audio even in Edit Mode
  if (store.ui.mode === 'show' || p.isActivelyPlaying()) {
    p.setWakeLock(true);
  } else {
    p.setWakeLock(false);
  }

  render(store, new Set(['topbar', 'canvas', 'player']));
  broadcastLiveState();

  // Smoothly scroll ON AIR row into comfort zone in Show Mode when active cue changes
  if (store.ui.mode === 'show' && activeChanged && p.state.activeItemId) {
    requestAnimationFrame(() => {
      const row = elCanvas.querySelector(`tr.cue-row[data-item-id="${CSS.escape(p.state.activeItemId)}"]`);
      if (row) scrollCueRowIntoComfortZone(row);
    });
  }
});

// Live wall clock, Show Stopwatch & Live Monitor periodic sync
setInterval(() => {
  const clockEl = document.getElementById('live-wall-clock');
  if (clockEl) {
    clockEl.textContent = new Date().toLocaleTimeString('en-GB', { hour12: false });
  }
  const swEl = document.getElementById('live-show-stopwatch');
  if (swEl) {
    swEl.textContent = formatHHMMSS(player.state.showElapsedSec);
  }
  const varEl = document.getElementById('live-schedule-variance');
  if (varEl && player.state.activeItemId) {
    const t = createTranslator(store.ui.lang);
    const activeSummary = getItemSummary(player.state.activeItemId);
    const html = getScheduleVarianceBadge(activeSummary, t);
    if (html) varEl.innerHTML = html;
  }
  if (liveServer.running) {
    broadcastLiveState();
  }
}, 1000);

// Listen to Tauri Wireless Remote commands & connected client count updates
if (isTauriRuntime() && window.__TAURI__?.event?.listen) {
  window.__TAURI__.event.listen('live-clients-changed', (ev) => {
    liveServer.clients = Number(ev.payload) || 0;
    if (store.ui.mode === 'show') render(store, new Set(['canvas']));
  });

  window.__TAURI__.event.listen('remote-command', async (ev) => {
    const { action, item_id, request_id } = ev.payload || {};
    let ok = false;
    try {
      switch (action) {
        case 'go':
        case 'fade_go': {
          const result = await (action === 'go' ? player.goStandby() : player.fadeAndGo());
          ok = result.ok;
          break;
        }
        case 'toggle_play': {
          const before = player.state.status;
          await player.togglePlayPause();
          ok = before !== player.state.status && ['playing','live_cue','paused'].includes(player.state.status);
          break;
        }
        case 'fade_out':
          player.fadeOut();
          ok = ['idle','fading'].includes(player.state.status);
          break;
        case 'stop':
          player.stop();
          ok = player.state.status === 'idle';
          break;
        case 'step_up':
        case 'step_down': {
          const before = player.state.standbyItemId;
          player.stepStandby(action === 'step_up' ? -1 : 1);
          ok = before !== player.state.standbyItemId;
          break;
        }
        case 'set_standby':
          if (store.getFlatItems().some(x => x.item.id === item_id)) {
            ok = Boolean(player.setStandby(item_id));
          }
      }
    } finally {
      await window.__TAURI__.core.invoke('acknowledge_remote', { requestId: request_id, ok });
    }
  });
}

// Ensure Cmd+P / Ctrl+P directly from keyboard ALSO prints the clean configured Print Sheet!
window.addEventListener('beforeprint', () => {
  preparePrintSheet();
});

// Protect against accidental tab close / reload while audio is ON AIR
window.addEventListener('beforeunload', (e) => {
  if (store.pendingWrites || player.isActivelyPlaying()) {
    e.preventDefault();
    e.returnValue = '';
  }
});

let displayedProject = store.project.id;
store.subscribe((s, scopes) => {
  if (displayedProject !== s.project.id) {
    displayedProject = s.project.id;
    player.stop();
    player.setStandby(s.getFlatItems()[0]?.item.id || null);
  }
  render(s, scopes);
  broadcastLiveState();
});
render(store, new Set(['all']));
store.initDB().then(() => player.init());

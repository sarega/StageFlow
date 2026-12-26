import { createSampleProject, createBlankProject } from './sampleData.js';
import {
  dbListProjects,
  dbGetProject,
  dbPutProject,
  dbDeleteProject,
  dbCopyAudioBlob,
  dbCleanupOrphanAudioBlobs,
} from './db.js';

export const APP_VERSION = '2.1.5';

const STORAGE_KEY = 'stageflow_concert_project_v1';
const PREFS_KEY = 'stageflow_prefs_v1';
const MAX_HISTORY = 50;

export const PALETTE = [
  '#6366f1', '#ec4899', '#f97316', '#10b981', '#0ea5e9',
  '#eab308', '#8b5cf6', '#ef4444', '#14b8a6', '#64748b',
];

export const EQ_BAND_DEFAULTS = [
  { id: 'low',    label: 'LOW',    type: 'lowshelf',  freq: 80,   gain: 0, q: 0.7 },
  { id: 'lomid',  label: 'LO-MID', type: 'peaking',   freq: 350,  gain: 0, q: 1.0 },
  { id: 'himid',  label: 'HI-MID', type: 'peaking',   freq: 2500, gain: 0, q: 1.0 },
  { id: 'high',   label: 'HIGH',   type: 'highshelf', freq: 8000, gain: 0, q: 0.7 },
];

export const EQ_PRESETS = {
  flat: {
    labelTh: 'Flat (ปกติ)',
    labelEn: 'Flat',
    bands: [
      { type: 'lowshelf',  freq: 80,   gain: 0,    q: 0.7 },
      { type: 'peaking',   freq: 350,  gain: 0,    q: 1.0 },
      { type: 'peaking',   freq: 2500, gain: 0,    q: 1.0 },
      { type: 'highshelf', freq: 8000, gain: 0,    q: 0.7 },
    ],
  },
  lowcut: {
    labelTh: 'Low-Cut 80Hz',
    labelEn: 'Low-Cut 80Hz',
    bands: [
      { type: 'highpass',  freq: 80,   gain: 0,    q: 0.7 },
      { type: 'peaking',   freq: 350,  gain: 0,    q: 1.0 },
      { type: 'peaking',   freq: 2500, gain: 0,    q: 1.0 },
      { type: 'highshelf', freq: 8000, gain: 0,    q: 0.7 },
    ],
  },
  cutmud: {
    labelTh: 'ลดเสียงทึบ 300Hz',
    labelEn: 'Cut Mud 300Hz',
    bands: [
      { type: 'highpass',  freq: 60,   gain: 0,    q: 0.7 },
      { type: 'peaking',   freq: 300,  gain: -3.5, q: 1.4 },
      { type: 'peaking',   freq: 2800, gain: 1.5,  q: 1.1 },
      { type: 'highshelf', freq: 9000, gain: 1.0,  q: 0.7 },
    ],
  },
  vocalpocket: {
    labelTh: 'เปิดช่องเสียงร้อง',
    labelEn: 'Vocal Pocket',
    bands: [
      { type: 'lowshelf',  freq: 90,   gain: 1.0,  q: 0.7 },
      { type: 'peaking',   freq: 400,  gain: -1.5, q: 1.2 },
      { type: 'peaking',   freq: 2200, gain: -3.0, q: 1.6 },
      { type: 'highshelf', freq: 10000, gain: 1.5, q: 0.7 },
    ],
  },
  bright: {
    labelTh: 'ใสคมชัด (Bright)',
    labelEn: 'Bright Air',
    bands: [
      { type: 'lowshelf',  freq: 80,   gain: -1.0, q: 0.7 },
      { type: 'peaking',   freq: 400,  gain: -1.0, q: 1.0 },
      { type: 'peaking',   freq: 3200, gain: 2.0,  q: 1.2 },
      { type: 'highshelf', freq: 10000, gain: 3.5, q: 0.7 },
    ],
  },
  warm: {
    labelTh: 'ทุ้มอุ่น (Warm)',
    labelEn: 'Warm Low',
    bands: [
      { type: 'lowshelf',  freq: 100,  gain: 3.0,  q: 0.7 },
      { type: 'peaking',   freq: 320,  gain: 1.0,  q: 1.0 },
      { type: 'peaking',   freq: 3000, gain: -1.5, q: 1.2 },
      { type: 'highshelf', freq: 8000, gain: -1.5, q: 0.7 },
    ],
  },
};

export function createDefaultEq() {
  return {
    enabled: false,
    bands: EQ_BAND_DEFAULTS.map((b) => ({
      type: b.type,
      freq: b.freq,
      gain: b.gain,
      q: b.q,
    })),
  };
}

export function normalizeSongEq(eq) {
  const def = createDefaultEq();
  if (!eq || !Array.isArray(eq.bands)) return def;
  return {
    enabled: Boolean(eq.enabled),
    bands: def.bands.map((d, idx) => {
      const b = eq.bands[idx] || {};
      const validTypes = ['lowshelf', 'highshelf', 'peaking', 'highpass', 'lowpass'];
      return {
        type: validTypes.includes(b.type) ? b.type : d.type,
        freq: Math.max(20, Math.min(20000, Number(b.freq) || d.freq)),
        gain: Math.max(-12, Math.min(12, Number.isFinite(Number(b.gain)) ? Number(b.gain) : d.gain)),
        q: Math.max(0.3, Math.min(10, Number(b.q) || d.q)),
      };
    }),
  };
}

export function hasActiveEqModification(eq) {
  if (!eq || !eq.enabled || !Array.isArray(eq.bands)) return false;
  return eq.bands.some((b) => b.type === 'highpass' || b.type === 'lowpass' || Math.abs(Number(b.gain) || 0) >= 0.1);
}

// ---- Pitch & Concert Tuning (A4 Reference Calibration + Transpose + Fine Cents) ----

export const TUNE_PRESETS = [
  { key: 'std440',     labelTh: '440 ปกติ',       labelEn: '440 Standard', sourceA4: 440, targetA4: 440, semitones: 0, cents: 0, enabled: false },
  { key: '442to440',   labelTh: '442 → 440 Hz',   labelEn: '442 → 440 Hz', sourceA4: 442, targetA4: 440, semitones: 0, cents: 0, enabled: true },
  { key: '440to442',   labelTh: '440 → 442 Hz',   labelEn: '440 → 442 Hz', sourceA4: 440, targetA4: 442, semitones: 0, cents: 0, enabled: true },
  { key: '441to440',   labelTh: '441 → 440 Hz',   labelEn: '441 → 440 Hz', sourceA4: 441, targetA4: 440, semitones: 0, cents: 0, enabled: true },
  { key: '440to441',   labelTh: '440 → 441 Hz',   labelEn: '440 → 441 Hz', sourceA4: 440, targetA4: 441, semitones: 0, cents: 0, enabled: true },
  { key: '443to440',   labelTh: '443 → 440 Hz',   labelEn: '443 → 440 Hz', sourceA4: 443, targetA4: 440, semitones: 0, cents: 0, enabled: true },
  { key: '440to432',   labelTh: '440 → 432 Hz',   labelEn: '440 → 432 Hz', sourceA4: 440, targetA4: 432, semitones: 0, cents: 0, enabled: true },
];

export function createDefaultTune() {
  return {
    enabled: false,
    sourceA4: 440,
    targetA4: 440,
    semitones: 0,
    cents: 0,
  };
}

export function normalizeSongTune(tune) {
  const def = createDefaultTune();
  if (!tune || typeof tune !== 'object') return def;
  const clamp = (v, min, max, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
  };
  return {
    enabled: Boolean(tune.enabled),
    sourceA4: clamp(tune.sourceA4, 415, 466, 440),
    targetA4: clamp(tune.targetA4, 415, 466, 440),
    semitones: Math.round(clamp(tune.semitones, -6, 6, 0)),
    cents: Math.round(clamp(tune.cents, -50, 50, 0) * 10) / 10,
  };
}

export function getTotalTuneCents(tuneObj) {
  const t = normalizeSongTune(tuneObj);
  if (!t.enabled) return 0;
  const a4Cents =
    t.sourceA4 > 0 && t.targetA4 > 0 && t.sourceA4 !== t.targetA4
      ? 1200 * Math.log2(t.targetA4 / t.sourceA4)
      : 0;
  return t.semitones * 100 + t.cents + a4Cents;
}

export function getTunePlaybackRate(tuneObj) {
  const totalCents = getTotalTuneCents(tuneObj);
  if (Math.abs(totalCents) < 0.01) return 1.0;
  return Math.max(0.5, Math.min(2.0, Math.pow(2, totalCents / 1200)));
}

export function hasActiveTuneModification(tuneObj) {
  return Math.abs(getTotalTuneCents(tuneObj)) >= 0.05;
}

export function formatTuneBadge(tuneObj) {
  const t = normalizeSongTune(tuneObj);
  if (!t.enabled || !hasActiveTuneModification(t)) return '';
  const parts = [];
  if (t.sourceA4 !== t.targetA4) {
    parts.push(`${t.sourceA4}→${t.targetA4}Hz`);
  }
  if (t.semitones !== 0) {
    parts.push(`${t.semitones > 0 ? '+' : ''}${t.semitones}st`);
  }
  if (Math.abs(t.cents) >= 0.1) {
    parts.push(`${t.cents > 0 ? '+' : ''}${t.cents}ct`);
  }
  return parts.join(' ');
}

export const LANDSCAPE_RECOMMENDED_COLS = {
  no: true,
  title: true,
  artists: true,
  band: true,
  tech: true,
  bkt: true,
  time: true,
  notes: true,
};

export const PORTRAIT_RECOMMENDED_COLS = {
  no: true,
  title: true,
  artists: true,
  band: false,
  tech: false,
  bkt: false,
  time: true,
  notes: true,
};

export const DEFAULT_PRINT_PREFS = {
  orientation: 'landscape', // portrait | landscape
  paperSize: 'A4',          // A4 | Letter | A3
  marginMm: 10,             // 8 | 10 | 12 | 18
  density: 'normal',        // compact | normal | stage
  preset: 'current',        // current | all | mc | tech | artist
  artistId: 'all',
  showClock: true,
  showSummary: true,
  pageBreakPerSection: false,
  inkSaver: false,
  columns: { ...LANDSCAPE_RECOMMENDED_COLS },
};

export function uid(prefix = 'id') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function parseDurationToSec(input) {
  if (input === null || input === undefined) return null;
  const str = String(input).trim();
  if (!str) return null;
  if (str.includes(':')) {
    const parts = str.split(':').map((p) => Number(p.trim()));
    if (parts.some((n) => Number.isNaN(n) || n < 0)) return null;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return null;
  }
  const num = Number(str);
  if (!Number.isNaN(num) && num >= 0) {
    return Math.round(num * 60);
  }
  return null;
}

export function formatSecToMMSS(sec) {
  if (sec === null || sec === undefined || Number.isNaN(sec)) return '';
  const total = Math.max(0, Math.round(sec));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatSecToHuman(sec, lang = 'th') {
  if (!sec || sec <= 0) return lang === 'th' ? '0 นาที' : '0m';
  const totalMins = Math.round(sec / 60);
  const hrs = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (lang === 'th') {
    if (hrs > 0 && mins > 0) return `${hrs} ชม. ${mins} นาที`;
    if (hrs > 0) return `${hrs} ชม.`;
    return `${mins} นาที`;
  }
  if (hrs > 0 && mins > 0) return `${hrs}h ${mins}m`;
  if (hrs > 0) return `${hrs}h`;
  return `${mins}m`;
}

export function addSecondsToClock(startTimeStr, offsetSec) {
  if (!startTimeStr || !/^\d{1,2}:\d{2}$/.test(startTimeStr.trim())) return '';
  const [h, m] = startTimeStr.trim().split(':').map(Number);
  const totalMin = (h * 60 + m + Math.floor(offsetSec / 60)) % (24 * 60);
  const nh = Math.floor(totalMin / 60);
  const nm = totalMin % 60;
  return `${String(nh).padStart(2, '0')}:${String(nm).padStart(2, '0')}`;
}

export function clockToMinutesOfDay(clockStr) {
  if (!clockStr || !/^\d{1,2}:\d{2}$/.test(clockStr.trim())) return null;
  const [h, m] = clockStr.trim().split(':').map(Number);
  return h * 60 + m;
}

export function deepClone(obj) {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(obj);
    } catch {
      // fallback below
    }
  }
  return JSON.parse(JSON.stringify(obj));
}

export class ConcertStore {
  constructor() {
    const prefs = this._loadPrefs();
    this.project = this._loadProject();
    if (!this.project.id) this.project.id = prefs.activeProjectId || uid('proj');
    if (!this.project.updatedAt) this.project.updatedAt = Date.now();
    this.savedProjects = [];
    this._songMap = new Map();
    this._rebuildSongIndex();

    const savedPrint = prefs.printPrefs || {};
    this.printPrefs = {
      ...DEFAULT_PRINT_PREFS,
      ...savedPrint,
      columns: {
        ...DEFAULT_PRINT_PREFS.columns,
        ...(savedPrint.columns || {}),
      },
    };

    this.ui = {
      lang: prefs.lang || 'th',
      theme: prefs.theme || 'light',
      mode: 'edit', // edit | show
      sidebarCollapsed: Boolean(prefs.sidebarCollapsed),
      activeTab: 'songs', // songs | artists | musicians | specs
      assetSearch: '',
      canvasSearch: '',
      showPlacedSongs: prefs.showPlacedSongs ?? false,
      roleView: 'all', // all | mc | tech | artist
      artistFilterId: 'all',
      selectedItemIds: new Set(),
      lastSelectedItemId: null,
      openAssignItemId: null,
      openLinkItemId: null,
      openAudioItemId: null,
      playerCollapsed: null, // null = auto (mini in Edit, full in Show), true/false = manual override
      stageZoom: Boolean(prefs.stageZoom),
      openTopMenu: null, // null | 'projects' | 'more'
    };
    this.history = [];
    this.future = [];
    this.listeners = new Set();
    this.pendingWrites = 0;
  }

  _rebuildSongIndex() {
    this._songMap.clear();
    const songs = this.project?.assets?.songs || [];
    for (const s of songs) {
      this._songMap.set(s.id, s);
    }
  }

  async initDB() {
    const existing = await dbListProjects();
    if (existing.length === 0) {
      await this._writeProject();
    } else {
      const prefs = this._loadPrefs();
      const targetId = prefs.activeProjectId || this.project.id;
      const found = existing.find((p) => p.id === targetId);
      if (found) {
        if (this._hasSnapshot && this.project.id === found.id && this.project.updatedAt > found.updatedAt) {
          await this._writeProject();
        } else {
          this.project = found;
        }
        this._rebuildSongIndex();
      } else {
        await this._writeProject();
      }
    }
    this.savedProjects = await dbListProjects();
    this._savePrefs();
    this.emit('all');
    this._cleanupOrphanAudioInBackground();
  }

  async refreshSavedProjects() {
    this.savedProjects = await dbListProjects();
    return this.savedProjects;
  }

  async _cleanupOrphanAudioInBackground() {
    try {
      const allProjects = this.savedProjects.length ? this.savedProjects : await dbListProjects();
      const validIds = new Set();
      for (const proj of allProjects) {
        for (const s of proj?.assets?.songs || []) {
          validIds.add(s.id);
        }
      }
      for (const s of this.project?.assets?.songs || []) {
        validIds.add(s.id);
      }
      await dbCleanupOrphanAudioBlobs(validIds);
    } catch {
      // non-critical background cleanup
    }
  }

  _loadProject() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.id && parsed.assets && parsed.sections && parsed.updatedAt) this._hasSnapshot = true;
        if (parsed && parsed.assets && parsed.sections) return parsed;
      }
    } catch {
      // ignore corrupted storage
    }
    return createSampleProject();
  }

  _loadPrefs() {
    try {
      const raw = localStorage.getItem(PREFS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  _savePrefs() {
    try {
      localStorage.setItem(
        PREFS_KEY,
        JSON.stringify({
          lang: this.ui.lang,
          theme: this.ui.theme,
          sidebarCollapsed: this.ui.sidebarCollapsed,
          showPlacedSongs: this.ui.showPlacedSongs,
          stageZoom: this.ui.stageZoom,
          activeProjectId: this.project?.id || null,
          printPrefs: this.printPrefs,
        })
      );
    } catch {
      // ignore
    }
  }

  setPrintPrefs(patch) {
    if (patch.columns) {
      this.printPrefs = {
        ...this.printPrefs,
        ...patch,
        columns: { ...this.printPrefs.columns, ...patch.columns },
      };
    } else {
      this.printPrefs = { ...this.printPrefs, ...patch };
    }
    this._savePrefs();
  }

  _scheduleSave() {
    this.project.updatedAt = Date.now();
    // Update cached metadata in savedProjects in-memory without querying IndexedDB
    const idx = this.savedProjects.findIndex((p) => p.id === this.project.id);
    if (idx >= 0) {
      this.savedProjects[idx] = this.project;
    }
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(this.project)); } catch {}
    this._writeProject();
  }

  async _writeProject(project = this.project) {
    this.pendingWrites++;
    try {
      const ok = await dbPutProject(deepClone(project));
      if (!ok) window.dispatchEvent(new Event('stageflow-save-error'));
      return ok;
    } finally {
      this.pendingWrites--;
    }
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(scopes = 'all') {
    const scopeSet = scopes === 'all'
      ? new Set(['all'])
      : new Set(Array.isArray(scopes) ? scopes : [scopes]);
    for (const fn of this.listeners) fn(this, scopeSet);
  }

  mutate(fn, { recordHistory = true, scopes = 'all' } = {}) {
    if (recordHistory) {
      this.history.push(deepClone(this.project));
      if (this.history.length > MAX_HISTORY) this.history.shift();
      this.future = [];
    }
    fn(this.project);
    this._rebuildSongIndex();
    this._scheduleSave();
    this.emit(scopes);
  }

  setUI(patch, scopes = 'all') {
    Object.assign(this.ui, patch);
    if (
      'lang' in patch ||
      'theme' in patch ||
      'sidebarCollapsed' in patch ||
      'showPlacedSongs' in patch ||
      'stageZoom' in patch
    ) {
      this._savePrefs();
    }
    this.emit(scopes);
  }

  undo() {
    if (this.history.length === 0) return false;
    this.future.push(deepClone(this.project));
    this.project = this.history.pop();
    this._rebuildSongIndex();
    this._pruneSelection();
    this._scheduleSave();
    this.emit('all');
    return true;
  }

  redo() {
    if (this.future.length === 0) return false;
    this.history.push(deepClone(this.project));
    this.project = this.future.pop();
    this._rebuildSongIndex();
    this._pruneSelection();
    this._scheduleSave();
    this.emit('all');
    return true;
  }

  _pruneSelection() {
    const existing = new Set();
    for (const sec of this.project.sections) {
      for (const item of sec.items) existing.add(item.id);
    }
    for (const id of [...this.ui.selectedItemIds]) {
      if (!existing.has(id)) this.ui.selectedItemIds.delete(id);
    }
  }

  // ---- O(1) Computed helpers ----

  getSongById(songId) {
    return this._songMap.get(songId) || null;
  }

  getPlacedSongIds() {
    const set = new Set();
    for (const sec of this.project.sections) {
      for (const item of sec.items) {
        if (item.type === 'song' && item.songId) set.add(item.songId);
      }
    }
    return set;
  }

  // Single-pass computation reused across topbar, sidebar, canvas, and player
  getComputedView() {
    const flatItems = [];
    const flatMap = new Map();
    const placedSongIds = new Set();
    let songNumber = 0;
    let runningSec = 0;
    let queuedSongs = 0;
    let songsMissingTime = 0;

    for (const sec of this.project.sections) {
      for (const item of sec.items) {
        const startOffsetSec = runningSec;
        let dur = null;
        let num = null;
        if (item.type === 'song') {
          songNumber += 1;
          queuedSongs += 1;
          num = songNumber;
          if (item.songId) placedSongIds.add(item.songId);
          const song = this._songMap.get(item.songId);
          dur = song?.durationSec ?? null;
          if (!dur) songsMissingTime += 1;
        } else {
          dur = item.durationSec ?? null;
        }
        if (dur) runningSec += dur;
        const entry = {
          sectionId: sec.id,
          sectionTitle: sec.title,
          item,
          songNumber: num,
          durationSec: dur,
          startOffsetSec,
        };
        flatItems.push(entry);
        flatMap.set(item.id, entry);
      }
    }

    const totalPoolSongs = this.project.assets.songs.length;
    const unplacedSongs = Math.max(0, totalPoolSongs - placedSongIds.size);

    return {
      flatItems,
      flatMap,
      placedSongIds,
      stats: {
        queuedSongs,
        unplacedSongs,
        totalSec: runningSec,
        songsMissingTime,
        estimatedEnd: addSecondsToClock(this.project.meta.startTime, runningSec),
      },
    };
  }

  getFlatItems() {
    return this.getComputedView().flatItems;
  }

  getStats() {
    return this.getComputedView().stats;
  }

  // ---- Project Actions ----

  async _activateProject(proj) {
    if (!proj.id) proj.id = uid('proj');
    proj.updatedAt = Date.now();
    if (!await this._writeProject(proj)) throw Error("Project save failed");
    this.project = proj;
    this._rebuildSongIndex();
    this.history = [];
    this.future = [];
    this.ui.selectedItemIds.clear();
    this.ui.openAssignItemId = null;
    this.ui.openLinkItemId = null;
    this.ui.openAudioItemId = null;
    this.ui.canvasSearch = '';
    this.ui.openTopMenu = null;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.project));
    } catch {
      // ignore
    }
    this.savedProjects = await dbListProjects();
    this._savePrefs();
    this.emit('all');
  }

  async loadSample() {
    const sample = createSampleProject();
    sample.id = uid('proj');
    await this._activateProject(sample);
  }

  async createBlank() {
    const blank = createBlankProject();
    blank.id = uid('proj');
    await this._activateProject(blank);
  }

  async openSavedProject(projectId) {
    const found = await dbGetProject(projectId);
    if (!found) return false;
    await this._activateProject(found);
    return true;
  }

  // Remaps all song IDs & copies stored audio blobs so deleting audio in a duplicate never affects original
  async duplicateCurrentProject() {
    const copy = deepClone(this.project);
    copy.id = uid('proj');
    copy.meta.title = `${copy.meta.title} (Copy)`;

    const songIdMap = new Map();
    const copyJobs = [];
    for (const song of copy.assets.songs || []) {
      const oldId = song.id;
      const newId = uid('song');
      song.id = newId;
      songIdMap.set(oldId, newId);
      copyJobs.push([oldId, newId]);
    }
    for (const sec of copy.sections || []) {
      sec.id = uid('sec');
      for (const item of sec.items || []) {
        item.id = uid(item.type === 'song' ? 'item' : item.type);
        if (item.type === 'song' && songIdMap.has(item.songId)) {
          item.songId = songIdMap.get(item.songId);
        }
      }
    }

    await Promise.all(copyJobs.map(([oldId, newId]) => dbCopyAudioBlob(oldId, newId)));
    await this._activateProject(copy);
  }

  async deleteSavedProject(projectId) {
    await dbDeleteProject(projectId);
    this.savedProjects = await dbListProjects();
    if (this.project.id === projectId) {
      if (this.savedProjects.length > 0) {
        await this._activateProject(this.savedProjects[0]);
      } else {
        await this.createBlank();
      }
      this._cleanupOrphanAudioInBackground();
      return;
    }
    this._cleanupOrphanAudioInBackground();
    this.emit('all');
  }

  async importProject(data) {
    if (!data || !data.assets || !Array.isArray(data.sections)) {
      throw new Error('Invalid project structure');
    }
    const imported = deepClone(data);
    imported.id = uid('proj');
    await this._activateProject(imported);
  }

  updateMeta(patch) {
    this.mutate((p) => Object.assign(p.meta, patch), { scopes: ['topbar', 'canvas'] });
  }

  // ---- Asset Actions ----

  addTagAsset(category, name) {
    const clean = name.trim();
    if (!clean) return null;
    let created = null;
    this.mutate((p) => {
      const list = p.assets[category];
      const color = PALETTE[list.length % PALETTE.length];
      created = { id: uid(category.slice(0, 3)), name: clean, color };
      list.push(created);
    }, { scopes: ['sidebar', 'canvas'] });
    return created;
  }

  deleteTagAsset(category, assetId) {
    const fieldMap = {
      artists: 'artistIds',
      musicians: 'musicianIds',
      specs: 'specIds',
    };
    const field = fieldMap[category];
    this.mutate((p) => {
      p.assets[category] = p.assets[category].filter((a) => a.id !== assetId);
      if (field) {
        for (const song of p.assets.songs) {
          song[field] = (song[field] || []).filter((id) => id !== assetId);
        }
      }
    }, { scopes: ['sidebar', 'canvas'] });
  }

  addSong(title, durationSec = null, targetSectionId = null) {
    const clean = title.trim();
    if (!clean) return null;
    let created = null;
    this.mutate((p) => {
      created = {
        id: uid('song'),
        title: clean,
        durationSec,
        artistIds: [],
        musicianIds: [],
        specIds: [],
        notes: '',
      };
      p.assets.songs.push(created);
      if (targetSectionId) {
        const sec = p.sections.find((s) => s.id === targetSectionId);
        if (sec) {
          sec.items.push({ id: uid('item'), type: 'song', songId: created.id });
        }
      }
    });
    return created;
  }

  bulkAddSongs(entries, targetSectionId = null) {
    if (!entries.length) return 0;
    this.mutate((p) => {
      const sec = targetSectionId ? p.sections.find((s) => s.id === targetSectionId) : null;
      for (const entry of entries) {
        const song = {
          id: uid('song'),
          title: entry.title,
          durationSec: entry.durationSec ?? null,
          artistIds: [],
          musicianIds: [],
          specIds: [],
          notes: '',
        };
        p.assets.songs.push(song);
        if (sec) {
          sec.items.push({ id: uid('item'), type: 'song', songId: song.id });
        }
      }
    });
    return entries.length;
  }

  deleteSongFromPool(songId) {
    this.mutate((p) => {
      p.assets.songs = p.assets.songs.filter((s) => s.id !== songId);
      for (const sec of p.sections) {
        sec.items = sec.items.filter((it) => !(it.type === 'song' && it.songId === songId));
      }
    });
    this._pruneSelection();
  }

  updateSong(songId, patch, { recordHistory = true, scopes = 'all' } = {}) {
    this.mutate((p) => {
      const song = p.assets.songs.find((s) => s.id === songId);
      if (song) Object.assign(song, patch);
    }, { recordHistory, scopes });
  }

  updateSongEq(songId, eq, { recordHistory = false } = {}) {
    const cleanEq = normalizeSongEq(eq);
    this.updateSong(songId, { audioEq: cleanEq }, { recordHistory, scopes: ['canvas'] });
  }

  updateSongTune(songId, tune, { recordHistory = false } = {}) {
    const cleanTune = normalizeSongTune(tune);
    this.updateSong(songId, { audioTune: cleanTune }, { recordHistory, scopes: ['canvas'] });
  }

  assignTagToSong(songId, category, assetId) {
    const fieldMap = {
      artists: 'artistIds',
      musicians: 'musicianIds',
      specs: 'specIds',
    };
    const field = fieldMap[category];
    if (!field) return;
    this.mutate((p) => {
      const song = p.assets.songs.find((s) => s.id === songId);
      if (!song) return;
      if (!song[field]) song[field] = [];
      if (!song[field].includes(assetId)) {
        song[field].push(assetId);
      }
    }, { scopes: ['canvas', 'sidebar'] });
  }

  toggleTagOnSong(songId, category, assetId) {
    const fieldMap = {
      artists: 'artistIds',
      musicians: 'musicianIds',
      specs: 'specIds',
    };
    const field = fieldMap[category];
    if (!field) return;
    this.mutate((p) => {
      const song = p.assets.songs.find((s) => s.id === songId);
      if (!song) return;
      if (!song[field]) song[field] = [];
      const idx = song[field].indexOf(assetId);
      if (idx >= 0) song[field].splice(idx, 1);
      else song[field].push(assetId);
    }, { scopes: ['canvas', 'sidebar'] });
  }

  removeTagFromSong(songId, category, assetId) {
    const fieldMap = {
      artists: 'artistIds',
      musicians: 'musicianIds',
      specs: 'specIds',
    };
    const field = fieldMap[category];
    if (!field) return;
    this.mutate((p) => {
      const song = p.assets.songs.find((s) => s.id === songId);
      if (!song || !song[field]) return;
      song[field] = song[field].filter((id) => id !== assetId);
    }, { scopes: ['canvas', 'sidebar'] });
  }

  addLinkToSong(songId, url, label = '') {
    let cleanUrl = (url || '').trim();
    if (!cleanUrl) return false;
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleanUrl)) {
      cleanUrl = `https://${cleanUrl}`;
    }
    if (!/^https?:\/\//i.test(cleanUrl)) return false;
    if (typeof URL === 'function') {
      try {
        const parsed = new URL(cleanUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      } catch {
        return false;
      }
    }
    this.mutate((p) => {
      const song = p.assets.songs.find((s) => s.id === songId);
      if (!song) return;
      if (!Array.isArray(song.links)) song.links = [];
      song.links.push({
        id: uid('lnk'),
        label: (label || '').trim(),
        url: cleanUrl,
      });
    }, { scopes: ['canvas'] });
    return true;
  }

  removeLinkFromSong(songId, linkId) {
    this.mutate((p) => {
      const song = p.assets.songs.find((s) => s.id === songId);
      if (!song || !Array.isArray(song.links)) return;
      song.links = song.links.filter((l) => l.id !== linkId);
    }, { scopes: ['canvas'] });
  }

  // ---- Section Actions ----

  addSection(title) {
    this.mutate((p) => {
      const color = PALETTE[p.sections.length % PALETTE.length];
      p.sections.push({
        id: uid('sec'),
        title: title || `ACT ${p.sections.length + 1}`,
        color,
        collapsed: false,
        items: [],
      });
    }, { scopes: ['canvas', 'multiselect'] });
  }

  updateSection(sectionId, patch, { recordHistory = true } = {}) {
    this.mutate((p) => {
      const sec = p.sections.find((s) => s.id === sectionId);
      if (sec) Object.assign(sec, patch);
    }, { recordHistory, scopes: ['canvas', 'multiselect'] });
  }

  moveSection(sectionId, direction) {
    this.mutate((p) => {
      const idx = p.sections.findIndex((s) => s.id === sectionId);
      const target = idx + direction;
      if (idx < 0 || target < 0 || target >= p.sections.length) return;
      const [sec] = p.sections.splice(idx, 1);
      p.sections.splice(target, 0, sec);
    }, { scopes: ['canvas', 'multiselect'] });
  }

  deleteSection(sectionId) {
    this.mutate((p) => {
      p.sections = p.sections.filter((s) => s.id !== sectionId);
      if (p.sections.length === 0) {
        p.sections.push({
          id: uid('sec'),
          title: 'ACT 1',
          color: PALETTE[0],
          collapsed: false,
          items: [],
        });
      }
    });
    this._pruneSelection();
  }

  setAllSectionsCollapsed(collapsed) {
    this.mutate((p) => {
      for (const sec of p.sections) sec.collapsed = collapsed;
    }, { recordHistory: false, scopes: ['canvas'] });
  }

  // ---- Timeline Item Actions ----

  placeSongInSection(songId, targetSectionId, targetIndex = null) {
    this.mutate((p) => {
      for (const sec of p.sections) {
        sec.items = sec.items.filter((it) => !(it.type === 'song' && it.songId === songId));
      }
      const sec = p.sections.find((s) => s.id === targetSectionId) || p.sections[0];
      if (!sec) return;
      const newItem = { id: uid('item'), type: 'song', songId };
      if (targetIndex === null || targetIndex < 0 || targetIndex > sec.items.length) {
        sec.items.push(newItem);
      } else {
        sec.items.splice(targetIndex, 0, newItem);
      }
      sec.collapsed = false;
    });
  }

  addSpecialBlock(type, targetSectionId = null, defaults = {}) {
    this.mutate((p) => {
      const sec =
        (targetSectionId && p.sections.find((s) => s.id === targetSectionId)) ||
        p.sections[p.sections.length - 1];
      if (!sec) return;
      sec.items.push({
        id: uid(type),
        type, // 'mc' | 'break'
        title: defaults.title || '',
        durationSec: defaults.durationSec ?? null,
        notes: defaults.notes || '',
      });
      sec.collapsed = false;
    });
  }

  updateItem(itemId, patch, { recordHistory = true } = {}) {
    this.mutate((p) => {
      for (const sec of p.sections) {
        const it = sec.items.find((x) => x.id === itemId);
        if (it) {
          Object.assign(it, patch);
          return;
        }
      }
    }, { recordHistory, scopes: ['topbar', 'canvas'] });
  }

  removeItemFromCanvas(itemId) {
    this.mutate((p) => {
      for (const sec of p.sections) {
        sec.items = sec.items.filter((x) => x.id !== itemId);
      }
    });
    this.ui.selectedItemIds.delete(itemId);
  }

  moveItemsTo(itemIds, targetSectionId, targetIndex) {
    const idSet = new Set(itemIds);
    if (idSet.size === 0) return;

    this.mutate((p) => {
      const targetSec = p.sections.find((s) => s.id === targetSectionId);
      if (!targetSec) return;

      let adjustedIndex = targetIndex === null ? targetSec.items.length : targetIndex;
      for (let i = 0; i < Math.min(adjustedIndex, targetSec.items.length); i++) {
        if (idSet.has(targetSec.items[i].id)) {
          adjustedIndex -= 1;
        }
      }

      const extracted = [];
      for (const sec of p.sections) {
        const remaining = [];
        for (const it of sec.items) {
          if (idSet.has(it.id)) extracted.push(it);
          else remaining.push(it);
        }
        sec.items = remaining;
      }

      const clamped = Math.max(0, Math.min(adjustedIndex, targetSec.items.length));
      targetSec.items.splice(clamped, 0, ...extracted);
      targetSec.collapsed = false;
    }, { scopes: ['canvas', 'multiselect'] });
  }

  nudgeSelected(direction) {
    const idSet = this.ui.selectedItemIds;
    if (idSet.size === 0) return;
    this.mutate((p) => {
      for (const sec of p.sections) {
        if (direction < 0) {
          for (let i = 1; i < sec.items.length; i++) {
            if (idSet.has(sec.items[i].id) && !idSet.has(sec.items[i - 1].id)) {
              const tmp = sec.items[i - 1];
              sec.items[i - 1] = sec.items[i];
              sec.items[i] = tmp;
            }
          }
        } else {
          for (let i = sec.items.length - 2; i >= 0; i--) {
            if (idSet.has(sec.items[i].id) && !idSet.has(sec.items[i + 1].id)) {
              const tmp = sec.items[i + 1];
              sec.items[i + 1] = sec.items[i];
              sec.items[i] = tmp;
            }
          }
        }
      }
    }, { scopes: ['canvas', 'multiselect'] });
  }

  removeSelectedFromCanvas() {
    const idSet = new Set(this.ui.selectedItemIds);
    if (idSet.size === 0) return;
    this.mutate((p) => {
      for (const sec of p.sections) {
        sec.items = sec.items.filter((it) => !idSet.has(it.id));
      }
    });
    this.ui.selectedItemIds.clear();
  }

  // ---- Selection ----

  toggleSelectItem(itemId, shiftKey = false) {
    if (shiftKey && this.ui.lastSelectedItemId) {
      const flat = this.getFlatItems().map((x) => x.item.id);
      const a = flat.indexOf(this.ui.lastSelectedItemId);
      const b = flat.indexOf(itemId);
      if (a >= 0 && b >= 0) {
        const [start, end] = a < b ? [a, b] : [b, a];
        for (let i = start; i <= end; i++) {
          this.ui.selectedItemIds.add(flat[i]);
        }
        this.ui.lastSelectedItemId = itemId;
        this.emit(['canvas', 'multiselect']);
        return;
      }
    }
    if (this.ui.selectedItemIds.has(itemId)) {
      this.ui.selectedItemIds.delete(itemId);
    } else {
      this.ui.selectedItemIds.add(itemId);
    }
    this.ui.lastSelectedItemId = itemId;
    this.emit(['canvas', 'multiselect']);
  }

  clearSelection() {
    if (this.ui.selectedItemIds.size === 0) return;
    this.ui.selectedItemIds.clear();
    this.ui.lastSelectedItemId = null;
    this.emit(['canvas', 'multiselect']);
  }
}

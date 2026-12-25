import { createSampleProject, createBlankProject } from './sampleData.js';
import { dbListProjects, dbGetProject, dbPutProject, dbDeleteProject } from './db.js';

const STORAGE_KEY = 'stageflow_concert_project_v1';
const PREFS_KEY = 'stageflow_prefs_v1';
const MAX_HISTORY = 50;

export const PALETTE = [
  '#6366f1', '#ec4899', '#f97316', '#10b981', '#0ea5e9',
  '#eab308', '#8b5cf6', '#ef4444', '#14b8a6', '#64748b',
];

export function uid(prefix = 'id') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function parseDurationToSec(input) {
  if (input === null || input === undefined) return null;
  const str = String(input).trim();
  if (!str) return null;
  // Support mm:ss or hh:mm:ss
  if (str.includes(':')) {
    const parts = str.split(':').map((p) => Number(p.trim()));
    if (parts.some((n) => Number.isNaN(n) || n < 0)) return null;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return null;
  }
  // Support plain minutes (e.g. "4" or "4.5")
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

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export class ConcertStore {
  constructor() {
    const prefs = this._loadPrefs();
    this.project = this._loadProject();
    if (!this.project.id) this.project.id = prefs.activeProjectId || uid('proj');
    if (!this.project.updatedAt) this.project.updatedAt = Date.now();
    this.savedProjects = [];
    this.ui = {
      lang: prefs.lang || 'th',
      theme: prefs.theme || 'light',
      mode: 'edit', // edit | show
      sidebarCollapsed: Boolean(prefs.sidebarCollapsed),
      activeTab: 'songs', // songs | artists | musicians | specs
      assetSearch: '',
      showPlacedSongs: prefs.showPlacedSongs ?? false,
      roleView: 'all', // all | mc | tech | artist
      artistFilterId: 'all',
      selectedItemIds: new Set(),
      lastSelectedItemId: null,
      openAssignItemId: null,
      openLinkItemId: null,
      openAudioItemId: null,
    };
    this.history = [];
    this.future = [];
    this.listeners = new Set();
    this._saveTimer = null;
  }

  async initDB() {
    const existing = await dbListProjects();
    if (existing.length === 0) {
      await dbPutProject(deepClone(this.project));
    } else {
      const prefs = this._loadPrefs();
      const targetId = prefs.activeProjectId || this.project.id;
      const found = existing.find((p) => p.id === targetId);
      if (found) {
        this.project = found;
      } else {
        await dbPutProject(deepClone(this.project));
      }
    }
    this.savedProjects = await dbListProjects();
    this._savePrefs();
    this.emit();
  }

  _loadProject() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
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
          activeProjectId: this.project?.id || null,
        })
      );
    } catch {
      // ignore
    }
  }

  _scheduleSave() {
    this.project.updatedAt = Date.now();
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(async () => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.project));
      } catch {
        // ignore quota errors
      }
      await dbPutProject(deepClone(this.project));
      this.savedProjects = await dbListProjects();
    }, 150);
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    for (const fn of this.listeners) fn(this);
  }

  mutate(fn, { recordHistory = true } = {}) {
    if (recordHistory) {
      this.history.push(deepClone(this.project));
      if (this.history.length > MAX_HISTORY) this.history.shift();
      this.future = [];
    }
    fn(this.project);
    this._scheduleSave();
    this.emit();
  }

  setUI(patch) {
    Object.assign(this.ui, patch);
    if ('lang' in patch || 'theme' in patch || 'sidebarCollapsed' in patch || 'showPlacedSongs' in patch) {
      this._savePrefs();
    }
    this.emit();
  }

  undo() {
    if (this.history.length === 0) return false;
    this.future.push(deepClone(this.project));
    this.project = this.history.pop();
    this._pruneSelection();
    this._scheduleSave();
    this.emit();
    return true;
  }

  redo() {
    if (this.future.length === 0) return false;
    this.history.push(deepClone(this.project));
    this.project = this.future.pop();
    this._pruneSelection();
    this._scheduleSave();
    this.emit();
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

  // ---- Computed helpers ----

  getSongById(songId) {
    return this.project.assets.songs.find((s) => s.id === songId) || null;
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

  getFlatItems() {
    const list = [];
    let songNumber = 0;
    let runningSec = 0;
    for (const sec of this.project.sections) {
      for (const item of sec.items) {
        let dur = null;
        if (item.type === 'song') {
          songNumber += 1;
          const song = this.getSongById(item.songId);
          dur = song ? song.durationSec : null;
        } else {
          dur = item.durationSec ?? null;
        }
        const startOffsetSec = runningSec;
        if (dur) runningSec += dur;
        list.push({
          sectionId: sec.id,
          item,
          songNumber: item.type === 'song' ? songNumber : null,
          durationSec: dur,
          startOffsetSec,
        });
      }
    }
    return list;
  }

  getStats() {
    let queuedSongs = 0;
    let totalSec = 0;
    let songsMissingTime = 0;
    for (const sec of this.project.sections) {
      for (const item of sec.items) {
        if (item.type === 'song') {
          queuedSongs += 1;
          const song = this.getSongById(item.songId);
          if (song && song.durationSec) totalSec += song.durationSec;
          else songsMissingTime += 1;
        } else if (item.durationSec) {
          totalSec += item.durationSec;
        }
      }
    }
    const placedIds = this.getPlacedSongIds();
    const unplacedSongs = this.project.assets.songs.filter((s) => !placedIds.has(s.id)).length;
    return {
      queuedSongs,
      unplacedSongs,
      totalSec,
      songsMissingTime,
      estimatedEnd: addSecondsToClock(this.project.meta.startTime, totalSec),
    };
  }

  // ---- Project Actions ----

  async _activateProject(proj) {
    if (!proj.id) proj.id = uid('proj');
    proj.updatedAt = Date.now();
    this.project = proj;
    this.history = [];
    this.future = [];
    this.ui.selectedItemIds.clear();
    this.ui.openAssignItemId = null;
    this.ui.openLinkItemId = null;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.project));
    } catch {
      // ignore
    }
    await dbPutProject(deepClone(this.project));
    this.savedProjects = await dbListProjects();
    this._savePrefs();
    this.emit();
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

  async duplicateCurrentProject() {
    const copy = deepClone(this.project);
    copy.id = uid('proj');
    copy.meta.title = `${copy.meta.title} (Copy)`;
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
      return;
    }
    this.emit();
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
    this.mutate((p) => Object.assign(p.meta, patch));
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
    });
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
    });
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

  updateSong(songId, patch, { recordHistory = true } = {}) {
    this.mutate((p) => {
      const song = p.assets.songs.find((s) => s.id === songId);
      if (song) Object.assign(song, patch);
    }, { recordHistory });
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
    });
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
    });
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
    });
  }

  addLinkToSong(songId, url, label = '') {
    let cleanUrl = (url || '').trim();
    if (!cleanUrl) return;
    if (!/^https?:\/\//i.test(cleanUrl)) {
      cleanUrl = `https://${cleanUrl}`;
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
    });
  }

  removeLinkFromSong(songId, linkId) {
    this.mutate((p) => {
      const song = p.assets.songs.find((s) => s.id === songId);
      if (!song || !Array.isArray(song.links)) return;
      song.links = song.links.filter((l) => l.id !== linkId);
    });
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
    });
  }

  updateSection(sectionId, patch, { recordHistory = true } = {}) {
    this.mutate((p) => {
      const sec = p.sections.find((s) => s.id === sectionId);
      if (sec) Object.assign(sec, patch);
    }, { recordHistory });
  }

  moveSection(sectionId, direction) {
    this.mutate((p) => {
      const idx = p.sections.findIndex((s) => s.id === sectionId);
      const target = idx + direction;
      if (idx < 0 || target < 0 || target >= p.sections.length) return;
      const [sec] = p.sections.splice(idx, 1);
      p.sections.splice(target, 0, sec);
    });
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
    }, { recordHistory: false });
  }

  // ---- Timeline Item Actions ----

  placeSongInSection(songId, targetSectionId, targetIndex = null) {
    this.mutate((p) => {
      // Remove if already placed elsewhere (so dragging a placed song moves it cleanly)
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
    }, { recordHistory });
  }

  removeItemFromCanvas(itemId) {
    this.mutate((p) => {
      for (const sec of p.sections) {
        sec.items = sec.items.filter((x) => x.id !== itemId);
      }
    });
    this.ui.selectedItemIds.delete(itemId);
  }

  // Move single or multiple selected items as a contiguous block to targetSectionId at targetIndex
  moveItemsTo(itemIds, targetSectionId, targetIndex) {
    const idSet = new Set(itemIds);
    if (idSet.size === 0) return;

    this.mutate((p) => {
      const targetSec = p.sections.find((s) => s.id === targetSectionId);
      if (!targetSec) return;

      // Calculate adjusted insertion index if items are removed before targetIndex in the SAME section
      let adjustedIndex = targetIndex === null ? targetSec.items.length : targetIndex;
      for (let i = 0; i < Math.min(adjustedIndex, targetSec.items.length); i++) {
        if (idSet.has(targetSec.items[i].id)) {
          adjustedIndex -= 1;
        }
      }

      // Extract items in their current visual order across all sections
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
    });
  }

  // Nudge selected items up or down by 1 slot within their section(s)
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
    });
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
        this.emit();
        return;
      }
    }
    if (this.ui.selectedItemIds.has(itemId)) {
      this.ui.selectedItemIds.delete(itemId);
    } else {
      this.ui.selectedItemIds.add(itemId);
    }
    this.ui.lastSelectedItemId = itemId;
    this.emit();
  }

  clearSelection() {
    if (this.ui.selectedItemIds.size === 0) return;
    this.ui.selectedItemIds.clear();
    this.ui.lastSelectedItemId = null;
    this.emit();
  }
}

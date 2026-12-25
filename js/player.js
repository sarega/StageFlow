import {
  dbPutAudioBlob,
  dbGetAudioBlob,
  dbListAudioBlobMeta,
  dbDeleteAudioBlob,
  dbPutSetting,
  dbGetSetting,
  dbDeleteSetting,
} from './db.js';

const AUDIO_EXT_RE = /\.(wav|mp3|m4a|aac|ogg|flac|webm|aiff?)$/i;
const FOLDER_KEY = 'audioFolderHandle';

export function isFolderPickerSupported() {
  return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

export function formatPlayerTime(sec) {
  if (sec === null || sec === undefined || Number.isNaN(sec) || !Number.isFinite(sec)) {
    return '--:--';
  }
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export class LiveAudioPlayer {
  constructor(store) {
    this.store = store;
    this.audio = typeof Audio !== 'undefined' ? new Audio() : null;
    if (this.audio) {
      this.audio.preload = 'auto';
    }

    // Linked local folder state (File System Access API)
    this.folderHandle = null;
    this.folderName = '';
    this.folderPermission = 'none'; // none | prompt | granted
    this.folderFiles = new Map(); // fileName -> FileSystemFileHandle

    // Single-file blobs stored in IndexedDB (songId -> { fileName, size })
    this.blobMeta = new Map();

    // Live playback / cue state
    this.state = {
      activeItemId: null,     // Currently ON AIR item (song, mc, or break)
      activeSongId: null,     // If ON AIR item is a song
      standbyItemId: null,    // Next queued item ready for GO
      hasAudio: false,        // Whether ON AIR item has audio loaded
      status: 'idle',         // idle | loading | playing | paused | fading | ended | live_cue
      currentTime: 0,
      duration: 0,
      masterVolume: 1.0,
      songVolume: 1.0,
      error: null,
      spacebarArmed: false,   // Safety: Spacebar GO/Pause off unless armed
    };

    this._objectUrl = null;
    this._fadeRaf = null;
    this._liveTimer = null;
    this._liveTimerStartMs = 0;
    this._liveTimerOffsetSec = 0;
    this._listeners = new Set();

    this._bindAudioEvents();
  }

  subscribe(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  emit() {
    for (const fn of this._listeners) fn(this);
  }

  _bindAudioEvents() {
    if (!this.audio) return;

    this.audio.addEventListener('timeupdate', () => {
      if (this.state.hasAudio) {
        this.state.currentTime = this.audio.currentTime || 0;
        if (Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
          this.state.duration = this.audio.duration;
        }
        this.emit();
      }
    });

    this.audio.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
        this.state.duration = this.audio.duration;
        // Auto-fill duration into song if it was previously blank!
        if (this.state.activeSongId) {
          const song = this.store.getSongById(this.state.activeSongId);
          if (song && !song.durationSec) {
            this.store.updateSong(
              song.id,
              { durationSec: Math.round(this.audio.duration) },
              { recordHistory: false }
            );
          }
        }
        this.emit();
      }
    });

    this.audio.addEventListener('ended', () => {
      // CRITICAL LIVE-SHOW RULE: Auto-stop at end, NEVER auto-play next song!
      this._cancelFade();
      this.state.status = 'ended';
      this.state.currentTime = this.state.duration;
      this.emit();
    });

    this.audio.addEventListener('error', () => {
      this._cancelFade();
      this.state.status = 'idle';
      this.state.error = 'Audio playback error';
      this.emit();
    });
  }

  async init() {
    await this.refreshBlobMeta();
    const savedHandle = await dbGetSetting(FOLDER_KEY);
    if (savedHandle) {
      this.folderHandle = savedHandle;
      this.folderName = savedHandle.name || '';
      try {
        const perm = await savedHandle.queryPermission({ mode: 'read' });
        this.folderPermission = perm;
        if (perm === 'granted') {
          await this._scanFolder();
        }
      } catch {
        this.folderPermission = 'prompt';
      }
    }
    this.ensureStandby();
    this.emit();
  }

  async refreshBlobMeta() {
    const list = await dbListAudioBlobMeta();
    this.blobMeta.clear();
    for (const item of list) {
      this.blobMeta.set(item.songId, item);
    }
  }

  // ---- Local Folder Linking (File System Access API) ----

  async linkLocalFolder() {
    if (!isFolderPickerSupported()) {
      throw new Error('FOLDER_UNSUPPORTED');
    }
    const handle = await window.showDirectoryPicker({ mode: 'read' });
    this.folderHandle = handle;
    this.folderName = handle.name || 'Local Folder';
    this.folderPermission = 'granted';
    await dbPutSetting(FOLDER_KEY, handle);
    await this._scanFolder();
    this.emit();
    return this.folderFiles.size;
  }

  async reconnectLocalFolder() {
    if (!this.folderHandle) return false;
    const perm = await this.folderHandle.requestPermission({ mode: 'read' });
    this.folderPermission = perm;
    if (perm === 'granted') {
      await this._scanFolder();
      this.emit();
      return true;
    }
    this.emit();
    return false;
  }

  async unlinkLocalFolder() {
    this.folderHandle = null;
    this.folderName = '';
    this.folderPermission = 'none';
    this.folderFiles.clear();
    await dbDeleteSetting(FOLDER_KEY);
    this.emit();
  }

  async _scanFolder() {
    this.folderFiles.clear();
    if (!this.folderHandle) return;
    try {
      for await (const [name, entry] of this.folderHandle.entries()) {
        if (entry.kind === 'file' && AUDIO_EXT_RE.test(name)) {
          this.folderFiles.set(name, entry);
        } else if (entry.kind === 'directory') {
          // Scan 1 level deep so artists can have subfolders!
          try {
            for await (const [subName, subEntry] of entry.entries()) {
              if (subEntry.kind === 'file' && AUDIO_EXT_RE.test(subName)) {
                const rel = `${name}/${subName}`;
                this.folderFiles.set(rel, subEntry);
              }
            }
          } catch {
            // ignore unreadable subfolder
          }
        }
      }
    } catch {
      this.folderPermission = 'prompt';
    }
  }

  getFolderFileNames() {
    return [...this.folderFiles.keys()].sort((a, b) => a.localeCompare(b));
  }

  autoMatchFolderFiles() {
    const fileNames = this.getFolderFileNames();
    if (!fileNames.length) return 0;

    const normalize = (s) =>
      String(s || '')
        .toLowerCase()
        .replace(/\.[^.]+$/, '')
        .replace(/[\s_\-\.\(\)\[\]]+/g, '');

    const stripParens = (s) =>
      String(s || '').replace(/\s*[\(\[].*?[\)\]]\s*/g, ' ').trim();

    const normalizedFiles = fileNames.map((fn) => ({
      fn,
      base: normalize(fn.split('/').pop()),
    }));

    let matched = 0;
    this.store.mutate((p) => {
      for (const song of p.assets.songs) {
        if (song.audioFileName && this.folderFiles.has(song.audioFileName)) continue;
        const normFull = normalize(song.title);
        const normCore = normalize(stripParens(song.title));
        if (!normFull || normFull.length < 2) continue;
        const hit = normalizedFiles.find(
          (f) =>
            f.base.includes(normFull) ||
            normFull.includes(f.base) ||
            (normCore.length >= 2 && (f.base.includes(normCore) || normCore.includes(f.base)))
        );
        if (hit) {
          song.audioFileName = hit.fn;
          matched += 1;
        }
      }
    });
    return matched;
  }

  // ---- Single-File Audio Attachment (IndexedDB Blob) ----

  async attachSingleFileToSong(songId, file) {
    if (!file) return false;
    await dbPutAudioBlob(songId, file);
    await this.refreshBlobMeta();
    this.store.updateSong(songId, { audioFileName: file.name });
    this.emit();
    return true;
  }

  async detachAudioFromSong(songId) {
    await dbDeleteAudioBlob(songId);
    await this.refreshBlobMeta();
    this.store.updateSong(songId, { audioFileName: '' });
    if (this.state.activeSongId === songId) {
      this.stop();
    }
    this.emit();
  }

  // Check whether a song currently has a playable local audio source
  getSongAudioStatus(song) {
    if (!song) return { playable: false, source: 'none', fileName: '' };
    // 1. Linked folder exact match
    if (song.audioFileName && this.folderFiles.has(song.audioFileName)) {
      return { playable: true, source: 'folder', fileName: song.audioFileName };
    }
    // 2. IndexedDB Blob stored for this song
    const blobInfo = this.blobMeta.get(song.id);
    if (blobInfo) {
      return { playable: true, source: 'blob', fileName: blobInfo.fileName };
    }
    // 3. Expected filename in folder, but folder needs reconnect or file missing
    if (song.audioFileName) {
      return {
        playable: false,
        source: this.folderHandle && this.folderPermission !== 'granted' ? 'needs_permission' : 'missing',
        fileName: song.audioFileName,
      };
    }
    return { playable: false, source: 'none', fileName: '' };
  }

  async _resolveAudioBlobForSong(song) {
    // 1. Folder handle
    if (song.audioFileName && this.folderFiles.has(song.audioFileName)) {
      const handle = this.folderFiles.get(song.audioFileName);
      return await handle.getFile();
    }
    // 2. IndexedDB Blob
    const record = await dbGetAudioBlob(song.id);
    if (record && record.blob) {
      return record.blob;
    }
    return null;
  }

  // ---- Show Queue & Playback Controls ----

  ensureStandby() {
    const flat = this.store.getFlatItems();
    if (!flat.length) {
      this.state.standbyItemId = null;
      return;
    }
    const exists = flat.some((x) => x.item.id === this.state.standbyItemId);
    if (!exists) {
      this.state.standbyItemId = flat[0].item.id;
    }
  }

  getNextItemIdAfter(itemId) {
    const flat = this.store.getFlatItems();
    const idx = flat.findIndex((x) => x.item.id === itemId);
    if (idx >= 0 && idx + 1 < flat.length) {
      return flat[idx + 1].item.id;
    }
    return null;
  }

  setStandby(itemId) {
    this.state.standbyItemId = itemId;
    this.emit();
  }

  async goStandby() {
    this.ensureStandby();
    if (!this.state.standbyItemId) return;
    await this.triggerCue(this.state.standbyItemId);
  }

  async triggerCue(itemId) {
    const flat = this.store.getFlatItems();
    const entry = flat.find((x) => x.item.id === itemId);
    if (!entry) return;

    this._stopInternal(false);
    this.state.error = null;
    this.state.activeItemId = itemId;
    this.state.standbyItemId = this.getNextItemIdAfter(itemId);

    const { item } = entry;
    if (item.type === 'song') {
      const song = this.store.getSongById(item.songId);
      this.state.activeSongId = song ? song.id : null;
      this.state.songVolume = song?.audioVolume ?? 1.0;

      if (song) {
        const fileOrBlob = await this._resolveAudioBlobForSong(song);
        if (fileOrBlob && this.audio) {
          this._revokeUrl();
          this._objectUrl = URL.createObjectURL(fileOrBlob);
          this.audio.src = this._objectUrl;
          this.state.hasAudio = true;
          this.state.currentTime = 0;
          this.state.duration = song.durationSec || 0;
          this.state.status = 'loading';
          this._applyEffectiveVolume();
          this.emit();
          try {
            await this.audio.play();
            this.state.status = 'playing';
          } catch (err) {
            this.state.status = 'paused';
            this.state.error = err?.message || 'Unable to start audio';
          }
          this.emit();
          return;
        }
      }

      // Live band song (no local audio file) — run live cue timer!
      this.state.hasAudio = false;
      this.state.currentTime = 0;
      this.state.duration = song?.durationSec || 0;
      this.state.status = 'live_cue';
      this._startLiveTimer(0);
      this.emit();
      return;
    }

    // MC or Break cue — run live cue timer!
    this.state.activeSongId = null;
    this.state.hasAudio = false;
    this.state.currentTime = 0;
    this.state.duration = item.durationSec || 0;
    this.state.status = 'live_cue';
    this._startLiveTimer(0);
    this.emit();
  }

  togglePlayPause() {
    if (!this.state.activeItemId) {
      this.goStandby();
      return;
    }

    if (this.state.hasAudio && this.audio) {
      this._cancelFade();
      this._applyEffectiveVolume();
      if (this.audio.paused || this.state.status === 'ended') {
        if (this.state.status === 'ended') this.audio.currentTime = 0;
        this.audio.play().then(() => {
          this.state.status = 'playing';
          this.emit();
        }).catch(() => {});
      } else {
        this.audio.pause();
        this.state.status = 'paused';
        this.emit();
      }
      return;
    }

    // Live cue timer pause/resume
    if (this.state.status === 'live_cue') {
      this._stopLiveTimer();
      this.state.status = 'paused';
      this.emit();
    } else if (this.state.status === 'paused') {
      this.state.status = 'live_cue';
      this._startLiveTimer(this.state.currentTime);
      this.emit();
    }
  }

  stop() {
    this._stopInternal(true);
    this.emit();
  }

  _stopInternal(resetPosition) {
    this._cancelFade();
    this._stopLiveTimer();
    if (this.audio) {
      this.audio.pause();
      if (resetPosition) {
        try {
          this.audio.currentTime = 0;
        } catch {
          // ignore
        }
      }
    }
    if (resetPosition) {
      this.state.currentTime = 0;
      this.state.status = 'idle';
    }
  }

  fadeOut(seconds = 3) {
    if (!this.state.hasAudio || !this.audio || this.audio.paused) {
      this.stop();
      return;
    }
    this._cancelFade();
    const startVol = this.audio.volume;
    const durationMs = Math.max(200, seconds * 1000);
    const startMs = performance.now();
    this.state.status = 'fading';
    this.emit();

    const step = (now) => {
      const progress = Math.min(1, (now - startMs) / durationMs);
      this.audio.volume = Math.max(0, startVol * (1 - progress));
      if (progress < 1) {
        this._fadeRaf = requestAnimationFrame(step);
      } else {
        this._fadeRaf = null;
        this.audio.pause();
        this.audio.currentTime = 0;
        this._applyEffectiveVolume();
        this.state.currentTime = 0;
        this.state.status = 'idle';
        this.emit();
      }
    };
    this._fadeRaf = requestAnimationFrame(step);
  }

  seek(seconds) {
    if (!this.state.hasAudio || !this.audio || !Number.isFinite(this.state.duration)) return;
    const clamped = Math.max(0, Math.min(seconds, this.state.duration));
    this.audio.currentTime = clamped;
    this.state.currentTime = clamped;
    this.emit();
  }

  setMasterVolume(vol) {
    this.state.masterVolume = Math.max(0, Math.min(1, Number(vol)));
    this._applyEffectiveVolume();
    this.emit();
  }

  setSongVolume(vol) {
    const v = Math.max(0, Math.min(1, Number(vol)));
    this.state.songVolume = v;
    this._applyEffectiveVolume();
    if (this.state.activeSongId) {
      this.store.updateSong(this.state.activeSongId, { audioVolume: v }, { recordHistory: false });
    }
    this.emit();
  }

  setSpacebarArmed(armed) {
    this.state.spacebarArmed = Boolean(armed);
    this.emit();
  }

  _applyEffectiveVolume() {
    if (!this.audio) return;
    this.audio.volume = Math.max(0, Math.min(1, this.state.masterVolume * this.state.songVolume));
  }

  _cancelFade() {
    if (this._fadeRaf) {
      cancelAnimationFrame(this._fadeRaf);
      this._fadeRaf = null;
    }
  }

  _startLiveTimer(offsetSec = 0) {
    this._stopLiveTimer();
    this._liveTimerOffsetSec = offsetSec;
    this._liveTimerStartMs = Date.now();
    this._liveTimer = setInterval(() => {
      this.state.currentTime = this._liveTimerOffsetSec + (Date.now() - this._liveTimerStartMs) / 1000;
      this.emit();
    }, 250);
  }

  _stopLiveTimer() {
    if (this._liveTimer) {
      clearInterval(this._liveTimer);
      this._liveTimer = null;
    }
  }

  _revokeUrl() {
    if (this._objectUrl) {
      URL.revokeObjectURL(this._objectUrl);
      this._objectUrl = null;
    }
  }
}

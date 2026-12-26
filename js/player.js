import {
  dbPutAudioBlob,
  dbGetAudioBlob,
  dbListAudioBlobMeta,
  dbDeleteAudioBlob,
  dbPutSetting,
  dbGetSetting,
  dbDeleteSetting,
} from './db.js';
import { normalizeSongEq, normalizeSongTune, getTunePlaybackRate } from './store.js';
import { isAiffFileName, isAiffArrayBuffer, aiffBufferToWavBlob } from './aiffToWav.js';

const AUDIO_EXT_RE = /\.(wav|mp3|m4a|aac|ogg|flac|webm|aiff?)$/i;
const FOLDER_KEY = 'audioFolderHandle';
const TAURI_FOLDER_KEY = 'tauriAudioFolder';
const GO_DEBOUNCE_MS = 600;

export function isTauriRuntime() {
  return typeof window !== 'undefined' && Boolean(window.__TAURI__?.core?.invoke);
}

export function isFolderPickerSupported() {
  return isTauriRuntime() || (typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function');
}

export function isOutputDeviceSelectionSupported() {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.enumerateDevices) &&
    (typeof HTMLMediaElement !== 'undefined' && typeof HTMLMediaElement.prototype.setSinkId === 'function')
  );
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

export function gainToDbString(linear) {
  const v = Number(linear);
  if (!Number.isFinite(v) || v <= 0.001) return '-∞ dB';
  const db = 20 * Math.log10(v);
  if (Math.abs(db) < 0.05) return '0.0 dB';
  return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

// Analytical RBJ Biquad frequency response in dB so EQ canvas renders accurately
// even before AudioContext is resumed or when no track is playing.
function biquadMagDb(type, f0, gainDb, Q, freq, fs = 48000) {
  const w0 = (2 * Math.PI * Math.min(f0, fs * 0.45)) / fs;
  const cosw0 = Math.cos(w0);
  const sinw0 = Math.sin(w0);
  const q = Math.max(0.1, Q || 0.7);
  const A = Math.pow(10, (gainDb || 0) / 40);
  const alpha = sinw0 / (2 * q);

  let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;

  if (type === 'peaking') {
    b0 = 1 + alpha * A;
    b1 = -2 * cosw0;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cosw0;
    a2 = 1 - alpha / A;
  } else if (type === 'lowshelf') {
    const sq = 2 * Math.sqrt(A) * Math.sqrt((A + 1 / A) * (1 / Math.min(q, 2) - 1) + 2);
    // Standard Web Audio lowshelf shelf slope S=1 approximation via sqrt(A)*sinw0*sqrt(2)
    const shelfAlpha = sinw0 * Math.sqrt(2) / 2;
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * shelfAlpha;
    void sq;
    b0 = A * ((A + 1) - (A - 1) * cosw0 + twoSqrtAAlpha);
    b1 = 2 * A * ((A - 1) - (A + 1) * cosw0);
    b2 = A * ((A + 1) - (A - 1) * cosw0 - twoSqrtAAlpha);
    a0 = (A + 1) + (A - 1) * cosw0 + twoSqrtAAlpha;
    a1 = -2 * ((A - 1) + (A + 1) * cosw0);
    a2 = (A + 1) + (A - 1) * cosw0 - twoSqrtAAlpha;
  } else if (type === 'highshelf') {
    const shelfAlpha = sinw0 * Math.sqrt(2) / 2;
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * shelfAlpha;
    b0 = A * ((A + 1) + (A - 1) * cosw0 + twoSqrtAAlpha);
    b1 = -2 * A * ((A - 1) + (A + 1) * cosw0);
    b2 = A * ((A + 1) + (A - 1) * cosw0 - twoSqrtAAlpha);
    a0 = (A + 1) - (A - 1) * cosw0 + twoSqrtAAlpha;
    a1 = 2 * ((A - 1) - (A + 1) * cosw0);
    a2 = (A + 1) - (A - 1) * cosw0 - twoSqrtAAlpha;
  } else if (type === 'highpass') {
    b0 = (1 + cosw0) / 2;
    b1 = -(1 + cosw0);
    b2 = (1 + cosw0) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosw0;
    a2 = 1 - alpha;
  } else if (type === 'lowpass') {
    b0 = (1 - cosw0) / 2;
    b1 = 1 - cosw0;
    b2 = (1 - cosw0) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosw0;
    a2 = 1 - alpha;
  }

  const w = (2 * Math.PI * freq) / fs;
  const cos1 = Math.cos(w);
  const sin1 = Math.sin(w);
  const cos2 = Math.cos(2 * w);
  const sin2 = Math.sin(2 * w);

  const numRe = (b0 + b1 * cos1 + b2 * cos2) / a0;
  const numIm = (-b1 * sin1 - b2 * sin2) / a0;
  const denRe = (a0 + a1 * cos1 + a2 * cos2) / a0;
  const denIm = (-a1 * sin1 - a2 * sin2) / a0;

  const magSq = (numRe * numRe + numIm * numIm) / Math.max(1e-12, denRe * denRe + denIm * denIm);
  return 10 * Math.log10(Math.max(1e-6, magSq));
}

export function computeEqCurveDb(eqObj, freqs) {
  const eq = normalizeSongEq(eqObj);
  const out = new Float32Array(freqs.length);
  if (!eq.enabled) return out;
  for (let i = 0; i < freqs.length; i++) {
    let totalDb = 0;
    const f = freqs[i];
    for (const band of eq.bands) {
      if (band.type !== 'highpass' && band.type !== 'lowpass' && Math.abs(band.gain) < 0.01) continue;
      totalDb += biquadMagDb(band.type, band.freq, band.gain, band.q, f);
    }
    out[i] = Math.max(-18, Math.min(18, totalDb));
  }
  return out;
}

export class LiveAudioPlayer {
  constructor(store) {
    this.store = store;

    // Dual streaming decks for near-zero-latency standby preloading
    this.decks = [this._createDeck(0), this._createDeck(1)];
    this.activeDeckIdx = 0;

    // Shared Web Audio API graph (lazy initialized on user gesture)
    this.ctx = null;
    this.masterGain = null;
    this.limiter = null;
    this.analyser = null;
    this._vuBuf = null;
    this._graphReady = false;
    this._graphFailed = false;

    // Linked local folder state (File System Access API or Tauri Native FS)
    this.folderHandle = null;
    this.tauriFolderPath = '';
    this.folderName = '';
    this.folderPermission = 'none'; // none | prompt | granted
    this.folderFiles = new Map(); // relPath -> FileSystemFileHandle | fullPathString

    // Lightweight metadata for single-file blobs in IndexedDB (never holds blobs in RAM)
    this.blobMeta = new Map();

    // Audio Output Device (Chrome/Edge setSinkId)
    this.outputDeviceId = '';

    // Screen Wake Lock
    this._wakeLock = null;
    this._wantWakeLock = false;

    // Live playback / cue state
    this.state = {
      activeItemId: null,     // Currently ON AIR item (song, mc, or break)
      activeSongId: null,     // If ON AIR item is a song
      activeProjectId: null,  // Project from which current cue was launched
      activeSnapshot: null,   // Cached { badge, title, meta } so mini-player stays intact anywhere
      standbyItemId: null,    // Next queued item ready for GO
      standbyPreloaded: false,// Backwards-compatible boolean (true iff standbyPreloadState === 'ready')
      standbyPreloadState: 'idle', // idle | loading | ready | error
      standbyPreloadError: null,
      fadeTargetItemId: null, // Locked target cue during Fade & GO
      fadeTargetSnapshot: null, // Cached { badge, title } of locked Fade & GO target
      hasAudio: false,        // Whether ON AIR item has audio loaded
      status: 'idle',         // idle | loading | playing | paused | fading | ended | live_cue
      currentTime: 0,
      duration: 0,
      masterVolume: 1.0,      // 0..1.25
      songVolume: 1.0,        // 0..1.5 (per-track trim)
      fadeDurationSec: 3,     // 2 | 3 | 5
      safeGoLock: true,       // Prevent accidental cut when audio is actively playing
      error: null,
      spacebarArmed: false,   // Keyboard shortcuts (auto-armed in Show Mode)
      showClockRunning: false,
      showElapsedSec: 0,
    };

    this._showClockTimer = null;
    this._showClockStartMs = 0;
    this._showClockOffsetSec = 0;

    this._fadeTimer = null;
    this._fadeRaf = null;
    this._fadeAndGoInFlight = false;
    this._liveTimer = null;
    this._liveTimerStartMs = 0;
    this._liveTimerOffsetSec = 0;
    this._lastGoMs = 0;
    this._generation = 0;
    this._mediaRevision = 0;
    this._queueEnded = false;
    this._preloadToken = 0;
    this._preloadInFlight = false;
    this._preloadInFlightItemId = null;
    this._listeners = new Set();

    this._bindDeckEvents(this.decks[0]);
    this._bindDeckEvents(this.decks[1]);
    this._bindVisibilityWakeLock();
  }

  _createDeck(index) {
    const audio = typeof Audio !== 'undefined' ? new Audio() : null;
    if (audio) {
      audio.preload = 'auto';
      audio.crossOrigin = 'anonymous';
    }
    return {
      index,
      audio,
      objectUrl: null,
      preloadedSongId: null,
      preloadedFileKey: null,
      preloadReady: false,
      preloadCleanup: null,
      sourceNode: null,
      eqNodes: [],
      trackGain: null,
    };
  }

  get activeDeck() {
    return this.decks[this.activeDeckIdx];
  }

  get standbyDeck() {
    return this.decks[1 - this.activeDeckIdx];
  }

  get audio() {
    return this.activeDeck.audio;
  }

  subscribe(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  emit(kind = 'structural') {
    for (const fn of this._listeners) fn(this, kind);
  }

  // ---- Web Audio API Graph (1 AudioContext, 2 Streaming Deck Chains) ----

  _ensureAudioGraph() {
    if (this._graphReady || this._graphFailed) return this._graphReady;
    const AudioCtx = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
    if (!AudioCtx) {
      this._graphFailed = true;
      return false;
    }
    try {
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.state.masterVolume;

      // Transparent Safety Limiter so +12dB EQ or +3.5dB trim never clips harsh digital distortion
      this.limiter = this.ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -1.0;
      this.limiter.knee.value = 3.0;
      this.limiter.ratio.value = 16.0;
      this.limiter.attack.value = 0.002;
      this.limiter.release.value = 0.12;

      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.78;
      this._vuBuf = new Uint8Array(this.analyser.fftSize);

      this.masterGain.connect(this.limiter);
      this.limiter.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);

      for (const deck of this.decks) {
        if (!deck.audio) continue;
        deck.sourceNode = this.ctx.createMediaElementSource(deck.audio);
        deck.eqNodes = [0, 1, 2, 3].map(() => this.ctx.createBiquadFilter());
        deck.trackGain = this.ctx.createGain();
        deck.trackGain.gain.value = 1.0;

        // Chain: source -> EQ0 -> EQ1 -> EQ2 -> EQ3 -> trackGain -> masterGain
        deck.sourceNode.connect(deck.eqNodes[0]);
        deck.eqNodes[0].connect(deck.eqNodes[1]);
        deck.eqNodes[1].connect(deck.eqNodes[2]);
        deck.eqNodes[2].connect(deck.eqNodes[3]);
        deck.eqNodes[3].connect(deck.trackGain);
        deck.trackGain.connect(this.masterGain);
      }

      if (this.outputDeviceId && typeof this.ctx.setSinkId === 'function') {
        this.ctx.setSinkId(this.outputDeviceId).catch(() => {});
      }

      this._graphReady = true;
      return true;
    } catch {
      this._graphFailed = true;
      return false;
    }
  }

  async _resumeContext() {
    if (this.ctx && this.ctx.state === 'suspended') {
      try {
        await this.ctx.resume();
      } catch {
        // ignore
      }
    }
  }

  _applyEqToDeck(deck, eqObj) {
    if (!this._graphReady || !deck.eqNodes || deck.eqNodes.length !== 4 || !this.ctx) return;
    const eq = normalizeSongEq(eqObj);
    const now = this.ctx.currentTime;
    const tau = 0.015; // 15ms smooth parameter ramp (zipper-free)

    for (let i = 0; i < 4; i++) {
      const node = deck.eqNodes[i];
      const band = eq.bands[i];
      if (!eq.enabled) {
        if (node.type !== 'peaking') node.type = 'peaking';
        node.frequency.setTargetAtTime(band.freq, now, tau);
        node.Q.setTargetAtTime(1.0, now, tau);
        node.gain.setTargetAtTime(0, now, tau);
      } else {
        if (node.type !== band.type) node.type = band.type;
        node.frequency.setTargetAtTime(Math.max(20, Math.min(20000, band.freq)), now, tau);
        node.Q.setTargetAtTime(Math.max(0.3, Math.min(10, band.q)), now, tau);
        node.gain.setTargetAtTime(
          band.type === 'highpass' || band.type === 'lowpass' ? 0 : Math.max(-12, Math.min(12, band.gain)),
          now,
          tau
        );
      }
    }
  }

  setSongEq(songId, eqObj) {
    const clean = normalizeSongEq(eqObj);
    this.store.updateSongEq(songId, clean, { recordHistory: false });
    if (this.state.activeSongId === songId && this._graphReady) {
      this._applyEqToDeck(this.activeDeck, clean);
    }
    this.emit('eq');
  }

  _applyTuneToDeck(deck, tuneObj) {
    if (!deck?.audio) return;
    const rate = getTunePlaybackRate(tuneObj);
    try {
      // Disable pitch preservation (varispeed resampling) for zero-artifact intonation & pitch tuning
      if ('preservesPitch' in deck.audio) deck.audio.preservesPitch = false;
      if ('webkitPreservesPitch' in deck.audio) deck.audio.webkitPreservesPitch = false;
      if ('mozPreservesPitch' in deck.audio) deck.audio.mozPreservesPitch = false;
      deck.audio.playbackRate = rate;
    } catch {
      // ignore unsupported platform error
    }
  }

  setSongTune(songId, tuneObj) {
    const clean = normalizeSongTune(tuneObj);
    this.store.updateSongTune(songId, clean, { recordHistory: false });
    if (this.state.activeSongId === songId && this.activeDeck?.audio) {
      this._applyTuneToDeck(this.activeDeck, clean);
    }
    this.emit('eq');
  }

  getOutputLevel() {
    if (!this._graphReady || !this.analyser || !this._vuBuf) {
      return { peak: 0, db: -60, clipping: false };
    }
    if (this.state.status !== 'playing' && this.state.status !== 'fading') {
      return { peak: 0, db: -60, clipping: false };
    }
    this.analyser.getByteTimeDomainData(this._vuBuf);
    let maxDev = 0;
    for (let i = 0; i < this._vuBuf.length; i++) {
      const dev = Math.abs(this._vuBuf[i] - 128) / 128;
      if (dev > maxDev) maxDev = dev;
    }
    const db = maxDev > 0.0005 ? 20 * Math.log10(maxDev) : -60;
    // Map -48dB..0dB to 0..1 visual meter scale
    const meter = Math.max(0, Math.min(1, (db + 48) / 48));
    return { peak: meter, db, clipping: maxDev >= 0.96 };
  }

  async listOutputDevices() {
    if (!isOutputDeviceSelectionSupported()) return [];
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices.filter((d) => d.kind === 'audiooutput');
    } catch {
      return [];
    }
  }

  async setOutputDevice(deviceId) {
    this.outputDeviceId = deviceId || '';
    try {
      if (this.ctx && typeof this.ctx.setSinkId === 'function') {
        await this.ctx.setSinkId(this.outputDeviceId);
      }
      for (const deck of this.decks) {
        if (deck.audio && typeof deck.audio.setSinkId === 'function') {
          await deck.audio.setSinkId(this.outputDeviceId);
        }
      }
      this.emit('structural');
      return true;
    } catch {
      return false;
    }
  }

  // ---- Screen Wake Lock ----

  _bindVisibilityWakeLock() {
    if (typeof document === 'undefined') return;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this._wantWakeLock) {
        this._acquireWakeLock();
      }
    });
  }

  async setWakeLock(enabled) {
    this._wantWakeLock = Boolean(enabled);
    if (enabled) {
      await this._acquireWakeLock();
    } else {
      await this._releaseWakeLock();
    }
  }

  async _acquireWakeLock() {
    if (typeof navigator === 'undefined' || !navigator.wakeLock) return;
    if (this._wakeLock) return;
    try {
      this._wakeLock = await navigator.wakeLock.request('screen');
      this._wakeLock.addEventListener('release', () => {
        this._wakeLock = null;
      });
    } catch {
      // ignore if battery saver or unsupported
    }
  }

  async _releaseWakeLock() {
    if (!this._wakeLock) return;
    try {
      await this._wakeLock.release();
    } catch {
      // ignore
    }
    this._wakeLock = null;
  }

  // ---- Deck Audio Events ----

  _bindDeckEvents(deck) {
    const audio = deck.audio;
    if (!audio) return;

    audio.addEventListener('timeupdate', () => {
      if (deck.index !== this.activeDeckIdx || !this.state.hasAudio) return;
      this.state.currentTime = audio.currentTime || 0;
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        this.state.duration = audio.duration;
      }
      this.emit('tick');
    });

    audio.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        // Auto-fill duration into song if previously blank
        const targetSongId =
          deck.index === this.activeDeckIdx ? this.state.activeSongId : deck.preloadedSongId;
        if (targetSongId) {
          const song = this.store.getSongById(targetSongId);
          if (song && !song.durationSec) {
            this.store.updateSong(
              song.id,
              { durationSec: Math.round(audio.duration) },
              { recordHistory: false, scopes: ['topbar', 'canvas'] }
            );
          }
        }
        if (deck.index === this.activeDeckIdx && this.state.hasAudio) {
          this.state.duration = audio.duration;
          this.emit('tick');
        }
      }
    });

    audio.addEventListener('ended', () => {
      if (deck.index !== this.activeDeckIdx || !audio.ended || !this.state.hasAudio ||
          !['playing', 'fading'].includes(this.state.status)) return;
      // CRITICAL LIVE-SHOW RULE:
      // 1) If a Fade & GO was actively fading out toward a locked target cue,
      //    complete the fade cleanly so the locked transition proceeds deterministically without stuck lock.
      // 2) Otherwise, auto-stop at end and NEVER auto-play the next song!
      if (this.state.status === 'fading' && this.state.fadeTargetItemId && this._fadeDone) {
        const done = this._fadeDone;
        this._fadeDone = null;
        this._clearFadeTimersOnly();
        this.state.currentTime = 0;
        this.state.status = 'idle';
        this._applyEffectiveVolume(true);
        this._updateMediaSessionState('none');
        this.emit('structural');
        done(true);
        return;
      }
      this._cancelFade();
      this.state.status = 'ended';
      this.state.currentTime = this.state.duration;
      this._updateMediaSessionState('paused');
      this.emit('structural');
    });

    audio.addEventListener('error', () => {
      if (deck.index !== this.activeDeckIdx || !audio.error || !this.state.hasAudio ||
          this.state.status === 'idle') return;
      this._cancelFade();
      this._fadeAndGoInFlight = false;
      this.state.fadeTargetItemId = null;
      this.state.fadeTargetSnapshot = null;
      this.state.status = 'idle';
      this._generation++;
      this.state.error = 'Audio playback error';
      this.setStandby(this.state.activeItemId);
      this.emit('structural');
    });
  }

  // ---- Media Session API (Background OS Controls, Next Disabled for Safety) ----

  _updateMediaSession(title, artist) {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      if (typeof MediaMetadata !== 'undefined') {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: title || 'StageFlow Cue',
          artist: artist || this.store.project?.meta?.title || 'StageFlow',
          album: 'StageFlow Live Playback',
        });
      }
      navigator.mediaSession.setActionHandler('play', () => {
        if (this.state.status === 'paused' || this.state.status === 'ended') this.togglePlayPause();
      });
      navigator.mediaSession.setActionHandler('pause', () => {
        if (this.state.status === 'playing' || this.state.status === 'live_cue') this.togglePlayPause();
      });
      navigator.mediaSession.setActionHandler('stop', () => this.stop());
      // Intentionally disable nexttrack/previoustrack so media keys never skip a live cue!
      navigator.mediaSession.setActionHandler('nexttrack', null);
      navigator.mediaSession.setActionHandler('previoustrack', null);
    } catch {
      // ignore
    }
  }

  _updateMediaSessionState(playbackState) {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = playbackState;
    } catch {
      // ignore
    }
  }

  // ---- Init & Local Audio Folder ----

  async init() {
    await this.refreshBlobMeta();

    if (isTauriRuntime()) {
      const savedTauri = await dbGetSetting(TAURI_FOLDER_KEY);
      if (savedTauri && savedTauri.path) {
        this.tauriFolderPath = savedTauri.path;
        this.folderName = savedTauri.name || savedTauri.path.split('/').pop() || 'Local Folder';
        this.folderPermission = 'granted';
        await this._scanFolder();
      }
      this.ensureStandby();
      if (this.state.standbyItemId && this.state.standbyPreloadState !== 'ready') {
        this._preloadStandby();
      }
      this.emit('structural');
      return;
    }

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
    if (this.state.standbyItemId && this.state.standbyPreloadState !== 'ready') {
      this._preloadStandby();
    }
    this.emit('structural');
  }

  async refreshBlobMeta() {
    const list = await dbListAudioBlobMeta();
    this.blobMeta.clear();
    for (const item of list) {
      this.blobMeta.set(item.songId, item);
    }
  }

  async linkLocalFolder() {
    if (!isFolderPickerSupported()) {
      throw new Error('FOLDER_UNSUPPORTED');
    }

    if (isTauriRuntime()) {
      const picked = await window.__TAURI__.core.invoke('pick_audio_folder');
      if (!picked || !picked.path) {
        const err = new Error('User cancelled');
        err.name = 'AbortError';
        throw err;
      }
      this.tauriFolderPath = picked.path;
      this.folderName = picked.name || 'Local Folder';
      this.folderPermission = 'granted';
      await dbPutSetting(TAURI_FOLDER_KEY, { path: picked.path, name: this.folderName });
      await this._scanFolder();
      this._preloadStandby();
      this.emit('structural');
      return this.folderFiles.size;
    }

    const handle = await window.showDirectoryPicker({ mode: 'read' });
    this.folderHandle = handle;
    this.folderName = handle.name || 'Local Folder';
    this.folderPermission = 'granted';
    await dbPutSetting(FOLDER_KEY, handle);
    await this._scanFolder();
    this._preloadStandby();
    this.emit('structural');
    return this.folderFiles.size;
  }

  async reconnectLocalFolder() {
    if (isTauriRuntime() && this.tauriFolderPath) {
      this.folderPermission = 'granted';
      await this._scanFolder();
      this._preloadStandby();
      this.emit('structural');
      return true;
    }
    if (!this.folderHandle) return false;
    const perm = await this.folderHandle.requestPermission({ mode: 'read' });
    this.folderPermission = perm;
    if (perm === 'granted') {
      await this._scanFolder();
      this._preloadStandby();
      this.emit('structural');
      return true;
    }
    this.emit('structural');
    return false;
  }

  async unlinkLocalFolder() {
    this.folderHandle = null;
    this.tauriFolderPath = '';
    this.folderName = '';
    this.folderPermission = 'none';
    this._mediaRevision++;
    this.folderFiles.clear();
    await dbDeleteSetting(FOLDER_KEY);
    await dbDeleteSetting(TAURI_FOLDER_KEY);
    this.emit('structural');
  }

  async _scanFolder() {
    this._mediaRevision++;
    this.folderFiles.clear();

    if (isTauriRuntime()) {
      if (!this.tauriFolderPath) return;
      try {
        const entries = await window.__TAURI__.core.invoke('scan_audio_folder', {
          folderPath: this.tauriFolderPath,
        });
        for (const entry of entries || []) {
          this.folderFiles.set(entry.rel_path, entry.full_path);
        }
      } catch {
        this.folderPermission = 'prompt';
      }
      return;
    }

    if (!this.folderHandle) return;
    const scanDir = async (dirHandle, prefix, depth) => {
      if (depth > 3) return;
      for await (const [name, entry] of dirHandle.entries()) {
        if (entry.kind === 'file' && AUDIO_EXT_RE.test(name)) {
          const rel = prefix ? `${prefix}/${name}` : name;
          this.folderFiles.set(rel, entry);
        } else if (entry.kind === 'directory' && !name.startsWith('.')) {
          try {
            await scanDir(entry, prefix ? `${prefix}/${name}` : name, depth + 1);
          } catch {
            // ignore unreadable subfolder
          }
        }
      }
    };
    try {
      await scanDir(this.folderHandle, '', 0);
    } catch {
      this.folderPermission = 'prompt';
    }
  }

  getFolderFileNames() {
    return [...this.folderFiles.keys()].sort((a, b) => a.localeCompare(b));
  }

  // Smart scoring Auto-Match: strips track numbers, ranks exact/core/token overlap
  autoMatchFolderFiles() {
    const fileNames = this.getFolderFileNames();
    if (!fileNames.length) return 0;

    const stripTrackPrefix = (s) =>
      String(s || '')
        .replace(/^(track\s*)?\d{1,3}[\s._\-)]+/i, '')
        .trim();

    const stripParens = (s) =>
      String(s || '').replace(/\s*[\(\[].*?[\)\]]\s*/g, ' ').trim();

    const normalize = (s) =>
      String(s || '')
        .toLowerCase()
        .replace(/\.[^.]+$/, '')
        .replace(/[\s_\-.,()\[\]'"!?:;]+/g, '');

    const tokenize = (s) =>
      String(s || '')
        .toLowerCase()
        .replace(/\.[^.]+$/, '')
        .replace(/[\(\)\[\]_\-.,]+/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 2);

    const parsedFiles = fileNames.map((fn) => {
      const rawName = fn.split('/').pop().replace(/\.[^.]+$/, '');
      const noNum = stripTrackPrefix(rawName);
      return {
        fn,
        normRaw: normalize(rawName),
        normNoNum: normalize(noNum),
        normCore: normalize(stripParens(noNum)),
        tokens: new Set(tokenize(noNum)),
      };
    });

    let matched = 0;
    this.store.mutate((p) => {
      for (const song of p.assets.songs) {
        if (this.getSongAudioStatus(song).playable) continue;
        const songFull = normalize(song.title);
        const songCore = normalize(stripParens(song.title));
        const songTokens = tokenize(song.title);
        if (!songFull || songFull.length < 2) continue;

        let best = null;
        let bestScore = 0;

        for (const f of parsedFiles) {
          let score = 0;
          if (f.normNoNum === songFull || f.normRaw === songFull) {
            score = 100;
          } else if (songCore.length >= 2 && f.normCore === songCore) {
            score = 92;
          } else if (songFull.length >= 3 && f.normNoNum.includes(songFull)) {
            score = 72 + Math.min(18, (songFull.length / Math.max(1, f.normNoNum.length)) * 18);
          } else if (songCore.length >= 3 && f.normCore.includes(songCore)) {
            score = 65 + Math.min(15, (songCore.length / Math.max(1, f.normCore.length)) * 15);
          } else if (f.normCore.length >= 4 && songFull.includes(f.normCore)) {
            score = 58 + Math.min(12, (f.normCore.length / Math.max(1, songFull.length)) * 12);
          } else if (songTokens.length >= 2 && f.tokens.size >= 2) {
            let hits = 0;
            for (const tk of songTokens) if (f.tokens.has(tk)) hits++;
            const ratio = hits / Math.max(songTokens.length, f.tokens.size);
            if (ratio >= 0.6) score = 50 + ratio * 25;
          }

          if (score > bestScore) {
            bestScore = score;
            best = f;
          }
        }

        if (best && bestScore >= 60) {
          song.preferAttached = false;
          song.audioFileName = best.fn;
          matched += 1;
        }
      }
    });
    if (matched > 0) this._preloadStandby();
    return matched;
  }

  // Batch metadata duration scan (reads 1 file at a time, revoking URL immediately)
  async scanMissingDurations(onProgress = null) {
    const songs = this.store.project.assets.songs.filter((s) => {
      if (s.durationSec) return false;
      return this.getSongAudioStatus(s).playable;
    });
    if (songs.length === 0) return 0;

    const probe = new Audio();
    probe.preload = 'metadata';
    let updated = 0;
    const updates = [];

    for (let i = 0; i < songs.length; i++) {
      const song = songs[i];
      if (onProgress) onProgress(i + 1, songs.length, song.title);
      try {
        const src = await this._resolveAudioSrcForSong(song);
        if (!src) continue;
        const { url, isObjectUrl } = src;
        const dur = await new Promise((resolve) => {
          const cleanup = () => {
            probe.onloadedmetadata = null;
            probe.onerror = null;
            if (isObjectUrl) URL.revokeObjectURL(url);
          };
          const timer = setTimeout(() => {
            cleanup();
            resolve(null);
          }, 5000);
          probe.onloadedmetadata = () => {
            clearTimeout(timer);
            const d = Number.isFinite(probe.duration) && probe.duration > 0 ? Math.round(probe.duration) : null;
            cleanup();
            resolve(d);
          };
          probe.onerror = () => {
            clearTimeout(timer);
            cleanup();
            resolve(null);
          };
          probe.src = url;
        });
        if (dur) {
          updates.push([song.id, dur]);
          updated += 1;
        }
      } catch {
        // skip unreadable file
      }
    }

    if (updates.length > 0) {
      this.store.mutate((p) => {
        const map = new Map(updates);
        for (const s of p.assets.songs) {
          if (map.has(s.id)) s.durationSec = map.get(s.id);
        }
      }, { recordHistory: false });
    }
    return updated;
  }

  // Preflight summary of queued songs' audio readiness
  getPreflightStats() {
    const flat = this.store.getFlatItems();
    const bktSpecIds = new Set(
      (this.store.project.assets.specs || [])
        .filter((s) => /backing|bkt|track|click/i.test(s.name))
        .map((s) => s.id)
    );
    let totalSongs = 0;
    let playable = 0;
    let missing = [];
    let needsPerm = 0;
    let bktWithoutAudio = [];

    for (const entry of flat) {
      if (entry.item.type !== 'song') continue;
      totalSongs += 1;
      const song = this.store.getSongById(entry.item.songId);
      if (!song) {
        missing.push({ itemId: entry.item.id, songNo: entry.songNumber, title: 'Missing song', reason: 'missing' });
        continue;
      }
      const st = this.getSongAudioStatus(song);
      if (st.playable) {
        playable += 1;
      } else if (st.source === 'needs_permission') {
        needsPerm += 1;
        missing.push({ itemId: entry.item.id, songNo: entry.songNumber, title: song.title, reason: 'needs_permission' });
      } else if (st.source === 'missing') {
        missing.push({ itemId: entry.item.id, songNo: entry.songNumber, title: song.title, reason: 'missing' });
      } else if ((song.specIds || []).some((id) => bktSpecIds.has(id))) {
        bktWithoutAudio.push({ itemId: entry.item.id, songNo: entry.songNumber, title: song.title, reason: 'bkt_unattached' });
      }
    }
    return { totalSongs, playable, missing, needsPerm, bktWithoutAudio };
  }

  // ---- Single-File Audio Attachment (IndexedDB Blob) ----

  async attachSingleFileToSong(songId, file) {
    if (!file) return false;
    if (!await dbPutAudioBlob(songId, file)) throw new Error('Audio save failed');
    this._mediaRevision++;
    await this.refreshBlobMeta();
    this.store.updateSong(songId, { audioFileName: file.name, preferAttached: true }, { scopes: ['canvas'] });
    this._preloadStandby();
    this.emit('structural');
    return true;
  }

  async detachAudioFromSong(songId) {
    await dbDeleteAudioBlob(songId);
    await this.refreshBlobMeta();
    this.store.updateSong(songId, { audioFileName: '', preferAttached: false }, { scopes: ['canvas'] });
    if (this.state.activeSongId === songId) {
      this.stop();
    }
    this._preloadStandby();
    this.emit('structural');
  }

  getSongAudioStatus(song) {
    if (!song) return { playable: false, source: 'none', fileName: '' };
    if (!song.preferAttached && song.audioFileName && this.folderFiles.has(song.audioFileName)) {
      return { playable: true, source: 'folder', fileName: song.audioFileName };
    }
    const blobInfo = this.blobMeta.get(song.id);
    if (blobInfo && (!song.audioFileName || song.audioFileName === blobInfo.fileName)) {
      return { playable: true, source: 'blob', fileName: blobInfo.fileName };
    }
    if (song.audioFileName) {
      return {
        playable: false,
        source: this.folderHandle && this.folderPermission !== 'granted' ? 'needs_permission' : 'missing',
        fileName: song.audioFileName,
      };
    }
    return { playable: false, source: 'none', fileName: '' };
  }

  async _blobToPlayableSrc(blob, fileName = '') {
    if (isAiffFileName(fileName) || /aiff?/i.test(blob.type || '')) {
      const buf = await blob.arrayBuffer();
      if (isAiffArrayBuffer(buf)) {
        const wavBlob = aiffBufferToWavBlob(buf);
        return { url: URL.createObjectURL(wavBlob), isObjectUrl: true };
      }
    }
    return { url: URL.createObjectURL(blob), isObjectUrl: true };
  }

  async _resolveAudioSrcForSong(song) {
    if (!song.preferAttached && song.audioFileName && this.folderFiles.has(song.audioFileName)) {
      const entry = this.folderFiles.get(song.audioFileName);
      if (typeof entry === 'string' && isTauriRuntime()) {
        const assetUrl = window.__TAURI__.core.convertFileSrc(entry);
        if (isAiffFileName(song.audioFileName)) {
          try {
            const res = await fetch(assetUrl);
            if (res.ok) {
              const buf = await res.arrayBuffer();
              if (isAiffArrayBuffer(buf)) {
                const wavBlob = aiffBufferToWavBlob(buf);
                return { url: URL.createObjectURL(wavBlob), isObjectUrl: true };
              }
            }
          } catch {
            // fallback to native asset URL below
          }
        }
        return {
          url: assetUrl,
          isObjectUrl: false,
        };
      }
      if (entry && typeof entry.getFile === 'function') {
        const file = await entry.getFile();
        return await this._blobToPlayableSrc(file, file.name || song.audioFileName);
      }
    }
    const record = await dbGetAudioBlob(song.id);
    if (record && record.blob) {
      return await this._blobToPlayableSrc(record.blob, record.fileName || song.audioFileName);
    }
    return null;
  }

  // ---- Standby Deck Preloading (True Media Readiness: idle | loading | ready | error) ----

  _clearDeckPreloadListeners(deck) {
    if (deck?.preloadCleanup) {
      try {
        deck.preloadCleanup();
      } catch {
        // ignore
      }
      deck.preloadCleanup = null;
    }
  }

  _setStandbyPreloadState(nextState, errorMsg = null) {
    this.state.standbyPreloadState = nextState;
    this.state.standbyPreloaded = nextState === 'ready';
    this.state.standbyPreloadError = nextState === 'error' ? (errorMsg || 'Audio load error') : null;
  }

  isStandbyReadyForFadeGo(targetId = this.state.standbyItemId) {
    if (!targetId) return { ready: false, reason: 'empty', needsAudio: false };
    const entry = this.store.getFlatItems().find((x) => x.item.id === targetId);
    if (!entry) return { ready: false, reason: 'missing', needsAudio: false };
    // Non-audio cues (MC, Break, Changeover) never require audio preload
    if (entry.item.type !== 'song') {
      return { ready: true, reason: null, needsAudio: false };
    }
    const song = this.store.getSongById(entry.item.songId);
    if (!song) return { ready: false, reason: 'missing', needsAudio: true };

    const audioStatus = this.getSongAudioStatus(song);
    const required = Boolean(
      song.audioFileName ||
        this.store.project.assets.specs?.some(
          (spec) => song.specIds?.includes(spec.id) && /backing|bkt|track|click/i.test(spec.name)
        )
    );
    if (!audioStatus.playable) {
      if (required) return { ready: false, reason: 'missing', needsAudio: true };
      // Intentional Live Band song without backing track
      return { ready: true, reason: null, needsAudio: false };
    }

    const expectedFileKey = `${this._mediaRevision}|${song.id}|${audioStatus.source}|${audioStatus.fileName}`;
    const deck = this.standbyDeck;
    const hasEventApi = typeof deck?.audio?.addEventListener === 'function';
    const hasReadyState = typeof deck?.audio?.readyState === 'number';
    const mediaReady = !hasEventApi || !hasReadyState || deck.audio.readyState >= 2;

    const genuinelyReady =
      this.state.standbyItemId === targetId &&
      this.state.standbyPreloadState === 'ready' &&
      Boolean(deck && deck.preloadReady) &&
      deck.preloadedSongId === song.id &&
      deck.preloadedFileKey === expectedFileKey &&
      Boolean(deck.objectUrl) &&
      !deck.audio?.error &&
      mediaReady;

    if (genuinelyReady) {
      return { ready: true, reason: null, needsAudio: true };
    }
    return {
      ready: false,
      reason: this.state.standbyPreloadState === 'error' ? 'preload_error' : 'preload_not_ready',
      needsAudio: true,
    };
  }

  retryStandbyPreload() {
    const deck = this.standbyDeck;
    if (deck) {
      this._clearDeckPreloadListeners(deck);
      deck.preloadedFileKey = null;
      deck.preloadedSongId = null;
      deck.preloadReady = false;
      this._revokeDeckUrl(deck);
    }
    return this._preloadStandby();
  }

  async _preloadStandby() {
    const token = ++this._preloadToken;
    const deck = this.standbyDeck;
    this._clearDeckPreloadListeners(deck);
    this._preloadInFlight = false;
    this._preloadInFlightItemId = null;
    this._setStandbyPreloadState('idle', null);

    if (!deck || !deck.audio || !this.state.standbyItemId) {
      this.emit('standby');
      return;
    }

    const targetStandbyItemId = this.state.standbyItemId;
    const flat = this.store.getFlatItems();
    const entry = flat.find((x) => x.item.id === targetStandbyItemId);
    if (!entry || entry.item.type !== 'song') {
      deck.preloadedSongId = null;
      deck.preloadedFileKey = null;
      deck.preloadReady = false;
      this.emit('standby');
      return;
    }

    const song = this.store.getSongById(entry.item.songId);
    if (!song) {
      this.emit('standby');
      return;
    }
    const status = this.getSongAudioStatus(song);
    if (!status.playable) {
      deck.preloadedSongId = null;
      deck.preloadedFileKey = null;
      deck.preloadReady = false;
      const required = Boolean(
        song.audioFileName ||
          this.store.project.assets.specs?.some(
            (spec) => song.specIds?.includes(spec.id) && /backing|bkt|track|click/i.test(spec.name)
          )
      );
      if (required) {
        this._setStandbyPreloadState('error', `ไม่พบไฟล์เสียง: ${song.title}`);
      }
      this.emit('standby');
      return;
    }

    const fileKey = `${this._mediaRevision}|${song.id}|${status.source}|${status.fileName}`;
    const hasEventApi = typeof deck.audio.addEventListener === 'function';
    const hasReadyState = typeof deck.audio.readyState === 'number';

    if (deck.preloadedFileKey === fileKey && deck.objectUrl && !deck.audio.error) {
      if (deck.preloadReady || (hasReadyState && deck.audio.readyState >= 3) || !hasEventApi) {
        deck.preloadReady = true;
        this._setStandbyPreloadState('ready', null);
        this.emit('standby');
        return;
      }
    }

    this._preloadInFlight = true;
    this._preloadInFlightItemId = targetStandbyItemId;
    this._setStandbyPreloadState('loading', null);
    this.emit('standby');

    try {
      const src = await this._resolveAudioSrcForSong(song);
      if (token !== this._preloadToken || deck !== this.standbyDeck || this.state.standbyItemId !== targetStandbyItemId) {
        if (src?.isObjectUrl) URL.revokeObjectURL(src.url);
        return;
      }
      if (!src) {
        this._preloadInFlight = false;
        this._preloadInFlightItemId = null;
        deck.preloadedSongId = null;
        deck.preloadedFileKey = null;
        deck.preloadReady = false;
        this._setStandbyPreloadState('error', `ไม่สามารถอ่านไฟล์เสียง: ${song.title}`);
        this.emit('standby');
        return;
      }

      this._revokeDeckUrl(deck);
      deck.objectUrl = src.url;
      deck.preloadedSongId = song.id;
      deck.preloadedFileKey = fileKey;
      deck.preloadReady = false;

      const isStillCurrent = () =>
        token === this._preloadToken &&
        deck === this.standbyDeck &&
        this.state.standbyItemId === targetStandbyItemId &&
        deck.preloadedFileKey === fileKey;

      const markReady = () => {
        if (!isStillCurrent()) return;
        this._clearDeckPreloadListeners(deck);
        this._preloadInFlight = false;
        this._preloadInFlightItemId = null;
        deck.preloadReady = true;
        this._setStandbyPreloadState('ready', null);
        this.emit('standby');
      };

      const markError = (msg) => {
        if (!isStillCurrent()) return;
        this._clearDeckPreloadListeners(deck);
        this._preloadInFlight = false;
        this._preloadInFlightItemId = null;
        this._revokeDeckUrl(deck);
        deck.preloadedSongId = null;
        deck.preloadedFileKey = null;
        deck.preloadReady = false;
        this._setStandbyPreloadState('error', msg || `ไฟล์เสียงมีปัญหา: ${song.title}`);
        this.emit('standby');
      };

      if (hasEventApi) {
        const onCanPlay = () => {
          // Verify actual media buffer readiness (never trust loadedmetadata alone)
          if (typeof deck.audio.readyState === 'number' && deck.audio.readyState < 2) return;
          markReady();
        };
        const onError = () => markError(`ไฟล์เสียงเสียหายหรือเล่นไม่ได้: ${song.title}`);
        const timeoutId = setTimeout(() => {
          if (typeof deck.audio.readyState === 'number' && deck.audio.readyState >= 3) {
            markReady();
          } else {
            markError(`โหลดไฟล์เสียงไม่ทันเวลา: ${song.title}`);
          }
        }, 12000);
        if (typeof timeoutId?.unref === 'function') timeoutId.unref();

        deck.audio.addEventListener('canplay', onCanPlay);
        deck.audio.addEventListener('canplaythrough', onCanPlay);
        deck.audio.addEventListener('error', onError);
        deck.preloadCleanup = () => {
          clearTimeout(timeoutId);
          deck.audio.removeEventListener('canplay', onCanPlay);
          deck.audio.removeEventListener('canplaythrough', onCanPlay);
          deck.audio.removeEventListener('error', onError);
        };
      }

      deck.audio.pause();
      deck.audio.crossOrigin = src.isObjectUrl ? null : 'anonymous';
      deck.audio.src = deck.objectUrl;
      deck.audio.load();

      // Already buffered/cached or bare headless mock without event API
      if (!hasEventApi) {
        if (!hasReadyState || deck.audio.readyState >= 3) {
          markReady();
        }
      } else if (hasReadyState && deck.audio.readyState >= 3) {
        markReady();
      }
    } catch (err) {
      if (token !== this._preloadToken) return;
      this._clearDeckPreloadListeners(deck);
      this._preloadInFlight = false;
      this._preloadInFlightItemId = null;
      this._revokeDeckUrl(deck);
      deck.preloadedSongId = null;
      deck.preloadedFileKey = null;
      deck.preloadReady = false;
      this._setStandbyPreloadState('error', err?.message || `โหลดไฟล์เสียงไม่สำเร็จ: ${song.title}`);
      this.emit('standby');
    }
  }

  // ---- Show Queue & Playback Controls ----

  isFadeLocked() {
    return Boolean(this._fadeAndGoInFlight || this.state.fadeTargetItemId);
  }

  _buildTargetSnapshot(itemId) {
    const flat = this.store.getFlatItems();
    const entry = flat.find((x) => x.item.id === itemId);
    if (!entry) return null;
    const song = entry.item.type === 'song' ? this.store.getSongById(entry.item.songId) : null;
    const status = song ? this.getSongAudioStatus(song) : null;
    return this._buildSnapshot(entry, song, status);
  }

  isActivelyPlaying() {
    return (
      this.state.status === 'loading' ||
      this.state.status === 'playing' ||
      this.state.status === 'live_cue' ||
      this.state.status === 'fading'
    );
  }

  ensureStandby() {
    const flat = this.store.getFlatItems();
    if (!flat.length) {
      this.state.standbyItemId = null;
      return;
    }
    const exists = flat.some((x) => x.item.id === this.state.standbyItemId);
    if (!exists) {
      if (this._queueEnded && this.state.activeProjectId === (this.store.project?.id || null) &&
          flat.some(x => x.item.id === this.state.activeItemId)) return;
      this._queueEnded = false;
      this.state.standbyItemId = flat[0].item.id;
      this._preloadStandby();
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
    if (this.isFadeLocked()) return false;
    if (this.state.standbyItemId === itemId && !this._queueEnded) return true;
    this._queueEnded = false;
    this.state.standbyItemId = itemId;
    this._preloadStandby();
    this.emit('standby');
    return true;
  }

  stepStandby(delta) {
    if (this.isFadeLocked()) return false;
    const flat = this.store.getFlatItems();
    if (!flat.length) return false;
    const idx = flat.findIndex((x) => x.item.id === this.state.standbyItemId);
    if (idx < 0 && this._queueEnded && delta > 0) return false;
    const base = idx < 0 ? (this._queueEnded ? flat.length : 0) : idx;
    const nextIdx = Math.max(0, Math.min(flat.length - 1, base + delta));
    return this.setStandby(flat[nextIdx].item.id);
  }

  async goStandby({ force = false } = {}) {
    if (this.isFadeLocked()) return { ok: false, reason: 'fading' };
    const now = Date.now();
    if (!force && now - this._lastGoMs < GO_DEBOUNCE_MS) {
      return { ok: false, reason: 'debounced' };
    }
    this.ensureStandby();
    if (!this.state.standbyItemId) return { ok: false, reason: 'empty' };

    if (!force && this.state.safeGoLock && this.state.hasAudio && this.state.status === 'playing') {
      return { ok: false, reason: 'playing_locked' };
    }

    this._lastGoMs = now;
    return this.triggerCue(this.state.standbyItemId);
  }

  async fadeAndGo(seconds = this.state.fadeDurationSec) {
    if (this.isFadeLocked() || ['loading', 'fading'].includes(this.state.status)) {
      return { ok: false, reason: 'fading' };
    }
    this.ensureStandby();
    if (Date.now() - this._lastGoMs < GO_DEBOUNCE_MS) return { ok: false, reason: 'debounced' };
    const targetId = this.state.standbyItemId;
    if (!targetId) return { ok: false, reason: 'empty' };
    if (!this._checkCue(targetId)) return { ok: false, reason: 'missing' };

    // Safety (P0-01 v2.1.5): For cues that play audio, NEVER start fading the active song
    // unless the target standby deck is genuinely READY for the exact song, source, and revision.
    const readiness = this.isStandbyReadyForFadeGo(targetId);
    if (!readiness.ready) {
      if (readiness.needsAudio && this.state.standbyPreloadState !== 'loading') {
        // Kick off silent background reload/retry without auto-playing afterwards
        this._preloadStandby();
      }
      this.state.error =
        readiness.reason === 'preload_error'
          ? this.state.standbyPreloadError || 'ไฟล์เสียงเพลงถัดไปไม่พร้อมเล่น'
          : 'เพลงถัดไปยังไม่พร้อม (กำลังโหลด) — กรุณารอสถานะ PRELOADED แล้วกดใหม่อีกครั้ง';
      this.emit('structural');
      return {
        ok: false,
        reason: readiness.reason === 'preload_error' ? 'preload_error' : 'preload_not_ready',
      };
    }

    // Lock target cue for the entire Fade & GO transition
    this._fadeAndGoInFlight = true;
    this.state.fadeTargetItemId = targetId;
    this.state.fadeTargetSnapshot = this._buildTargetSnapshot(targetId);
    this.state.standbyItemId = targetId;

    const generation = this._generation;
    try {
      if (this.state.hasAudio && this.state.status === 'playing') {
        const finished = await new Promise((resolve) => this.fadeOut(seconds, resolve));
        if (!finished || generation !== this._generation) {
          return { ok: false, reason: 'cancelled' };
        }
      }
      if (generation !== this._generation) {
        return { ok: false, reason: 'cancelled' };
      }
      this._lastGoMs = Date.now();
      // Release fade lock right before triggering the locked target cue
      this._fadeAndGoInFlight = false;
      this.state.fadeTargetItemId = null;
      this.state.fadeTargetSnapshot = null;
      return await this.triggerCue(targetId);
    } finally {
      this._fadeAndGoInFlight = false;
      this.state.fadeTargetItemId = null;
      this.state.fadeTargetSnapshot = null;
    }
  }

  _buildSnapshot(entry, song, audioStatus) {
    const { item, songNumber } = entry;
    const artistMap = new Map((this.store.project.assets.artists || []).map((a) => [a.id, a.name]));
    const specMap = new Map((this.store.project.assets.specs || []).map((s) => [s.id, s.name]));
    if (item.type === 'song' && song) {
      const artists = (song.artistIds || []).map((id) => artistMap.get(id)).filter(Boolean);
      const specs = (song.specIds || []).map((id) => specMap.get(id)).filter(Boolean);
      return {
        badge: `#${songNumber}`,
        title: song.title,
        artistStr: artists.join(' + '),
        meta: [
          artists.length ? artists.join(' + ') : '',
          specs.length ? specs.slice(0, 3).join(', ') : '',
          audioStatus?.playable ? audioStatus.fileName.split('/').pop() : '',
        ]
          .filter(Boolean)
          .join(' • '),
      };
    }
    return {
      badge: item.type === 'mc' ? 'MC' : 'BRK',
      title: item.title || (item.type === 'mc' ? 'MC Segment' : 'Break / Changeover'),
      artistStr: '',
      meta: (item.notes || '').split('\n')[0] || '',
    };
  }

  _checkCue(itemId) {
    const item = this.store.getFlatItems().find(x => x.item.id === itemId)?.item;
    if (!item) return false;
    if (item.type !== 'song') return true;
    const song = this.store.getSongById(item.songId);
    const required = song && (song.audioFileName || this.store.project.assets.specs?.some(
      spec => song.specIds?.includes(spec.id) && /backing|bkt|track|click/i.test(spec.name)));
    if (song && (!required || this.getSongAudioStatus(song).playable)) return true;
    this.state.error = 'ไม่พบไฟล์เสียงหรือเพลง • ' + (song?.title || itemId);
    this.emit('structural');
    return false;
  }

  async triggerCue(itemId) {
    if (this.isFadeLocked() ||
        ['loading', 'fading'].includes(this.state.status) ||
        (this.state.safeGoLock && this.state.hasAudio && this.state.status === 'playing')) {
      return { ok: false, reason: 'playing_locked' };
    }
    if (!this._checkCue(itemId)) return { ok: false, reason: 'missing' };
    const generation = ++this._generation;
    ++this._preloadToken;
    try {
      await this._startCue(itemId, generation);
      const ok = generation === this._generation && ['playing', 'live_cue'].includes(this.state.status);
      if (ok && this.store.ui?.mode === 'show' && !this.state.showClockRunning) this.startShowClock();
      return { ok };
    } catch (error) {
      if (generation === this._generation) {
        this.stop();
        this.state.error = error.message || 'Audio failed';
        this.setStandby(itemId);
      }
      return { ok: false, reason: 'audio' };
    }
  }

  async _startCue(itemId, generation) {
    const flat = this.store.getFlatItems();
    const entry = flat.find((x) => x.item.id === itemId);
    if (!entry) return;

    this._stopInternal(false);
    this.state.error = null;
    this.state.activeItemId = itemId;
    this.state.activeProjectId = this.store.project?.id || null;
    this.state.standbyItemId = this.getNextItemIdAfter(itemId);
    this._queueEnded = !this.state.standbyItemId;
    this.state.status = 'loading';
    this.state.hasAudio = false;

    const { item } = entry;
    if (item.type === 'song') {
      const song = this.store.getSongById(item.songId);
      this.state.activeSongId = song ? song.id : null;
      this.state.songVolume = song?.audioVolume ?? 1.0;

      if (song) {
        const audioStatus = this.getSongAudioStatus(song);
        this.state.activeSnapshot = this._buildSnapshot(entry, song, audioStatus);

        const hasEventApi = typeof this.standbyDeck.audio?.addEventListener === 'function';
        const standbyTrulyReady =
          this.standbyDeck.preloadReady ||
          (typeof this.standbyDeck.audio?.readyState === 'number' && this.standbyDeck.audio.readyState >= 3) ||
          !hasEventApi;

        const canUsePreloaded =
          this.standbyDeck.preloadedFileKey === `${this._mediaRevision}|${song.id}|${audioStatus.source}|${audioStatus.fileName}` &&
          !this.standbyDeck.audio?.error &&
          this.standbyDeck.objectUrl &&
          audioStatus.playable &&
          standbyTrulyReady;

        let targetDeck = this.activeDeck;
        let readyToPlay = false;

        if (canUsePreloaded) {
          // Instant deck swap! Zero disk I/O delay!
          this._clearDeckPreloadListeners(this.standbyDeck);
          this.activeDeckIdx = 1 - this.activeDeckIdx;
          targetDeck = this.activeDeck;
          try {
            targetDeck.audio.currentTime = 0;
          } catch {
            // ignore
          }
          readyToPlay = true;
        } else if (audioStatus.playable) {
          this.emit('structural');
          const src = await this._resolveAudioSrcForSong(song);
          if (generation !== this._generation) {
            if (src?.isObjectUrl) URL.revokeObjectURL(src.url);
            return;
          }
          if (!src || !targetDeck.audio) throw new Error('Audio unavailable');
          if (src && targetDeck.audio) {
            this._revokeDeckUrl(targetDeck);
            targetDeck.objectUrl = src.url;
            targetDeck.preloadedSongId = song.id;
            targetDeck.preloadedFileKey = `${this._mediaRevision}|${song.id}|${audioStatus.source}|${audioStatus.fileName}`;
            targetDeck.audio.crossOrigin = src.isObjectUrl ? null : 'anonymous';
            targetDeck.audio.src = targetDeck.objectUrl;
            readyToPlay = true;
          }
        }

        if (readyToPlay && targetDeck.audio) {
          this._ensureAudioGraph();
          await this._resumeContext();
          if (generation !== this._generation) return;
          this._applyEqToDeck(targetDeck, song.audioEq);
          this._applyTuneToDeck(targetDeck, song.audioTune);
          this.state.hasAudio = true;
          this.state.currentTime = 0;
          this.state.duration =
            Number.isFinite(targetDeck.audio.duration) && targetDeck.audio.duration > 0
              ? targetDeck.audio.duration
              : song.durationSec || 0;
          this.state.status = 'loading';
          this._applyEffectiveVolume(true);
          this.emit('structural');

          await targetDeck.audio.play();
          if (generation !== this._generation) return;
          this.state.status = 'playing';
          this._updateMediaSession(this.state.activeSnapshot.title, this.state.activeSnapshot.artistStr);
          this._updateMediaSessionState('playing');
          this._preloadStandby();
          this.emit('structural');
          return;
        }
      }

      // Live band song (no local audio file) — run live cue timer!
      this.state.activeSnapshot = this._buildSnapshot(entry, song, null);
      this.state.hasAudio = false;
      this.state.currentTime = 0;
      this.state.duration = song?.durationSec || 0;
      this.state.status = 'live_cue';
      this._startLiveTimer(0);
      this._preloadStandby();
      this.emit('structural');
      return;
    }

    // MC or Break cue — run live cue timer!
    this.state.activeSongId = null;
    this.state.activeSnapshot = this._buildSnapshot(entry, null, null);
    this.state.hasAudio = false;
    this.state.currentTime = 0;
    this.state.duration = item.durationSec || 0;
    this.state.status = 'live_cue';
    this._startLiveTimer(0);
    this._preloadStandby();
    this.emit('structural');
  }

  // Trigger audition playback for a song by songId (used from EQ Drawer in Edit Mode)
  async auditionSongById(songId) {
    const flat = this.store.getFlatItems();
    const match = flat.find((x) => x.item.type === 'song' && x.item.songId === songId);
    if (match) {
      if (this.state.activeItemId === match.item.id && (this.state.status === 'playing' || this.state.status === 'paused')) {
        this.togglePlayPause();
      } else {
        await this.triggerCue(match.item.id);
      }
    }
  }

  togglePlayPause() {
    if (['loading', 'fading', 'idle'].includes(this.state.status) && this.state.activeItemId) return;
    const generation = this._generation;
    if (!this.state.activeItemId) {
      return this.goStandby();
    }

    if (this.state.hasAudio && this.audio) {
      this._cancelFade();
      this._ensureAudioGraph();
      this._resumeContext();
      this._applyEffectiveVolume(true);
      if (this.audio.paused || this.state.status === 'ended') {
        if (this.state.status === 'ended') this.audio.currentTime = 0;
        return this.audio
          .play()
          .then(() => {
            if (generation !== this._generation) return;
            this.state.status = 'playing';
            this._updateMediaSessionState('playing');
            this.emit('structural');
          })
          .catch(() => {});
      } else {
        this.audio.pause();
        this.state.status = 'paused';
        this._updateMediaSessionState('paused');
        this.emit('structural');
      }
      return;
    }

    // Live cue timer pause/resume
    if (this.state.status === 'live_cue') {
      this._stopLiveTimer();
      this.state.status = 'paused';
      this.emit('structural');
    } else if (this.state.status === 'paused') {
      this.state.status = 'live_cue';
      this._startLiveTimer(this.state.currentTime);
      this.emit('structural');
    }
  }

  stop() {
    this._generation++;
    const prevStandbyId = this.state.standbyItemId;
    const interrupted = this.state.status === 'loading' && this.state.activeItemId;
    const lockedTarget = this.state.fadeTargetItemId;
    this._fadeAndGoInFlight = false;
    this.state.fadeTargetItemId = null;
    this.state.fadeTargetSnapshot = null;
    this._stopInternal(true);
    if (interrupted) {
      this._queueEnded = false;
      this.state.standbyItemId = interrupted;
    } else if (lockedTarget) {
      this._queueEnded = false;
      this.state.standbyItemId = lockedTarget;
    }
    this._reconcileStandbyPreloadAfterStop(prevStandbyId);
    this._updateMediaSessionState('none');
    this.emit('structural');
  }

  _reconcileStandbyPreloadAfterStop(prevStandbyId) {
    const nextStandbyId = this.state.standbyItemId;
    const standbyDeck = this.standbyDeck;

    // No standby cue (e.g., after final cue) -> cancel any stale preload and reset to IDLE
    if (!nextStandbyId) {
      ++this._preloadToken;
      this._preloadInFlight = false;
      this._preloadInFlightItemId = null;
      if (standbyDeck) {
        this._clearDeckPreloadListeners(standbyDeck);
        this._revokeDeckUrl(standbyDeck);
        standbyDeck.preloadedSongId = null;
        standbyDeck.preloadedFileKey = null;
        standbyDeck.preloadReady = false;
      }
      this._setStandbyPreloadState('idle', null);
      return;
    }

    // If a valid preload for this exact standby cue is genuinely in-flight, keep it running silently
    if (
      this.state.standbyPreloadState === 'loading' &&
      this._preloadInFlight &&
      this._preloadInFlightItemId === nextStandbyId
    ) {
      return;
    }

    const readiness = this.isStandbyReadyForFadeGo(nextStandbyId);
    // Non-audio cue (MC/Break/Live Band without audio) -> ensure clean IDLE
    if (!readiness.needsAudio) {
      ++this._preloadToken;
      this._preloadInFlight = false;
      this._preloadInFlightItemId = null;
      if (standbyDeck) {
        this._clearDeckPreloadListeners(standbyDeck);
        this._revokeDeckUrl(standbyDeck);
        standbyDeck.preloadedSongId = null;
        standbyDeck.preloadedFileKey = null;
        standbyDeck.preloadReady = false;
      }
      this._setStandbyPreloadState('idle', null);
      return;
    }

    // Already genuinely READY for this exact standby cue -> preserve READY without redundant reload
    if (readiness.ready) {
      return;
    }

    // Otherwise (stale loading with no active op, changed standby to interrupted/locked target, or idle):
    // Schedule a clean silent preload on the next microtask so Emergency STOP stays strictly non-blocking
    if (
      this.state.standbyPreloadState === 'loading' ||
      nextStandbyId !== prevStandbyId ||
      this.state.standbyPreloadState === 'idle'
    ) {
      ++this._preloadToken;
      this._preloadInFlight = false;
      this._preloadInFlightItemId = null;
      if (standbyDeck) this._clearDeckPreloadListeners(standbyDeck);
      this._setStandbyPreloadState('idle', null);
      const scheduledToken = this._preloadToken;
      queueMicrotask(() => {
        if (this._preloadToken === scheduledToken && this.state.standbyItemId === nextStandbyId) {
          this._preloadStandby();
        }
      });
    }
  }

  _stopInternal(resetPosition) {
    this._cancelFade();
    this._stopLiveTimer();
    for (const deck of this.decks) {
      if (deck.audio) {
        deck.audio.pause();
        if (resetPosition && deck.index === this.activeDeckIdx) {
          try {
            deck.audio.currentTime = 0;
          } catch {
            // ignore
          }
        }
      }
    }
    if (resetPosition) {
      this.state.currentTime = 0;
      this.state.status = 'idle';
      this._applyEffectiveVolume(true);
    }
  }

  // Exponential Fade Out on Web Audio Thread (continues cleanly even in background tabs!)
  fadeOut(seconds = this.state.fadeDurationSec, onDone = null) {
    if (!this.state.hasAudio || !this.audio || this.audio.paused) {
      this.stop();
      if (onDone) onDone(true);
      return;
    }
    this._cancelFade();
    const durSec = Math.max(0.25, Number(seconds) || 3);
    this._fadeDone = onDone;
    this.state.status = 'fading';
    this.emit('structural');

    const finishFade = () => {
      this._fadeDone = null;
      this._fadeTimer = null;
      this._fadeRaf = null;
      if (this.audio) {
        this.audio.pause();
        try {
          this.audio.currentTime = 0;
        } catch {
          // ignore
        }
      }
      this._applyEffectiveVolume(true);
      this.state.currentTime = 0;
      this.state.status = 'idle';
      this._updateMediaSessionState('none');
      this.emit('structural');
      if (onDone) onDone(true);
    };

    if (this._graphReady && this.ctx && this.activeDeck.trackGain) {
      const g = this.activeDeck.trackGain.gain;
      const now = this.ctx.currentTime;
      const currentVal = Math.max(0.001, g.value || this.state.songVolume);
      g.cancelScheduledValues(now);
      g.setValueAtTime(currentVal, now);
      g.exponentialRampToValueAtTime(0.0001, now + durSec);
      this._fadeTimer = setTimeout(finishFade, Math.round(durSec * 1000) + 30);
      return;
    }

    // Fallback if Web Audio unavailable
    const startVol = this.audio.volume;
    const durationMs = durSec * 1000;
    const startMs = performance.now();
    const step = (now) => {
      const progress = Math.min(1, (now - startMs) / durationMs);
      // Equal-power curve fallback
      this.audio.volume = Math.max(0, startVol * Math.pow(1 - progress, 2));
      if (progress < 1) {
        this._fadeRaf = requestAnimationFrame(step);
      } else {
        finishFade();
      }
    };
    this._fadeRaf = requestAnimationFrame(step);
  }

  seek(seconds) {
    if (!this.state.hasAudio || !this.audio || !Number.isFinite(this.state.duration)) return;
    const clamped = Math.max(0, Math.min(seconds, this.state.duration));
    this.audio.currentTime = clamped;
    this.state.currentTime = clamped;
    this.emit('tick');
  }

  setMasterVolume(vol) {
    this.state.masterVolume = Math.max(0, Math.min(1.25, Number(vol)));
    this._applyEffectiveVolume(false);
    this.emit('volume');
  }

  setSongVolume(vol, targetSongId = this.state.activeSongId) {
    const v = Math.max(0, Math.min(1.5, Number(vol)));
    if (targetSongId === this.state.activeSongId) {
      this.state.songVolume = v;
      this._applyEffectiveVolume(false);
    }
    if (targetSongId) {
      this.store.updateSong(targetSongId, { audioVolume: v }, { recordHistory: false, scopes: ['canvas'] });
    }
    this.emit('volume');
  }

  setFadeDuration(sec) {
    const s = Number(sec);
    if ([2, 3, 5].includes(s)) {
      this.state.fadeDurationSec = s;
      this.emit('structural');
    }
  }

  setSafeGoLock(locked) {
    this.state.safeGoLock = Boolean(locked);
    this.emit('structural');
  }

  setSpacebarArmed(armed) {
    this.state.spacebarArmed = Boolean(armed);
    this.emit('structural');
  }

  _applyEffectiveVolume(immediate = false) {
    if (this._graphReady && this.ctx && this.activeDeck.trackGain && this.masterGain) {
      const now = this.ctx.currentTime;
      const gTrack = this.activeDeck.trackGain.gain;
      const gMaster = this.masterGain.gain;
      gTrack.cancelScheduledValues(now);
      gMaster.cancelScheduledValues(now);
      if (immediate) {
        gTrack.setValueAtTime(Math.max(0, this.state.songVolume), now);
        gMaster.setValueAtTime(Math.max(0, this.state.masterVolume), now);
      } else {
        gTrack.setTargetAtTime(Math.max(0, this.state.songVolume), now, 0.015);
        gMaster.setTargetAtTime(Math.max(0, this.state.masterVolume), now, 0.015);
      }
      if (this.audio) this.audio.volume = 1.0;
      return;
    }
    if (this.audio) {
      this.audio.volume = Math.max(0, Math.min(1, this.state.masterVolume * this.state.songVolume));
    }
  }

  _clearFadeTimersOnly() {
    if (this._fadeTimer) {
      clearTimeout(this._fadeTimer);
      this._fadeTimer = null;
    }
    if (this._fadeRaf) {
      cancelAnimationFrame(this._fadeRaf);
      this._fadeRaf = null;
    }
    if (this._graphReady && this.ctx && this.activeDeck.trackGain) {
      const now = this.ctx.currentTime;
      this.activeDeck.trackGain.gain.cancelScheduledValues(now);
      this.activeDeck.trackGain.gain.setValueAtTime(this.state.songVolume, now);
    }
  }

  _cancelFade() {
    const done = this._fadeDone;
    this._fadeDone = null;
    this._clearFadeTimersOnly();
    if (done) done(false);
  }

  _startLiveTimer(offsetSec = 0) {
    this._stopLiveTimer();
    this._liveTimerOffsetSec = offsetSec;
    this._liveTimerStartMs = Date.now();
    this._liveTimer = setInterval(() => {
      this.state.currentTime = this._liveTimerOffsetSec + (Date.now() - this._liveTimerStartMs) / 1000;
      this.emit('tick');
    }, 250);
  }

  _stopLiveTimer() {
    if (this._liveTimer) {
      clearInterval(this._liveTimer);
      this._liveTimer = null;
    }
  }

  // ---- Show Master Stopwatch (Real-time elapsed duration of the entire concert) ----

  startShowClock() {
    if (this.state.showClockRunning) return;
    this.state.showClockRunning = true;
    this._showClockOffsetSec = this.state.showElapsedSec || 0;
    this._showClockStartMs = Date.now();
    clearInterval(this._showClockTimer);
    this._showClockTimer = setInterval(() => {
      this.state.showElapsedSec = this._showClockOffsetSec + (Date.now() - this._showClockStartMs) / 1000;
      this.emit('tick');
    }, 500);
    this.emit('structural');
  }

  pauseShowClock() {
    if (!this.state.showClockRunning) return;
    this.state.showElapsedSec = this._showClockOffsetSec + (Date.now() - this._showClockStartMs) / 1000;
    this.state.showClockRunning = false;
    clearInterval(this._showClockTimer);
    this._showClockTimer = null;
    this.emit('structural');
  }

  toggleShowClock() {
    if (this.state.showClockRunning) this.pauseShowClock();
    else this.startShowClock();
  }

  resetShowClock() {
    this.state.showClockRunning = false;
    this.state.showElapsedSec = 0;
    this._showClockOffsetSec = 0;
    clearInterval(this._showClockTimer);
    this._showClockTimer = null;
    this.emit('structural');
  }

  _revokeDeckUrl(deck) {
    if (deck) {
      this._clearDeckPreloadListeners(deck);
      deck.preloadReady = false;
      if (deck.objectUrl) {
        if (deck.objectUrl.startsWith('blob:')) {
          URL.revokeObjectURL(deck.objectUrl);
        }
        deck.objectUrl = null;
      }
    }
  }
}

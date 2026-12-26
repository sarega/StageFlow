import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveAudioPlayer } from '../js/player.js';

function fixture(count = 2) {
  const items = Array.from({ length: count }, (_, i) => ({
    item: { id: String(i), songId: String(i), type: 'song' }
  }));
  const played = [];
  const songs = items.map(({item}) => ({ id: item.id, audioFileName: item.id + '.wav' }));
  const p = new LiveAudioPlayer({
    project: { id: 'show', assets: {} },
    getFlatItems: () => items,
    getSongById: id => songs[Number(id)],
    updateSong() {},
  });
  for (const deck of p.decks) {
    deck.audio = {
      paused: true, volume: 1, load() {},
      pause() { this.paused = true; },
      async play() { this.paused = false; played.push(this.src); },
    };
  }
  for (const name of ['_ensureAudioGraph','_resumeContext','_applyEqToDeck','_applyTuneToDeck',
      '_applyEffectiveVolume','_updateMediaSession','_updateMediaSessionState']) p[name] = () => {};
  for (const song of songs) p.folderFiles.set(song.audioFileName, {});
  p._resolveAudioSrcForSong = async song => ({ url: song.audioFileName });
  return { p, played, items, songs };
}

test('STOP cancels a pending read and retains interrupted cue', async () => {
  const { p, played } = fixture();
  let release;
  p._resolveAudioSrcForSong = () => new Promise(resolve => { release = resolve; });
  const pending = p.triggerCue('0');
  p.stop();
  release({ url: '0.wav' });
  assert.equal((await pending).ok, false);
  assert.deepEqual(played, []);
  assert.equal(p.state.standbyItemId, '0');
  assert.equal(p.state.status, 'idle');
});

test('direct trigger and GO cannot cut a locked song or fade', async () => {
  const { p, played } = fixture();
  await p.triggerCue('0');
  assert.equal((await p.triggerCue('1')).ok, false);
  p._graphReady = true;
  p.ctx = { currentTime: 0 };
  p.activeDeck.trackGain = { gain: { value: 1, cancelScheduledValues(){}, setValueAtTime(){}, exponentialRampToValueAtTime(){} } };
  const pending = p.fadeAndGo();
  assert.equal(p.state.status, 'fading');
  assert.equal((await p.goStandby()).ok, false);
  assert.equal((await p.fadeAndGo()).ok, false);
  p.stop();
  assert.equal((await pending).ok, false);
  assert.deepEqual(played, ['0.wav']);
});

test('missing linked audio or backing cue blocks GO, live band remains usable', async () => {
  const { p, songs } = fixture();
  p.folderFiles.clear();
  assert.equal((await p.goStandby()).reason, 'missing');
  assert.equal(p.state.standbyItemId, '0');
  songs[0].audioFileName = '';
  songs[0].specIds = ['b'];
  p.store.project.assets.specs = [{id:'b', name:'BKT'}];
  assert.equal((await p.triggerCue('0')).ok, false);
  songs[0].specIds = [];
  try {
    assert.equal((await p.triggerCue('0')).ok, true);
    assert.equal(p.state.status, 'live_cue');
  } finally { p.stop(); }
});

test('discard stale standby when source changes', async () => {
  const { p, songs, played } = fixture();
  p.setStandby('0');
  await Promise.resolve();
  songs[0].audioFileName = 'replacement.wav';
  p.folderFiles.set('replacement.wav', {});
  await p.goStandby();
  assert.deepEqual(played, ['replacement.wav']);
});

test('500 successive cues in order across both decks, no wrap after the finale', async () => {
  const { p, played, songs } = fixture(500);
  for (const song of songs) {
    p._lastGoMs = 0;
    p.ensureStandby();
    assert.equal(p.state.standbyItemId, song.id);
    assert.equal((await p.goStandby()).ok, true);
    p.stop();
  }
  assert.deepEqual(played, songs.map(song => song.audioFileName));
  p._lastGoMs = 0;
  assert.equal((await p.goStandby()).reason, 'empty');
  p.stepStandby(1);
  assert.equal(p.state.standbyItemId, null);
  p.stepStandby(-1);
  assert.equal(p.state.standbyItemId, '499');
});

function eventAudioFixture(count = 4) {
  const { p, played, items, songs } = fixture(count);
  const createdUrls = new Set();
  const revokedUrls = new Set();
  const origCreate = globalThis.URL?.createObjectURL;
  const origRevoke = globalThis.URL?.revokeObjectURL;

  function makeEventAudio() {
    const listeners = new Map();
    return {
      paused: true,
      ended: false,
      error: null,
      volume: 1,
      readyState: 0,
      src: '',
      currentTime: 0,
      duration: 180,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatch(type) {
        for (const fn of [...(listeners.get(type) || [])]) fn();
      },
      listenerCount(type) {
        return listeners.get(type)?.size || 0;
      },
      load() {},
      pause() { this.paused = true; },
      async play() { this.paused = false; this.ended = false; played.push(this.src); },
    };
  }

  for (const deck of p.decks) {
    deck.audio = makeEventAudio();
    p._bindDeckEvents(deck);
  }
  let urlSeq = 0;
  p._resolveAudioSrcForSong = async (song) => {
    const u = `blob:mock-${++urlSeq}-${song.audioFileName}`;
    createdUrls.add(u);
    return { url: u, isObjectUrl: true };
  };

  // Track URL revocations safely
  const mockRevoke = (u) => { revokedUrls.add(u); };
  URL.revokeObjectURL = mockRevoke;

  const restore = () => {
    if (origCreate) URL.createObjectURL = origCreate;
    if (origRevoke) URL.revokeObjectURL = origRevoke;
  };

  return { p, played, items, songs, createdUrls, revokedUrls, restore };
}

test('P0-01: Fade & GO locks target cue against standby changes and repeated triggers', async () => {
  const { p, played } = fixture(4);
  await p.triggerCue('0');
  assert.equal(p.state.activeItemId, '0');
  assert.equal(p.state.standbyItemId, '1');

  p._graphReady = true;
  p.ctx = { currentTime: 0 };
  p.activeDeck.trackGain = {
    gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, exponentialRampToValueAtTime() {} },
  };

  p._lastGoMs = 0;
  const fadePromise = p.fadeAndGo(0.05);
  assert.equal(p.state.status, 'fading');
  assert.equal(p.isFadeLocked(), true);
  assert.equal(p.state.fadeTargetItemId, '1');

  // Attempt to change Standby to Song 2 via setStandby and stepStandby while fading
  assert.equal(p.setStandby('2'), false);
  assert.equal(p.stepStandby(1), false);
  assert.equal(p.stepStandby(-1), false);
  assert.equal(p.state.standbyItemId, '1');

  // Repeated Fade & GO must be rejected
  assert.equal((await p.fadeAndGo(0.05)).ok, false);

  const res = await fadePromise;
  assert.equal(res.ok, true);
  assert.equal(p.isFadeLocked(), false);
  assert.equal(p.state.fadeTargetItemId, null);
  assert.equal(p.state.activeItemId, '1');
  assert.deepEqual(played, ['0.wav', '1.wav']);

  // After transition completes, selecting Standby works normally again
  assert.equal(p.setStandby('3'), true);
  assert.equal(p.state.standbyItemId, '3');
  p.stop();
});

test('P0-01: Fade & GO handles natural active audio end deterministically without stuck lock', async () => {
  const { p, played, restore } = eventAudioFixture(3);
  try {
    p.decks[0].audio.readyState = 4;
    p.decks[1].audio.readyState = 4;
    await p.triggerCue('0');
    p._graphReady = true;
    p.ctx = { currentTime: 0 };
    p.activeDeck.trackGain = {
      gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, exponentialRampToValueAtTime() {} },
    };

    p._lastGoMs = 0;
    const fadePromise = p.fadeAndGo(2);
    assert.equal(p.state.status, 'fading');
    assert.equal(p.isFadeLocked(), true);

    // Active song naturally ends mid-fade
    const fadingDeck = p.activeDeck;
    fadingDeck.audio.ended = true;
    fadingDeck.audio.dispatch('ended');

    const res = await fadePromise;
    assert.equal(res.ok, true);
    assert.equal(p.isFadeLocked(), false);
    assert.equal(p.state.fadeTargetItemId, null);
    assert.equal(p.state.activeItemId, '1');
    assert.equal(played.length, 2);
    p.stop();
  } finally {
    restore();
  }
});

test('P0-02: Preload waits for canplay (not loadedmetadata) and blocks Fade & GO on error', async () => {
  const { p, restore } = eventAudioFixture(3);
  try {
    p.setStandby('0');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(p.state.standbyPreloadState, 'loading');
    assert.equal(p.state.standbyPreloaded, false);

    // loadedmetadata alone MUST NOT mark READY
    p.standbyDeck.audio.readyState = 1;
    p.standbyDeck.audio.dispatch('loadedmetadata');
    assert.equal(p.state.standbyPreloadState, 'loading');
    assert.equal(p.state.standbyPreloaded, false);

    // canplay with readyState >= 2 marks READY
    p.standbyDeck.audio.readyState = 3;
    p.standbyDeck.audio.dispatch('canplay');
    assert.equal(p.state.standbyPreloadState, 'ready');
    assert.equal(p.state.standbyPreloaded, true);

    // Play song 0, then simulate preload error on song 1 -> Fade & GO must preserve song 0
    await p.triggerCue('0');
    await new Promise((r) => setTimeout(r, 10));
    p.standbyDeck.audio.error = { code: 4 };
    p.standbyDeck.audio.dispatch('error');
    assert.equal(p.state.standbyPreloadState, 'error');
    assert.equal(p.state.standbyPreloaded, false);

    p._lastGoMs = 0;
    const fadeRes = await p.fadeAndGo(0.05);
    assert.equal(fadeRes.ok, false);
    assert.equal(fadeRes.reason, 'preload_error');
    assert.equal(p.state.status, 'playing');
    assert.equal(p.state.activeItemId, '0');
    p.stop();
  } finally {
    restore();
  }
});

test('P0-02: 500 rapid standby changes leave zero stale READY state and revoke unused URLs', async () => {
  const { p, createdUrls, revokedUrls, restore } = eventAudioFixture(20);
  try {
    for (let i = 0; i < 500; i++) {
      p.setStandby(String(i % 20));
    }
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(p.state.standbyItemId, '19');
    assert.equal(p.state.standbyPreloadState, 'loading');
    assert.equal(p.state.standbyPreloaded, false);

    // Complete only the final standby deck
    p.standbyDeck.audio.readyState = 3;
    p.standbyDeck.audio.dispatch('canplay');
    assert.equal(p.state.standbyPreloadState, 'ready');
    assert.equal(p.standbyDeck.preloadedSongId, '19');

    // Every created blob URL except the single active standby URL must have been revoked
    const activeUrl = p.standbyDeck.objectUrl;
    for (const u of createdUrls) {
      if (u !== activeUrl) {
        assert.equal(revokedUrls.has(u), true, `Leaked blob URL: ${u}`);
      }
    }
    p.stop();
  } finally {
    restore();
  }
});

test('P1-01: Final cue ended state allows reselecting same song as Standby', async () => {
  const { p, restore } = eventAudioFixture(2);
  try {
    p.decks[0].audio.readyState = 4;
    p.decks[1].audio.readyState = 4;
    await p.triggerCue('1'); // final song
    assert.equal(p.state.standbyItemId, null);

    p.activeDeck.audio.ended = true;
    p.activeDeck.audio.dispatch('ended');
    assert.equal(p.state.status, 'ended');
    assert.equal(p.state.standbyItemId, null);

    // Reselect final song as Standby
    assert.equal(p.setStandby('1'), true);
    assert.equal(p.state.standbyItemId, '1');
    p.stop();
  } finally {
    restore();
  }
});

test('Portable .stageflow backup creates valid archive and rejects truncated files', async () => {
  const { createBackup, restoreBackup } = await import('../js/backup.js');
  const sampleAudio = new File([new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4])], 'track01.wav', { type: 'audio/wav' });
  const project = {
    id: 'proj-backup-test',
    meta: { title: 'Live Show Backup Test' },
    assets: {
      songs: [{ id: 's-1', title: 'Opening', audioFileName: 'track01.wav', preferAttached: false }],
      artists: [],
      specs: [],
    },
    sections: [{ id: 'sec-1', title: 'Act 1', items: [{ id: 'i-1', type: 'song', songId: 's-1' }] }],
  };
  const mockPlayer = {
    folderFiles: new Map([['track01.wav', { getFile: async () => sampleAudio }]]),
    getSongAudioStatus: () => ({ playable: true, source: 'folder', fileName: 'track01.wav' }),
  };

  const archive = await createBackup(project, mockPlayer);
  assert.ok(archive.size > 16);
  const manifestLen = new DataView(await archive.slice(0, 4).arrayBuffer()).getUint32(0);
  const manifest = JSON.parse(await archive.slice(4, 4 + manifestLen).text());
  assert.equal(manifest.format, 'StageFlow-1');
  assert.equal(manifest.tracks.length, 1);
  assert.equal(manifest.tracks[0].name, 'track01.wav');
  assert.equal(manifest.tracks[0].size, sampleAudio.size);
  assert.equal(4 + manifestLen + sampleAudio.size, archive.size);

  // Truncated archive must be rejected cleanly
  await assert.rejects(
    () => restoreBackup(archive.slice(0, archive.size - 2), { importProject: async () => {} }),
    /Invalid backup|Incomplete backup/
  );
});

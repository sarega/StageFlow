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

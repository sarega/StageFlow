import { dbGetAudioBlob, dbPutAudioBlob, dbDeleteAudioBlob } from './db.js';
import { uid, deepClone } from './store.js';
import { isTauriRuntime } from './player.js';

// Byte length + UTF-8 manifest + original files. Keep audio out of JSON and base64.
export async function createBackup(project, player) {
  const snapshot = deepClone(project);
  const tracks = [];
  const parts = [];
  for (const song of snapshot.assets.songs) {
    const status = player.getSongAudioStatus(song);
    if (!status.playable && !song.audioFileName) continue;
    let file;
    if (status.source === 'blob') {
      file = (await dbGetAudioBlob(song.id))?.blob;
    } else if (status.source === 'folder') {
      const entry = player.folderFiles.get(song.audioFileName);
      if (typeof entry === 'string' && isTauriRuntime()) {
        const response = await fetch(window.__TAURI__.core.convertFileSrc(entry));
        if (response.ok) file = await response.blob();
      } else file = await entry?.getFile();
    }
    if (!file?.size) throw Error('ไม่พบไฟล์ • ' + song.title);
    tracks.push({ id: song.id, name: status.fileName.split('/').pop(), size: file.size, type: file.type });
    parts.push(file);
  }
  const manifest = new Blob([JSON.stringify({ format: 'StageFlow-1', project: snapshot, tracks })]);
  const header = new DataView(new ArrayBuffer(4));
  header.setUint32(0, manifest.size);
  return new Blob([header, manifest, ...parts], { type: 'application/octet-stream' });
}

export async function restoreBackup(file, store) {
  const length = new DataView(await file.slice(0, 4).arrayBuffer()).getUint32(0);
  let pos = 4 + length;
  if (pos > file.size) throw Error('Incomplete backup');
  const { format, project, tracks } = JSON.parse(await file.slice(4, pos).text());
  if (format !== 'StageFlow-1' || !Array.isArray(project.sections) ||
      !tracks.every(t => Number.isSafeInteger(t.size) && t.size > 0 && typeof t.name === 'string') ||
      tracks.reduce((n, t) => n + t.size, pos) !== file.size) throw Error('Invalid backup');
  const songs = new Map();
  for (const song of project.assets.songs) {
    songs.set(song.id, song);
    song.id = uid('song');
  }
  for (const section of project.sections) {
    for (const item of section.items) {
      if (item.type === 'song') item.songId = songs.get(item.songId).id;
    }
  }
  const saved = [];
  try {
    for (const t of tracks) {
      const song = songs.get(t.id);
      const audio = new File([file.slice(pos, pos + t.size)], t.name, { type: t.type });
      if (!await dbPutAudioBlob(song.id, audio)) throw Error('Audio storage failed');
      saved.push(song.id);
      song.audioFileName = t.name;
      song.preferAttached = true;
      pos += t.size;
    }
  } catch (error) {
    await Promise.all(saved.map(id => dbDeleteAudioBlob(id)));
    throw error;
  }
  await store.importProject(project);
}

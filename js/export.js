import { formatSecToMMSS, formatSecToHuman, addSecondsToClock } from './store.js';

function downloadBlob(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function safeFilename(title, ext) {
  const base = (title || 'concert-run-of-show')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .trim()
    .replace(/\s+/g, '_')
    .slice(0, 60);
  return `${base || 'concert'}.${ext}`;
}

function csvEscape(val) {
  const s = String(val ?? '');
  if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replaceAll('"', '""')}"`;
  }
  return s;
}

function lookupNames(list, ids) {
  const map = new Map(list.map((x) => [x.id, x.name]));
  return (ids || []).map((id) => map.get(id)).filter(Boolean);
}

export function exportProjectJSON(store) {
  const json = JSON.stringify(store.project, null, 2);
  downloadBlob(json, safeFilename(store.project.meta.title, 'json'), 'application/json;charset=utf-8');
}

export function exportProjectCSV(store, t) {
  const { project } = store;
  const rows = [
    [
      'Section',
      t('colNo'),
      'Type',
      'Est. Clock',
      t('colItem'),
      t('colArtists'),
      'Band / Instruments',
      'Tech Specs',
      t('colLinks'),
      t('colTime'),
      t('colNotes'),
    ],
  ];

  let songNo = 0;
  let runningSec = 0;

  for (const sec of project.sections) {
    for (const item of sec.items) {
      const clock = addSecondsToClock(project.meta.startTime, runningSec);
      if (item.type === 'song') {
        songNo += 1;
        const song = store.getSongById(item.songId);
        if (!song) continue;
        if (song.durationSec) runningSec += song.durationSec;
        const linksStr = (song.links || [])
          .map((l) => (l.label ? `${l.label}: ${l.url}` : l.url))
          .join(' | ');
        rows.push([
          sec.title,
          String(songNo),
          'SONG',
          clock,
          song.title,
          lookupNames(project.assets.artists, song.artistIds).join(' + '),
          lookupNames(project.assets.musicians, song.musicianIds).join(', '),
          lookupNames(project.assets.specs, song.specIds).join(', '),
          linksStr,
          formatSecToMMSS(song.durationSec),
          song.notes || '',
        ]);
      } else {
        if (item.durationSec) runningSec += item.durationSec;
        rows.push([
          sec.title,
          item.type === 'mc' ? 'MC' : 'BREAK',
          item.type.toUpperCase(),
          clock,
          item.title || (item.type === 'mc' ? t('mcBadge') : t('breakBadge')),
          '',
          '',
          '',
          '',
          formatSecToMMSS(item.durationSec),
          item.notes || '',
        ]);
      }
    }
  }

  // UTF-8 BOM so Microsoft Excel opens Thai text cleanly
  const csv = '\uFEFF' + rows.map((r) => r.map(csvEscape).join(',')).join('\r\n');
  downloadBlob(csv, safeFilename(project.meta.title, 'csv'), 'text/csv;charset=utf-8');
}

export function generateLineSummary(store, t) {
  const { project, ui } = store;
  const stats = store.getStats();
  const lines = [];
  lines.push(`🎵 ${project.meta.title}`);
  if (project.meta.subtitle) lines.push(`📍 ${project.meta.subtitle}`);
  lines.push(
    `📊 ${stats.queuedSongs} ${t('sectionSongsCount')} | ⏱ ${formatSecToHuman(stats.totalSec, ui.lang)}` +
      (stats.estimatedEnd ? ` (${project.meta.startTime}–${stats.estimatedEnd})` : '')
  );
  lines.push('');

  let songNo = 0;
  for (const sec of project.sections) {
    let secSec = 0;
    for (const it of sec.items) {
      if (it.type === 'song') {
        const s = store.getSongById(it.songId);
        if (s?.durationSec) secSec += s.durationSec;
      } else if (it.durationSec) {
        secSec += it.durationSec;
      }
    }
    const secTimeStr = secSec > 0 ? ` (${formatSecToHuman(secSec, ui.lang)})` : '';
    lines.push(`━━ ${sec.title}${secTimeStr} ━━`);

    for (const item of sec.items) {
      if (item.type === 'song') {
        songNo += 1;
        const song = store.getSongById(item.songId);
        if (!song) continue;
        const artists = lookupNames(project.assets.artists, song.artistIds);
        const specs = lookupNames(project.assets.specs, song.specIds);
        const dur = song.durationSec ? ` [${formatSecToMMSS(song.durationSec)}]` : '';
        const artStr = artists.length ? ` — ${artists.join(' + ')}` : '';
        lines.push(`${songNo}. ${song.title}${artStr}${dur}`);
        if (specs.length) lines.push(`   ⚙️ ${specs.join(' · ')}`);
        if (song.links && song.links.length) {
          for (const l of song.links) {
            lines.push(`   🎧 ${l.label ? `${l.label}: ` : ''}${l.url}`);
          }
        }
        if (song.notes) lines.push(`   📝 ${song.notes.replace(/\n+/g, ' / ')}`);
      } else if (item.type === 'mc') {
        const dur = item.durationSec ? ` [${formatSecToMMSS(item.durationSec)}]` : '';
        lines.push(`🎤 [MC] ${item.title || t('mcBadge')}${dur}`);
        if (item.notes) {
          for (const nl of item.notes.split('\n').filter(Boolean)) {
            lines.push(`   ${nl}`);
          }
        }
      } else {
        const dur = item.durationSec ? ` [${formatSecToMMSS(item.durationSec)}]` : '';
        lines.push(`⏸ [${t('breakBadge')}] ${item.title || t('breakBadge')}${dur}`);
      }
    }
    lines.push('');
  }
  return lines.join('\n').trim();
}

export function generateBackingTrackList(store, t) {
  const { project } = store;
  const bktSpecIds = new Set(
    project.assets.specs
      .filter((s) => /backing|bkt|track|click/i.test(s.name))
      .map((s) => s.id)
  );

  const lines = [];
  lines.push(`🎧 BACKING TRACK PLAYBACK CUE LIST — ${project.meta.title}`);
  if (project.meta.subtitle) lines.push(`📍 ${project.meta.subtitle}`);
  lines.push('');

  let songNo = 0;
  let bktCount = 0;

  for (const sec of project.sections) {
    const secLines = [];
    for (const item of sec.items) {
      if (item.type !== 'song') continue;
      songNo += 1;
      const song = store.getSongById(item.songId);
      if (!song) continue;

      const hasLinks = Array.isArray(song.links) && song.links.length > 0;
      const hasLocalAudio = Boolean(song.audioFileName);
      const hasBktSpec = (song.specIds || []).some((id) => bktSpecIds.has(id));
      if (!hasLinks && !hasLocalAudio && !hasBktSpec) continue;

      bktCount += 1;
      const artists = lookupNames(project.assets.artists, song.artistIds);
      const specs = lookupNames(project.assets.specs, song.specIds);
      const dur = song.durationSec ? ` [${formatSecToMMSS(song.durationSec)}]` : '';
      const artStr = artists.length ? ` — ${artists.join(' + ')}` : '';

      secLines.push(`Cue #${songNo}: ${song.title}${artStr}${dur}`);
      if (hasLocalAudio) secLines.push(`   🎵 File: ${song.audioFileName}`);
      if (specs.length) secLines.push(`   ⚙️ ${specs.join(' · ')}`);
      if (hasLinks) {
        for (const l of song.links) {
          secLines.push(`   🔗 ${l.label ? `[${l.label}] ` : ''}${l.url}`);
        }
      } else if (!hasLocalAudio) {
        secLines.push(`   ⚠️ (ยังไม่ได้แนบไฟล์หรือลิงก์ / No audio file or link attached)`);
      }
    }
    if (secLines.length > 0) {
      lines.push(`━━ ${sec.title} ━━`);
      lines.push(...secLines);
      lines.push('');
    }
  }

  if (bktCount === 0) {
    return t('bktEmptyNotice');
  }
  return lines.join('\n').trim();
}


import {
  formatSecToMMSS,
  formatSecToHuman,
  addSecondsToClock,
  DEFAULT_PRINT_PREFS,
  hasActiveEqModification,
} from './store.js';

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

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

function lookupNames(map, ids) {
  return (ids || []).map((id) => map.get(id)?.name).filter(Boolean);
}

export function resolveEffectivePreset(store, printPrefs = store.printPrefs) {
  const prefs = printPrefs || DEFAULT_PRINT_PREFS;
  if (prefs.preset === 'current') {
    return {
      roleView: store.ui.roleView || 'all',
      artistId: store.ui.artistFilterId || 'all',
    };
  }
  return {
    roleView: prefs.preset || 'all',
    artistId: prefs.artistId || 'all',
  };
}

export function itemMatchesExportPreset(item, song, roleView, artistId) {
  if (roleView === 'all') return true;
  if (roleView === 'mc') return item.type === 'mc' || item.type === 'break';
  if (roleView === 'tech') return true;
  if (roleView === 'artist') {
    if (artistId === 'all') return item.type === 'song';
    return item.type === 'song' && song && (song.artistIds || []).includes(artistId);
  }
  return true;
}

export function getExportData(store, printPrefs = store.printPrefs) {
  const { project } = store;
  const { roleView, artistId } = resolveEffectivePreset(store, printPrefs);
  const artistMap = new Map((project.assets.artists || []).map((a) => [a.id, a]));
  const musicianMap = new Map((project.assets.musicians || []).map((m) => [m.id, m]));
  const specMap = new Map((project.assets.specs || []).map((s) => [s.id, s]));

  let songNo = 0;
  let runningSec = 0;
  let totalVisibleSongs = 0;
  let totalVisibleSec = 0;

  const sections = [];

  for (const sec of project.sections) {
    const rows = [];
    let secSongs = 0;
    let secSec = 0;

    for (const item of sec.items) {
      const clock = addSecondsToClock(project.meta.startTime, runningSec);
      let song = null;
      let dur = null;
      let num = null;

      if (item.type === 'song') {
        songNo += 1;
        num = songNo;
        song = store.getSongById(item.songId);
        dur = song?.durationSec ?? null;
      } else {
        dur = item.durationSec ?? null;
      }

      if (dur) runningSec += dur;

      if (item.type === 'song' && !song) continue;
      if (!itemMatchesExportPreset(item, song, roleView, artistId)) continue;

      if (item.type === 'song') {
        secSongs += 1;
        totalVisibleSongs += 1;
      }
      if (dur) {
        secSec += dur;
        totalVisibleSec += dur;
      }

      rows.push({
        type: item.type,
        songNo: num,
        clock,
        title: item.type === 'song' ? song.title : item.title || '',
        artists: item.type === 'song' ? lookupNames(artistMap, song.artistIds) : [],
        musicians: item.type === 'song' ? lookupNames(musicianMap, song.musicianIds) : [],
        specs: item.type === 'song' ? lookupNames(specMap, song.specIds) : [],
        artistObjs: item.type === 'song' ? (song.artistIds || []).map((id) => artistMap.get(id)).filter(Boolean) : [],
        musicianObjs: item.type === 'song' ? (song.musicianIds || []).map((id) => musicianMap.get(id)).filter(Boolean) : [],
        specObjs: item.type === 'song' ? (song.specIds || []).map((id) => specMap.get(id)).filter(Boolean) : [],
        links: item.type === 'song' ? song.links || [] : [],
        audioFileName: item.type === 'song' ? song.audioFileName || '' : '',
        audioVolume: item.type === 'song' ? song.audioVolume ?? 1.0 : 1.0,
        hasEq: item.type === 'song' ? hasActiveEqModification(song.audioEq) : false,
        durationSec: dur,
        notes: item.type === 'song' ? song.notes || '' : item.notes || '',
      });
    }

    if (rows.length > 0 || roleView === 'all') {
      sections.push({
        id: sec.id,
        title: sec.title,
        color: sec.color,
        secSongs,
        secSec,
        rows,
      });
    }
  }

  return {
    roleView,
    artistId,
    artistName: artistId !== 'all' ? artistMap.get(artistId)?.name || '' : '',
    sections,
    totalVisibleSongs,
    totalVisibleSec,
    totalShowSec: runningSec,
    estimatedEnd: addSecondsToClock(project.meta.startTime, runningSec),
  };
}

// Injects dynamic @page CSS rule so Portrait / Landscape, Paper Size, and Margins apply cleanly to window.print()
export function applyDynamicPrintPageStyle(printPrefs) {
  const prefs = { ...DEFAULT_PRINT_PREFS, ...(printPrefs || {}) };
  const size = ['A4', 'Letter', 'A3'].includes(prefs.paperSize) ? prefs.paperSize : 'A4';
  const orient = prefs.orientation === 'portrait' ? 'portrait' : 'landscape';
  const margin = Math.max(5, Math.min(25, Number(prefs.marginMm) || 10));

  let styleEl = document.getElementById('dynamic-page-style');
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = 'dynamic-page-style';
    document.head.appendChild(styleEl);
  }
  styleEl.textContent = `
    @page {
      size: ${size} ${orient};
      margin: ${margin}mm;
    }
  `;
}

// Compute smart relative column widths so both Portrait (fewer columns) and Landscape (all columns) look balanced
function getColumnWeights(cols, isPortrait) {
  const base = {
    no: isPortrait ? 11 : 7,
    title: isPortrait ? 28 : 19,
    artists: isPortrait ? 20 : 14,
    band: isPortrait ? 15 : 13,
    tech: isPortrait ? 16 : 14,
    bkt: isPortrait ? 14 : 12,
    time: isPortrait ? 10 : 7,
    notes: isPortrait ? 31 : 18,
  };
  const enabledKeys = Object.keys(base).filter((k) => cols[k]);
  const sum = enabledKeys.reduce((acc, k) => acc + base[k], 0) || 1;
  const pct = {};
  for (const k of enabledKeys) {
    pct[k] = ((base[k] / sum) * 100).toFixed(1) + '%';
  }
  return { enabledKeys, pct };
}

// Dedicated div-based print sheet (NO <input> or <textarea>) -> zero text clipping in PDF!
export function buildPrintSheetHtml(store, t, printPrefs = store.printPrefs) {
  const prefs = {
    ...DEFAULT_PRINT_PREFS,
    ...(printPrefs || {}),
    columns: { ...DEFAULT_PRINT_PREFS.columns, ...(printPrefs?.columns || {}) },
  };
  const { project, ui } = store;
  const data = getExportData(store, prefs);
  const isPortrait = prefs.orientation === 'portrait';

  // For MC preset, automatically simplify irrelevant music columns if user didn't override
  const cols = { ...prefs.columns };
  if (data.roleView === 'mc') {
    cols.artists = false;
    cols.band = false;
    cols.tech = false;
    cols.bkt = false;
  }

  const { enabledKeys, pct } = getColumnWeights(cols, isPortrait);
  const totalCols = Math.max(1, enabledKeys.length);

  const presetLabels = {
    all: t('viewAll'),
    mc: t('viewMC'),
    tech: t('viewTech'),
    artist: data.artistName ? `${t('viewArtist')}: ${data.artistName}` : t('viewArtist'),
  };

  const nowStr = new Date().toLocaleString(ui.lang === 'th' ? 'th-TH' : 'en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  const colHeaders = {
    no: t('colNo'),
    title: t('colItem'),
    artists: t('colArtists'),
    band: t('colBand'),
    tech: t('colTech'),
    bkt: t('colBkt'),
    time: t('colTime'),
    notes: t('colNotes'),
  };

  const renderChipList = (objs, kind) => {
    if (!objs.length) return '<span class="ps-dash">—</span>';
    return `<div class="ps-chips">${objs
      .map(
        (o) =>
          `<span class="ps-chip ps-chip-${kind}" style="--c:${esc(o.color)}">${esc(o.name)}</span>`
      )
      .join('')}</div>`;
  };

  const bodyHtml = data.sections
    .map((sec, sIdx) => {
      const breakClass = prefs.pageBreakPerSection && sIdx > 0 ? 'ps-page-break' : '';
      const secHeader = `
        <tr class="ps-section-row ${breakClass}" style="--sec-c:${esc(sec.color)}">
          <td colspan="${totalCols}">
            <div class="ps-sec-inner">
              <span class="ps-sec-title">${esc(sec.title)}</span>
              <span class="ps-sec-meta">
                ${sec.secSongs} ${esc(t('sectionSongsCount'))}${sec.secSec > 0 ? ` • ${esc(formatSecToHuman(sec.secSec, ui.lang))}` : ''}
              </span>
            </div>
          </td>
        </tr>
      `;

      const rowsHtml = sec.rows
        .map((row) => {
          const rowClass =
            row.type === 'mc' ? 'ps-row ps-row-mc' : row.type === 'break' ? 'ps-row ps-row-break' : 'ps-row';

          // For MC / Break rows, merge non-essential middle columns so MC script has wide readable space
          if (row.type !== 'song') {
            const cells = [];
            let noteRendered = false;
            const middleSet = new Set(['artists', 'band', 'tech', 'bkt']);
            let i = 0;
            while (i < enabledKeys.length) {
              const k = enabledKeys[i];
              if (k === 'no') {
                cells.push(
                  `<td class="ps-c-no">
                    <span class="ps-num ${row.type === 'mc' ? 'ps-num-mc' : 'ps-num-brk'}">${row.type === 'mc' ? 'MC' : 'BRK'}</span>
                    ${prefs.showClock && row.clock ? `<div class="ps-clock">${esc(row.clock)}</div>` : ''}
                  </td>`
                );
                i++;
              } else if (k === 'title') {
                cells.push(
                  `<td class="ps-c-title">
                    <div class="ps-title">${esc(row.title || (row.type === 'mc' ? t('mcBadge') : t('breakBadge')))}</div>
                  </td>`
                );
                i++;
              } else if (middleSet.has(k)) {
                let span = 0;
                while (i < enabledKeys.length && middleSet.has(enabledKeys[i])) {
                  span++;
                  i++;
                }
                if (!noteRendered) {
                  noteRendered = true;
                  cells.push(
                    `<td colspan="${span}" class="ps-c-notes"><div class="ps-notes ps-notes-mc">${esc(row.notes || '')}</div></td>`
                  );
                } else {
                  cells.push(`<td colspan="${span}"></td>`);
                }
              } else if (k === 'time') {
                cells.push(`<td class="ps-c-time">${esc(formatSecToMMSS(row.durationSec) || '—')}</td>`);
                i++;
              } else if (k === 'notes') {
                cells.push(
                  `<td class="ps-c-notes">${
                    noteRendered
                      ? `<span class="ps-badge-subtle">${esc(row.type === 'mc' ? t('mcBadge') : t('breakBadge'))}</span>`
                      : `<div class="ps-notes ps-notes-mc">${esc(row.notes || '')}</div>`
                  }</td>`
                );
                i++;
              } else {
                i++;
              }
            }
            return `<tr class="${rowClass}">${cells.join('')}</tr>`;
          }

          // Song row
          const cells = enabledKeys.map((k) => {
            if (k === 'no') {
              return `<td class="ps-c-no">
                <span class="ps-num">#${row.songNo}</span>
                ${prefs.showClock && row.clock ? `<div class="ps-clock">${esc(row.clock)}</div>` : ''}
              </td>`;
            }
            if (k === 'title') {
              return `<td class="ps-c-title"><div class="ps-title">${esc(row.title)}</div></td>`;
            }
            if (k === 'artists') {
              return `<td>${renderChipList(row.artistObjs, 'artist')}</td>`;
            }
            if (k === 'band') {
              return `<td>${renderChipList(row.musicianObjs, 'musician')}</td>`;
            }
            if (k === 'tech') {
              return `<td>${renderChipList(row.specObjs, 'spec')}</td>`;
            }
            if (k === 'bkt') {
              const parts = [];
              if (row.audioFileName) {
                const shortName = row.audioFileName.split('/').pop();
                parts.push(`<div class="ps-bkt-file">♪ ${esc(shortName)}</div>`);
              }
              if (row.hasEq || Math.abs((row.audioVolume ?? 1) - 1) >= 0.03) {
                const volPct = Math.round((row.audioVolume ?? 1) * 100);
                const tags = [];
                if (volPct !== 100) tags.push(`Vol ${volPct}%`);
                if (row.hasEq) tags.push('EQ');
                parts.push(`<div class="ps-bkt-dsp">${esc(tags.join(' • '))}</div>`);
              }
              for (const lnk of row.links) {
                parts.push(`<div class="ps-bkt-link">${esc(lnk.label || lnk.url)}</div>`);
              }
              return `<td>${parts.length ? parts.join('') : '<span class="ps-dash">—</span>'}</td>`;
            }
            if (k === 'time') {
              return `<td class="ps-c-time">${esc(formatSecToMMSS(row.durationSec) || '—')}</td>`;
            }
            if (k === 'notes') {
              return `<td class="ps-c-notes"><div class="ps-notes">${esc(row.notes || '')}</div></td>`;
            }
            return '<td></td>';
          });
          return `<tr class="${rowClass}">${cells.join('')}</tr>`;
        })
        .join('');

      return `<tbody class="${breakClass}">${secHeader}${rowsHtml}</tbody>`;
    })
    .join('');

  const densityClass = `ps-density-${prefs.density || 'normal'}`;
  const inkClass = prefs.inkSaver ? 'ps-ink-saver' : '';
  const orientClass = isPortrait ? 'ps-portrait' : 'ps-landscape';

  return `
    <div class="print-sheet ${densityClass} ${inkClass} ${orientClass}">
      <div class="ps-header">
        <div class="ps-header-main">
          <h1 class="ps-doc-title">${esc(project.meta.title)}</h1>
          ${project.meta.subtitle ? `<div class="ps-doc-sub">${esc(project.meta.subtitle)}</div>` : ''}
        </div>
        <div class="ps-header-meta">
          <span class="ps-view-tag">${esc(presetLabels[data.roleView] || t('viewAll'))}</span>
          <div class="ps-gen-at">${esc(t('printGeneratedAt'))}: ${esc(nowStr)}</div>
        </div>
      </div>

      ${
        prefs.showSummary
          ? `<div class="ps-summary-bar">
              <span><strong>${data.totalVisibleSongs}</strong> ${esc(t('sectionSongsCount'))}</span>
              <span>•</span>
              <span>${esc(t('totalDuration'))}: <strong>${esc(formatSecToHuman(data.totalVisibleSec, ui.lang))}</strong></span>
              ${
                data.estimatedEnd && data.roleView === 'all'
                  ? `<span>•</span><span>${esc(project.meta.startTime)} – <strong>${esc(data.estimatedEnd)}</strong></span>`
                  : ''
              }
              <span>•</span>
              <span>${esc(prefs.paperSize)} ${esc(isPortrait ? 'Portrait' : 'Landscape')}</span>
            </div>`
          : ''
      }

      <table class="ps-table">
        <colgroup>
          ${enabledKeys.map((k) => `<col style="width:${pct[k]}" />`).join('')}
        </colgroup>
        <thead>
          <tr>
            ${enabledKeys
              .map(
                (k) =>
                  `<th class="${k === 'time' || k === 'no' ? 'ps-th-center' : ''}">${esc(colHeaders[k])}</th>`
              )
              .join('')}
          </tr>
        </thead>
        ${bodyHtml}
      </table>

      <div class="ps-footer">
        <span>StageFlow — ${esc(project.meta.title)}</span>
        <span>${esc(nowStr)}</span>
      </div>
    </div>
  `;
}

export function exportProjectJSON(store) {
  const json = JSON.stringify(store.project, null, 2);
  downloadBlob(json, safeFilename(store.project.meta.title, 'json'), 'application/json;charset=utf-8');
}

export function exportProjectCSV(store, t, printPrefs = null) {
  const prefs = printPrefs || store.printPrefs || DEFAULT_PRINT_PREFS;
  const cols = prefs.columns || DEFAULT_PRINT_PREFS.columns;
  const data = getExportData(store, prefs);

  const header = ['Section', 'Type'];
  if (cols.no) {
    header.push(t('colNo'));
    if (prefs.showClock) header.push('Est. Clock');
  }
  if (cols.title) header.push(t('colItem'));
  if (cols.artists) header.push(t('colArtists'));
  if (cols.band) header.push(t('colBand'));
  if (cols.tech) header.push(t('colTech'));
  if (cols.bkt) header.push(t('colBkt'));
  if (cols.time) header.push(t('colTime'));
  if (cols.notes) header.push(t('colNotes'));

  const rows = [header];

  for (const sec of data.sections) {
    for (const row of sec.rows) {
      const r = [sec.title, row.type.toUpperCase()];
      if (cols.no) {
        r.push(row.type === 'song' ? String(row.songNo) : row.type === 'mc' ? 'MC' : 'BREAK');
        if (prefs.showClock) r.push(row.clock);
      }
      if (cols.title) r.push(row.title || (row.type === 'mc' ? t('mcBadge') : t('breakBadge')));
      if (cols.artists) r.push(row.artists.join(' + '));
      if (cols.band) r.push(row.musicians.join(', '));
      if (cols.tech) r.push(row.specs.join(', '));
      if (cols.bkt) {
        const bktParts = [];
        if (row.audioFileName) bktParts.push(`File: ${row.audioFileName}`);
        for (const l of row.links) {
          bktParts.push(l.label ? `${l.label}: ${l.url}` : l.url);
        }
        r.push(bktParts.join(' | '));
      }
      if (cols.time) r.push(formatSecToMMSS(row.durationSec));
      if (cols.notes) r.push(row.notes || '');
      rows.push(r);
    }
  }

  // UTF-8 BOM so Microsoft Excel opens Thai text cleanly
  const csv = '\uFEFF' + rows.map((r) => r.map(csvEscape).join(',')).join('\r\n');
  downloadBlob(csv, safeFilename(store.project.meta.title, 'csv'), 'text/csv;charset=utf-8');
}

export function generateLineSummary(store, t, opts = {}) {
  const {
    includeNotes = true,
    includeSpecs = true,
    includeLinks = true,
    includeTime = true,
    printPrefs = store.printPrefs,
  } = opts;
  const { project, ui } = store;
  const data = getExportData(store, printPrefs);

  const lines = [];
  lines.push(`🎵 ${project.meta.title}`);
  if (project.meta.subtitle) lines.push(`📍 ${project.meta.subtitle}`);
  if (data.artistName) lines.push(`🎤 ${data.artistName}`);
  lines.push(
    `📊 ${data.totalVisibleSongs} ${t('sectionSongsCount')} | ⏱ ${formatSecToHuman(data.totalVisibleSec, ui.lang)}` +
      (data.estimatedEnd && data.roleView === 'all' ? ` (${project.meta.startTime}–${data.estimatedEnd})` : '')
  );
  lines.push('');

  for (const sec of data.sections) {
    if (sec.rows.length === 0) continue;
    const secTimeStr = sec.secSec > 0 ? ` (${formatSecToHuman(sec.secSec, ui.lang)})` : '';
    lines.push(`━━ ${sec.title}${secTimeStr} ━━`);

    for (const row of sec.rows) {
      const dur = includeTime && row.durationSec ? ` [${formatSecToMMSS(row.durationSec)}]` : '';
      if (row.type === 'song') {
        const artStr = row.artists.length ? ` — ${row.artists.join(' + ')}` : '';
        lines.push(`${row.songNo}. ${row.title}${artStr}${dur}`);
        if (includeSpecs && row.specs.length) lines.push(`   ⚙️ ${row.specs.join(' · ')}`);
        if (includeLinks && row.audioFileName) {
          lines.push(`   🎵 BKT: ${row.audioFileName.split('/').pop()}`);
        }
        if (includeLinks && row.links.length) {
          for (const l of row.links) {
            lines.push(`   🎧 ${l.label ? `${l.label}: ` : ''}${l.url}`);
          }
        }
        if (includeNotes && row.notes) lines.push(`   📝 ${row.notes.replace(/\n+/g, ' / ')}`);
      } else if (row.type === 'mc') {
        lines.push(`🎤 [MC] ${row.title || t('mcBadge')}${dur}`);
        if (includeNotes && row.notes) {
          for (const nl of row.notes.split('\n').filter(Boolean)) {
            lines.push(`   ${nl}`);
          }
        }
      } else {
        lines.push(`⏸ [${t('breakBadge')}] ${row.title || t('breakBadge')}${dur}`);
        if (includeNotes && row.notes) lines.push(`   📝 ${row.notes.replace(/\n+/g, ' / ')}`);
      }
    }
    lines.push('');
  }
  return lines.join('\n').trim();
}

export function generateBackingTrackList(store, t) {
  const { project } = store;
  const bktSpecIds = new Set(
    (project.assets.specs || [])
      .filter((s) => /backing|bkt|track|click/i.test(s.name))
      .map((s) => s.id)
  );
  const artistMap = new Map((project.assets.artists || []).map((a) => [a.id, a]));
  const specMap = new Map((project.assets.specs || []).map((s) => [s.id, s]));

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
      const artists = lookupNames(artistMap, song.artistIds);
      const specs = lookupNames(specMap, song.specIds);
      const dur = song.durationSec ? ` [${formatSecToMMSS(song.durationSec)}]` : '';
      const artStr = artists.length ? ` — ${artists.join(' + ')}` : '';

      secLines.push(`Cue #${songNo}: ${song.title}${artStr}${dur}`);
      if (hasLocalAudio) secLines.push(`   🎵 File: ${song.audioFileName}`);
      const volPct = Math.round((song.audioVolume ?? 1) * 100);
      const eqOn = hasActiveEqModification(song.audioEq);
      if (volPct !== 100 || eqOn) {
        secLines.push(`   🎚 DSP: Vol ${volPct}%${eqOn ? ' • 4-Band EQ ON' : ''}`);
      }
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

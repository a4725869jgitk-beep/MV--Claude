// 小克版 MV 編輯器：分鏡／時間軸／歌詞匯入器（格式寬鬆，匯入後一律可手改）
'use strict';

const TIME_RE = '(\\d{1,2}:\\d{1,2}(?::\\d{1,2})?(?:[.,]\\d+)?|\\d+(?:\\.\\d+)?\\s*s)';
const RANGE_RE = new RegExp(TIME_RE + '\\s*(?:-->|->|→|–|—|-|~|～|〜|至|到)\\s*' + TIME_RE);

function parseTime(s) {
  if (s == null) return NaN;
  s = String(s).trim().replace(',', '.');
  if (/^\d+(\.\d+)?\s*s$/.test(s)) return parseFloat(s);
  const p = s.split(':').map(Number);
  if (p.some(isNaN)) return NaN;
  if (p.length === 2) return p[0] * 60 + p[1];
  if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2];
  return Number(s);
}

function fmtTime(t, ms = 3) {
  if (!isFinite(t)) return '--';
  const neg = t < 0; t = Math.abs(t);
  const m = Math.floor(t / 60), s = t - m * 60;
  return (neg ? '-' : '') + m + ':' + s.toFixed(ms).padStart(ms ? 3 + ms : 2, '0');
}

// 行首的「名字：」或「（名字）」當成演唱者，例如「小明：歌詞」「[合唱] 歌詞」
const SINGER_RE = /^\s*(?:[（(\[【]\s*([^\s）)\]】]{1,12})\s*[）)\]】]\s*[：:｜|]?|([^\s：:（）()\[\]【】｜|"“”'’,，.。!?！？]{1,12})\s*[：:])\s*/;
function splitSinger(text) {
  const m = text.match(SINGER_RE);
  if (!m) return { singer: '', text: text.trim() };
  let singer = (m[1] || m[2] || '').trim();
  if (/^(合|合唱|both|all|全員)$/i.test(singer)) singer = '合唱';
  const rest = text.slice(m[0].length).trim();
  return rest && singer ? { singer, text: rest } : { singer: '', text: text.trim() };
}

function cleanCell(s) {
  return s.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((x) => x.trim()).filter(Boolean).join('｜')
    .replace(/\*\*/g, '').replace(/^[-*#>\s]+/, '').trim();
}

// ── Markdown 表格分鏡（欄位例如：鏡號｜歌曲時間碼｜成片時間碼｜聲部與對應歌詞｜畫面｜運鏡）──
const SHOT_ID_RE = /^(P\d+|S\d+[A-Z]?(?:\s*HOLD)?)$/i;
function mdCells(line) {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|')) t = t.slice(0, -1);
  return t.split('|').map((c) => c.trim());
}
function plain(c) { return c.replace(/<br\s*\/?>/gi, '\n').replace(/\*\*|`/g, '').replace(/\*(?=\S)|(?<=\S)\*/g, '').trim(); }
function cellRange(c) {
  const m = plain(c).replace(/\s/g, '').match(/^(-?)(\d{1,2}:\d{1,2}(?:\.\d+)?)[–—\-~～](\d{1,2}:\d{1,2}(?:\.\d+)?)$/);
  if (!m) return null;
  const a = parseTime(m[2]) * (m[1] ? -1 : 1), b = parseTime(m[3]);
  return isFinite(a) && isFinite(b) && b > a ? [a, b] : null;
}
// 從「聲部與對應歌詞」欄抽出逐句歌詞：**男** `0:01.0` *"..."*；沒寫時間的用該鏡開頭
function lyricLinesFromCell(cell, rowSongStart, rowSongEnd, offset) {
  const out = [];
  for (const part of cell.split(/<br\s*\/?>/i)) {
    const re = /\*\*\s*(女＋男對唱|男女對唱|女演唱轉念白|女演唱|女念白|男|女|合)\s*\*\*\s*(?:\(?`(\d{1,2}:\d{1,2}(?:\.\d+)?)`\)?)?\s*([^→]*)/g;
    let m, hit = false;
    const bare = part.trim().match(/^\(?`(\d{1,2}:\d{1,2}(?:\.\d+)?)`\)?\s*(.+)$/);
    if (!/\*\*/.test(part) && bare && out.length) {
      const text = bare[2].replace(/[*"“”]/g, '').replace(/\s+/g, ' ').trim();
      if (text) out.push({ start: parseTime(bare[1]), text, singer: out[out.length - 1].singer });
      continue;
    }
    while ((m = re.exec(part))) {
      let text = m[3].replace(/\(`?\d{1,2}:\d{1,2}(?:\.\d+)?`?\)/g, '').replace(/`\d{1,2}:\d{1,2}(?:\.\d+)?`/g, '')
        .replace(/[*"“”]/g, '').replace(/\s+/g, ' ').trim();
      const tm = m[3].match(/\(`?(\d{1,2}:\d{1,2}(?:\.\d+)?)`?\)/);
      const t = m[2] ? parseTime(m[2]) : tm ? parseTime(tm[1]) : null;
      if (!text) continue;
      const who = m[1];
      const singer = /對唱|合/.test(who) ? '合唱' : who.startsWith('男') ? '男聲' : '女聲';  // 匯入後可在「演唱者名單」改名
      out.push({ start: t, text, singer });
    }
  }
  // 同一鏡裡沒寫時間的句子：平均分配在前後兩個已知時間點之間
  if (out.length && out[0].start === null) out[0].start = rowSongStart;
  for (let k = 0; k < out.length; k++) {
    if (out[k].start !== null) continue;
    let e = k; while (e < out.length && out[e].start === null) e++;
    const a = out[k - 1].start, b = e < out.length ? out[e].start : rowSongEnd;
    const n = e - k;
    for (let q = 0; q < n; q++) out[k + q].start = a + ((b - a) * (q + 1)) / (n + 1);
    k = e - 1;
  }
  for (const o of out) o.start += offset;
  return out;
}
function parseMarkdownTables(text, timeBase) {
  const lines = text.split(/\r?\n/);
  const segs = [], lyr = [];
  for (let i = 0; i < lines.length - 1; i++) {
    if (!/^\s*\|/.test(lines[i]) || !/^\s*\|?\s*:?-{3,}/.test(lines[i + 1])) continue;
    const head = mdCells(lines[i]).map(plain);
    const col = (re) => head.findIndex((h) => re.test(h));
    const cId = col(/^(鏡號|鏡頭|Shot)/i), cFilm = col(/成片時間/), cSong = col(/歌曲時間/), cAny = col(/時間/);
    const cLy = col(/歌詞|聲部/), cPic = col(/畫面|構圖|內容/), cCam = col(/運鏡|生片/);
    if (cId < 0 || (cFilm < 0 && cSong < 0 && cAny < 0)) continue;
    for (let j = i + 2; j < lines.length && /^\s*\|/.test(lines[j]); j++) {
      const c = mdCells(lines[j]);
      const id = plain(c[cId] || '');
      if (!SHOT_ID_RE.test(id)) continue;
      const film = cFilm >= 0 ? cellRange(c[cFilm] || '') : null;
      const song = cSong >= 0 ? cellRange(c[cSong] || '') : (cAny >= 0 ? cellRange(c[cAny] || '') : null);
      const useFilm = timeBase !== 'song' && film;
      const r = useFilm ? film : song;
      if (!r) continue;
      const offset = useFilm && song ? film[0] - song[0] : 0;
      const pic = cPic >= 0 ? plain(c[cPic] || '') : '';
      const cam = cCam >= 0 ? plain(c[cCam] || '') : '';
      const ly = cLy >= 0 ? plain(c[cLy] || '') : '';
      segs.push({ id: id.replace(/\s+/g, '_'), start: r[0], end: r[1], title: '',
        shot: pic + (cam ? '\n運鏡：' + cam : ''), lyricsCue: ly, media: null });
      if (cLy >= 0 && song) lyr.push(...lyricLinesFromCell(c[cLy] || '', song[0], song[1], offset));
    }
  }
  if (!segs.length) return null;
  segs.sort((a, b) => a.start - b.start);
  lyr.sort((a, b) => a.start - b.start);
  for (let k = 0; k < lyr.length; k++) {
    const next = lyr[k + 1];
    const seg = segs.find((s) => s.start <= lyr[k].start + 1e-6 && lyr[k].start < s.end);
    let end = next ? next.start : lyr[k].start + 6;
    end = Math.min(end, lyr[k].start + 8);
    if (seg && (!next || next.start >= seg.end)) end = Math.min(end, seg.end);
    lyr[k].end = Math.max(lyr[k].start + 0.5, end);
  }
  segs.lyrics = lyr;
  segs.timeBase = segs.length && timeBase !== 'song' && segs.some((s) => s.start < 0) ? 'song' : (timeBase || 'film');
  return segs;
}

// 分鏡：任何一行含「時間範圍」就開一個新段落；之後沒有時間範圍的行併入它的說明，直到下一個段落
function parseStoryboard(text, timeBase) {
  const t = text.trim();
  const tb = parseMarkdownTables(text, timeBase);
  if (tb) return tb;
  if (t.startsWith('{') || t.startsWith('[')) {
    const j = JSON.parse(t);
    const arr = Array.isArray(j) ? j : (j.segments || []);
    return arr.map((s, i) => ({
      id: s.id || `S${String(i + 1).padStart(2, '0')}`,
      start: typeof s.start === 'number' ? s.start : parseTime(s.start),
      end: typeof s.end === 'number' ? s.end : parseTime(s.end),
      shot: s.shot || s.description || s.desc || s.畫面 || '', title: s.title || '',
      media: s.media || null,
    })).filter((s) => isFinite(s.start) && isFinite(s.end));
  }
  const segs = [];
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*\|?\s*:?-{3,}/.test(raw)) continue; // 表格分隔線
    const m = raw.match(RANGE_RE);
    if (m) {
      const start = parseTime(m[1]);
      const end = parseTime(m[2]);
      if (isFinite(start) && isFinite(end) && end > start) {
        const rest = raw.replace(m[0], ' ');
        const idm = rest.match(/(?:^|[\s|#*])((?:S|段|Shot|SHOT|#)\s*\d+[A-Za-z]?|第\s*[\d一二三四五六七八九十]+\s*段)/);
        cur = {
          id: idm ? idm[1].replace(/\s+/g, '') : `S${String(segs.length + 1).padStart(2, '0')}`,
          start, end, title: '',
          shot: cleanCell(idm ? rest.replace(idm[1], ' ') : rest), media: null,
        };
        segs.push(cur);
        continue;
      }
    }
    if (!cur) continue;
    if (/^\s*#/.test(raw)) { cur = null; continue; }
    const line = cleanCell(raw);
    if (line) cur.shot = cur.shot ? cur.shot + '\n' + line : line;
  }
  return segs;
}

// 歌詞：LRC、SRT、或「時間 / 時間範圍 + 文字」的純文字
function parseLyrics(text, totalSec) {
  const lines = [];
  const t = text.replace(/^﻿/, '');
  if (/^\s*\d+\s*\r?\n\s*\d{1,2}:\d{2}:\d{2}[,.]\d+\s*-->/m.test(t)) {
    for (const block of t.split(/\r?\n\s*\r?\n/)) {
      const m = block.match(RANGE_RE);
      if (!m) continue;
      const body = block.split(/\r?\n/).filter((l) => !/^\s*\d+\s*$/.test(l) && !RANGE_RE.test(l)).join('\n').trim();
      if (!body) continue;
      lines.push({ start: parseTime(m[1]), end: parseTime(m[2]), ...splitSinger(body) });
    }
    return lines;
  }
  const marks = [];
  for (const raw of t.split(/\r?\n/)) {
    const tags = [...raw.matchAll(/\[(\d{1,2}:\d{1,2}(?:[.:]\d+)?)\]/g)];
    if (tags.length) {
      const body = raw.replace(/\[[^\]]*\]/g, '').trim();
      for (const tg of tags) {
        const ts = tg[1].replace(/:(\d+)$/, (x, d) => (tg[1].split(':').length > 2 ? '.' + d : x));
        marks.push({ start: parseTime(ts), text: body });
      }
      continue;
    }
    const r = raw.match(RANGE_RE);
    if (r) {
      const body = raw.replace(r[0], '').replace(/^[\s|｜:：\-]+/, '').trim();
      lines.push({ start: parseTime(r[1]), end: parseTime(r[2]), ...splitSinger(body) });
      continue;
    }
    const one = raw.match(new RegExp('^\\s*[\\[(（]?' + TIME_RE + '[\\])）]?\\s*[|｜:：\\-]?\\s*(.*)$'));
    if (one && isFinite(parseTime(one[1]))) marks.push({ start: parseTime(one[1]), text: one[2].trim() });
  }
  marks.sort((a, b) => a.start - b.start);
  for (let i = 0; i < marks.length; i++) {
    const m = marks[i];
    if (!m.text) continue; // 空白行＝上一行結束點
    const next = marks[i + 1];
    const end = next ? next.start : Math.min((totalSec || m.start + 4), m.start + 6);
    lines.push({ start: m.start, end: Math.min(end, m.start + 12), ...splitSinger(m.text) });
  }
  return lines.sort((a, b) => a.start - b.start);
}

window.Importers = { parseTime, fmtTime, parseStoryboard, parseLyrics, splitSinger, parseMarkdownTables };

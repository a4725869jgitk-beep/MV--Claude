// 小克版 MV 編輯器：主介面
// 原則：畫面、字幕、滑塊只讀 engine.positionSec()（母帶的音訊時鐘），沒有第二個時鐘。
'use strict';
// fmtTime / parseTime / parseStoryboard / parseLyrics 由 importers.js 提供
const $ = (s) => document.querySelector(s);
const VIDEO_EXT = /\.(mp4|mov|webm|mkv|m4v)$/i, IMAGE_EXT = /\.(png|jpe?g|webp|bmp)$/i;
const enc = (p) => p.split('/').map(encodeURIComponent).join('/');

const S = {
  picked: new Set(),
  engine: new AudioEngine(), project: null, audio: null, state: null,
  sel: -1, selLyric: -1, view: { start: 0, end: 60 }, sliderDrag: false, dirty: false,
  seams: {}, peaks: null, nowSeg: -1, nowLyric: -1, lastDraw: 0,
};
window.S = S;

async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

function newProject() {
  return {
    format: 'xiaoke-mv-editor', version: 1, title: (S.state && S.state.root ? S.state.root.split(/[\\/]/).filter(Boolean).pop() : '') || 'MV',
    audio: null, video: { width: 1920, height: 1080, fps: 30 },
    segments: [], lyrics: [],
    subtitle: defaultSubtitle(),
    sources: {},
  };
}
function defaultSubtitle() {
  return { font: 'Microsoft JhengHei', size: 54, bold: true, vpos: 'bottom', halign: 'center', marginV: 70, marginH: 60,
    free: false, x: 50, y: 88, outline: 3, outlineColor: '#000000', shadow: 1, fadeMs: 150, singerColors: true,
    roles: [], defaultColor: '#ffffff', burn: true, sidecar: false };
}
const P = () => S.project;
function SUB() {
  const raw = JSON.parse(JSON.stringify(P().subtitle || {}));
  const st = Object.assign(defaultSubtitle(), raw);
  if (!raw.roles && raw.colors) st.roles = undefined;          // v1.3 的 colors 轉成演唱者清單
  if (!raw.vpos && raw.position) st.vpos = raw.position;       // v1.3 的 position
  return normRoles(st);
}
SUB.base = () => normRoles(defaultSubtitle());
const fps = () => P().video.fps;
const dur = () => (S.engine.loaded ? S.engine.length / S.engine.sr : (P().audio ? P().audio.seconds : 0));
const snapF = (t) => Math.round(t * fps()) / fps();

function markDirty() { S.dirty = true; document.title = '● 小克版 MV 編輯器'; }

// ───── 查詢（純函式：同一個 t 永遠得到同一個結果）─────
function segAt(t) {
  const a = P().segments;
  let lo = 0, hi = a.length - 1, ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (a[m].start <= t) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans >= 0 && t < a[ans].end ? ans : -1;
}
function lyricAt(t) {
  const a = P().lyrics;
  for (let i = a.length - 1; i >= 0; i--) if (a[i].start <= t && t < a[i].end) return i;
  return -1;
}
function normalize() {
  const pr = P();
  pr.segments.sort((a, b) => a.start - b.start);
  pr.lyrics.sort((a, b) => a.start - b.start);
}

// ───── 啟動 ─────
async function boot() {
  try {
    S.state = await api('/api/state');
  } catch (e) { setStatus('連不到本機伺服器：' + e.message, 'bad'); return; }
  showRoot();
  const ping = () => fetch('/api/ping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {});
  ping(); setInterval(ping, 20000);
  S.project = newProject();
  if (S.state.latestProject) {
    try { S.project = Object.assign(newProject(), (await api('/api/project?name=' + encodeURIComponent(S.state.latestProject))).project); }
    catch (e) { console.warn(e); }
  }
  normalize();
  if (P().subtitle && P().subtitle.colors && !P().subtitle.roles) P().subtitle = SUB();
  if (!P().subtitle || !P().subtitle.roles) { P().subtitle = SUB(); }
  ensureRoles();
  renderAll();
  const rep = S.state.latestAudio;
  if (rep) await loadMaster(rep);
  else if (!S.state.ffmpeg || !S.state.ffprobe) setStatus('找不到 ffmpeg：在終端機執行 winget install --id Gyan.FFmpeg -e ，裝好後關掉黑色視窗重新雙擊啟動檔', 'bad');
  else setStatus('還沒有母帶：按「準備音訊」做成一條母帶（預設已選好音檔和片頭前導）', '');
  requestAnimationFrame(tick);
  probeMedia(P().segments.map((s) => s.media).filter(Boolean)).then(renderCards);
  if (!P().segments.length && !S.state.latestAudio && S.state.ffmpeg) openDetect();
}

function setStatus(msg, cls) { const el = $('#audioStatus'); el.textContent = msg; el.className = 'status ' + (cls || ''); }

async function loadMaster(rep) {
  setStatus('載入母帶中…（解析 float32 PCM、計算雜湊）');
  const url = '/media/' + enc(S.state.audioRel + '/' + rep.master);
  const info = await S.engine.load(url);
  S.audio = rep;
  const okHash = info.sha256 === rep.sha256;
  const pa = P().audio;
  if (!pa || pa.sha256 !== rep.sha256) {
    if (pa && pa.sha256 !== rep.sha256) console.warn('專案原本記錄的母帶不同，改用最新母帶', pa.master, rep.master);
    P().audio = { master: rep.master, sha256: rep.sha256, sampleRate: rep.sampleRate, channels: rep.channels,
      samples: rep.samples, seconds: rep.seconds, junctions: rep.junctions };
    markDirty();
  }
  $('#slider').max = S.engine.length;
  S.view = { start: 0, end: Math.min(dur(), 60) };
  computePeaks();
  setStatus(`母帶 ${rep.master}｜${rep.sampleRate} Hz・${rep.channels}ch・float32｜${fmtTime(dur())}｜` +
    `SHA-256 ${rep.sha256.slice(0, 12)}… ${okHash ? '✓ 與報告一致' : '✗ 與報告不符'}` +
    (info.shared ? '' : '（未啟用共享記憶體）'), okHash ? 'ok' : 'bad');
  S.engine.onEnded = () => {};
  renderAll();
}

function computePeaks() {
  const ch = S.engine.chans, n = S.engine.length, B = 256, nb = Math.ceil(n / B);
  const mn = new Float32Array(nb), mx = new Float32Array(nb);
  for (let b = 0; b < nb; b++) {
    let lo = 0, hi = 0; const e = Math.min(n, (b + 1) * B);
    for (const c of ch) for (let i = b * B; i < e; i++) { const v = c[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
    mn[b] = lo; mx[b] = hi;
  }
  S.peaks = { B, mn, mx };
}

// ───── 主迴圈：一切從音訊時鐘讀 ─────
function tick() {
  requestAnimationFrame(tick);
  if (!S.project) return;
  const t = S.engine.loaded ? S.engine.positionSec() : 0;
  const samples = S.engine.loaded ? Math.floor(S.engine.positionSamples()) : 0;
  $('#clock').textContent = fmtTime(t);
  $('#clockSub').textContent = `frame ${Math.floor(t * fps())} · sample ${samples}`;
  if (!S.sliderDrag) $('#slider').value = samples;
  $('#btnPlay').textContent = S.engine.playing ? '❚❚' : '▶';
  if (S.engine.playing) {
    const w = S.view.end - S.view.start;
    if (t > S.view.end - w * 0.05 || t < S.view.start) { S.view.start = Math.max(0, t - w * 0.1); S.view.end = S.view.start + w; }
  }
  renderPreview(t);
  const si = segAt(t);
  if (si !== S.nowSeg) { S.nowSeg = si; document.querySelectorAll('.card').forEach((c) => c.classList.toggle('now', +c.dataset.i === si)); }
  const li = lyricAt(t);
  if (li !== S.nowLyric) { S.nowLyric = li; document.querySelectorAll('.lrow').forEach((c) => c.classList.toggle('now', +c.dataset.i === li)); }
  drawTimeline(t);
}

// ───── 預覽：畫面跟著音訊時鐘 ─────
const pool = new Map();
function getVideo(media) {
  let v = pool.get(media);
  if (!v) {
    v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto';
    v.src = '/media/' + enc(media);
    $('#layers').appendChild(v);
    pool.set(media, v);
  }
  v._used = performance.now();
  return v;
}
function evict(keep) {
  if (pool.size <= 4) return;
  [...pool.entries()].filter(([m]) => !keep.includes(m)).sort((a, b) => a[1]._used - b[1]._used)
    .slice(0, pool.size - 4).forEach(([m, v]) => { v.pause(); v.removeAttribute('src'); v.load(); v.remove(); pool.delete(m); });
}
function localTime(seg, t) { return (seg.mediaIn || 0) + (t - seg.start) + (seg.dropFirstFrame ? 1 / fps() : 0); }

function syncVideo(v, target, playing) {
  if (v.readyState < 1 || v.seeking) return;
  const d = v.duration || 0;
  const hold = target >= d - 0.5 / fps(); // 素材比段落短：停在最後一幀（匯出時同樣複製最後一幀）
  const tgt = hold ? Math.max(0, d - 0.5 / fps()) : target;
  if (playing && !hold) {
    const drift = tgt - v.currentTime;
    if (Math.abs(drift) > 0.12) v.currentTime = tgt;
    v.playbackRate = Math.max(0.95, Math.min(1.05, 1 + drift * 0.5));
    if (v.paused) v.play().catch(() => {});
  } else {
    if (!v.paused) v.pause();
    if (Math.abs(v.currentTime - tgt) > 0.5 / fps()) v.currentTime = tgt;
  }
}

function renderPreview(t) {
  const pr = P(), playing = S.engine.playing;
  const si = segAt(t), seg = si >= 0 ? pr.segments[si] : null;
  const next = pr.segments[si >= 0 ? si + 1 : pr.segments.findIndex((s) => s.start > t)];
  const still = $('#still');
  let shown = null;
  if (seg && seg.media) {
    if (VIDEO_EXT.test(seg.media)) {
      const v = getVideo(seg.media);
      v.classList.toggle('contain', seg.fit === 'contain');
      syncVideo(v, localTime(seg, t), playing);
      shown = v;
    } else if (IMAGE_EXT.test(seg.media)) {
      const src = '/media/' + enc(seg.media);
      if (still.getAttribute('src') !== src) still.setAttribute('src', src);
      still.classList.toggle('contain', seg.fit === 'contain');
      const p = Math.max(0, Math.min(1, (t - seg.start) / Math.max(1e-6, seg.end - seg.start)));
      const z = seg.kenburns === 'in' ? 1 + 0.1 * p : seg.kenburns === 'out' ? 1.1 - 0.1 * p : 1;
      still.style.transform = `scale(${z})`;
      shown = still;
    }
  }
  for (const v of pool.values()) {
    const on = v === shown;
    v.style.visibility = on ? 'visible' : 'hidden';
    if (!on && !v.paused) v.pause();
  }
  still.style.visibility = shown === still ? 'visible' : 'hidden';
  // 預載下一段：提前把下一段素材停在它的入點
  if (next && next.media && VIDEO_EXT.test(next.media) && next.start - t < 3) {
    const v2 = getVideo(next.media);
    if (v2 !== shown && v2.readyState >= 1 && !v2.seeking && Math.abs(v2.currentTime - localTime(next, next.start)) > 0.05)
      v2.currentTime = localTime(next, next.start);
  }
  evict([seg && seg.media, next && next.media].filter(Boolean));
  // 淡入淡出（黑）
  let black = 0;
  if (seg) {
    if (seg.fadeIn > 0 && t - seg.start < seg.fadeIn) black = 1 - (t - seg.start) / seg.fadeIn;
    if (seg.fadeOut > 0 && seg.end - t < seg.fadeOut) black = Math.max(black, 1 - (seg.end - t) / seg.fadeOut);
  }
  $('#black').style.opacity = black.toFixed(3);
  const info = $('#shotInfo');
  const txt = $('#showShot').checked && seg ? `${seg.id}${seg.media ? '' : '（待填素材）'}\n${(seg.shot || '').slice(0, 160)}` : '';
  if (info.textContent !== txt) info.textContent = txt;
  const li = lyricAt(t), sub = $('#subtitle');
  const ly = li >= 0 ? pr.lyrics[li] : null;
  const stxt = ly && $('#showSub').checked ? ly.text : '';
  if (sub.textContent !== stxt || sub._ly !== ly) { sub.textContent = stxt; sub._ly = ly; applySubStyle(sub, ly); }
}

// ───── 分鏡卡 ─────
function renderCards() {
  const pr = P(), box = $('#cards');
  box.innerHTML = '';
  if (!pr.segments.length) {
    box.innerHTML = '<div class="muted" style="padding:8px">還沒有段落。按「自動偵測」或「匯入分鏡／歌詞」讀分鏡稿，先排出每段骨架，再一段一段填素材。</div>';
  }
  let filled = 0;
  pr.segments.forEach((s, i) => {
    if (s.media) filled++;
    const lys = pr.lyrics.filter((l) => l.start < s.end && l.end > s.start).map((l) => l.text).join(' / ');
    const seam = S.seams[s.id];
    const d = document.createElement('div');
    d.className = 'card ' + (s.media ? 'filled' : 'empty') + (i === S.sel ? ' sel' : '') + (i === S.nowSeg ? ' now' : '');
    d.dataset.i = i;
    d.innerHTML = `<div class="h"><span class="id"></span><span class="tm">${fmtTime(s.start, 2)} – ${fmtTime(s.end, 2)}（${(s.end - s.start).toFixed(2)}s）</span></div>
      <div class="shot"></div>${lys ? '<div class="ly"></div>' : ''}<div class="med"></div>${seam ? `<div class="seam ${seam.cls}"></div>` : ''}`;
    d.querySelector('.id').textContent = s.id + (s.title ? '｜' + s.title : '');
    d.querySelector('.shot').textContent = s.shot || '（分鏡說明空白）';
    if (lys) d.querySelector('.ly').textContent = '♪ ' + lys;
    d.querySelector('.med').textContent = s.media ? '🎞 ' + s.media.split('/').pop() + (s.mediaIn ? ` @${s.mediaIn}s` : '') : '待填素材（匯出時為黑畫面）';
    if (seam) d.querySelector('.seam').textContent = '接縫（進入本段）：' + seam.text;
    const iss = mediaIssues(s).filter((x) => x.lv !== 'i');
    if (iss.length) d.insertAdjacentHTML('beforeend', `<div class="warn"></div>`), d.querySelector('.warn').textContent = '⚠ ' + iss.map((x) => x.t).join('；');
    d.onclick = () => select(i);
    d.ondblclick = () => S.engine.loaded && S.engine.seekSec(s.start);
    box.appendChild(d);
  });
  const gaps = gapList();
  $('#boardStats').textContent = `${pr.segments.length} 段・已填 ${filled}` + (gaps.length ? `・空隙 ${gaps.length}` : '');
}
function gapList() {
  const a = P().segments, g = []; let t = 0;
  for (const s of a) { if (s.start - t > 1 / fps()) g.push([t, s.start]); t = Math.max(t, s.end); }
  if (dur() - t > 1 / fps() && a.length) g.push([t, dur()]);
  return g;
}

function select(i) { S.sel = i; renderCards(); renderInspector(); }

// ───── 段落設定 ─────
function renderInspector() {
  const box = $('#inspector'), s = P().segments[S.sel];
  if (!s) { box.className = 'muted'; box.textContent = '選一張分鏡卡或時間軸上的段落。'; return; }
  box.className = '';
  const media = (S.state && S.state.media) || [];
  box.innerHTML = `
    <div class="row2"><div class="field"><label>段落編號</label><input id="f_id"></div><div class="field"><label>小標</label><input id="f_title"></div></div>
    <div class="row2">
      <div class="field"><label>開始</label><input id="f_start"></div>
      <div class="field"><label>結束</label><input id="f_end"></div>
    </div>
    <div class="btns"><button id="b_sStart">開始＝播放頭</button><button id="b_sEnd">結束＝播放頭</button><button id="b_go">跳到段首</button></div>
    <div class="field"><label>分鏡說明</label><textarea id="f_shot" rows="5"></textarea></div>
    <div class="field"><label>這一段的歌詞（演唱者從名單選，文字可以直接改）</label>
      <div style="display:flex;gap:4px;margin-bottom:4px"><span class="muted" style="align-self:center;white-space:nowrap">整段設為</span><select id="f_segSinger"></select></div>
      <div class="seglyr" id="f_lyr"></div></div>
    ${s.lyricsCue ? '<div class="field"><label>分鏡的歌詞欄（參考用，可修改）</label><textarea id="f_cue" rows="3"></textarea></div>' : ''}
    <div class="field"><label>素材</label><select id="f_media"><option value="">（無：黑畫面）</option></select></div>
    ${s.media ? '<div class="minfo" id="f_minfo">讀取素材資訊中…</div>' : ''}
    <div class="row2">
      <div class="field"><label>素材入點（秒）</label><input id="f_in" type="number" step="0.001" min="0"></div>
      <div class="field"><label>畫面比例</label><select id="f_fit"><option value="cover">填滿裁切</option><option value="contain">完整加黑邊</option></select></div>
    </div>
    <div class="row2">
      <div class="field"><label>淡入（秒，黑）</label><input id="f_fi" type="number" step="0.05" min="0"></div>
      <div class="field"><label>淡出（秒，黑）</label><input id="f_fo" type="number" step="0.05" min="0"></div>
    </div>
    <div class="field"><label>靜態圖運鏡</label><select id="f_kb"><option value="none">不動</option><option value="in">緩慢推近</option><option value="out">緩慢拉遠</option></select></div>
    <label class="chk" title="上一段最後一幀＝本段第一幀時，略過本段第一幀，避免同一幀出現兩次"><input type="checkbox" id="f_drop"> 略過素材第一幀（接尾幀用）</label>
    <div class="field" style="margin-top:8px"><label>備註</label><textarea id="f_note" rows="2"></textarea></div>
    <div class="btns"><button id="b_last">抽素材最後一幀</button><button id="b_del" style="color:var(--bad)">刪除段落</button></div>
    <div id="f_msg" class="muted"></div>`;
  const sel = $('#f_media');
  for (const m of media) { const o = document.createElement('option'); o.value = m.path; o.textContent = m.path; sel.appendChild(o); }
  if (s.media && !media.some((m) => m.path === s.media)) { const o = document.createElement('option'); o.value = s.media; o.textContent = s.media + '（找不到檔案）'; sel.appendChild(o); }
  const bind = (id, key, conv, val) => {
    const el = $(id); el.value = val !== undefined ? val : (s[key] ?? '');
    el.onchange = () => {
      const v = conv ? conv(el.value) : el.value;
      if (v === null) { el.value = val !== undefined ? val : (s[key] ?? ''); return; }
      s[key] = v; normalize(); S.sel = P().segments.indexOf(s); markDirty(); renderCards(); renderInspector();
    };
  };
  const timeConv = (x) => { const t = parseTime(x); return isFinite(t) ? snapF(Math.max(0, Math.min(dur() || 1e9, t))) : null; };
  bind('#f_id', 'id'); bind('#f_title', 'title');
  bind('#f_start', 'start', (x) => { const t = timeConv(x); return t !== null && t < s.end ? t : null; }, fmtTime(s.start));
  bind('#f_end', 'end', (x) => { const t = timeConv(x); return t !== null && t > s.start ? t : null; }, fmtTime(s.end));
  if (s.lyricsCue) { $('#f_cue').value = s.lyricsCue; $('#f_cue').onchange = (e) => { s.lyricsCue = e.target.value; markDirty(); }; }
  updateRoleList();
  const lyrBox = $('#f_lyr');
  const inSeg = P().lyrics.filter((l) => l.start < s.end && l.end > s.start);
  if (!inSeg.length) lyrBox.innerHTML = '<div class="muted">這一段沒有歌詞。</div>';
  const segSel = $('#f_segSinger');
  segSel.innerHTML = `<option value="__keep">（選一位演唱者…）</option>` + singerOptions(null);
  segSel.disabled = !inSeg.length;
  segSel.onchange = () => pickSinger(segSel, (name) => { inSeg.forEach((l) => { l.singer = name; }); setSinger(inSeg[0] || {}, name); renderLyrics(); renderInspector(); });
  inSeg.forEach((l) => {
    const row = document.createElement('div'); row.className = 'r';
    row.innerHTML = `<select class="sg">${singerOptions(l.singer)}</select><input class="tx"><div class="t"></div>`;
    const sg = row.querySelector('.sg'), tx = row.querySelector('.tx');
    tx.value = l.text || '';
    row.querySelector('.t').textContent = `${fmtTime(l.start, 2)}–${fmtTime(l.end, 2)}`;
    const rc = roleColor(SUB(), l.singer); if (rc) sg.style.borderLeft = `3px solid ${rc}`;
    sg.onchange = () => pickSinger(sg, (name) => { setSinger(l, name); renderLyrics(); renderInspector(); });
    tx.onchange = () => { l.text = tx.value; markDirty(); refreshSubtitle(); renderLyrics(); renderCards(); };
    lyrBox.appendChild(row);
  });
  bind('#f_shot', 'shot'); bind('#f_media', 'media', (x) => x || null, s.media || '');
  bind('#f_in', 'mediaIn', (x) => Math.max(0, +x || 0), s.mediaIn || 0);
  bind('#f_fit', 'fit', null, s.fit || 'cover');
  bind('#f_fi', 'fadeIn', (x) => Math.max(0, +x || 0), s.fadeIn || 0);
  bind('#f_fo', 'fadeOut', (x) => Math.max(0, +x || 0), s.fadeOut || 0);
  bind('#f_kb', 'kenburns', null, s.kenburns || 'none');
  bind('#f_note', 'note');
  $('#f_drop').checked = !!s.dropFirstFrame;
  if (s.media) probeMedia([s.media]).then(() => {
    const el = $('#f_minfo'); if (!el || P().segments[S.sel] !== s) return;
    el.innerHTML = `<div>${mediaInfoLine(S.probe[s.media])}</div>` + issuesHtml(mediaIssues(s));
    renderCards();
  });
  $('#f_drop').onchange = (e) => { s.dropFirstFrame = e.target.checked; markDirty(); };
  const now = () => snapF(S.engine.positionSec());
  $('#b_sStart').onclick = () => { const t = now(); if (t < s.end) { s.start = t; normalize(); S.sel = P().segments.indexOf(s); markDirty(); renderCards(); renderInspector(); } };
  $('#b_sEnd').onclick = () => { const t = now(); if (t > s.start) { s.end = t; markDirty(); renderCards(); renderInspector(); } };
  $('#b_go').onclick = () => S.engine.loaded && S.engine.seekSec(s.start);
  $('#b_del').onclick = () => { if (!confirm(`刪除段落 ${s.id}？（存檔前都還能重新載入舊專案）`)) return; P().segments.splice(S.sel, 1); S.sel = -1; markDirty(); renderAll(); };
  $('#b_last').onclick = async () => {
    if (!s.media || !VIDEO_EXT.test(s.media)) { $('#f_msg').textContent = '這段沒有影片素材'; return; }
    $('#f_msg').textContent = '抽取中…';
    try {
      const r = await api('/api/lastframe', { media: s.media });
      $('#f_msg').innerHTML = `已存成新檔：<br><a target="_blank"></a>`;
      const a = $('#f_msg a'); a.textContent = r.png; a.href = '/media/' + enc(r.png);
    } catch (e) { $('#f_msg').textContent = '失敗：' + e.message; }
  };
}

// ───── 歌詞 ─────
function setSinger(l, name) {
  l.singer = (name || '').trim(); ensureRoles(); markDirty(); refreshSubtitle(); renderCards();
}
// 演唱者下拉選單：名單 + 未標記 + 新增
function singerOptions(cur) {
  const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const roles = SUB().roles;
  let h = `<option value="">（未標記）</option>` + roles.map((r, i) => `<option value="${esc(r.name)}"${r.name === cur ? ' selected' : ''}>${i < 9 ? (i + 1) + '．' : ''}${esc(r.name)}</option>`).join('');
  if (cur && !roles.some((r) => r.name === cur)) h += `<option value="${esc(cur)}" selected>${esc(cur)}</option>`;
  return h + `<option value="__new">＋ 新增演唱者…</option>`;
}
function pickSinger(sel, done) {
  let v = sel.value;
  if (v === '__keep') return;
  if (v === '__new') {
    const name = (prompt('新演唱者的名字') || '').trim();
    if (!name) { sel.value = ''; return; }
    const st = SUB();
    if (!st.roles.some((r) => r.name === name)) {
      const used = new Set(st.roles.map((r) => r.color));
      st.roles.push({ name, color: KNOWN_ROLE_COLORS[name] || ROLE_PALETTE.find((c) => !used.has(c)) || ROLE_PALETTE[st.roles.length % ROLE_PALETTE.length] });
      P().subtitle = st; markDirty();
    }
    v = name;
    refreshSingerSelects();
  }
  done(v);
}
function refreshSingerSelects() {
  const b = $('#batchSinger'); if (b) b.innerHTML = `<option value="__keep">（選一位演唱者…）</option>` + singerOptions(null);
}
// 數字鍵：把「目前播到的那一句」（沒有就用選取的那一句）指定給名單第 n 位；0 = 未標記
function hotkeySinger(n) {
  const roles = SUB().roles;
  if (n > roles.length) { setStatusTemp(`名單上沒有第 ${n} 位`); return; }
  const t = S.engine.positionSec();
  let i = lyricAt(t);
  if (i < 0) i = S.selLyric;
  const l = P().lyrics[i];
  if (!l) { setStatusTemp('現在沒有正在唱的歌詞'); return; }
  const name = n === 0 ? '' : roles[n - 1].name;
  l.singer = name; markDirty(); refreshSubtitle(); renderLyrics(); renderCards();
  if (S.sel >= 0) renderInspector();
  setStatusTemp(`「${(l.text || '').slice(0, 24)}」→ ${name || '未標記'}`);
}
function updateRoleList() {
  let dl = document.getElementById('roleList');
  if (!dl) { dl = document.createElement('datalist'); dl.id = 'roleList'; document.body.appendChild(dl); }
  dl.innerHTML = SUB().roles.map((r) => `<option value="${r.name.replace(/"/g, '&quot;')}"></option>`).join('');
}
function renderLyrics() {
  updateRoleList(); refreshSingerSelects();
  const box = $('#lyricList'), pr = P();
  box.innerHTML = '';
  if (!pr.lyrics.length) box.innerHTML = '<div class="muted" style="padding:8px">還沒有歌詞。可從「匯入分鏡／歌詞」讀檔，或貼上純文字後用打點模式按 T 逐行打點。</div>';
  pr.lyrics.forEach((l, i) => {
    const r = document.createElement('div');
    r.className = 'lrow' + (i === S.nowLyric ? ' now' : ''); r.dataset.i = i;
    const roles = SUB().roles, esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    const rc = roleColor(SUB(), l.singer);
    r.innerHTML = `<input class="ls"><input class="le"><select class="sg" title="演唱者（名單在「演唱者名單」管理）">${singerOptions(l.singer)}</select>
      <div class="lt"><input type="checkbox" class="pick" title="勾選後可以一次設定演唱者"${S.picked.has(l) ? ' checked' : ''}><input class="tx"${rc ? ` style="border-left:3px solid ${rc}"` : ''}><button class="st" title="這一句的樣式"${l.style ? ' style="border-color:var(--accent)"' : ''}>🎨</button><button class="go" title="跳到這一行">▶</button><button class="rm" title="刪除">×</button></div>`;
    const ls = r.querySelector('.ls'), le = r.querySelector('.le'), tx = r.querySelector('.tx'), sg = r.querySelector('.sg');
    ls.value = fmtTime(l.start); le.value = fmtTime(l.end); tx.value = l.text;
    ls.onchange = () => { const t = parseTime(ls.value); if (isFinite(t) && t < l.end) { l.start = t; normalize(); markDirty(); } renderLyrics(); };
    le.onchange = () => { const t = parseTime(le.value); if (isFinite(t) && t > l.start) { l.end = t; markDirty(); } renderLyrics(); };
    tx.onchange = () => { l.text = tx.value; markDirty(); };
    sg.onchange = () => { pickSinger(sg, (name) => { setSinger(l, name); renderLyrics(); }); };
    r.querySelector('.pick').onchange = (e) => { if (e.target.checked) S.picked.add(l); else S.picked.delete(l); r.classList.toggle('picked', e.target.checked); };
    if (S.picked.has(l)) r.classList.add('picked');
    r.querySelector('.st').onclick = () => openLineStyle(i);
    r.querySelector('.go').onclick = () => S.engine.loaded && S.engine.seekSec(l.start);
    r.querySelector('.rm').onclick = () => { pr.lyrics.splice(i, 1); markDirty(); renderLyrics(); };
    box.appendChild(r);
  });
}
// 打點：T 把「下一個還沒打點的行」設成現在開始，上一行在此結束
function tapLyric() {
  const pr = P(), t = S.engine.positionSec();
  let i = pr.lyrics.findIndex((l) => l._untimed);
  if (i < 0) i = pr.lyrics.findIndex((l) => l.start > t);
  if (i < 0) return;
  const l = pr.lyrics[i];
  if (i > 0 && pr.lyrics[i - 1].end > t) pr.lyrics[i - 1].end = t;
  const len = Math.max(0.5, l.end - l.start);
  l.start = t; l.end = Math.min(dur(), t + (l._untimed ? 4 : len));
  delete l._untimed; markDirty(); renderLyrics();
}

// ───── 時間軸 ─────
const TL = { ruler: [0, 18], wave: [20, 86], seg: [90, 128], lyric: [132, 160] };
function tx2t(x, w) { return S.view.start + (x / w) * (S.view.end - S.view.start); }
function t2x(t, w) { return ((t - S.view.start) / (S.view.end - S.view.start)) * w; }

function drawTimeline(t) {
  const cv = $('#timeline'), dpr = devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  if (cv.width !== W * dpr || cv.height !== H * dpr) { cv.width = W * dpr; cv.height = H * dpr; }
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = '#1d1a17'; g.fillRect(0, 0, W, H);
  const pr = P(), v0 = S.view.start, v1 = S.view.end, span = v1 - v0;
  // 尺規
  const step = [0.1, 0.5, 1, 2, 5, 10, 15, 30, 60].find((s) => (s / span) * W > 70) || 60;
  g.fillStyle = '#9a8f80'; g.font = '10px ui-monospace,Consolas,monospace';
  for (let s = Math.ceil(v0 / step) * step; s <= v1; s += step) {
    const x = t2x(s, W); g.fillRect(x, 12, 1, 6); g.fillText(fmtTime(s, step < 1 ? 1 : 0), x + 2, 10);
  }
  // 波形
  const [wy0, wy1] = TL.wave, mid = (wy0 + wy1) / 2, amp = (wy1 - wy0) / 2;
  g.fillStyle = '#2a251f'; g.fillRect(0, wy0, W, wy1 - wy0);
  if (S.peaks && S.engine.loaded) {
    const { B, mn, mx } = S.peaks, sr = S.engine.sr;
    g.fillStyle = '#c98a4e';
    for (let x = 0; x < W; x++) {
      const b0 = Math.floor((tx2t(x, W) * sr) / B), b1 = Math.max(b0 + 1, Math.floor((tx2t(x + 1, W) * sr) / B));
      let lo = 0, hi = 0;
      for (let b = Math.max(0, b0); b < Math.min(mn.length, b1); b++) { if (mn[b] < lo) lo = mn[b]; if (mx[b] > hi) hi = mx[b]; }
      g.fillRect(x, mid - hi * amp, 1, Math.max(1, (hi - lo) * amp));
    }
  }
  // 母帶接點（1.mp3 → 2.mp3）
  for (const j of (pr.audio && pr.audio.junctions) || []) {
    const x = t2x(j.seconds, W); g.strokeStyle = '#7fb6e0'; g.setLineDash([3, 3]);
    g.beginPath(); g.moveTo(x + 0.5, wy0); g.lineTo(x + 0.5, wy1); g.stroke(); g.setLineDash([]);
    g.fillStyle = '#7fb6e0'; g.fillText('接點 ' + j.after, x + 3, wy0 + 10);
  }
  // 段落
  const [sy0, sy1] = TL.seg;
  g.fillStyle = '#151311'; g.fillRect(0, sy0, W, sy1 - sy0);
  pr.segments.forEach((s, i) => {
    if (s.end < v0 || s.start > v1) return;
    const x0 = t2x(s.start, W), x1 = t2x(s.end, W);
    g.fillStyle = i === S.sel ? '#7a4a22' : s.media ? '#33502f' : '#4d4128';
    g.fillRect(x0, sy0, Math.max(1, x1 - x0 - 1), sy1 - sy0);
    g.fillStyle = '#ece4d8'; g.save(); g.beginPath(); g.rect(x0, sy0, x1 - x0 - 2, sy1 - sy0); g.clip();
    g.font = '11px "Microsoft JhengHei",sans-serif';
    g.fillText(s.id + (s.media ? '' : ' ·待填'), x0 + 4, sy0 + 14);
    g.fillStyle = '#b9ae9e'; g.fillText((s.shot || '').replace(/\n/g, ' ').slice(0, 60), x0 + 4, sy0 + 30); g.restore();
  });
  // 歌詞
  const [ly0, ly1] = TL.lyric, stl = SUB();
  pr.lyrics.forEach((l, i) => {
    if (l.end < v0 || l.start > v1) return;
    const x0 = t2x(l.start, W), x1 = t2x(l.end, W);
    const rcol = roleColor(stl, l.singer) || stl.defaultColor;
    g.fillStyle = i === S.selLyric ? '#7a4a22' : '#24201c';
    g.fillRect(x0, ly0, Math.max(1, x1 - x0 - 1), ly1 - ly0);
    g.globalAlpha = 0.35; g.fillStyle = rcol;
    g.fillRect(x0, ly0, Math.max(1, x1 - x0 - 1), ly1 - ly0); g.globalAlpha = 1;
    g.save(); g.beginPath(); g.rect(x0, ly0, x1 - x0 - 2, ly1 - ly0); g.clip();
    g.fillStyle = '#ece4d8'; g.font = '11px "Microsoft JhengHei",sans-serif'; g.fillText(l.text, x0 + 3, ly0 + 17); g.restore();
  });
  // 播放頭
  const px = t2x(t, W);
  g.fillStyle = '#f2b36d'; g.fillRect(px, 0, 1.5, H);
}

let tlDrag = null;
function edgeHit(x, W, y) {
  const near = (tt) => Math.abs(t2x(tt, W) - x) < 6;
  const pr = P();
  if (y >= TL.seg[0] && y <= TL.seg[1]) {
    for (let i = 0; i < pr.segments.length; i++) {
      const s = pr.segments[i];
      if (near(s.end)) return { kind: 'seg', i, edge: 'end' };
      if (near(s.start)) return { kind: 'seg', i, edge: 'start' };
    }
  }
  if (y >= TL.lyric[0] && y <= TL.lyric[1]) {
    for (let i = 0; i < pr.lyrics.length; i++) {
      const l = pr.lyrics[i];
      if (near(l.end)) return { kind: 'lyric', i, edge: 'end' };
      if (near(l.start)) return { kind: 'lyric', i, edge: 'start' };
    }
  }
  return null;
}
function setupTimeline() {
  const cv = $('#timeline');
  cv.addEventListener('mousedown', (e) => {
    const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top, W = r.width;
    const t = tx2t(x, W), pr = P();
    const hit = edgeHit(x, W, y);
    if (hit) {
      const arr = hit.kind === 'seg' ? pr.segments : pr.lyrics, it = arr[hit.i];
      const t0 = it[hit.edge];
      const partner = arr.find((o) => o !== it && Math.abs(o[hit.edge === 'end' ? 'start' : 'end'] - t0) < 1e-3);
      tlDrag = { ...hit, it, partner };
      return;
    }
    if (y >= TL.seg[0] && y <= TL.seg[1]) { const i = segAt(t); if (i >= 0) select(i); return; }
    if (y >= TL.lyric[0] && y <= TL.lyric[1]) {
      const i = pr.lyrics.findIndex((l) => l.start <= t && t < l.end);
      S.selLyric = i; if (i >= 0 && S.engine.loaded) S.engine.seekSec(pr.lyrics[i].start); return;
    }
    if (S.engine.loaded) { S.engine.seekSec(t); tlDrag = { kind: 'scrub' }; }
  });
  window.addEventListener('mousemove', (e) => {
    const r = cv.getBoundingClientRect(), x = e.clientX - r.left, W = r.width;
    if (!tlDrag) {
      const h = (e.target === cv) && edgeHit(x, W, e.clientY - r.top);
      cv.style.cursor = h ? 'ew-resize' : 'crosshair'; return;
    }
    let t = Math.max(0, Math.min(dur(), tx2t(x, W)));
    if (tlDrag.kind === 'scrub') { S.engine.seekSec(t); return; }
    t = snapF(t);
    const { it, edge, partner } = tlDrag, minL = 1 / fps();
    if (edge === 'end') { if (t - it.start < minL) return; if (partner && partner.end - t < minL) return; it.end = t; if (partner) partner.start = t; }
    else { if (it.end - t < minL) return; if (partner && t - partner.start < minL) return; it.start = t; if (partner) partner.end = t; }
    markDirty();
  });
  window.addEventListener('mouseup', () => {
    if (tlDrag && tlDrag.kind !== 'scrub') { normalize(); renderCards(); renderInspector(); renderLyrics(); }
    tlDrag = null;
  });
  cv.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = cv.getBoundingClientRect(), W = r.width, t = tx2t(e.clientX - r.left, W);
    let { start, end } = S.view, span = end - start;
    if (e.ctrlKey || e.metaKey) {
      const k = e.deltaY > 0 ? 1.25 : 0.8, ns = Math.max(0.5, Math.min(Math.max(dur(), 1), span * k));
      start = t - ((t - start) / span) * ns; span = ns;
    } else start += ((e.deltaX || e.deltaY) / W) * span;
    start = Math.max(0, Math.min(Math.max(0, dur() - span), start));
    S.view = { start, end: start + span };
  }, { passive: false });
}

// ───── 對話框 ─────
function modal(html) { $('#modalBody').innerHTML = html; $('#modal').classList.remove('hidden'); return $('#modalBody'); }
function closeModal() { $('#modal').classList.add('hidden'); }

async function refreshState() { S.state = await api('/api/state'); showRoot(); }
function showRoot() {
  const b = $('#btnRoot'); if (!b || !S.state || !S.state.root) return;
  b.textContent = '專案資料夾：' + (S.state.root.split(/[\\/]/).filter(Boolean).pop() || S.state.root);
  b.title = S.state.root + '\n（按一下切換）';
}

async function openAudioPrep() {
  await refreshState();
  const files = S.state.audio;
  const body = modal(`<h2>準備音訊：解碼、去編碼空白、接成一條母帶</h2>
    <p class="muted">依序勾選要接合的檔案（預設 1.mp3 → 2.mp3）。輸出 32-bit float WAV，取樣率一致時不重新取樣、不正規化。每次都存成新檔。</p>
    <div class="filelist" id="afiles"></div>
    <div class="field" style="max-width:340px"><label>片頭前導（秒，母帶最前面補數位靜音；成片時間碼＝歌曲時間碼＋前導）</label>
      <input id="aPre" type="number" step="0.001" min="0" value="${P().preroll ?? 0}"></div>
    <div class="btns"><button id="aRun" class="primary">執行</button></div><div id="aOut"></div>`);
  const order = [];
  const want = (P().sources && P().sources.audio) ? [].concat(P().sources.audio) : null;
  const def = want ? want.filter((f) => files.includes(f))
    : ['1.mp3', '2.mp3'].map((n) => files.find((f) => f.split('/').pop().toLowerCase() === n)).filter(Boolean);
  order.push(...def);
  const draw = () => {
    body.querySelector('#afiles').innerHTML = files.map((f) => {
      const k = order.indexOf(f);
      return `<label><input type="checkbox" data-f="${encodeURIComponent(f)}" ${k >= 0 ? 'checked' : ''}> ${k >= 0 ? `<b>#${k + 1}</b> ` : ''}${f.replace(/</g, '&lt;')}</label>`;
    }).join('') || '<span class="muted">資料夾裡找不到音訊檔</span>';
    body.querySelectorAll('#afiles input').forEach((cb) => cb.onchange = () => {
      const f = decodeURIComponent(cb.dataset.f), k = order.indexOf(f);
      if (cb.checked && k < 0) order.push(f); if (!cb.checked && k >= 0) order.splice(k, 1); draw();
    });
  };
  draw();
  body.querySelector('#aRun').onclick = async () => {
    if (!order.length) return;
    const out = body.querySelector('#aOut'); out.innerHTML = '<p>處理中…</p>';
    try {
      const preroll = Math.max(0, +body.querySelector('#aPre').value || 0);
      const { report } = await api('/api/prepare-audio', { sources: order, preroll });
      P().preroll = preroll; P().sources.audio = order.slice(); markDirty();
      out.innerHTML = audioReportHtml(report);
      await refreshState();
      await loadMaster(report);
    } catch (e) { out.innerHTML = `<p class="bad">失敗：${e.message}</p>`; }
  };
}
function audioReportHtml(r) {
  const rows = r.sources.map((s) => `<tr><td>${s.file}</td><td>${s.sr} Hz / ${s.channels}ch</td><td>${s.delay ?? '—'}</td><td>${s.padding ?? '—'}</td>
    <td>${s.trim_start ?? 0} / ${s.trim_end ?? 0}</td><td>${s.master_samples}（${(s.master_samples / r.sampleRate).toFixed(3)}s）</td>
    <td>${s.has_gapless ? (s.matches_ffmpeg_auto ? '<span class="ok">✓ 與 ffmpeg 一致</span>' : '<span class="warn">與 ffmpeg 不同</span>') : '<span class="warn">無標頭</span>'}</td></tr>`).join('');
  return `<table class="t"><tr><th>檔案</th><th>格式</th><th>encoder delay</th><th>padding</th><th>去頭 / 去尾（樣本）</th><th>接入長度</th><th>核對</th></tr>${rows}</table>
    <p>母帶：<b>${r.master}</b>，${r.samples} 樣本（${fmtTime(r.seconds)}），峰值 ${r.peak_dbfs != null ? r.peak_dbfs.toFixed(2) + ' dBFS' : '—'}，
    接點：${r.junctions.map((j) => `${j.after} 之後 @ ${fmtTime(j.seconds)}（sample ${j.sample}）`).join('、') || '—'}${r.preroll_samples ? `，片頭前導 ${r.preroll_seconds.toFixed(3)} 秒` : ''}</p>
    <p class="muted">SHA-256 ${r.sha256}</p>${r.notes.length ? '<ul>' + r.notes.map((n) => `<li class="warn">${n}</li>`).join('') + '</ul>' : ''}`;
}

async function openImport() {
  await refreshState();
  const tf = S.state.text;
  const opts = '<option value="">（不匯入）</option>' + tf.map((f) => `<option value="${encodeURIComponent(f)}">${f.replace(/</g, '&lt;')}</option>`).join('');
  const body = modal(`<h2>匯入分鏡、時間軸、歌詞</h2>
    <p class="muted">分鏡：任何含時間範圍（如 0:12.5–0:24）的行會開一個段落，後面的行併入該段說明。歌詞：支援 LRC、SRT、或「時間＋文字」，行首寫「名字：」會當成演唱者。</p>
    <div class="row2"><div class="field"><label>分鏡稿／時間軸</label><select id="iSb">${opts}</select></div>
    <div class="field"><label>歌詞</label><select id="iLy">${opts}</select></div></div>
    <div class="row2"><div class="field"><label>或貼上分鏡文字</label><textarea id="iSbT" rows="5"></textarea></div>
    <div class="field"><label>或貼上歌詞文字（沒有時間也行，之後用打點）</label><textarea id="iLyT" rows="5"></textarea></div></div>
    <div class="field" style="max-width:340px"><label>分鏡表有兩種時間碼時用哪一欄</label>
      <select id="iBase"><option value="film">成片時間碼（含片頭前導）</option><option value="song">歌曲時間碼</option></select></div>
    <div class="btns"><button id="iPrev">解析預覽</button><button id="iApplySb" class="primary">套用分鏡骨架（取代段落）</button><button id="iApplyLy" class="primary">套用歌詞（取代歌詞）</button><button id="iApplySbLy">套用分鏡內的歌詞</button><button id="iAuto">依檔名自動配素材</button><button id="iAutoOld" class="hidden"></button></div>
    <div id="iOut"></div>`);
  const getText = async (selId, taId) => {
    const ta = body.querySelector(taId).value.trim(); if (ta) return ta;
    const f = decodeURIComponent(body.querySelector(selId).value); if (!f) return '';
    return (await api('/api/file?path=' + encodeURIComponent(f))).text;
  };
  let sb = null, ly = null;
  const preview = async () => {
    const out = body.querySelector('#iOut');
    try {
      const st = await getText('#iSb', '#iSbT'), lt = await getText('#iLy', '#iLyT');
      sb = st ? parseStoryboard(st, body.querySelector('#iBase').value) : null;
      if (sb && sb.lyrics && sb.lyrics.length && !lt) ly = null;
      if (lt) {
        ly = parseLyrics(lt, dur());
        if (!ly.length) ly = lt.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).map((x, i) => ({ start: i * 0.01, end: i * 0.01 + 0.01, ...Importers.splitSinger(x), _untimed: true }));
      } else ly = null;
      const pre = P().preroll || 0, sbOff = sb && sb.length ? sb[0].start : 0;
      const warnPre = sb && body.querySelector('#iBase').value === 'film' && sb.some((x) => x.id.startsWith('P')) && Math.abs(sbOff) < 1e-6 && pre === 0
        ? '<p class="warn">分鏡用的是成片時間碼（含片頭），但母帶還沒有片頭前導：請在「準備音訊」把片頭前導設成分鏡寫的秒數，或改用歌曲時間碼。</p>' : '';
      out.innerHTML = warnPre + `${sb && sb.lyrics && sb.lyrics.length ? `<p>分鏡表裡附有 <b>${sb.lyrics.length}</b> 句歌詞時間（可按「套用分鏡內的歌詞」）。</p>` : ''}${sb ? `<p>分鏡：解析到 <b>${sb.length}</b> 段${sb.length ? `，${fmtTime(sb[0].start)} 起到 ${fmtTime(sb[sb.length - 1].end)}` : ''}${dur() && sb.length && sb[sb.length - 1].end > dur() + 0.01 ? `<span class="warn">（超過母帶長度 ${fmtTime(dur())}）</span>` : ''}</p>
        <table class="t">${sb.slice(0, 60).map((s) => `<tr><td>${s.id}</td><td>${fmtTime(s.start, 2)}–${fmtTime(s.end, 2)}</td><td>${(s.shot || '').slice(0, 80).replace(/</g, '&lt;')}</td></tr>`).join('')}</table>` : ''}
        ${ly ? `<p>歌詞：<b>${ly.length}</b> 行${ly.some((l) => l._untimed) ? '（沒有時間，套用後請用打點模式）' : ''}</p>
        <table class="t">${ly.slice(0, 40).map((l) => `<tr><td>${l._untimed ? '—' : fmtTime(l.start, 2) + '–' + fmtTime(l.end, 2)}</td><td>${l.singer || ''}</td><td>${l.text.replace(/</g, '&lt;')}</td></tr>`).join('')}</table>` : ''}`;
    } catch (e) { out.innerHTML = `<p class="bad">解析失敗：${e.message}</p>`; }
  };
  body.querySelector('#iPrev').onclick = preview;
  body.querySelector('#iApplySb').onclick = async () => {
    if (!sb) await preview(); if (!sb || !sb.length) return;
    const old = new Map(P().segments.map((s) => [s.id, s]));
    P().segments = sb.map((s) => {
      const o = old.get(s.id) || {};
      return { fit: 'cover', kenburns: 'none', fadeIn: 0, fadeOut: 0, mediaIn: 0, dropFirstFrame: false, note: '',
        ...o, id: s.id, title: s.title || o.title || '', start: snapF(s.start), end: snapF(Math.min(s.end, dur() || s.end)), shot: s.shot, lyricsCue: s.lyricsCue || '', media: o.media || s.media || null };
    }).filter((s) => s.end > s.start);
    P().sources.storyboard = decodeURIComponent(body.querySelector('#iSb').value) || '（貼上）';
    normalize(); markDirty(); renderAll();
    body.querySelector('#iOut').insertAdjacentHTML('afterbegin', `<p class="ok">已排出 ${P().segments.length} 段骨架（原本已填的素材依段落編號保留）。</p>`);
  };
  body.querySelector('#iApplyLy').onclick = async () => {
    if (!ly) await preview(); if (!ly || !ly.length) return;
    P().lyrics = ly.map((l) => ({ ...l }));
    P().sources.lyrics = decodeURIComponent(body.querySelector('#iLy').value) || '（貼上）';
    normalize(); ensureRoles(); markDirty(); renderAll();
    body.querySelector('#iOut').insertAdjacentHTML('afterbegin', `<p class="ok">已套用 ${P().lyrics.length} 行歌詞。</p>`);
  };
  body.querySelector('#iApplySbLy').onclick = async () => {
    if (!sb) await preview(); if (!sb || !sb.lyrics || !sb.lyrics.length) return;
    P().lyrics = sb.lyrics.map((l) => ({ ...l }));
    P().sources.lyrics = '（分鏡表內的歌詞欄）';
    normalize(); ensureRoles(); markDirty(); renderAll();
    body.querySelector('#iOut').insertAdjacentHTML('afterbegin', `<p class="ok">已套用分鏡表內的 ${P().lyrics.length} 句歌詞。有些句子在分鏡裡是用「...」縮寫的，請到歌詞分頁補完整。</p>`);
  };
  body.querySelector('#iAuto').onclick = () => {
    const n = autoFillMedia(); if (n) renderAll();
    body.querySelector('#iOut').insertAdjacentHTML('afterbegin', `<p>${n ? `<span class="ok">依檔名配上 ${n} 段素材。</span>` : '沒有找到檔名含段落編號的素材。'}</p>`);
  };
  body.querySelector('#iAutoOld').onclick = () => {
    let n = 0;
    for (const s of P().segments) {
      if (s.media) continue;
      const key = s.id.toLowerCase();
      const hit = S.state.media.filter((m) => VIDEO_EXT.test(m.path) || IMAGE_EXT.test(m.path))
        .find((m) => { const b = m.path.split('/').pop().toLowerCase(); return new RegExp('(^|[^a-z0-9])' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^0-9]|$)').test(b); });
      if (hit) { s.media = hit.path; n++; }
    }
    if (n) { markDirty(); renderAll(); }
    body.querySelector('#iOut').insertAdjacentHTML('afterbegin', `<p>${n ? `<span class="ok">依檔名配上 ${n} 段素材。</span>` : '沒有找到檔名含段落編號的素材。'}</p>`);
  };
}

async function save() {
  const { name } = await api('/api/save', { project: P() });
  S.dirty = false; document.title = '小克版 MV 編輯器';
  setStatusTemp(`已存成新檔 ${name}`);
  return name;
}
let tmpT = 0;
function setStatusTemp(msg) {
  const el = $('#audioStatus'), old = el.textContent, cls = el.className;
  el.textContent = msg; clearTimeout(tmpT); tmpT = setTimeout(() => { el.textContent = old; el.className = cls; }, 3500);
}

async function openSeams() {
  const body = modal('<h2>接縫審計</h2><p>比對每個接縫「上一段最後一幀」和「下一段第一幀」……</p>');
  try {
    const { results } = await api('/api/seams', { project: P() });
    S.seams = {};
    const rows = results.map((r) => {
      let cls = 'muted', verdict = r.note || '';
      if (r.ssim != null) {
        cls = r.ssim >= 0.97 ? 'ok' : r.ssim >= 0.85 ? 'warn' : 'bad';
        verdict = r.ssim >= 0.97 ? '接得上' : r.ssim >= 0.85 ? '輕微跳動' : '跳接';
        if (r.identical) verdict += '（同一幀出現兩次，可勾「略過素材第一幀」）';
      }
      S.seams[r.to] = { cls, text: r.ssim != null ? `SSIM ${r.ssim.toFixed(4)}・${verdict}` : verdict };
      return `<tr><td>${r.from} → ${r.to}</td><td>${fmtTime(r.at, 3)}</td><td class="${cls}">${r.ssim != null ? r.ssim.toFixed(4) : '—'}</td><td class="${cls}">${verdict}</td>
        <td>${r.a && r.b ? `<div class="seamimgs"><img src="/media/${enc(r.a)}"><img src="/media/${enc(r.b)}"></div>` : ''}</td></tr>`;
    }).join('');
    body.innerHTML = `<h2>接縫審計</h2><p class="muted">SSIM ≥ 0.97 視為接得上；圖片左＝上一段實際用到的最後一幀，右＝下一段第一幀（已扣掉入點與略過設定）。</p>
      <table class="t"><tr><th>接縫</th><th>時間</th><th>SSIM</th><th>判讀</th><th>畫面</th></tr>${rows || '<tr><td colspan=5>沒有相鄰的兩段影片</td></tr>'}</table>`;
    renderCards();
  } catch (e) { body.innerHTML += `<p class="bad">失敗：${e.message}</p>`; }
}

async function openTest() {
  if (!S.engine.loaded) { modal('<h2>跳轉測試</h2><p class="bad">先準備並載入母帶。</p>'); return; }
  const t = S.engine.positionSec();
  const j = ((P().audio && P().audio.junctions) || [])[0];
  const body = modal(`<h2>跳轉測試：同一個時間點來回跳</h2>
    <p class="muted">每一輪先跳去別處播一下，再跳回測試點，擷取「實際送往喇叭的樣本」和母帶逐樣本比對，同時記錄跳轉當下滑塊讀到的時鐘、字幕和段落。</p>
    <div class="row2"><div class="field"><label>測試點（可填多個，用逗號分開）</label><input id="tPts" value="${fmtTime(t)}${j ? ', ' + fmtTime(Math.max(0, j.seconds - 0.25)) : ''}"></div>
    <div class="field"><label>每點輪數／每次擷取秒數</label><div style="display:flex;gap:6px"><input id="tRounds" type="number" value="20" min="1" style="width:70px"><input id="tCap" type="number" value="0.5" step="0.1" min="0.05" style="width:70px"></div></div></div>
    <div class="btns"><button id="tRun" class="primary">開始</button></div><div id="tOut"></div>`);
  body.querySelector('#tRun').onclick = async () => {
    const pts = body.querySelector('#tPts').value.split(/[,，]/).map(parseTime).filter(isFinite);
    const rounds = +body.querySelector('#tRounds').value || 20, cap = +body.querySelector('#tCap').value || 0.5;
    const r = await runJumpTest(pts, rounds, cap, (html) => body.querySelector('#tOut').innerHTML = html);
    body.querySelector('#tOut').innerHTML = jumpReportHtml(r);
  };
}
function probeView(tt) {
  const si = segAt(tt), li = lyricAt(tt);
  return { seg: si >= 0 ? P().segments[si].id : null, lyric: li >= 0 ? P().lyrics[li].text : null, frame: Math.floor(tt * fps()) };
}
async function runJumpTest(points, rounds, cap, onHtml) {
  const e = S.engine, back = e.positionSamples(), wasPlaying = e.playing;
  const out = { when: new Date().toISOString(), master: P().audio && P().audio.master, sha256: e.sha256, sampleRate: e.sr,
    channels: e.channels, samples: e.length, crossOriginIsolated: self.crossOriginIsolated, userAgent: navigator.userAgent,
    baseLatency: e.ctx.baseLatency, outputLatency: e.ctx.outputLatency, tests: [] };
  for (const p of points) {
    const res = await e.jumpTest(p, rounds, cap, (row) => onHtml && onHtml(`<p>測試點 ${fmtTime(p)}：第 ${row.round}/${rounds} 輪 ${row.equal ? '✓' : '✗'}</p>`), probeView);
    out.tests.push(res);
  }
  await e.seek(back, wasPlaying);
  out.pass = out.tests.every((x) => x.allEqual && x.clockConsistent && x.viewConsistent);
  try { const { name } = await api('/api/report', { kind: 'jumptest', data: out }); out.savedAs = name; } catch (err) { out.saveError = err.message; }
  window.lastJumpTest = out;
  return out;
}
function jumpReportHtml(r) {
  return `<p class="${r.pass ? 'ok' : 'bad'}"><b>${r.pass ? '全部通過' : '有不一致'}</b>：${r.tests.map((x) => `${fmtTime(x.pointSec)} ${x.results.filter((y) => y.equal).length}/${x.rounds} 次逐樣本相同`).join('；')}</p>
    ${r.tests.map((x) => `<h3 style="font-size:13px;margin:10px 0 4px">測試點 ${fmtTime(x.pointSec)}（sample ${x.startSample}，擷取 ${x.captureSamples} 樣本，母帶指紋 ${x.refHash}）</h3>
    <table class="t"><tr><th>輪</th><th>先跳到</th><th>播出指紋</th><th>逐樣本</th><th>跳轉時時鐘</th><th>字幕／段落</th></tr>
    ${x.results.map((y) => `<tr><td>${y.round}</td><td>${fmtTime(y.from)}</td><td>${y.hash || y.error}</td><td class="${y.equal ? 'ok' : 'bad'}">${y.equal ? '相同' : '最大差 ' + y.maxDiff}</td>
      <td>${y.clockAtJump - x.startSample === 0 ? 'sample ' + y.clockAtJump : '+' + Math.round(y.clockAtJump - x.startSample) + ' 樣本'}</td><td>${(y.view && (y.view.lyric || '—')) + '／' + (y.view && (y.view.seg || '—'))}</td></tr>`).join('')}</table>`).join('')}
    <p class="muted">${r.savedAs ? '報告已存成 ' + r.savedAs : ''}${r.saveError ? '報告存檔失敗：' + r.saveError : ''}</p>`;
}

async function openExport() {
  const body = modal(`<h2>匯出</h2>
    <p class="muted">畫面逐段渲染，音訊只用專案記錄的那一份母帶（匯出前核對 SHA-256）。每次輸出都是新檔名。</p>
    <div class="row2">
      <div class="field"><label>輸出</label><select id="xOut"><option value="both">交付 mp4（AAC 320k）＋ 母帶 mkv（音訊 float32 逐位元＝母帶）</option><option value="mp4">只要交付 mp4</option><option value="mkv">只要母帶 mkv</option></select></div>
      <div class="field"><label>畫質</label><select id="xQ"><option value="standard">標準（veryfast・CRF 16，較快）</option><option value="best">最佳（slow・CRF 14，慢 2–3 倍）</option></select></div>
    </div>
    <div class="field"><label>輸出資料夾（空白＝專案資料夾裡的 _小克編輯器\exports；可以貼完整路徑，或用相對於專案資料夾的路徑）</label>
      <div style="display:flex;gap:6px"><input id="xDir" style="flex:1" placeholder="_小克編輯器\exports"><button id="xPick">選擇資料夾…</button><button id="xDef" title="回到預設位置">預設</button></div></div>
    <label class="chk"><input type="checkbox" id="xSub" ${SUB().burn !== false ? 'checked' : ''}> 燒入字幕</label>
    <label class="chk"><input type="checkbox" id="xSide" ${SUB().sidecar ? 'checked' : ''}> 另存字幕檔（.srt／.ass）</label>
    <div class="btns"><button id="xRun" class="primary">存檔並開始匯出</button></div><div id="xOut2"></div><pre class="log" id="xLog"></pre>`);
  const dirEl = body.querySelector('#xDir');
  dirEl.value = P().exportDir || '';
  body.querySelector('#xPick').onclick = async () => {
    try { const r = await api('/api/pick-folder', { initial: dirEl.value }); if (r.path) dirEl.value = r.path; }
    catch (e) { body.querySelector('#xOut2').innerHTML = `<p class="warn">${e.message}</p>`; }
  };
  body.querySelector('#xDef').onclick = () => { dirEl.value = ''; };
  body.querySelector('#xRun').onclick = async () => {
    P().subtitle = Object.assign(SUB(), { burn: body.querySelector('#xSub').checked, sidecar: body.querySelector('#xSide').checked });
    P().exportDir = dirEl.value.trim();
    const name = await save();
    let job;
    try { ({ job } = await api('/api/export', { projectName: name, outputs: body.querySelector('#xOut').value, quality: body.querySelector('#xQ').value, outDir: P().exportDir })); }
    catch (e) { body.querySelector('#xOut2').innerHTML = `<p class="bad">${e.message}</p>`; return; }
    const poll = async () => {
      const st = await api('/api/job?id=' + job);
      body.querySelector('#xLog').textContent = st.log.slice(-60).join('\n');
      body.querySelector('#xOut2').innerHTML = `<p>${st.status === 'done' ? '<span class="ok">完成</span>' : st.status === 'error' ? '<span class="bad">失敗</span>' : '進行中'}・${st.progress || ''}</p>` +
        (st.outputs || []).map((o) => `<p>📦 ${o.replace(/</g, '&lt;')}</p>`).join('') +
        (st.status === 'done' ? `<div class="btns"><button id="xOpen">開啟輸出資料夾</button></div>` : '');
      const ob = body.querySelector('#xOpen');
      if (ob) ob.onclick = () => api('/api/open-folder', { path: P().exportDir || '' }).catch((e) => alert(e.message));
      if (st.status === 'running') setTimeout(poll, 1000);
    };
    poll();
  };
}

// ───── 鍵盤、按鈕 ─────
function setup() {
  $('#btnPlay').onclick = () => S.engine.loaded && S.engine.toggle();
  const sl = $('#slider');
  sl.addEventListener('pointerdown', () => { S.sliderDrag = true; });
  sl.addEventListener('input', () => { if (S.engine.loaded) S.engine.seek(+sl.value, S.engine.playing); });
  sl.addEventListener('change', () => { S.sliderDrag = false; });
  window.addEventListener('pointerup', () => { S.sliderDrag = false; });
  $('#btnAudio').onclick = openAudioPrep;
  $('#btnDetect').onclick = openDetect;
  $('#btnSubStyle').onclick = openSubStyle;
  $('#btnAlign').onclick = openAlign;
  $('#btnRoster').onclick = openRoster;
  $('#pickAll').onchange = (e) => { S.picked = new Set(e.target.checked ? P().lyrics : []); renderLyrics(); };
  $('#batchSinger').onchange = () => { if ($('#batchSinger').value === '__new') pickSinger($('#batchSinger'), () => {}); };
  $('#btnBatch').onclick = () => {
    const v = $('#batchSinger').value; if (v === '__keep' || v === '__new') return;
    if (!S.picked.size) { setStatusTemp('先在歌詞前面勾選要設定的行'); return; }
    S.picked.forEach((l) => { l.singer = v; }); const n = S.picked.size;
    S.picked = new Set(); $('#pickAll').checked = false; markDirty(); ensureRoles(); refreshSubtitle(); renderAll();
    setStatusTemp(`已把 ${n} 行設為「${v || '未標記'}」`);
  };
  $('#showSub').onchange = refreshSubtitle;
  setupSubDrag();
  $('#btnImport').onclick = openImport;
  $('#btnSave').onclick = () => save().catch((e) => alert('存檔失敗：' + e.message));
  $('#btnRoot').onclick = async () => {
    if (!confirm('切換專案資料夾會重新載入編輯畫面，還沒存檔的修改會不見。\n要先存檔請按「取消」。')) return;
    try {
      const r = await api('/api/switch-root', {});
      if (r.changed) location.reload();
    } catch (e) { alert('切換失敗：' + e.message); }
  };
  showRoot();
  $('#btnSeams').onclick = openSeams;
  $('#btnTest').onclick = openTest;
  $('#btnExport').onclick = openExport;
  $('#modalClose').onclick = closeModal;
  $('#btnSplit').onclick = () => {
    const t = snapF(S.engine.positionSec()), i = segAt(t);
    if (i < 0) return;
    const s = P().segments[i]; if (t - s.start < 1 / fps() || s.end - t < 1 / fps()) return;
    const n = { ...s, id: s.id + 'b', start: t, mediaIn: (s.mediaIn || 0) + (t - s.start), fadeIn: 0 };
    s.end = t; s.fadeOut = 0; P().segments.splice(i + 1, 0, n); markDirty(); select(i + 1);
  };
  $('#btnAddSeg').onclick = () => {
    const t = snapF(S.engine.positionSec());
    const nextStart = (P().segments.find((s) => s.start > t) || { start: dur() || t + 5 }).start;
    if (segAt(t) >= 0) return alert('播放頭所在位置已有段落；先移到空隙，或用「在播放頭切段」。');
    P().segments.push({ id: `S${String(P().segments.length + 1).padStart(2, '0')}`, title: '', start: t, end: Math.min(nextStart, t + 5), shot: '', media: null,
      mediaIn: 0, fit: 'cover', kenburns: 'none', fadeIn: 0, fadeOut: 0, dropFirstFrame: false, note: '' });
    normalize(); markDirty(); select(P().segments.findIndex((s) => s.start === t));
  };
  $('#btnAddLyric').onclick = () => { const t = S.engine.positionSec(); P().lyrics.push({ start: t, end: Math.min(dur() || t + 3, t + 3), text: '', singer: '' }); normalize(); markDirty(); renderLyrics(); };
  $('#showShot').onchange = () => {};
  document.querySelectorAll('.tabs button').forEach((b) => b.onclick = () => {
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
    $('#boardPane').classList.toggle('hidden', b.dataset.tab !== 'board');
    $('#lyricsPane').classList.toggle('hidden', b.dataset.tab !== 'lyrics');
  });
  window.addEventListener('keydown', (e) => {
    if (e.target.matches('input:not([type=range]):not([type=checkbox]),textarea,select')) return;
    if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); save().catch((x) => alert(x.message)); return; }
    if (!S.engine.loaded) return;
    const f = 1 / fps(), t = S.engine.positionSec();
    if (e.code === 'Space') { e.preventDefault(); S.engine.toggle(); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); S.engine.seekSec(e.shiftKey ? t + 1 : (Math.floor(t * fps() + 1e-6) + 1) * f, e.shiftKey && S.engine.playing); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); S.engine.seekSec(Math.max(0, e.shiftKey ? t - 1 : (Math.ceil(t * fps() - 1e-6) - 1) * f), e.shiftKey && S.engine.playing); }
    else if (e.key === 'Home') S.engine.seekSec(0);
    else if (e.key === ']') { const s = P().segments.find((x) => x.start > t + 1e-4); if (s) S.engine.seekSec(s.start); }
    else if (e.key === '[') { const s = [...P().segments].reverse().find((x) => x.start < t - 0.05); if (s) S.engine.seekSec(s.start); }
    else if ((e.key === 't' || e.key === 'T') && $('#tapMode').checked) tapLyric();
    else if (/^[0-9]$/.test(e.key) && !e.ctrlKey && !e.altKey && !e.metaKey) hotkeySinger(+e.key);
  });
  window.addEventListener('beforeunload', (e) => { if (S.dirty) { e.preventDefault(); e.returnValue = ''; } });
  setupTimeline();
}

function renderAll() { renderCards(); renderInspector(); renderLyrics(); }

// ───── 可調整的版面：拖曳分隔線改寬度／高度，雙擊收合 ─────
function setupSplitters() {
  const root = document.documentElement;
  let L = { lw: 330, rw: 320, th: 190, lc: false, rc: false, tc: false };
  try { Object.assign(L, JSON.parse(localStorage.getItem('xk-layout') || '{}')); } catch (e) {}
  const apply = () => {
    root.style.setProperty('--lw', (L.lc ? 0 : L.lw) + 'px');
    root.style.setProperty('--rw', (L.rc ? 0 : L.rw) + 'px');
    root.style.setProperty('--th', (L.tc ? 0 : L.th) + 'px');
    try { localStorage.setItem('xk-layout', JSON.stringify(L)); } catch (e) {}
  };
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const hook = (id, onMove, toggle) => {
    const el = $(id);
    el.addEventListener('pointerdown', (ev) => {
      ev.preventDefault(); el.setPointerCapture(ev.pointerId); el.classList.add('on');
      const mv = (e) => { onMove(e); apply(); };
      const up = () => { el.classList.remove('on'); el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', up); };
      el.addEventListener('pointermove', mv); el.addEventListener('pointerup', up);
    });
    el.addEventListener('dblclick', () => { toggle(); apply(); });
  };
  hook('#splitL', (e) => { L.lc = false; L.lw = clamp(e.clientX - $('main').getBoundingClientRect().left, 200, window.innerWidth * 0.5); }, () => { L.lc = !L.lc; });
  hook('#splitR', (e) => { L.rc = false; L.rw = clamp($('main').getBoundingClientRect().right - e.clientX, 240, window.innerWidth * 0.55); }, () => { L.rc = !L.rc; });
  hook('#splitT', (e) => { L.tc = false; L.th = clamp(window.innerHeight - e.clientY, 90, window.innerHeight * 0.6); }, () => { L.tc = !L.tc; });
  apply();
}

setup();
setupSplitters();
boot();

// ═════════ v1.3：自動偵測、素材檢查、字幕樣式、歌詞自動對時 ═════════

// ───── 字幕樣式（v1.4：任意字型、自訂演唱者、自由位置、單句樣式）─────
const ROLE_PALETTE = ['#dfe8f5', '#e8c26a', '#f3e6ff', '#9fe0c0', '#f2a0a0', '#a8c8ff', '#ffd08a', '#c8b6ff'];
function normRoles(st) {
  if (!Array.isArray(st.roles)) {
    const c = st.colors || {};
    st.roles = Object.keys(c).filter((k) => k !== '預設').map((k) => ({ name: k, color: c[k] }));
    if (!st.defaultColor) st.defaultColor = c['預設'] || '#ffffff';
  }
  if (!st.defaultColor) st.defaultColor = '#ffffff';
  if (!st.vpos) st.vpos = st.position || 'bottom';
  if (!st.halign) st.halign = 'center';
  if (st.marginH == null) st.marginH = 60;
  if (st.x == null) st.x = 50;
  if (st.y == null) st.y = 88;
  delete st.colors; delete st.position;
  return st;
}
function roleColor(st, name) { const r = (st.roles || []).find((x) => x.name === name); return r ? r.color : null; }
const KNOWN_ROLE_COLORS = { 女聲: '#dfe8f5', 男聲: '#e8c26a', 合唱: '#f3e6ff' };
function ensureRoles() {
  const st = SUB(); let added = false;
  for (const l of P().lyrics) if (l.singer && !st.roles.some((r) => r.name === l.singer)) {
    const used = new Set(st.roles.map((r) => r.color));
    const color = KNOWN_ROLE_COLORS[l.singer] || ROLE_PALETTE.find((c) => !used.has(c)) || ROLE_PALETTE[st.roles.length % ROLE_PALETTE.length];
    st.roles.push({ name: l.singer, color }); added = true;
  }
  if (added) { P().subtitle = st; markDirty(); }
}
// 一句字幕實際要用的樣式（全域 → 演唱者 → 這一句自己的設定）
function effStyle(line, st) {
  st = st || SUB();
  const o = (line && line.style) || {};
  const color = o.color || (st.singerColors && line && line.singer && roleColor(st, line.singer)) || st.defaultColor;
  const free = o.x != null && o.y != null ? { x: o.x, y: o.y } : st.free ? { x: st.x, y: st.y } : null;
  return { ...st, font: o.font || st.font, size: o.size || st.size, bold: o.bold != null ? o.bold : st.bold, color, freePos: free };
}
function applySubStyle(el, line, st) {
  const e = effStyle(line, st);
  const u = (px) => `${(px / 10.8).toFixed(3)}cqh`;
  el.className = el.id === 'subtitle' ? '' : 's';
  el.style.fontFamily = `"${e.font}", "Microsoft JhengHei", "Noto Sans TC", sans-serif`;
  el.style.fontSize = u(e.size);
  el.style.fontWeight = e.bold ? '700' : '400';
  el.style.color = e.color;
  const o = Math.max(0, +e.outline || 0), oc = e.outlineColor || '#000';
  const sh = [];
  if (o > 0) for (let k = 0; k < 16; k++) { const a = (k / 16) * Math.PI * 2; sh.push(`${u(Math.cos(a) * o)} ${u(Math.sin(a) * o)} 0 ${oc}`); }
  if (+e.shadow > 0) sh.push(`${u(e.shadow * 1.5)} ${u(e.shadow * 1.5)} ${u(e.shadow)} rgba(0,0,0,.8)`);
  el.style.textShadow = sh.join(',') || 'none';
  Object.assign(el.style, { top: 'auto', bottom: 'auto', left: 'auto', right: 'auto', transform: 'none', width: 'auto', maxWidth: 'none' });
  if (e.freePos) {
    Object.assign(el.style, { left: e.freePos.x + '%', top: e.freePos.y + '%', transform: 'translate(-50%,-50%)', maxWidth: '92%', width: 'max-content', textAlign: 'center' });
  } else {
    const mh = (e.marginH / 19.2).toFixed(3) + '%';
    Object.assign(el.style, { left: mh, right: mh, textAlign: e.halign });
    if (e.vpos === 'top') el.style.top = u(e.marginV);
    else if (e.vpos === 'middle') { el.style.top = '50%'; el.style.transform = 'translateY(-50%)'; }
    else el.style.bottom = u(e.marginV);
  }
}
function refreshSubtitle() { const sub = $('#subtitle'); sub._ly = undefined; }

let FONT_LIST = null;
async function getFonts() {
  if (FONT_LIST) return FONT_LIST;
  try { FONT_LIST = (await api('/api/fonts')).fonts; } catch (e) { FONT_LIST = []; }
  if (!FONT_LIST.length) FONT_LIST = [['Microsoft JhengHei', '微軟正黑體'], ['PMingLiU', '新細明體'], ['DFKai-SB', '標楷體'], ['Microsoft YaHei', '微軟雅黑'],
    ['Segoe UI', null], ['Georgia', null], ['Times New Roman', null], ['Arial', null]].map(([family, local]) => ({ family, local }));
  return FONT_LIST;
}
// 字型挑選器：可搜尋的下拉，值是字型的英文家族名（ASS 和瀏覽器都認得）
async function fontPicker(container, value, onChange) {
  const list = await getFonts();
  const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  container.innerHTML = `<input class="ff" placeholder="搜尋字型…" style="margin-bottom:3px"><select class="fs" size="1"></select>`;
  const q = container.querySelector('.ff'), sel = container.querySelector('.fs');
  const draw = () => {
    const k = q.value.trim().toLowerCase();
    const items = list.filter((f) => !k || f.family.toLowerCase().includes(k) || (f.local || '').toLowerCase().includes(k)).slice(0, 400);
    if (value && !items.some((f) => f.family === value)) items.unshift({ family: value, local: null, missing: !list.some((f) => f.family === value) });
    sel.innerHTML = items.map((f) => `<option value="${esc(f.family)}" style="font-family:'${esc(f.family)}'">${esc(f.local ? `${f.local}（${f.family}）` : f.family)}${f.missing ? '（這台電腦沒有）' : ''}</option>`).join('');
    sel.value = value;
  };
  q.oninput = draw;
  sel.onchange = () => { value = sel.value; onChange(value); };
  draw();
}

async function openSubStyle() {
  const st = SUB();
  const body = modal(`<h2>字幕樣式</h2>
    <p class="muted">預覽和匯出用同一組設定。大小、外框、邊距的單位都是 1080p 的像素。也可以直接在預覽畫面上拖曳字幕。</p>
    <div class="subprev" id="sp"><div class="s" id="spA">I kept the words you left behind,</div></div>
    <div class="grid3">
      <div class="field" style="grid-column:1/3"><label>字型（列出這台電腦裝的字型）</label><div id="sFontBox"></div></div>
      <div class="field"><label>大小</label><input id="sSize" type="number" min="12" max="200" step="1"><label class="chk" style="margin-top:4px"><input type="checkbox" id="sBold"> 粗體</label></div>
    </div>
    <div class="grid4">
      <div class="field"><label>上下位置</label><select id="sV"><option value="bottom">下方</option><option value="middle">正中</option><option value="top">上方</option></select></div>
      <div class="field"><label>左右對齊</label><select id="sH"><option value="left">靠左</option><option value="center">置中</option><option value="right">靠右</option></select></div>
      <div class="field"><label>上下邊距</label><input id="sMv" type="number" min="0" max="540" step="2"></div>
      <div class="field"><label>左右邊距</label><input id="sMh" type="number" min="0" max="900" step="2"></div>
    </div>
    <label class="chk"><input type="checkbox" id="sFree"> 自由擺放（字幕中心點 X <input id="sX" type="number" step="0.5" min="0" max="100" style="width:64px">%，Y <input id="sY" type="number" step="0.5" min="0" max="100" style="width:64px">%；在畫面上拖曳也會改這裡）</label>
    <div class="grid4" style="margin-top:6px">
      <div class="field"><label>外框粗細</label><input id="sOl" type="number" min="0" max="12" step="0.5"></div>
      <div class="field"><label>外框顏色</label><input id="sOc" type="color"></div>
      <div class="field"><label>陰影</label><input id="sSh" type="number" min="0" max="8" step="0.5"></div>
      <div class="field"><label>淡入淡出（毫秒）</label><input id="sFd" type="number" min="0" max="2000" step="50"></div>
    </div>
    <h3 style="font-size:13px;margin:10px 0 4px">演唱者與顏色</h3>
    <label class="chk"><input type="checkbox" id="sSing"> 依演唱者上不同顏色</label>
    <div id="sRoles" style="margin:6px 0"></div>
    <div class="btns"><button id="sAddRole">新增演唱者</button>
      <span class="field" style="flex-direction:row;align-items:center;gap:6px;margin:0"><label>未標記演唱者的顏色</label><input id="sDef" type="color" style="width:60px"></span></div>
    <div class="btns"><label class="chk"><input type="checkbox" id="sBurn"> 匯出時燒進畫面</label>
      <label class="chk"><input type="checkbox" id="sSide"> 匯出時另存字幕檔（.srt／.ass）</label></div>
    <div class="btns"><button id="sReset">恢復預設</button></div>`);
  const $b = (q) => body.querySelector(q);
  let cur = JSON.parse(JSON.stringify(st));
  const save = () => {
    P().subtitle = cur; markDirty();
    applySubStyle($b('#spA'), { singer: cur.roles[0] && cur.roles[0].name }, cur);
    refreshSubtitle(); renderLyrics();
  };
  const drawRoles = () => {
    $b('#sRoles').innerHTML = cur.roles.map((r, i) => `<div style="display:flex;gap:6px;align-items:center;margin-bottom:4px">
      <input data-n="${i}" value="${r.name.replace(/"/g, '&quot;')}" style="flex:1"><input data-c="${i}" type="color" value="${r.color}" style="width:60px">
      <span class="muted" style="font-size:11px">${P().lyrics.filter((l) => l.singer === r.name).length} 句</span><button data-d="${i}" title="刪除">×</button></div>`).join('')
      || '<div class="muted">還沒有演唱者。歌詞行首寫「名字：」匯入時會自動加進來，也可以按「新增演唱者」。</div>';
    body.querySelectorAll('[data-n]').forEach((el) => el.onchange = () => {
      const i = +el.dataset.n, old = cur.roles[i].name, nw = el.value.trim() || old;
      if (nw !== old && cur.roles.some((r) => r.name === nw)) { el.value = old; return; }
      cur.roles[i].name = nw; P().lyrics.forEach((l) => { if (l.singer === old) l.singer = nw; }); save(); drawRoles();
    });
    body.querySelectorAll('[data-c]').forEach((el) => el.oninput = () => { cur.roles[+el.dataset.c].color = el.value; save(); });
    body.querySelectorAll('[data-d]').forEach((el) => el.onclick = () => {
      const r = cur.roles[+el.dataset.d], n = P().lyrics.filter((l) => l.singer === r.name).length;
      if (n && !confirm(`「${r.name}」有 ${n} 句歌詞。刪除後這些句子會變成未標記演唱者，確定嗎？`)) return;
      P().lyrics.forEach((l) => { if (l.singer === r.name) l.singer = ''; });
      cur.roles.splice(+el.dataset.d, 1); save(); drawRoles();
    });
  };
  const fill = () => {
    fontPicker($b('#sFontBox'), cur.font, (v) => { cur.font = v; save(); });
    $b('#sSize').value = cur.size; $b('#sBold').checked = !!cur.bold; $b('#sV').value = cur.vpos; $b('#sH').value = cur.halign;
    $b('#sMv').value = cur.marginV; $b('#sMh').value = cur.marginH; $b('#sFree').checked = !!cur.free; $b('#sX').value = cur.x; $b('#sY').value = cur.y;
    $b('#sOl').value = cur.outline; $b('#sOc').value = cur.outlineColor; $b('#sSh').value = cur.shadow; $b('#sFd').value = cur.fadeMs;
    $b('#sSing').checked = !!cur.singerColors; $b('#sDef').value = cur.defaultColor; $b('#sBurn').checked = cur.burn !== false; $b('#sSide').checked = !!cur.sidecar;
    drawRoles();
  };
  const num = (id, k) => $b(id).addEventListener('input', () => { cur[k] = +$b(id).value || 0; save(); });
  num('#sSize', 'size'); num('#sMv', 'marginV'); num('#sMh', 'marginH'); num('#sX', 'x'); num('#sY', 'y');
  num('#sOl', 'outline'); num('#sSh', 'shadow'); num('#sFd', 'fadeMs');
  const chk = (id, k) => $b(id).addEventListener('input', () => { cur[k] = $b(id).checked; save(); });
  chk('#sBold', 'bold'); chk('#sFree', 'free'); chk('#sSing', 'singerColors'); chk('#sBurn', 'burn'); chk('#sSide', 'sidecar');
  const val = (id, k) => $b(id).addEventListener('input', () => { cur[k] = $b(id).value; save(); });
  val('#sV', 'vpos'); val('#sH', 'halign'); val('#sOc', 'outlineColor'); val('#sDef', 'defaultColor');
  $b('#sAddRole').onclick = () => {
    let n = 1; while (cur.roles.some((r) => r.name === `演唱者${n}`)) n++;
    cur.roles.push({ name: `演唱者${n}`, color: ROLE_PALETTE[cur.roles.length % ROLE_PALETTE.length] }); save(); drawRoles();
  };
  $b('#sReset').onclick = () => { const keepRoles = cur.roles; cur = SUB.base(); cur.roles = keepRoles; save(); fill(); };
  fill(); save();
}

// 單一句的樣式
async function openLineStyle(i) {
  const l = P().lyrics[i]; if (!l) return;
  l.style = l.style || {};
  const o = l.style, st = SUB();
  const body = modal(`<h2>這一句的樣式</h2><p>「${(l.text || '').replace(/</g, '&lt;')}」</p>
    <p class="muted">勾選的項目只套用在這一句，沒勾的跟著整體字幕樣式。</p>
    <div class="grid3">
      <div class="field" style="grid-column:1/3"><label class="chk"><input type="checkbox" id="lF"> 字型</label><div id="lFontBox"></div></div>
      <div class="field"><label class="chk"><input type="checkbox" id="lS"> 大小</label><input id="lSv" type="number" min="12" max="200"></div>
      <div class="field"><label class="chk"><input type="checkbox" id="lC"> 顏色</label><input id="lCv" type="color"></div>
      <div class="field"><label class="chk"><input type="checkbox" id="lB"> 粗細</label><select id="lBv"><option value="1">粗體</option><option value="0">一般</option></select></div>
      <div class="field"><label class="chk"><input type="checkbox" id="lP"> 單獨位置</label>
        <div style="display:flex;gap:4px">X<input id="lX" type="number" step="0.5" min="0" max="100">Y<input id="lY" type="number" step="0.5" min="0" max="100"></div></div>
    </div>
    <p class="muted">勾「單獨位置」後，播到這一句時在預覽畫面上拖曳字幕，只會移動這一句。</p>
    <div class="btns"><button id="lClear">全部清除，跟著整體樣式</button><button id="lGo">跳到這一句</button></div>`);
  const $b = (q) => body.querySelector(q);
  let font = o.font || st.font;
  const save = () => {
    const n = {};
    if ($b('#lF').checked) n.font = font;
    if ($b('#lS').checked) n.size = +$b('#lSv').value || st.size;
    if ($b('#lC').checked) n.color = $b('#lCv').value;
    if ($b('#lB').checked) n.bold = $b('#lBv').value === '1';
    if ($b('#lP').checked) { n.x = +$b('#lX').value; n.y = +$b('#lY').value; }
    if (Object.keys(n).length) l.style = n; else delete l.style;
    markDirty(); refreshSubtitle(); renderLyrics();
  };
  const e = effStyle(l, st);
  fontPicker($b('#lFontBox'), font, (v) => { font = v; $b('#lF').checked = true; save(); });
  $b('#lF').checked = !!o.font; $b('#lS').checked = o.size != null; $b('#lSv').value = e.size;
  $b('#lC').checked = !!o.color; $b('#lCv').value = e.color; $b('#lB').checked = o.bold != null; $b('#lBv').value = e.bold ? '1' : '0';
  $b('#lP').checked = o.x != null; $b('#lX').value = e.freePos ? e.freePos.x : st.x; $b('#lY').value = e.freePos ? e.freePos.y : st.y;
  body.querySelectorAll('input,select').forEach((el) => { if (!el.closest('#lFontBox')) el.addEventListener('input', () => {
    if (el.id === 'lSv') $b('#lS').checked = true; if (el.id === 'lCv') $b('#lC').checked = true; if (el.id === 'lBv') $b('#lB').checked = true;
    if (el.id === 'lX' || el.id === 'lY') $b('#lP').checked = true;
    save(); }); });
  $b('#lClear').onclick = () => { delete l.style; markDirty(); refreshSubtitle(); renderLyrics(); closeModal(); };
  $b('#lGo').onclick = () => { S.engine.loaded && S.engine.seekSec(l.start + 0.05, false); };
}

// 在預覽畫面上拖曳字幕
function setupSubDrag() {
  const sub = $('#subtitle'), stage = $('#stage');
  let drag = null;
  sub.addEventListener('pointerdown', (ev) => {
    if (!sub.textContent) return;
    ev.preventDefault(); sub.setPointerCapture(ev.pointerId);
    const ly = sub._ly;
    const own = ly && ly.style && ly.style.x != null;
    drag = { ly, own };
    if (!own) { const st = SUB(); if (!st.free) { const r = sub.getBoundingClientRect(), s = stage.getBoundingClientRect();
      st.x = +(((r.left + r.width / 2 - s.left) / s.width) * 100).toFixed(1); st.y = +(((r.top + r.height / 2 - s.top) / s.height) * 100).toFixed(1);
      st.free = true; P().subtitle = st; } }
  });
  sub.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    const s = stage.getBoundingClientRect();
    const x = Math.max(2, Math.min(98, ((ev.clientX - s.left) / s.width) * 100)), y = Math.max(3, Math.min(97, ((ev.clientY - s.top) / s.height) * 100));
    if (drag.own) { drag.ly.style.x = +x.toFixed(1); drag.ly.style.y = +y.toFixed(1); }
    else { const st = SUB(); st.x = +x.toFixed(1); st.y = +y.toFixed(1); P().subtitle = st; }
    applySubStyle(sub, drag.ly); markDirty();
  });
  const end = () => { if (drag) { drag = null; setStatusTemp('字幕位置已更新（' + (SUB().free ? '自由擺放' : '') + '）'); } };
  sub.addEventListener('pointerup', end); sub.addEventListener('pointercancel', end);
}

// ───── 素材檢查 ─────
S.probe = {};
async function probeMedia(list) {
  const need = [...new Set(list.filter((m) => m && !(m in S.probe)))];
  if (!need.length) return;
  try { const { probe } = await api('/api/probe', { media: need }); Object.assign(S.probe, probe); } catch (e) { console.warn(e); }
}
function mediaInfoLine(i) {
  if (!i) return '讀取中…';
  if (i.error) return '讀不到：' + i.error;
  const parts = [];
  if (i.width) parts.push(`${i.width}×${i.height}`);
  if (i.fps) parts.push(`${+i.fps.toFixed(3)}fps`);
  if (i.duration && i.fps) parts.push(`${i.duration.toFixed(2)}s`);
  parts.push(`聲音 ${i.audio.length} 軌`, `字幕 ${i.subtitles.length} 軌`);
  return parts.join('・');
}
function mediaIssues(seg) {
  const i = seg && seg.media && S.probe[seg.media];
  if (!i) return [];
  if (i.error) return [{ lv: 'b', t: '素材讀不到：' + i.error }];
  const out = [], f = fps(), isVid = VIDEO_EXT.test(seg.media);
  if (isVid && i.audio.length) out.push({ lv: 'w', t: '素材自帶聲音（匯出只用母帶，這段聲音不會出現）' });
  if (i.subtitles.length) out.push({ lv: 'w', t: `素材內含 ${i.subtitles.length} 條字幕軌（不會燒進畫面）` });
  if (isVid && i.duration) {
    const avail = i.duration - (seg.mediaIn || 0) - (seg.dropFirstFrame ? 1 / f : 0), need = seg.end - seg.start;
    if (avail < need - 1 / f) out.push({ lv: 'w', t: `素材比段落短 ${(need - avail).toFixed(2)} 秒，最後會停在最後一幀` });
    if (i.fps && Math.abs(i.fps - f) > 0.01) out.push({ lv: 'i', t: `素材 ${+i.fps.toFixed(3)}fps，匯出時轉成 ${f}fps` });
  }
  if (i.width && i.height) {
    const r = i.width / i.height, tr = 16 / 9;
    if (Math.abs(r / tr - 1) > 0.02) {
      const cut = r > tr ? (1 - tr / r) : (1 - r / tr);
      out.push({ lv: 'i', t: (seg.fit === 'contain' ? `比例 ${i.width}×${i.height}，會補黑邊` : `比例 ${i.width}×${i.height}，填滿會裁掉 ${(cut * 100).toFixed(0)}%`) });
    }
  }
  return out;
}
function issuesHtml(list) {
  return list.map((x) => `<div class="${x.lv === 'b' ? 'b' : x.lv === 'w' ? 'w' : 'muted'}">${x.lv === 'i' ? 'ⓘ' : '⚠'} ${x.t}</div>`).join('');
}

// ───── 自動偵測 ─────
async function openDetect() {
  const body = modal('<h2>自動偵測</h2><p>掃描資料夾中…</p>');
  let d;
  try { d = await api('/api/detect'); } catch (e) { body.innerHTML = `<h2>自動偵測</h2><p class="bad">${e.message}</p>`; return; }
  const sg = d.suggest;
  let sbParsed = null;
  if (sg.storyboard) {
    try { sbParsed = parseStoryboard((await api('/api/file?path=' + encodeURIComponent(sg.storyboard))).text, 'film'); } catch (e) { console.warn(e); }
  }
  const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const audioOpts = d.audio.map((a) => `<option value="${encodeURIComponent(a.path)}">${esc(a.path)}${a.duration ? `（約 ${fmtTime(a.duration, 0)}）` : ''}</option>`).join('');
  const sbOpts = d.storyboards.map((x) => `<option value="${encodeURIComponent(x.path)}">${esc(x.path)}${x.shots ? `（${x.shots} 個鏡號）` : ''}</option>`).join('');
  const lyOpts = (sbParsed && sbParsed.lyrics && sbParsed.lyrics.length ? `<option value="__sb">分鏡表內的歌詞（${sbParsed.lyrics.length} 句，含時間）</option>` : '')
    + d.lyrics.map((x) => `<option value="${encodeURIComponent(x.path)}">${esc(x.path)}${x.lrc || x.srt ? '（含時間）' : '（沒有時間，之後用自動對時或打點）'}</option>`).join('');
  const cur = P().sources || {}, curAudio = [].concat(cur.audio || []);
  const pre = sg.preroll != null ? sg.preroll : (P().preroll || 0);
  const needMaster = !S.engine.loaded || curAudio.join('|') !== (sg.audio || '') || (P().preroll || 0) !== pre;
  body.innerHTML = `<h2>自動偵測</h2>
    <p class="muted">依檔案「內容」判斷：最長的音檔當歌曲；有鏡號和時間碼的表格當分鏡；LRC／SRT 或檔名含「歌詞」的當歌詞。每一項都可以改。</p>
    <div class="field"><label>歌曲音檔</label><select id="dA">${audioOpts || '<option value="">（找不到音檔）</option>'}</select></div>
    <div class="row2"><div class="field"><label>片頭前導（秒）${sg.preroll != null ? '— 分鏡稿寫的' : ''}</label><input id="dP" type="number" step="0.001" min="0" value="${pre}"></div>
      <div class="field"><label>分鏡稿</label><select id="dS">${sbOpts || '<option value="">（找不到分鏡表）</option>'}</select></div></div>
    <div class="field"><label>歌詞來源</label><select id="dL">${lyOpts}<option value="">（不動目前的歌詞）</option></select></div>
    <div class="btns" style="flex-direction:column;align-items:flex-start">
      <label class="chk"><input type="checkbox" id="d1" ${needMaster ? 'checked' : ''}> 做母帶${needMaster ? '' : '（目前母帶已經是這個檔，可以不做）'}</label>
      <label class="chk"><input type="checkbox" id="d2" ${P().segments.length ? '' : 'checked'}> 匯入分鏡骨架${P().segments.length ? '（會取代目前段落；已填的素材依鏡號保留）' : ''}</label>
      <label class="chk"><input type="checkbox" id="d3" ${P().lyrics.length ? '' : 'checked'}> 套用歌詞${P().lyrics.length ? '（會取代目前歌詞）' : ''}</label>
      <label class="chk"><input type="checkbox" id="d4" checked> 依檔名自動配素材（只填空的段落）</label>
      <label class="chk"><input type="checkbox" id="d5" checked> 檢查所有已配的素材（自帶聲音、字幕、長度、比例）</label>
    </div>
    <div class="btns"><button id="dRun" class="primary">一鍵套用</button></div><div id="dOut"></div>`;
  if (sg.audio) body.querySelector('#dA').value = encodeURIComponent(sg.audio);
  if (sg.storyboard) body.querySelector('#dS').value = encodeURIComponent(sg.storyboard);
  body.querySelector('#dRun').onclick = async () => {
    const out = body.querySelector('#dOut'), say = (h) => out.insertAdjacentHTML('beforeend', `<p>${h}</p>`);
    out.innerHTML = '';
    const audio = decodeURIComponent(body.querySelector('#dA').value), preroll = Math.max(0, +body.querySelector('#dP').value || 0);
    const sbPath = decodeURIComponent(body.querySelector('#dS').value), lySel = body.querySelector('#dL').value;
    try {
      if (body.querySelector('#d1').checked && audio) {
        say('做母帶中…');
        const { report } = await api('/api/prepare-audio', { sources: [audio], preroll });
        P().preroll = preroll; P().sources.audio = [audio]; markDirty();
        await refreshState(); await loadMaster(report);
        say(`<span class="ok">✓ 母帶 ${report.master}（${fmtTime(report.seconds)}，片頭前導 ${preroll} 秒）</span>`);
        for (const n of report.notes || []) say(`<span class="warn">${esc(n)}</span>`);
      }
      let sb = null;
      if (sbPath && (body.querySelector('#d2').checked || lySel === '__sb')) sb = parseStoryboard((await api('/api/file?path=' + encodeURIComponent(sbPath))).text, 'film');
      if (body.querySelector('#d2').checked && sb && sb.length) {
        applyStoryboardSegs(sb, sbPath);
        say(`<span class="ok">✓ 分鏡骨架 ${P().segments.length} 段（${esc(sbPath)}）</span>`);
      }
      if (body.querySelector('#d3').checked && lySel) {
        if (lySel === '__sb' && sb && sb.lyrics) { P().lyrics = sb.lyrics.map((l) => ({ ...l })); P().sources.lyrics = '（分鏡表內的歌詞欄）'; }
        else if (lySel !== '__sb') {
          const f = decodeURIComponent(lySel), txt = (await api('/api/file?path=' + encodeURIComponent(f))).text;
          let ly = parseLyrics(txt, dur());
          if (!ly.length) ly = txt.split(/\r?\n/).map((x) => x.trim()).filter((x) => x && !/^[═=─\-]+$/.test(x)).map((x, i) => ({ start: i * 0.01, end: i * 0.01 + 0.01, ...Importers.splitSinger(x), _untimed: true }));
          P().lyrics = ly; P().sources.lyrics = f;
        }
        normalize(); ensureRoles(); markDirty();
        say(`<span class="ok">✓ 歌詞 ${P().lyrics.length} 句</span>${P().lyrics.some((l) => l._untimed) ? '（有沒有時間的句子：到「歌詞」分頁按「自動對時」）' : ''}`);
      }
      if (body.querySelector('#d4').checked) { const n = autoFillMedia(); say(n ? `<span class="ok">✓ 依檔名配上 ${n} 段素材</span>` : '依檔名沒有找到新的素材可以配'); }
      renderAll();
      if (body.querySelector('#d5').checked) {
        const used = P().segments.filter((s) => s.media);
        await probeMedia(used.map((s) => s.media));
        const rows = used.map((s) => ({ s, iss: mediaIssues(s).filter((x) => x.lv !== 'i') })).filter((x) => x.iss.length);
        say(rows.length ? `<b>素材檢查：${rows.length} 段需要注意</b>` : `<span class="ok">✓ 素材檢查：${used.length} 段都沒有問題</span>`);
        if (rows.length) out.insertAdjacentHTML('beforeend', `<table class="t">${rows.map((x) => `<tr><td>${esc(x.s.id)}</td><td>${esc(x.s.media.split('/').pop())}</td><td class="warn">${x.iss.map((y) => esc(y.t)).join('<br>')}</td></tr>`).join('')}</table>`);
        renderCards();
      }
      say('完成。記得存檔（Ctrl+S）。');
    } catch (e) { say(`<span class="bad">失敗：${esc(e.message)}</span>`); }
  };
}
function applyStoryboardSegs(sb, src) {
  const old = new Map(P().segments.map((s) => [s.id, s]));
  P().segments = sb.map((s) => {
    const o = old.get(s.id) || {};
    return { fit: 'cover', kenburns: 'none', fadeIn: 0, fadeOut: 0, mediaIn: 0, dropFirstFrame: false, note: '',
      ...o, id: s.id, title: s.title || o.title || '', start: snapF(s.start), end: snapF(Math.min(s.end, dur() || s.end)), shot: s.shot,
      lyricsCue: s.lyricsCue || '', media: o.media || s.media || null };
  }).filter((s) => s.end > s.start);
  P().sources.storyboard = src;
  normalize(); markDirty();
}
function autoFillMedia() {
  let n = 0;
  const pool = ((S.state && S.state.media) || []).filter((m) => VIDEO_EXT.test(m.path) || IMAGE_EXT.test(m.path));
  // 影片優先於圖片：同一個鏡號同時有影片和分格圖時，先配影片
  pool.sort((a, b) => (VIDEO_EXT.test(b.path) - VIDEO_EXT.test(a.path)) || a.path.localeCompare(b.path));
  for (const s of P().segments) {
    if (s.media) continue;
    const key = s.id.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('(^|[^a-z0-9])' + key + '([^0-9a-z]|$)');
    const hit = pool.find((m) => re.test(m.path.split('/').pop().toLowerCase().replace(/\.[^.]+$/, '')))
      || pool.find((m) => new RegExp('(^|[^a-z0-9])' + key + '([^0-9]|$)').test(m.path.split('/').pop().toLowerCase()));
    if (hit) { s.media = hit.path; n++; }
  }
  if (n) markDirty();
  return n;
}

// ───── 歌詞自動對時 ─────
function openAlign() {
  if (!S.engine.loaded || !P().audio) { modal('<h2>自動對時</h2><p class="bad">先準備並載入母帶。</p>'); return; }
  if (!P().lyrics.length) { modal('<h2>自動對時</h2><p class="bad">還沒有歌詞。先匯入或貼上歌詞（沒有時間也可以）。</p>'); return; }
  const untimed = P().lyrics.filter((l) => l._untimed).length;
  const body = modal(`<h2>自動對時</h2>
    <p class="muted">用語音辨識（faster-whisper）聽母帶，找出每個字唱在哪裡，再對到歌詞的每一行。結果只是建議，會先列出差異讓您勾選。
    第一次使用要先在終端機執行 <code>python -m pip install faster-whisper</code>，第一次對時還會下載模型（small 約 500 MB）。</p>
    <div class="grid3">
      <div class="field"><label>模型</label><select id="aM"><option value="small">small（快，CPU 也行）</option><option value="medium">medium（較準，較慢）</option><option value="large-v3">large-v3（最準，建議有顯卡）</option></select></div>
      <div class="field"><label>語言</label><select id="aL"><option value="en">英文</option><option value="zh">中文</option><option value="ja">日文</option><option value="">自動判斷</option></select></div>
      <div class="field"><label>要建議哪些行</label><select id="aS"><option value="untimed" ${untimed ? 'selected' : ''}>只有沒時間的行（${untimed} 行）</option><option value="all" ${untimed ? '' : 'selected'}>全部 ${P().lyrics.length} 行</option></select></div>
    </div>
    <div class="btns"><button id="aRun" class="primary">開始對時</button></div><div id="aOut2"></div><pre class="log" id="aLog"></pre>`);
  body.querySelector('#aRun').onclick = async () => {
    const lines = P().lyrics.map((l) => ({ text: l.text }));
    const scope = body.querySelector('#aS').value;
    let job;
    try { ({ job } = await api('/api/align', { master: P().audio.master, lines, model: body.querySelector('#aM').value, language: body.querySelector('#aL').value || null })); }
    catch (e) { body.querySelector('#aOut2').innerHTML = `<p class="bad">${e.message}</p>`; return; }
    const poll = async () => {
      const st = await api('/api/job?id=' + job);
      body.querySelector('#aLog').textContent = st.log.slice(-20).join('\n');
      if (st.status === 'running') { body.querySelector('#aOut2').innerHTML = `<p>進行中・${st.progress}</p>`; setTimeout(poll, 1500); return; }
      if (st.status === 'error') { body.querySelector('#aOut2').innerHTML = `<p class="bad">失敗：${st.progress}</p>`; return; }
      showAlignResult(body, st.result, scope);
    };
    poll();
  };
}
function showAlignResult(body, result, scope) {
  const L = P().lyrics, res = result.lines;
  const rows = L.map((l, i) => {
    const r = res[i] || {};
    const ok = r.start != null;
    const def = ok && (scope === 'untimed' ? !!l._untimed : (r.method === '辨識對齊' && r.conf >= 0.6));
    const d = ok && !l._untimed ? r.start - l.start : null;
    return `<tr class="${ok ? '' : 'off'}"><td><input type="checkbox" data-i="${i}" ${def ? 'checked' : ''} ${ok ? '' : 'disabled'}></td>
      <td>${i + 1}</td><td>${(l.text || '').slice(0, 40).replace(/</g, '&lt;')}</td>
      <td>${l._untimed ? '—' : fmtTime(l.start, 2)}</td><td>${ok ? fmtTime(r.start, 2) + '–' + fmtTime(r.end, 2) : '對不到'}</td>
      <td class="${d == null ? '' : Math.abs(d) > 1 ? 'warn' : ''}">${d == null ? '' : (d >= 0 ? '+' : '') + d.toFixed(2)}</td>
      <td>${ok ? Math.round(r.conf * 100) + '%' : ''}</td><td>${r.method || ''}</td></tr>`;
  }).join('');
  body.querySelector('#aOut2').innerHTML = `<p>辨識到 ${result.words} 個字。勾選要採用的建議（預設勾：${scope === 'untimed' ? '原本沒有時間、而且對得到的行' : '信心 60% 以上的行'}）。</p>
    <table class="t"><tr><th></th><th>#</th><th>歌詞</th><th>原本</th><th>建議</th><th>差</th><th>信心</th><th>方法</th></tr>${rows}</table>
    <div class="btns"><button id="aApply" class="primary">套用勾選的</button></div>`;
  body.querySelector('#aApply').onclick = () => {
    let n = 0;
    body.querySelectorAll('input[data-i]:checked').forEach((cb) => {
      const i = +cb.dataset.i, r = res[i], l = L[i];
      l.start = r.start; l.end = Math.max(r.end, r.start + 0.3); delete l._untimed; n++;
    });
    normalize(); markDirty(); renderAll();
    body.querySelector('#aOut2').insertAdjacentHTML('afterbegin', `<p class="ok">已套用 ${n} 行。記得存檔。</p>`);
  };
}


// ───── 演唱者名單 ─────
async function openRoster() {
  const body = modal(`<h2>演唱者名單</h2>
    <p class="muted">這首歌的演唱者。名單上的前 9 位可以用數字鍵指定：播放時按 1–9，正在唱的那一句就歸給那一位；按 0 清除。順序可以調整。</p>
    <table class="t roster"><thead><tr><th>鍵</th><th>名字</th><th>顏色</th><th>句數</th><th></th></tr></thead><tbody id="rBody"></tbody></table>
    <div class="btns"><button id="rAdd">新增一位</button></div>
    <h3 style="font-size:13px;margin:12px 0 4px">常用名單（存在編輯器資料夾，所有歌曲共用）</h3>
    <div class="btns"><select id="rLib" style="min-width:220px"></select><button id="rLoad">加進這首歌的名單</button><button id="rReplace">換成這份名單</button></div>
    <div class="btns"><input id="rName" placeholder="名單名稱，例如：樂團成員" style="min-width:220px"><button id="rSave">把目前名單存成常用名單</button></div>
    <div id="rMsg"></div>`);
  const $b = (q) => body.querySelector(q);
  const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  let lib = [];
  const commit = (st) => { P().subtitle = st; markDirty(); refreshSubtitle(); renderLyrics(); renderCards(); if (S.sel >= 0) renderInspector(); draw(); };
  const draw = () => {
    const st = SUB();
    $b('#rBody').innerHTML = st.roles.map((r, i) => `<tr><td class="k">${i < 9 ? i + 1 : ''}</td>
      <td><input data-n="${i}" value="${esc(r.name)}"></td><td><input data-c="${i}" type="color" value="${r.color}" style="width:56px"></td>
      <td>${P().lyrics.filter((l) => l.singer === r.name).length}</td>
      <td style="white-space:nowrap"><button data-u="${i}" ${i ? '' : 'disabled'}>↑</button><button data-dn="${i}" ${i < st.roles.length - 1 ? '' : 'disabled'}>↓</button><button data-x="${i}">×</button></td></tr>`).join('')
      || '<tr><td colspan="5" class="muted">名單是空的。按「新增一位」，或從常用名單載入。</td></tr>';
    body.querySelectorAll('[data-n]').forEach((el) => el.onchange = () => {
      const st = SUB(), i = +el.dataset.n, old = st.roles[i].name, nw = el.value.trim();
      if (!nw || (nw !== old && st.roles.some((r) => r.name === nw))) { el.value = old; return; }
      st.roles[i].name = nw; P().lyrics.forEach((l) => { if (l.singer === old) l.singer = nw; }); commit(st);
    });
    body.querySelectorAll('[data-c]').forEach((el) => el.oninput = () => { const st = SUB(); st.roles[+el.dataset.c].color = el.value; P().subtitle = st; markDirty(); refreshSubtitle(); renderLyrics(); });
    body.querySelectorAll('[data-u]').forEach((el) => el.onclick = () => { const st = SUB(), i = +el.dataset.u; [st.roles[i - 1], st.roles[i]] = [st.roles[i], st.roles[i - 1]]; commit(st); });
    body.querySelectorAll('[data-dn]').forEach((el) => el.onclick = () => { const st = SUB(), i = +el.dataset.dn; [st.roles[i + 1], st.roles[i]] = [st.roles[i], st.roles[i + 1]]; commit(st); });
    body.querySelectorAll('[data-x]').forEach((el) => el.onclick = () => {
      const st = SUB(), r = st.roles[+el.dataset.x], n = P().lyrics.filter((l) => l.singer === r.name).length;
      if (n && !confirm(`「${r.name}」唱了 ${n} 句。刪除後這些句子會變成未標記，確定嗎？`)) return;
      P().lyrics.forEach((l) => { if (l.singer === r.name) l.singer = ''; });
      st.roles.splice(+el.dataset.x, 1); commit(st);
    });
  };
  const loadLib = async () => {
    try { lib = (await api('/api/rosters')).rosters; } catch (e) { lib = []; }
    $b('#rLib').innerHTML = lib.length ? lib.map((x, i) => `<option value="${i}">${esc(x.name)}（${x.roles.map((r) => esc(r.name)).join('、')}）</option>`).join('') : '<option value="">（還沒有常用名單）</option>';
  };
  $b('#rAdd').onclick = () => {
    const st = SUB(); let n = 1; while (st.roles.some((r) => r.name === `演唱者${n}`)) n++;
    const used = new Set(st.roles.map((r) => r.color));
    st.roles.push({ name: `演唱者${n}`, color: ROLE_PALETTE.find((c) => !used.has(c)) || ROLE_PALETTE[st.roles.length % ROLE_PALETTE.length] });
    commit(st);
    const inp = body.querySelector(`[data-n="${st.roles.length - 1}"]`); if (inp) { inp.focus(); inp.select(); }
  };
  const merge = (replace) => {
    const x = lib[+$b('#rLib').value]; if (!x) return;
    const st = SUB();
    if (replace) {
      const keep = new Set(x.roles.map((r) => r.name));
      const lost = st.roles.filter((r) => !keep.has(r.name) && P().lyrics.some((l) => l.singer === r.name));
      if (lost.length && !confirm(`目前名單上的 ${lost.map((r) => r.name).join('、')} 不在「${x.name}」裡，但已經有歌詞標給他們。換掉之後那些句子的名字會保留、只是不在名單上。確定嗎？`)) return;
      st.roles = x.roles.map((r) => ({ ...r }));
    } else {
      for (const r of x.roles) { const ex = st.roles.find((y) => y.name === r.name); if (ex) ex.color = r.color; else st.roles.push({ ...r }); }
    }
    commit(st); $b('#rMsg').innerHTML = `<p class="ok">已${replace ? '換成' : '加入'}「${esc(x.name)}」。</p>`;
  };
  $b('#rLoad').onclick = () => merge(false);
  $b('#rReplace').onclick = () => merge(true);
  $b('#rSave').onclick = async () => {
    const name = $b('#rName').value.trim(), roles = SUB().roles;
    if (!name) { $b('#rMsg').innerHTML = '<p class="warn">先填名單名稱。</p>'; return; }
    if (!roles.length) { $b('#rMsg').innerHTML = '<p class="warn">名單是空的。</p>'; return; }
    try { await api('/api/rosters', { name, roles }); $b('#rMsg').innerHTML = `<p class="ok">已存成常用名單「${esc(name)}」。</p>`; await loadLib(); }
    catch (e) { $b('#rMsg').innerHTML = `<p class="bad">${esc(e.message)}</p>`; }
  };
  draw(); loadLib();
}

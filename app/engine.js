// 小克版 MV 編輯器：音訊引擎（唯一的時鐘）
'use strict';

function wavStr(dv, p, n) { let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(dv.getUint8(p + i)); return s; }

function parseWav(buf) {
  const dv = new DataView(buf);
  if (wavStr(dv, 0, 4) !== 'RIFF' || wavStr(dv, 8, 4) !== 'WAVE') throw new Error('不是 WAV 檔');
  let p = 12, fmt = null, data = null;
  while (p + 8 <= buf.byteLength) {
    const id = wavStr(dv, p, 4), size = dv.getUint32(p + 4, true);
    if (id === 'fmt ') {
      let tag = dv.getUint16(p + 8, true);
      if (tag === 0xFFFE) tag = dv.getUint16(p + 8 + 24, true);
      fmt = { tag, ch: dv.getUint16(p + 10, true), sr: dv.getUint32(p + 12, true), bits: dv.getUint16(p + 22, true) };
    } else if (id === 'data') {
      data = { off: p + 8, size: Math.min(size, buf.byteLength - p - 8) };
      break;
    }
    p += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw new Error('WAV 缺少 fmt 或 data');
  const bytes = fmt.bits / 8, frames = Math.floor(data.size / (bytes * fmt.ch));
  return { ...fmt, frames, dataOff: data.off, bytes };
}

function toPlanar(buf, w, shared) {
  const Mk = shared ? (n) => new Float32Array(new SharedArrayBuffer(n * 4)) : (n) => new Float32Array(n);
  const chans = []; for (let c = 0; c < w.ch; c++) chans.push(Mk(w.frames));
  const dv = new DataView(buf), ch = w.ch, n = w.frames, off = w.dataOff;
  if (w.tag === 3 && w.bits === 32) {
    const src = (off % 4 === 0) ? new Float32Array(buf, off, n * ch) : null;
    for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++)
      chans[c][i] = src ? src[i * ch + c] : dv.getFloat32(off + (i * ch + c) * 4, true);
  } else if (w.tag === 1 && w.bits === 16) {
    for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) chans[c][i] = dv.getInt16(off + (i * ch + c) * 2, true) / 32768;
  } else if (w.tag === 1 && w.bits === 24) {
    for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) {
      const q = off + (i * ch + c) * 3;
      let v = dv.getUint8(q) | (dv.getUint8(q + 1) << 8) | (dv.getInt8(q + 2) << 16);
      chans[c][i] = v / 8388608;
    }
  } else throw new Error(`不支援的 WAV 格式（tag ${w.tag}, ${w.bits} bit）`);
  return chans;
}

async function sha256Hex(buf) {
  const h = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function fnv1a(chans, from, len) {
  let h = 0x811c9dc5 >>> 0;
  for (const c of chans) {
    const u = new Uint32Array(c.buffer, c.byteOffset + from * 4, len);
    for (let i = 0; i < len; i++) {
      let v = u[i];
      for (let k = 0; k < 4; k++) { h ^= v & 0xff; h = Math.imul(h, 0x01000193) >>> 0; v >>>= 8; }
    }
  }
  return h.toString(16).padStart(8, '0');
}

class AudioEngine {
  constructor() {
    this.ctx = null; this.sr = 0; this.length = 0; this.chans = null;
    this.anchor = { frame: 0, pos: 0, playing: false };
    this.req = null; this.seq = 0; this.waiters = new Map(); this.grabs = new Map();
    this.onEnded = null;
  }
  get loaded() { return !!this.ready; }
  get playing() { return this.req ? !!this.req.play : this.anchor.playing; }

  async load(url) {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error('讀不到母帶：' + url);
    const buf = await res.arrayBuffer();
    this.sha256 = await sha256Hex(buf);
    const w = parseWav(buf);
    this.wav = w;
    this.sr = w.sr; this.length = w.frames; this.channels = w.ch;
    this.shared = typeof SharedArrayBuffer !== 'undefined' && self.crossOriginIsolated;
    this.chans = toPlanar(buf, w, this.shared);
    this.ready = false;
    if (this.ctx) { try { await this.ctx.close(); } catch (e) {} }
    // AudioContext 直接用母帶的取樣率：瀏覽器內不做任何重新取樣
    this.ctx = new AudioContext({ sampleRate: w.sr, latencyHint: 'interactive' });
    await this.ctx.audioWorklet.addModule('worklet.js');
    this.player = new AudioWorkletNode(this.ctx, 'xk-player', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [w.ch] });
    this.tap = new AudioWorkletNode(this.ctx, 'xk-tap', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [w.ch],
      channelCount: w.ch, channelCountMode: 'explicit', channelInterpretation: 'discrete',
      processorOptions: { channels: w.ch, capacity: w.sr * 6 },
    });
    this.player.connect(this.tap).connect(this.ctx.destination);
    this.player.port.onmessage = (e) => this._onPlayer(e.data);
    this.tap.port.onmessage = (e) => this._onTap(e.data);
    this.player.port.postMessage({ type: 'load', chans: this.chans, length: this.length });
    this.anchor = { frame: 0, pos: 0, playing: false };
    this.ready = true;
    return { sha256: this.sha256, sr: this.sr, length: this.length, channels: this.channels, shared: this.shared };
  }

  _onPlayer(m) {
    if (m.type === 'anchor') {
      if (this.req && this.req.id === m.id) this.req = null;
      if (!this.req) this.anchor = { frame: m.frame, pos: m.pos, playing: m.playing };
      const w = this.waiters.get(m.id); if (w) { this.waiters.delete(m.id); w(m); }
    } else if (m.type === 'ended') {
      if (!this.req) this.anchor = { frame: m.frame, pos: this.length, playing: false };
      if (this.onEnded) this.onEnded();
    }
  }
  _onTap(m) {
    if (m.type === 'grabbed') { const w = this.grabs.get(m.id); if (w) { this.grabs.delete(m.id); w(m); } }
  }

  // 正在被聽到的那一刻的 context 時間（扣掉輸出延遲），畫面和字幕對齊的是這個
  heardTime() {
    const ctx = this.ctx;
    let t = ctx.currentTime;
    if (ctx.getOutputTimestamp) {
      const ts = ctx.getOutputTimestamp();
      if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
        t = Math.min(ctx.currentTime, ts.contextTime + (performance.now() - ts.performanceTime) / 1000);
      }
    }
    return t;
  }

  // 目前位置（樣本數，可能有小數）。滑塊、字幕、畫面全部只讀這個值。
  positionSamples() {
    if (!this.ready) return 0;
    if (this.req) return this.req.pos;
    const a = this.anchor;
    if (!a.playing) return a.pos;
    const p = a.pos + (this.heardTime() * this.sr - a.frame);
    return Math.max(a.pos, Math.min(this.length, p));
  }
  positionSec() { return this.sr ? this.positionSamples() / this.sr : 0; }

  seek(pos, play) {
    pos = Math.max(0, Math.min(this.length, Math.round(pos)));
    const id = ++this.seq;
    this.req = { id, pos, play: !!play };
    if (play && this.ctx.state !== 'running') this.ctx.resume();
    this.player.port.postMessage({ type: 'seek', id, pos, play: !!play });
    return new Promise((res) => this.waiters.set(id, res));
  }
  seekSec(t, play) { return this.seek(t * this.sr, play === undefined ? this.playing : play); }
  play() { let p = this.positionSamples(); if (p >= this.length) p = 0; return this.seek(p, true); }
  pause() { return this.seek(this.positionSamples(), false); }
  toggle() { return this.playing ? this.pause() : this.play(); }

  grab(frame, length) {
    const id = ++this.seq;
    this.tap.port.postMessage({ type: 'grab', id, frame, length });
    return new Promise((res) => this.grabs.set(id, res));
  }

  // 自我測試：在同一個時間點來回跳 rounds 次，每次擷取實際送往輸出的樣本，和母帶逐樣本比對
  async jumpTest(pointSec, rounds, capSec, onStep, probe) {
    const sr = this.sr, N = Math.round(capSec * sr);
    const P = Math.max(0, Math.min(this.length - N, Math.round(pointSec * sr)));
    const refHash = fnv1a(this.chans, P, N);
    const results = [];
    for (let r = 0; r < rounds; r++) {
      // 先跳去別的地方播一下（交替：往後、往前、隨機）
      const span = this.length - N;
      const away = r % 3 === 0 ? (P + Math.round(sr * (7 + r))) % span
        : r % 3 === 1 ? Math.max(0, P - Math.round(sr * (3 + r))) : Math.floor(Math.random() * span);
      await this.seek(away, true);
      await new Promise((ok) => setTimeout(ok, 120 + (r % 4) * 40));
      const a = await this.seek(P, true);
      const clockAtJump = this.positionSamples(); // 滑塊／字幕／畫面此刻讀到的時鐘
      const view = probe ? probe(clockAtJump / sr) : null;
      const got = await this.grab(a.frame, N);
      let equal = !got.error, maxDiff = 0, firstBad = -1;
      if (!got.error) {
        for (let c = 0; c < this.channels; c++) {
          const ref = this.chans[c], g = got.data[c];
          for (let i = 0; i < N; i++) {
            const d = Math.abs(g[i] - ref[P + i]);
            if (d !== 0) { equal = false; if (firstBad < 0) firstBad = i; if (d > maxDiff) maxDiff = d; }
          }
        }
      }
      const gotHash = got.error ? null : fnv1a(got.data, 0, N);
      const row = { round: r + 1, from: +(away / sr).toFixed(3), anchorFrame: a.frame, startSample: a.pos,
        clockAtJump, view, hash: gotHash, equal, maxDiff, firstBadSample: firstBad, error: got.error || null };
      results.push(row);
      if (onStep) onStep(row);
    }
    return { pointSec: P / sr, startSample: P, captureSamples: N, refHash, rounds, results,
      allEqual: results.every((x) => x.equal && x.hash === refHash),
      // 跳轉當下時鐘讀數應該就是 P（或因輸出延遲剛開始走、在 20ms 以內）
      clockConsistent: results.every((x) => x.clockAtJump >= P && x.clockAtJump - P <= sr * 0.02),
      viewConsistent: results.every((x) => JSON.stringify(x.view) === JSON.stringify(results[0].view)) };
  }
}

window.AudioEngine = AudioEngine;
window.fnv1a = fnv1a;

// 小克版 MV 編輯器：音訊時鐘
// 播放器直接以「整數樣本索引」輸出母帶 PCM——不經 decodeAudioData、不重新取樣、
// 不做插值。同一個樣本位置，永遠輸出同一串樣本。
// 時鐘 = 播放器回報的錨點（第幾個 frame 開始播第幾個樣本）＋ AudioContext 的硬體時間。

class XkPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chans = null;
    this.len = 0;
    this.pos = 0;
    this.playing = false;
    this.pending = null;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'load') {
        this.chans = m.chans;
        this.len = m.length;
        this.pos = 0;
        this.playing = false;
      } else if (m.type === 'seek') {
        this.pending = m;
      }
    };
  }
  process(inputs, outputs) {
    const out = outputs[0];
    const n = out[0].length;
    if (this.pending) {
      const m = this.pending;
      this.pending = null;
      this.pos = Math.max(0, Math.min(this.len, m.pos | 0));
      this.playing = !!m.play && this.pos < this.len;
      // 錨點：這個 render quantum 的第一個 frame 播的正是 this.pos
      this.port.postMessage({ type: 'anchor', id: m.id, frame: currentFrame, pos: this.pos, playing: this.playing });
    }
    if (!this.chans || !this.playing) {
      for (const ch of out) ch.fill(0);
      return true;
    }
    const pos = this.pos;
    const avail = Math.min(n, this.len - pos);
    for (let c = 0; c < out.length; c++) {
      const src = this.chans[Math.min(c, this.chans.length - 1)];
      const dst = out[c];
      for (let i = 0; i < avail; i++) dst[i] = src[pos + i];
      for (let i = avail; i < n; i++) dst[i] = 0;
    }
    this.pos = pos + avail;
    if (this.pos >= this.len) {
      this.playing = false;
      this.port.postMessage({ type: 'ended', frame: currentFrame + avail, pos: this.pos });
    }
    return true;
  }
}

// 監聽器：串在播放器和喇叭之間，連續記錄「實際送往輸出的樣本」。
// 自我測試從這裡取樣，比對母帶——驗的是真正播出去的聲音，不是播放器自己說的話。
class XkTap extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const ch = (options.processorOptions && options.processorOptions.channels) || 2;
    this.cap = (options.processorOptions && options.processorOptions.capacity) || sampleRate * 6;
    this.ring = [];
    for (let c = 0; c < ch; c++) this.ring.push(new Float32Array(this.cap));
    this.firstFrame = -1;
    this.valid = new Float64Array(Math.ceil(this.cap / 128) + 2).fill(-1);
    this.requests = [];
    this.port.onmessage = (e) => {
      if (e.data.type === 'grab') this.requests.push(e.data);
    };
  }
  process(inputs, outputs) {
    const inp = inputs[0];
    const out = outputs[0];
    const n = out[0].length;
    // 以全域 currentFrame 定位（引擎可能跳過某些 quantum 不呼叫 process，不能自己數）
    const f0 = currentFrame;
    for (let c = 0; c < out.length; c++) {
      const src = inp[c] || inp[0];
      const dst = out[c];
      const ring = this.ring[Math.min(c, this.ring.length - 1)];
      for (let i = 0; i < n; i++) {
        const v = src ? src[i] : 0;
        dst[i] = v;
        ring[(f0 + i) % this.cap] = v;
      }
    }
    if (this.firstFrame < 0) this.firstFrame = f0;
    // 記錄哪些 quantum 真的有寫入，避免拿到沒寫過的舊資料
    this.valid[(f0 / n | 0) % this.valid.length] = f0;
    const endFrame = f0 + n;
    if (this.requests.length) {
      const keep = [];
      for (const r of this.requests) {
        const from = r.frame, to = r.frame + r.length;
        if (to > endFrame) { keep.push(r); continue; }
        let error = null;
        if (from < endFrame - this.cap || from < this.firstFrame) error = 'expired';
        for (let q = Math.floor(from / n) * n; !error && q < to; q += n) if (this.valid[(q / n | 0) % this.valid.length] !== q) error = 'gap';
        if (error) { this.port.postMessage({ type: 'grabbed', id: r.id, error }); continue; }
        const data = this.ring.map((ring) => {
          const a = new Float32Array(r.length);
          for (let i = 0; i < r.length; i++) a[i] = ring[(from + i) % this.cap];
          return a;
        });
        this.port.postMessage({ type: 'grabbed', id: r.id, data }, data.map((a) => a.buffer));
      }
      this.requests = keep;
    }
    return true;
  }
}

registerProcessor('xk-player', XkPlayer);
registerProcessor('xk-tap', XkTap);

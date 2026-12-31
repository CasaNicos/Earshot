/*
 * Audio worklets (run on the audio thread).
 *
 *  capture  - takes the microphone at the device rate, produces 20 ms frames of
 *             16 kHz 16-bit mono and reports each frame's loudness.
 *  playback - one per nearby driver. A small jitter buffer that turns incoming
 *             16 kHz frames back into a steady stream at the device rate.
 */
const NET_RATE = 16000;
const FRAME = 320; // 20 ms

class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / NET_RATE;
    this.phase = 0;
    this.acc = 0;
    this.accN = 0;
    this.frame = new Int16Array(FRAME);
    this.n = 0;
    this.sumSq = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i];
      this.accN++;
      this.phase += 1;
      if (this.phase >= this.ratio) {
        this.phase -= this.ratio;
        const v = this.acc / this.accN;
        this.acc = 0;
        this.accN = 0;
        this.sumSq += v * v;
        this.frame[this.n++] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
        if (this.n === FRAME) {
          const out = this.frame.slice();
          this.port.postMessage({ pcm: out.buffer, rms: Math.sqrt(this.sumSq / FRAME) }, [out.buffer]);
          this.n = 0;
          this.sumSq = 0;
        }
      }
    }
    return true;
  }
}

class PlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.cur = null;
    this.pos = 0;
    this.buffered = 0; // samples at NET_RATE waiting to be played
    this.playing = false;
    this.step = NET_RATE / sampleRate;
    this.target = 0.08; // seconds buffered before playback starts
    this.underrunAt = -1;
    this.lastGoodAt = 0;
    this.port.onmessage = (e) => {
      const f = new Float32Array(e.data);
      this.queue.push(f);
      this.buffered += f.length;
      // A frame arriving right after we ran dry means the network was late, not that
      // the speaker stopped: hold a little more next time.
      if (!this.playing && this.underrunAt >= 0 && currentTime - this.underrunAt < 0.15) {
        this.target = Math.min(0.26, this.target + 0.02);
        this.underrunAt = -1;
        this.lastGoodAt = currentTime;
      }
      // Never let latency build up: skip ahead if far too much is queued.
      const max = NET_RATE * (this.target + 0.3);
      while (this.buffered > max && this.queue.length > 1) this.buffered -= this.queue.shift().length;
    };
  }

  process(inputs, outputs) {
    const out = outputs[0][0];
    if (!this.playing) {
      if (this.buffered < NET_RATE * this.target) return true;
      this.playing = true;
    }
    if (currentTime - this.lastGoodAt > 12 && this.target > 0.06) {
      this.target -= 0.01;
      this.lastGoodAt = currentTime;
    }
    let cur = this.cur;
    let pos = this.pos;
    for (let i = 0; i < out.length; i++) {
      while (cur && pos >= cur.length) {
        pos -= cur.length;
        this.buffered -= cur.length;
        cur = this.queue.shift() || null;
      }
      if (!cur) {
        cur = this.queue.shift() || null;
        if (!cur) {
          this.playing = false;
          this.underrunAt = currentTime;
          this.buffered = 0;
          pos = 0;
          break;
        }
      }
      const i0 = pos | 0;
      const a = cur[i0];
      const b = i0 + 1 < cur.length ? cur[i0 + 1] : this.queue.length ? this.queue[0][0] : a;
      out[i] = a + (b - a) * (pos - i0);
      pos += this.step;
    }
    this.cur = cur;
    this.pos = pos;
    return true;
  }
}

registerProcessor('earshot-capture', CaptureProcessor);
registerProcessor('earshot-playback', PlaybackProcessor);

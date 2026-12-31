/*
 * The audio engine.
 *
 *   microphone -> filters -> capture worklet -> voice gate -> onFrame(pcm)   (uplink)
 *   frames from a driver -> playback worklet -> muffling filter -> distance gain
 *                         -> 3D panner (headphones) or stereo panner (speakers) -> limiter -> out
 *
 * Positions are given in the listener's own frame: `right` and `fwd` in metres,
 * so "left is left" no matter which way the car points.
 */

const NEAR_FULL = 10; // metres: full volume inside this distance

export function distanceGain(d, range) {
  if (d <= NEAR_FULL) return 1;
  if (d >= range) return 0;
  return Math.pow(1 - (d - NEAR_FULL) / (range - NEAR_FULL), 1.5);
}

export class AudioEngine {
  cues = []; // which cues were played, newest last (lets the tests listen in)
  voiceStyle = 'natural';

  constructor() {
    this.ctx = null;
    this.peers = new Map();
    this.output = '3d'; // '3d' (headphones, HRTF) | 'stereo' (car or phone speakers)
    this.micMode = 'open'; // 'open' (voice activated) | 'ptt'
    this.muted = false;
    this.pttDown = false;
    this.sensitivity = 0.5;
    this.listenOnly = false;
    this.micError = '';
    this.onFrame = null; // (ArrayBuffer of Int16) => void
    this.micLevel = 0;
    this.talking = false;
    this.framesSent = 0;
    this.framesPlayed = 0;
    this._noise = 0.004;
    this._hang = 0;
    this._pre = [];
    this._pttTail = 0;
  }

  get running() {
    return Boolean(this.ctx);
  }

  async start({ output, micMode, sensitivity } = {}) {
    if (this.ctx) return;
    if (output) this.output = output;
    if (micMode) this.micMode = micMode;
    if (sensitivity != null) this.sensitivity = sensitivity;

    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx({ latencyHint: 'interactive' });
    this.ctx = ctx;
    // iOS: say up front that we both play and record, so the silent switch does not mute us.
    try {
      if (navigator.audioSession) navigator.audioSession.type = 'play-and-record';
    } catch {
      /* not supported */
    }
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    await ctx.audioWorklet.addModule('js/worklets.js');

    this.master = ctx.createGain();
    this.master.gain.value = 2.2; // voices arrive quiet; the limiter below catches the peaks
    this.limiter = ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -10;
    this.limiter.knee.value = 6;
    this.limiter.ratio.value = 12;
    this.limiter.attack.value = 0.003;
    this.limiter.release.value = 0.15;
    this.master.connect(this.limiter).connect(ctx.destination);

    // Left / right meters, used by the sound check and by the automated tests.
    const split = ctx.createChannelSplitter(2);
    this.limiter.connect(split);
    this.meterL = ctx.createAnalyser();
    this.meterR = ctx.createAnalyser();
    this.meterL.fftSize = this.meterR.fftSize = 2048;
    split.connect(this.meterL, 0);
    split.connect(this.meterR, 1);

    await this._startMic();
    this._resume = () => {
      if (this.ctx && this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
    };
    document.addEventListener('visibilitychange', this._resume);
    document.addEventListener('pointerdown', this._resume);
  }

  async _startMic() {
    const ctx = this.ctx;
    this.listenOnly = false;
    this.micError = '';
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('This browser does not allow microphone access on this page.');
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        video: false,
      });
      const src = ctx.createMediaStreamSource(this.stream);
      const hp = ctx.createBiquadFilter(); // road rumble
      hp.type = 'highpass';
      hp.frequency.value = 120;
      const lp = ctx.createBiquadFilter(); // anti-alias before 16 kHz
      lp.type = 'lowpass';
      lp.frequency.value = 7000;
      this.capture = new AudioWorkletNode(ctx, 'earshot-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      const sink = ctx.createGain();
      sink.gain.value = 0;
      src.connect(hp).connect(lp).connect(this.capture).connect(sink).connect(ctx.destination);
      this.capture.port.onmessage = (e) => this._onCapture(e.data.pcm, e.data.rms);
      this._micNodes = [src, hp, lp, sink];
      // A phone call or Siri can end the microphone track. Pick it back up when that happens.
      const track = this.stream.getAudioTracks()[0];
      if (track) {
        track.addEventListener('ended', () => {
          if (!this.ctx || this.stream == null) return;
          for (const n of this._micNodes || []) n.disconnect();
          setTimeout(() => this.ctx && this._startMic(), 800);
        });
      }
    } catch (err) {
      this.listenOnly = true;
      this.micError = err && err.name === 'NotAllowedError' ? 'Microphone permission was denied.' : (err && err.message) || 'No microphone available.';
      try {
        if (navigator.audioSession) navigator.audioSession.type = 'playback';
      } catch {
        /* not supported */
      }
    }
  }

  /* The voice gate: decide whether this 20 ms frame goes out. */
  _onCapture(pcm, rms) {
    this.micLevel = this.micLevel * 0.6 + Math.min(1, rms * 9) * 0.4;
    let open = false;
    if (this.muted) {
      this._hang = 0;
      this._pre.length = 0;
    } else if (this.micMode === 'ptt') {
      if (this.pttDown) this._pttTail = 8;
      else if (this._pttTail > 0) this._pttTail--;
      open = this.pttDown || this._pttTail > 0;
    } else {
      // voice activated: follow the background noise, open when clearly above it
      if (rms < this._noise) this._noise = this._noise * 0.7 + rms * 0.3;
      else this._noise += (rms - this._noise) * 0.004;
      const floor = 0.03 - this.sensitivity * 0.025; // 0.03 (least sensitive) .. 0.005
      const speech = rms > Math.max(floor, this._noise * 3.2);
      if (speech) this._hang = 24;
      else if (this._hang > 0) this._hang--;
      open = this._hang > 0;
      if (!open) {
        this._pre.push(pcm);
        if (this._pre.length > 4) this._pre.shift();
      }
    }
    if (open && this.onFrame) {
      // send the few frames from just before the gate opened so word starts are not clipped
      while (this._pre.length) {
        this.onFrame(this._pre.shift());
        this.framesSent++;
      }
      this.onFrame(pcm);
      this.framesSent++;
    }
    this.talking = open;
  }

  setMuted(m) {
    this.muted = m;
    if (m) this.talking = false;
  }

  setPtt(down) {
    this.pttDown = down;
  }

  setMicMode(mode) {
    this.micMode = mode;
    this._hang = 0;
    this._pttTail = 0;
    this._pre.length = 0;
  }

  setOutput(mode) {
    if (mode === this.output) return;
    this.output = mode;
    for (const p of this.peers.values()) this._wirePanner(p);
  }

  _wirePanner(p) {
    const ctx = this.ctx;
    if (p.pan) {
      p.gain.disconnect();
      p.pan.disconnect();
    }
    if (this.output === '3d') {
      const pan = ctx.createPanner();
      pan.panningModel = 'HRTF';
      pan.distanceModel = 'inverse';
      pan.rolloffFactor = 0; // we do distance ourselves
      pan.refDistance = 1;
      p.pan = pan;
    } else {
      p.pan = ctx.createStereoPanner();
    }
    p.gain.connect(p.pan).connect(this.master);
    p.applied = null;
  }

  _peer(sid) {
    let p = this.peers.get(sid);
    if (p || !this.ctx) return p;
    const ctx = this.ctx;
    p = { sid, volume: 1, applied: null, lastFrameAt: 0, level: 0 };
    p.node = new AudioWorkletNode(ctx, 'earshot-playback', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] });
    p.filter = ctx.createBiquadFilter();
    p.filter.type = 'lowpass';
    p.filter.frequency.value = 8000;
    p.filter.Q.value = 0.5;
    // high-pass: out of the way for natural sound, raised for the narrow "CB radio" sound
    p.hp = ctx.createBiquadFilter();
    p.hp.type = 'highpass';
    p.hp.Q.value = 0.7;
    p.hp.frequency.value = this.voiceStyle === 'cb' ? 420 : 20;
    p.gain = ctx.createGain();
    p.gain.gain.value = 0;
    p.node.connect(p.hp).connect(p.filter).connect(p.gain);
    this._wirePanner(p);
    this.peers.set(sid, p);
    return p;
  }

  /* A 20 ms frame of someone's voice arrived. */
  playFrame(sid, int16) {
    const p = this._peer(sid);
    if (!p) return;
    const f = new Float32Array(int16.length);
    let sum = 0;
    for (let i = 0; i < int16.length; i++) {
      const v = int16[i] / 32768;
      f[i] = v;
      sum += v * v;
    }
    p.level = Math.min(1, Math.sqrt(sum / int16.length) * 8);
    p.lastFrameAt = performance.now();
    p.node.port.postMessage(f.buffer, [f.buffer]);
    this.framesPlayed++;
  }

  /* Where a driver is relative to the listener, and how far they may be heard. */
  updatePeer(sid, { right, fwd, range, audible, volume = 1, unplaced = false }) {
    const p = this._peer(sid);
    if (!p) return;
    const t = this.ctx.currentTime;
    // unplaced: a driver who hides their location. The voice sits in the centre at one
    // fixed, middling level, so neither side nor loudness says where they are.
    if (unplaced) {
      right = 0;
      fwd = range * 0.4;
    }
    const dist = Math.hypot(right, fwd);
    const az = Math.atan2(right, fwd); // 0 = straight ahead, + = to the right
    // GPS is only good to a few metres: when someone is right next to you their
    // direction is noise, so bring the voice to the centre.
    const spread = unplaced ? 0 : Math.min(1, Math.max(0, (dist - 3) / 7));
    const behind = Math.max(0, -Math.cos(az)) * spread;
    let g = audible ? distanceGain(dist, range) * volume : 0;
    const far = Math.min(1, dist / Math.max(1, range));
    let cutoff = 9000 - 7000 * Math.pow(far, 0.8); // distance takes the highs away
    if (this.output === '3d') {
      const x = Math.sin(az) * spread;
      const z = -(Math.cos(az) * spread + (1 - spread));
      if (p.pan.positionX) {
        p.pan.positionX.setTargetAtTime(x, t, 0.06);
        p.pan.positionZ.setTargetAtTime(z, t, 0.06);
      } else p.pan.setPosition(x, 0, z);
      cutoff *= 1 - 0.3 * behind;
    } else {
      // Speakers cannot place a sound behind you, so behind = a little quieter and duller.
      p.pan.pan.setTargetAtTime(Math.sin(az) * spread * 0.92, t, 0.06);
      cutoff *= 1 - 0.55 * behind;
      g *= 1 - 0.25 * behind;
    }
    if (this.voiceStyle === 'cb') cutoff = Math.min(cutoff, 2700); // a radio speaker has no highs
    p.gain.gain.setTargetAtTime(g, t, 0.08);
    p.filter.frequency.setTargetAtTime(Math.max(900, cutoff), t, 0.08);
    p.applied = { az, dist, gain: g, cutoff, pan: Math.sin(az) * spread };
  }

  setPeerVolume(sid, v) {
    const p = this.peers.get(sid);
    if (p) p.volume = v;
  }

  removePeer(sid) {
    const p = this.peers.get(sid);
    if (!p) return;
    this.peers.delete(sid);
    try {
      p.node.disconnect();
      p.filter.disconnect();
      p.gain.disconnect();
      p.pan.disconnect();
    } catch {
      /* already gone */
    }
  }

  /* Is this driver's voice coming through right now? (for the radar pulse) */
  peerLevel(sid) {
    const p = this.peers.get(sid);
    if (!p || performance.now() - p.lastFrameAt > 250) return 0;
    return p.level;
  }

  /* A soft two-note cue from the side a driver is on: rising = came into earshot, falling = left it.
     Lets you know who is around without looking at the screen. */
  /* 'natural' or 'cb': the narrow, mid-heavy sound of a CB radio speaker. */
  setVoiceStyle(style) {
    this.voiceStyle = style === 'cb' ? 'cb' : 'natural';
    if (!this.ctx) return;
    for (const p of this.peers.values()) p.hp.frequency.setTargetAtTime(this.voiceStyle === 'cb' ? 420 : 20, this.ctx.currentTime, 0.05);
  }

  /* Short tones, placed left or right: 'in' / 'out' (a driver arrives or leaves),
     'alert' (road report ahead), 'signal' (a driver sent you a signal), 'roger' (CB end-of-talk beep). */
  cue(kind, pan = 0) {
    if (!this.ctx) return;
    const ctx = this.ctx;
    const t = ctx.currentTime + 0.02;
    this.cues.push(kind);
    if (this.cues.length > 30) this.cues.shift();
    const notes = { in: [660, 880], out: [660, 494], alert: [880, 880, 1175], signal: [784, 988], roger: [1250], sos: [988, 740, 988, 740, 988] }[kind] || [660];
    const p = ctx.createStereoPanner();
    p.pan.value = Math.max(-1, Math.min(1, pan));
    p.connect(this.limiter);
    notes.forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      const at = t + i * 0.11;
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(0.09, at + 0.015);
      g.gain.exponentialRampToValueAtTime(0.001, at + 0.16);
      o.connect(g).connect(p);
      o.start(at);
      o.stop(at + 0.18);
    });
  }

  /* Sound check: a short tone on the left, then on the right. */
  async soundCheck() {
    if (!this.ctx) return;
    const ctx = this.ctx;
    const beep = (pan, at, freq) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      const p = ctx.createStereoPanner();
      o.frequency.value = freq;
      p.pan.value = pan;
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(0.25, at + 0.03);
      g.gain.setValueAtTime(0.25, at + 0.3);
      g.gain.linearRampToValueAtTime(0, at + 0.4);
      o.connect(g).connect(p).connect(this.limiter);
      o.start(at);
      o.stop(at + 0.45);
    };
    const t = ctx.currentTime + 0.05;
    beep(-1, t, 520);
    beep(1, t + 0.7, 660);
  }

  /* Output loudness per ear, 0..1 (tests and diagnostics). */
  outputLevels() {
    if (!this.meterL) return { left: 0, right: 0 };
    const rms = (an) => {
      const buf = new Float32Array(an.fftSize);
      an.getFloatTimeDomainData(buf);
      let s = 0;
      for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
      return Math.sqrt(s / buf.length);
    };
    return { left: rms(this.meterL), right: rms(this.meterR) };
  }

  async stop() {
    if (!this.ctx) return;
    document.removeEventListener('visibilitychange', this._resume);
    document.removeEventListener('pointerdown', this._resume);
    for (const sid of [...this.peers.keys()]) this.removePeer(sid);
    if (this.stream) for (const tr of this.stream.getTracks()) tr.stop();
    this.stream = null;
    this.capture = null;
    const ctx = this.ctx;
    this.ctx = null;
    this.meterL = this.meterR = null;
    this.talking = false;
    this.micLevel = 0;
    await ctx.close().catch(() => {});
  }
}

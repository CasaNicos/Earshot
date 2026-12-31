/*
 * Connection to the Earshot server.
 *
 * Normal transport: one WebSocket (JSON text for control, binary for voice).
 * Fallback: HTTP streaming, for phones that refuse a WebSocket to a test certificate.
 * Reconnects by itself; the app re-sends hello / join when 'open' fires again.
 */
export class Net {
  constructor() {
    this.handlers = {};
    this.status = 'offline'; // 'connecting' | 'online' | 'offline'
    this.transport = '';
    this.ping = null;
    this._retry = 0;
    this._wsFailures = 0;
    this._closed = false;
    this._conn = null;
    // add ?transport=http to the address to force the fallback (for testing it)
    this._forceHttp = new URLSearchParams(location.search).get('transport') === 'http';
  }

  on(type, fn) {
    (this.handlers[type] ||= []).push(fn);
  }

  _emit(type, arg) {
    for (const fn of this.handlers[type] || []) fn(arg);
  }

  _setStatus(s) {
    if (this.status === s) return;
    this.status = s;
    this._emit('status', s);
  }

  connect() {
    this._closed = false;
    this._open();
    clearInterval(this._pingTimer);
    this._pingTimer = setInterval(() => {
      if (this.status === 'online') this.send({ t: 'ping', ts: performance.now() });
    }, 2000);
  }

  _open() {
    if (this._closed) return;
    this._setStatus('connecting');
    if (this._forceHttp || this._wsFailures >= 2) this._openHttp();
    else this._openWs();
  }

  _scheduleRetry() {
    if (this._closed) return;
    this._conn = null;
    this.ping = null;
    this._setStatus('offline');
    const delay = Math.min(5000, 400 * 2 ** this._retry++);
    clearTimeout(this._retryTimer);
    this._retryTimer = setTimeout(() => this._open(), delay);
  }

  _onOpen(kind) {
    this.transport = kind;
    this._retry = 0;
    this._setStatus('online');
    this._emit('open');
  }

  _onText(text) {
    let m;
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    if (m.t === 'pong') {
      this.ping = Math.round(performance.now() - m.ts);
      return;
    }
    this._emit('msg', m);
  }

  _onBinary(buf) {
    // [u16 sid][int16 pcm...]
    if (buf.byteLength < 4) return;
    const sid = new DataView(buf).getUint16(0, true);
    this._emit('audio', { sid, pcm: new Int16Array(buf.slice(2)) });
  }

  /* ---- WebSocket ---- */
  _openWs() {
    let opened = false;
    let done = false;
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.binaryType = 'arraybuffer';
    const fail = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!opened) this._wsFailures++;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      if (this._conn === conn || !opened) this._scheduleRetry();
    };
    const timer = setTimeout(() => !opened && fail(), 4000);
    const conn = {
      sendText: (s) => ws.readyState === 1 && ws.send(s),
      sendBinary: (b) => ws.readyState === 1 && ws.bufferedAmount < 64000 && ws.send(b),
      close: () => ws.close(),
    };
    ws.onopen = () => {
      opened = true;
      clearTimeout(timer);
      this._conn = conn;
      this._wsFailures = 0;
      this._onOpen('websocket');
    };
    ws.onmessage = (e) => (typeof e.data === 'string' ? this._onText(e.data) : this._onBinary(e.data));
    ws.onclose = fail;
    ws.onerror = fail;
  }

  /* ---- HTTP streaming fallback ---- */
  async _openHttp() {
    const abort = new AbortController();
    let alive = true;
    const queue = [];
    let posting = false;
    let key = '';
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const die = () => {
      if (!alive) return;
      alive = false;
      abort.abort();
      this._wsFailures = 1; // give WebSocket one more chance next time round
      this._scheduleRetry();
    };
    const flush = async () => {
      if (posting || !queue.length || !alive) return;
      posting = true;
      const parts = queue.splice(0, queue.length);
      let total = 0;
      for (const p of parts) total += 5 + p.body.byteLength;
      const out = new Uint8Array(total);
      const dv = new DataView(out.buffer);
      let off = 0;
      for (const p of parts) {
        dv.setUint32(off, p.body.byteLength, true);
        out[off + 4] = p.kind;
        out.set(p.body, off + 5);
        off += 5 + p.body.byteLength;
      }
      try {
        const r = await fetch('/t/up?k=' + key, { method: 'POST', body: out, signal: abort.signal });
        if (!r.ok) throw new Error('upload refused');
      } catch {
        die();
      }
      posting = false;
      if (queue.length) flush();
    };
    const push = (kind, body) => {
      if (queue.length > 200) return; // hopelessly behind: drop
      queue.push({ kind, body });
      if (!posting) setTimeout(flush, 30);
    };
    const conn = {
      sendText: (s) => push(0, enc.encode(s)),
      sendBinary: (b) => push(1, new Uint8Array(b)),
      close: () => {
        alive = false;
        abort.abort();
      },
    };
    try {
      key = (await (await fetch('/t/open', { method: 'POST', signal: abort.signal })).json()).k;
      const res = await fetch('/t/down?k=' + key, { signal: abort.signal });
      if (!res.ok || !res.body) throw new Error('no stream');
      this._conn = conn;
      this._onOpen('http-stream');
      const reader = res.body.getReader();
      let buf = new Uint8Array(0);
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const joined = new Uint8Array(buf.length + value.length);
        joined.set(buf);
        joined.set(value, buf.length);
        buf = joined;
        let off = 0;
        while (buf.length - off >= 5) {
          const len = new DataView(buf.buffer, buf.byteOffset + off, 4).getUint32(0, true);
          if (buf.length - off < 5 + len) break;
          const kind = buf[off + 4];
          const body = buf.slice(off + 5, off + 5 + len);
          off += 5 + len;
          if (kind === 0) this._onText(dec.decode(body));
          else if (kind === 1) this._onBinary(body.buffer);
        }
        buf = buf.slice(off);
      }
      die();
    } catch {
      if (alive) die();
    }
  }

  send(obj) {
    if (this._conn && this.status === 'online') this._conn.sendText(JSON.stringify(obj));
  }

  sendAudio(buffer) {
    if (this._conn && this.status === 'online') this._conn.sendBinary(buffer);
  }

  close() {
    this._closed = true;
    clearTimeout(this._retryTimer);
    clearInterval(this._pingTimer);
    if (this._conn) this._conn.close();
    this._conn = null;
    this._setStatus('offline');
  }
}

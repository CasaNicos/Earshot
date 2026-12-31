'use strict';
/*
 * Talk to the app's WebView from this machine, over adb and the Chrome DevTools protocol.
 * (Debug builds only: they switch WebView debugging on.)
 *
 *   node scripts/webview.js 'window.__earshotNative.state()'     evaluate and print as JSON
 *
 * As a module:  const { connect } = require('./webview');  const wv = await connect();
 *               await wv.eval('1 + 1');  wv.close();
 */
const { execFileSync } = require('child_process');
const http = require('http');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', '..');
const WebSocket = require(path.join(ROOT, 'node_modules', 'ws'));
const PKG = 'app.earshot.android';
const PORT = Number(process.env.EARSHOT_DEVTOOLS_PORT) || 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function adb(args, opts = {}) {
  const env = { ...process.env };
  if (process.env.EARSHOT_TOOLCHAIN) env.HOME = path.join(process.env.EARSHOT_TOOLCHAIN, 'android-user', 'adb-home');
  return execFileSync('adb', args, { env, encoding: 'utf8', timeout: opts.timeout || 240000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(err);
          }
        });
      })
      .on('error', reject);
  });
}

/* Find the app's process, forward its DevTools socket, and attach to the page. */
async function connect({ wait = 180000 } = {}) {
  const end = Date.now() + wait;
  let lastErr = null;
  while (Date.now() < end) {
    try {
      const pid = adb(['shell', 'pidof', PKG]).split(/\s+/)[0];
      if (!pid) throw new Error('app is not running');
      adb(['forward', `tcp:${PORT}`, `localabstract:webview_devtools_remote_${pid}`]);
      const targets = await getJson(`http://127.0.0.1:${PORT}/json/list`);
      const target = targets.find((t) => t.type === 'page' && /^https?:/.test(t.url)) || targets.find((t) => t.type === 'page');
      if (!target) throw new Error('no page in the WebView yet');
      const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      let seq = 0;
      const waiting = new Map();
      ws.on('message', (data) => {
        const m = JSON.parse(String(data));
        if (m.id && waiting.has(m.id)) {
          const { resolve, reject } = waiting.get(m.id);
          waiting.delete(m.id);
          if (m.error) reject(new Error(m.error.message));
          else resolve(m.result);
        }
      });
      // if the page's process dies the socket closes: fail whatever was waiting instead of hanging
      ws.on('close', () => {
        for (const { reject } of waiting.values()) reject(new Error('the WebView closed the DevTools connection (page process gone?)'));
        waiting.clear();
      });
      ws.on('error', () => {});
      const send = (method, params = {}, timeout = 180000) =>
        new Promise((resolve, reject) => {
          if (ws.readyState !== WebSocket.OPEN) return reject(new Error('DevTools connection is closed'));
          const id = ++seq;
          const timer = setTimeout(() => {
            waiting.delete(id);
            reject(new Error('no answer from the page in ' + timeout / 1000 + ' s'));
          }, timeout);
          waiting.set(id, { resolve: (v) => (clearTimeout(timer), resolve(v)), reject: (e) => (clearTimeout(timer), reject(e)) });
          ws.send(JSON.stringify({ id, method, params }));
        });
      const evaluate = async (expression) => {
        const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result.value;
      };
      const waitFor = async (expression, timeout = 120000, what = expression) => {
        const stop = Date.now() + timeout;
        for (;;) {
          const v = await evaluate(expression).catch(() => null);
          if (v) return v;
          if (Date.now() > stop) throw new Error('timed out waiting for: ' + what);
          await sleep(500);
        }
      };
      return { pid, url: target.url, send, eval: evaluate, waitFor, close: () => ws.close() };
    } catch (err) {
      lastErr = err;
      await sleep(2000);
    }
  }
  throw new Error('could not reach the WebView: ' + (lastErr && lastErr.message));
}

module.exports = { connect, adb, sleep, PKG };

if (require.main === module) {
  (async () => {
    const wv = await connect({ wait: 30000 });
    try {
      console.log(JSON.stringify(await wv.eval(process.argv[2] || 'location.href'), null, 2));
    } finally {
      wv.close();
    }
  })().catch((err) => {
    console.error(String(err.message || err));
    process.exit(1);
  });
}

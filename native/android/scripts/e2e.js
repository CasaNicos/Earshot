'use strict';
/*
 * End-to-end test of the Android app on the emulator, against a private copy of the server.
 *
 *   . native/android/env.sh
 *   scripts/emulator.sh                       boot the headless phone (slow without KVM)
 *   node scripts/e2e.js                       run every step in order
 *   node scripts/e2e.js join screenoff        run only the named steps (the app keeps its state)
 *
 * Steps: install launch permissions onboard join screenoff mediakey gps leave
 *
 * What plays which part:
 *   - the app on the emulator is the phone under test; its page is inspected over DevTools
 *     (scripts/webview.js), its screen is driven with real taps (scripts/ui.py);
 *   - a headless Chrome on this machine is a second driver, "Peer", with a fake microphone that
 *     plays a recorded voice, so there is real voice to receive and somebody to hear ours;
 *   - the server is a private copy on port 8611 with a throwaway store. The phone reaches it as
 *     http://localhost:8611 through "adb reverse" (localhost counts as a secure page, so the
 *     microphone is allowed).
 *
 * Without KVM the emulator is 20-50 times slower than a phone. Every wait here is generous.
 */
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { connect, adb, sleep, PKG } = require('./webview');

const ROOT = path.join(__dirname, '..', '..', '..');
const APK = path.join(__dirname, '..', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
const PORT = Number(process.env.EARSHOT_TEST_PORT) || 8611;
const SERVER = `http://localhost:${PORT}`;
const SCREEN_OFF_SECONDS = Number(process.env.EARSHOT_SCREEN_OFF_SECONDS) || 90;
const CHROME = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));

let passes = 0;
let failures = 0;
function check(name, cond, detail = '') {
  if (cond) passes++;
  else failures++;
  console.log(`  ${cond ? 'ok   ' : 'FAIL '} ${name}${detail ? '  [' + detail + ']' : ''}`);
  return Boolean(cond);
}
const note = (text) => console.log(`        ${text}`);

function ui(...args) {
  try {
    return execFileSync('python3', [path.join(__dirname, 'ui.py'), ...args], { encoding: 'utf8', timeout: 600000 }).trim();
  } catch (err) {
    return String(err.stdout || err.message).trim();
  }
}
const sh = (cmd, timeout) => adb(['shell', cmd], { timeout });
const tryAdb = (cmd) => {
  try {
    return sh(cmd);
  } catch (err) {
    return String(err.stdout || '') + String(err.stderr || '');
  }
};

/* ---------------------------------------------------------------- the server */
let server = null;
async function ensureServer() {
  const up = () => fetch(`${SERVER}/api/health`).then((r) => r.ok, () => false);
  if (await up()) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'earshot-android-'));
  fs.mkdirSync(path.join(tmp, 'photos'));
  server = spawn(process.execPath, [path.join(ROOT, 'server', 'server.js')], {
    env: { ...process.env, EARSHOT_HTTP_PORT: PORT, EARSHOT_HTTPS_PORT: PORT + 1, EARSHOT_STORE_DIR: tmp, EARSHOT_PHOTO_DIR: path.join(tmp, 'photos'), EARSHOT_ADMIN_KEY: 'test-admin-key' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 20 && !(await up()); i++) await sleep(300);
  if (!(await up())) throw new Error('test server did not start');
}

/* ------------------------------------------------------------ the second driver */
let peer = null;
async function ensurePeer() {
  if (peer) return peer;
  const puppeteer = require(path.join(ROOT, 'node_modules', 'puppeteer-core'));
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${path.join(ROOT, 'data', 'voices', 'ray', 'sample.wav')}`,
      '--autoplay-policy=no-user-gesture-required',
      '--no-sandbox',
      '--enable-unsafe-swiftshader',
      '--use-angle=swiftshader',
      '--ignore-gpu-blocklist',
    ],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  await page.goto(`${SERVER}/`, { waitUntil: 'networkidle0' });
  await page.click('#agree');
  await page.click('#btn-start');
  await page.type('#pf-name', 'Peer');
  await page.type('#pf-bio', 'Second driver for the Android test');
  await page.click('#pf-save');
  await page.waitForSelector('#scr-home:not([hidden])');
  await page.waitForFunction(() => document.querySelector('#conn-line span').textContent.startsWith('Connected'), { timeout: 8000 });
  // no demo traffic for the peer: every frame it plays then comes from the phone under test
  await page.evaluate(() => {
    const demo = document.querySelector('#demo');
    if (demo.checked) demo.click();
    window.__earshot.store.settings.range = 300;
  });
  await page.click('#btn-jump');
  await page.waitForFunction(() => window.__earshot.live, { timeout: 15000 });
  // park right beside the phone under test would be ideal; the Test Track starts everyone within 180 m, inside the 300 m range
  peer = { browser, page, stats: () => page.evaluate(() => ({ sent: window.__earshot.audio.framesSent, played: window.__earshot.audio.framesPlayed, peers: [...window.__earshot.live.peers.values()].map((p) => ({ name: p.name, audible: p.audible, dist: Math.round(p.dist) })) })) };
  return peer;
}

/* ---------------------------------------------------------------- phone helpers */
const phoneStats = (wv) =>
  wv.eval(`(() => { const e = window.__earshot, n = window.__earshotNative; const s = n.state(); return {
    live: s.live, label: s.label, count: s.count, muted: s.muted, micMode: s.micMode, listenOnly: s.listenOnly,
    sent: e.audio.framesSent, played: e.audio.framesPlayed, ctx: e.audio.ctx ? e.audio.ctx.state : '-',
    visibility: document.visibilityState, net: e.net.status, transport: e.net.transport || '',
    peers: e.live ? [...e.live.peers.values()].filter((p) => !p.bot).map((p) => ({ name: p.name, audible: p.audible, dist: Math.round(p.dist) })) : [] }; })()`);

const serviceDump = () => tryAdb(`dumpsys activity services ${PKG}/.VoiceService`);
const isForeground = () => /isForeground=true/.test(serviceDump());
const notificationDump = () => tryAdb(`dumpsys notification --noredact | grep -A 40 "pkg=${PKG}"`);
const sessionDump = () => tryAdb('dumpsys media_session');
const screenState = () => (tryAdb('dumpsys power | grep -E "mWakefulness="').match(/mWakefulness=(\w+)/) || [])[1];

/* ------------------------------------------------------------------- the steps */
const steps = {
  async install() {
    console.log('Install');
    note(adb(['install', '-r', APK], { timeout: 900000 }).split('\n').pop());
    sh(`pm clear ${PKG}`);
    adb(['reverse', `tcp:${PORT}`, `tcp:${PORT}`]);
    const info = sh(`dumpsys package ${PKG} | grep -E "versionName|targetSdk" | head -2`);
    check('the debug APK installs', /versionName/.test(info), info.replace(/\s+/g, ' ').trim());
  },

  async launch() {
    console.log('Launch');
    adb(['reverse', `tcp:${PORT}`, `tcp:${PORT}`]);
    sh(`am start -n ${PKG}/.MainActivity`);
    // first run: the app asks where the server is, offering the built-in default
    check('first run asks for the server address', /on screen/.test(ui('wait', 'Where is your Earshot server', '300')));
    const offered = ui('dump').split('\n').find((l) => /setup_address/.test(l)) || '';
    check('the default address is offered', /mason\.tail2fa69c\.ts\.net:8443/.test(offered), (offered.match(/text="([^"]*)"/) || [])[1]);
    // point it at the test server instead (debug builds accept the address on the command line)
    sh(`am start -n ${PKG}/.MainActivity --es server ${SERVER}`);
    const wv = await connect({ wait: 600000 });
    await wv.waitFor('document.readyState === "complete" && Boolean(window.__earshot)', 600000, 'the web client to load');
    const facts = await wv.eval('({ url: location.href, secure: window.isSecureContext, bridge: typeof window.EarshotNative, contract: typeof window.__earshotNative, host: window.__earshotNative && window.__earshotNative.host, ua: navigator.userAgent, speech: "speechSynthesis" in window ? (window.speechSynthesis.native ? "native stand-in" : "built in") : "none", welcome: !document.querySelector("#scr-welcome").hidden })');
    check('the app loads the web client from the test server', facts.url.startsWith(SERVER), facts.url);
    check('the page is a secure context (microphone allowed)', facts.secure === true);
    check('the page sees the EarshotNative bridge', facts.bridge === 'object' && facts.host === true);
    check('the real client with the native contract is loaded', facts.contract === 'object');
    check('first visit shows the welcome screen', facts.welcome === true);
    note(`user agent: ${facts.ua}`);
    note(`speech synthesis in this WebView: ${facts.speech}`);
    wv.close();
  },

  async permissions() {
    console.log('Permissions');
    const granted = () => {
      const d = sh(`dumpsys package ${PKG} | grep -E "android.permission.(RECORD_AUDIO|ACCESS_FINE_LOCATION|POST_NOTIFICATIONS|BLUETOOTH_CONNECT): granted"`);
      const out = {};
      for (const m of d.matchAll(/android\.permission\.(\w+): granted=(\w+)/g)) out[m[1]] = m[2] === 'true';
      return out;
    };
    const before = granted();
    check('nothing is granted before the app asks', !before.RECORD_AUDIO && !before.ACCESS_FINE_LOCATION && !before.POST_NOTIFICATIONS, JSON.stringify(before));
    check('the app explains before Android asks', /on screen/.test(ui('wait', 'Before you drive', '300')));
    note(ui('tap', '^Continue$', '60'));
    // Android now asks for each permission in turn. Tap the allowing answer on every dialog.
    for (let i = 0; i < 6; i++) {
      await sleep(3000);
      const dump = ui('dump');
      if (!/permissioncontroller/.test(dump)) break;
      const question = (dump.match(/text="(Allow [^"]*\?)"/) || [])[1] || '?';
      const tapped = ui('tap', 'permission_allow_foreground_only_button|permission_allow_button', '30');
      note(`${question}  ->  ${tapped}`);
    }
    await sleep(2000);
    const after = granted();
    check('microphone granted through the dialog', after.RECORD_AUDIO === true);
    check('location granted through the dialog', after.ACCESS_FINE_LOCATION === true);
    check('notifications granted through the dialog', after.POST_NOTIFICATIONS === true);
    check('nearby devices (Bluetooth microphones) granted through the dialog', after.BLUETOOTH_CONNECT === true);
  },

  async onboard() {
    console.log('Onboarding (the web client inside the app)');
    const wv = await connect();
    await wv.eval(`document.querySelector('#agree').click(); document.querySelector('#btn-start').click(); true`);
    await wv.waitFor(`document.querySelector('#pf-make') && document.querySelector('#pf-make').options.length > 5`, 120000, 'the profile form');
    await wv.eval(`(() => { const set = (id, v) => { const el = document.querySelector(id); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
      set('#pf-name', 'Android'); set('#pf-bio', 'Testing the native shell'); document.querySelector('#pf-save').click(); return true; })()`);
    await wv.waitFor(`!document.querySelector('#scr-home').hidden`, 120000, 'the home screen');
    await wv.waitFor(`document.querySelector('#conn-line span').textContent.startsWith('Connected')`, 120000, 'the server connection');
    const st = await wv.eval('window.__earshotNative.state()');
    check('a profile exists and the page reports ready', st.ready === true && st.live === false, JSON.stringify({ ready: st.ready, live: st.live, channels: st.channels.length }));
    note(`connection: ${await wv.eval('window.__earshot.net.transport')}`);
    wv.close();
  },

  async join() {
    console.log('Join a room from the phone screen');
    await ensurePeer();
    const wv = await connect();
    check('no foreground service before joining', !isForeground());
    await wv.eval(`window.__earshot.store.settings.range = 300; true`);
    // a real tap on the big button, through the screen
    const tapped = ui('tap', 'Jump into Proximity Chat|Jump in', '120');
    note(tapped);
    if (/not on screen/.test(tapped)) await wv.eval(`document.querySelector('#btn-jump').click(); true`);
    await wv.waitFor('window.__earshotNative.state().live', 300000, 'the room to go live');
    const s = await phoneStats(wv);
    check('the room is live', s.live, `${s.label}, ${s.count} in earshot`);
    check('the microphone opened (not listen-only)', s.listenOnly === false, `audio context ${s.ctx}`);
    let dump = '';
    for (let i = 0; i < 60 && !/isForeground=true/.test(dump); i++) {
      await sleep(2000);
      dump = serviceDump();
    }
    check('the foreground service is running', /isForeground=true/.test(dump));
    const types = (dump.match(/foregroundServiceType=(\S+)|types=(0x[0-9a-f]+)/i) || []).slice(1).find(Boolean) || '';
    note(`service record: ${(dump.match(/.*(isForeground|foregroundId|types=|foregroundServiceType).*/g) || []).map((l) => l.trim()).join(' | ')}`);
    check('service types include microphone, location and media playback', /types=0x0*8a\b|0x8a/i.test(dump) || /microphone.*location|location.*microphone/i.test(dump), types);
    const n = notificationDump();
    const title = (n.match(/android\.title=String \(([^)]*)\)/) || [])[1];
    const text = (n.match(/android\.text=String \(([^)]*)\)/) || [])[1];
    const actions = [...n.matchAll(/\[\d+\] "([^"]+)"/g)].map((m) => m[1]);
    check('the notification shows the room and the count', title === s.label && /in earshot/.test(text || ''), `"${title}" / "${text}"`);
    check('the notification offers Mute and Leave', actions.includes('Mute') && actions.includes('Leave'), actions.join(', '));
    const wake = tryAdb('dumpsys power | grep "earshot:voice"');
    check('a partial wake lock is held', /PARTIAL_WAKE_LOCK/.test(wake), wake.trim().slice(0, 120));
    const sess = sessionDump();
    const mine = sess.split(/\n(?=\s{4}\S.*\n\s+ownerPid)/).find((b) => b.includes(PKG) && /Earshot/.test(b)) || sess;
    check('the media session is active with the room as its title', new RegExp(`active=true`).test(mine) && mine.includes(s.label), (mine.match(/metadata:.*|state=PlaybackState \{state=\w+/g) || []).join(' ').slice(0, 160));
    wv.close();
  },

  async screenoff() {
    console.log(`Voice with the screen off (${SCREEN_OFF_SECONDS} s)`);
    const p = await ensurePeer();
    const wv = await connect();
    // Push-to-talk held open makes the phone send every microphone frame, silent or not
    // (the emulator's microphone is silence, which open mic would rightly not send).
    await wv.eval(`(() => { const e = window.__earshot; e.audio.setMicMode('ptt'); e.audio.setPtt(true); return true; })()`);
    await sleep(4000);
    if (screenState() !== 'Asleep') sh('input keyevent 26');
    for (let i = 0; i < 30 && screenState() !== 'Asleep'; i++) await sleep(1000);
    check('the screen is off', screenState() === 'Asleep', `wakefulness ${screenState()}`);
    await sleep(5000);
    const a0 = await phoneStats(wv);
    const b0 = await p.stats();
    const t0 = Date.now();
    const samples = [];
    while (Date.now() - t0 < SCREEN_OFF_SECONDS * 1000) {
      await sleep(15000);
      const a = await phoneStats(wv);
      const b = await p.stats();
      samples.push({ t: Math.round((Date.now() - t0) / 1000), phoneSent: a.sent, phonePlayed: a.played, peerPlayed: b.played, peerSent: b.sent, vis: a.visibility, ctx: a.ctx, awake: screenState() });
      note(JSON.stringify(samples[samples.length - 1]));
    }
    const a1 = await phoneStats(wv);
    const b1 = await p.stats();
    const secs = (Date.now() - t0) / 1000;
    check('the screen stayed off the whole time', samples.every((s) => s.awake === 'Asleep'));
    check('the room stayed live and connected', a1.live && a1.net === 'online', `${a1.label}, net ${a1.net}`);
    const grew = (key) => samples.every((s, i) => i === 0 || s[key] > samples[i - 1][key]);
    check('the phone kept receiving voice, in every 15 s window', grew('phonePlayed') && a1.played > a0.played, `${a1.played - a0.played} frames played in ${Math.round(secs)} s`);
    check('the phone kept sending microphone frames, in every 15 s window', grew('phoneSent') && a1.sent > a0.sent, `${a1.sent - a0.sent} frames sent in ${Math.round(secs)} s`);
    check('the server relayed them: the other driver kept hearing the phone', grew('peerPlayed') && b1.played > b0.played, `peer played ${b1.played - b0.played} frames from the phone`);
    check('the page was kept awake (not throttled as hidden)', samples.every((s) => s.vis === 'visible'), samples.map((s) => s.vis).join(','));
    check('the foreground service is still running', isForeground());
    await wv.eval(`(() => { const e = window.__earshot; e.audio.setPtt(false); e.audio.setMicMode('open'); return true; })()`);
    wv.close();
  },

  async mediakey() {
    console.log('Media button (headset, steering wheel) with the screen off');
    const wv = await connect();
    const playback = () => {
      const m = sessionDump().match(new RegExp(`Earshot ${PKG.replace(/\./g, '\\.')}[\\s\\S]*?state=PlaybackState \\{state=(\\w+)`));
      return m ? m[1] : '?';
    };
    const before = await phoneStats(wv);
    check('starts unmuted, session playing', before.muted === false, `session ${playback()}`);
    note(tryAdb('cmd media_session dispatch play-pause').trim() || 'cmd media_session dispatch play-pause');
    await wv.waitFor('window.__earshotNative.state().muted === true', 120000, 'mute after the media key').catch(() => {});
    const muted = await wv.eval('({ state: window.__earshotNative.state().muted, audio: window.__earshot.audio.muted, log: window.__earshotNative.log.slice(-3) })');
    check('play/pause from the system mutes the microphone', muted.state === true && muted.audio === true, `page received ${JSON.stringify(muted.log)}, session ${playback()}`);
    await sleep(3000);
    const n1 = notificationDump();
    check('the notification now offers Unmute', /"Unmute"/.test(n1), (n1.match(/android\.text=String \(([^)]*)\)/) || [])[1]);
    note(tryAdb('input keyevent 79').trim() || 'input keyevent 79 (headset hook)');
    await wv.waitFor('window.__earshotNative.state().muted === false', 120000, 'unmute after the headset hook').catch(() => {});
    const un = await wv.eval('({ state: window.__earshotNative.state().muted, audio: window.__earshot.audio.muted })');
    check('the headset hook key unmutes it again', un.state === false && un.audio === false, `session ${playback()}`);
    wv.close();
  },

  async gps() {
    console.log('Real GPS source (location permission inside the WebView)');
    const wv = await connect();
    const geo = await wv.eval(`new Promise((resolve) => navigator.geolocation.getCurrentPosition((p) => resolve({ ok: true, lat: Math.round(p.coords.latitude * 100) / 100, lon: Math.round(p.coords.longitude * 100) / 100 }), (e) => resolve({ ok: false, code: e.code, msg: e.message }), { timeout: 60000, maximumAge: 600000 }))`);
    check('the page gets a position from the phone', geo.ok === true, JSON.stringify(geo));
    wv.close();
  },

  async leave() {
    console.log('Leave from the notification');
    const wv = await connect();
    if (screenState() === 'Asleep') {
      sh('input keyevent 26');
      await sleep(4000);
      sh('wm dismiss-keyguard');
      await sleep(4000);
    }
    sh('cmd statusbar expand-notifications');
    const tapped = ui('tap', '^Leave$', '180');
    note(tapped);
    check('the Leave button is on the notification', /^tapped/.test(tapped));
    await wv.waitFor('window.__earshotNative.state().live === false', 180000, 'the room to end').catch(() => {});
    const s = await wv.eval('window.__earshotNative.state()');
    check('the room was left', s.live === false);
    let fg = true;
    for (let i = 0; i < 30 && fg; i++) {
      await sleep(2000);
      fg = isForeground();
    }
    check('the foreground service stopped', !fg);
    check('the notification is gone', !/android\.title/.test(notificationDump()));
    check('the wake lock was released', !/earshot:voice/.test(tryAdb('dumpsys power | grep "earshot:voice"')));
    sh('cmd statusbar collapse');
    wv.close();
  },
};

(async () => {
  const wanted = process.argv.slice(2).filter((a) => steps[a]);
  const order = wanted.length ? wanted : Object.keys(steps);
  await ensureServer();
  try {
    for (const name of order) await steps[name]();
  } catch (err) {
    failures++;
    console.log(`  FAIL  stopped: ${err.message}`);
  } finally {
    if (peer) await peer.browser.close().catch(() => {});
    if (server) server.kill();
  }
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})();

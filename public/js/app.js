/*
 * Earshot web client: screens and glue.
 *   welcome -> profile -> home -> live (radar + voice)
 */
import { $, $$, esc, fmtDist, fmtSpeed, whereWords, compassWord, initials, loadStore, saveStore, wipeStore, icon } from './util.js';
import { installNative } from './native.js';
import { Net } from './net.js';
import { AudioEngine } from './audio.js';
import { SimSource, GpsSource } from './geo.js';
import { Radar } from './radar.js';
import { loadCatalogue, getCatalogue, vehicleLabel, yearList, modelBodies, vehicleCard } from './vehicles.js';
import { MapView, SHOWCASE } from './map.js';
import { Speaker, sayDist, fmtDuration, fmtTrip, recapImage, shareOut, qrSvg } from './extras.js';

loadCatalogue(); // needed to draw other drivers' vehicles, not only to edit your own

const store = loadStore();
const S = store.settings;
const net = new Net();
const audio = new AudioEngine();
const radar = new Radar($('#radar'));
const speaker = new Speaker();
const mapView = new MapView($('#map'));

let cfg = { ranges: { min: 50, def: 200, free: 300, plus: 1000 }, convoyRange: 1500, channels: [], visibleFactor: 1.5, signals: [], hazards: [], hazardRange: 1500 };
let plan = 'free';
let lobby = null;
let blocked = [];
let signedIn = false;
let live = null; // everything about the current chat session, or null when on the home screen
let sheetRefresh = null;
let wakeLock = null;

const COLORS = ['#ffc533', '#ff8a3d', '#e5484d', '#e667a8', '#b07cf2', '#5b9cf5', '#36c5c0', '#2cc48d', '#f3f0e7'];
const persist = () => saveStore(store);
const maxRange = () => (plan === 'plus' ? cfg.ranges.plus : cfg.ranges.free);

/* ------------------------------------------------------------------ basics */
function show(name) {
  for (const s of $$('.screen')) s.hidden = s.id !== 'scr-' + name;
}

let toastTimer;
function toast(text, ms = 2600) {
  const t = $('#toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

function avatarHtml(p, size = 'md') {
  const style = p.avatar ? `background-image:url('${p.avatar}');background-color:${esc(p.color)}` : `background:${esc(p.color || '#ffc533')}`;
  return `<span class="avatar avatar-${size}" style="${style}">${p.avatar ? '' : esc(initials(p.name))}</span>`;
}

function openSheet(html, mount, refresh) {
  $('#sheet-body').innerHTML = html;
  $('#sheet').hidden = false;
  $('#backdrop').hidden = false;
  $('#sheet-body').scrollTop = 0;
  sheetRefresh = refresh || null;
  if (mount) mount($('#sheet-body'));
  for (const b of $$('[data-close]', $('#sheet-body'))) b.onclick = closeSheet;
}
function closeSheet() {
  $('#sheet').hidden = true;
  $('#backdrop').hidden = true;
  $('#sheet-body').innerHTML = '';
  sheetRefresh = null;
}
$('#backdrop').onclick = closeSheet;
const sheetHead = (title) => `<div class="sheet-head"><h2>${esc(title)}</h2><button class="iconbtn" data-close aria-label="Close">${icon.close}</button></div>`;

function setSeg(el, value, onChange) {
  for (const b of $$('button', el)) {
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(b.dataset.v === String(value)));
    b.onclick = () => {
      for (const o of $$('button', el)) o.setAttribute('aria-checked', String(o === b));
      onChange(b.dataset.v);
    };
  }
}

for (const el of $$('[data-ico]')) el.innerHTML = icon[el.dataset.ico];
for (const el of $$('.brand-mark')) el.innerHTML = icon.brand;
$('#pf-back').innerHTML = icon.back;
$('#home-settings').innerHTML = icon.gear;

/* ----------------------------------------------------------------- welcome */
$('#agree').onchange = (e) => ($('#btn-start').disabled = !e.target.checked);
$('#btn-start').onclick = () => {
  store.agreed = true;
  persist();
  openProfile(true);
};

/* ----------------------------------------------------------------- profile */
let draft = null;
function openProfile(first) {
  draft = { name: '', year: 0, make: '', model: '', body: '', paint: '', photo: '', showVehicle: false, bio: '', color: COLORS[Math.floor(Math.random() * 8)], avatar: '', ...(store.profile || {}) };
  $('#pf-back').style.visibility = first ? 'hidden' : 'visible';
  $('#pf-name').value = draft.name;
  paintCar();
  loadCatalogue().then(paintCar);
  $('#pf-bio').value = draft.bio;
  $('#pf-name').classList.remove('bad');
  $('#pf-save').textContent = first ? 'Save and continue' : 'Save';
  $('#pf-colors').innerHTML = COLORS.map((c) => `<button role="radio" aria-label="Colour ${c}" data-c="${c}" style="background:${c}"></button>`).join('');
  for (const b of $$('#pf-colors button')) {
    b.onclick = () => {
      draft.color = b.dataset.c;
      paintDraft();
    };
  }
  paintDraft();
  show('profile');
}
function paintDraft() {
  const a = $('#pf-avatar');
  a.style.backgroundImage = draft.avatar ? `url('${draft.avatar}')` : 'none';
  a.style.backgroundColor = draft.color;
  a.innerHTML = draft.avatar ? '' : draft.name.trim() ? esc(initials(draft.name)) : icon.camera;
  $('#pf-photo').textContent = draft.avatar ? 'Change photo' : 'Add a photo';
  $('#pf-photo-remove').hidden = !draft.avatar;
  for (const b of $$('#pf-colors button')) b.setAttribute('aria-checked', String(b.dataset.c === draft.color));
}
$('#pf-name').oninput = (e) => {
  draft.name = e.target.value;
  e.target.classList.remove('bad');
  paintDraft();
};

/* What you drive: make, then model, then body and colour. Every one is optional. */
const opts = (list, picked, none) => `<option value="">${esc(none)}</option>` + list.map((v) => `<option${v === picked ? ' selected' : ''}>${esc(v)}</option>`).join('');
let photoAsk = 0;
function paintCar() {
  if (!draft) return;
  const cat = getCatalogue();
  const makeEl = $('#pf-make');
  const modelEl = $('#pf-model');
  if (!cat) {
    for (const el of $$('.car-grid select')) {
      el.innerHTML = '<option value="">Loading</option>';
      el.disabled = true;
    }
    return;
  }
  if (!Object.hasOwn(cat.makes, draft.make)) draft.make = draft.model = '';
  const models = draft.make ? Object.keys(cat.makes[draft.make]) : [];
  if (!models.includes(draft.model)) draft.model = '';
  makeEl.innerHTML = opts(Object.keys(cat.makes), draft.make, 'Not set');
  modelEl.innerHTML = opts(models, draft.model, draft.make ? 'Not set' : 'Pick a make first');
  $('#pf-year').innerHTML = opts(yearList(), draft.year ? String(draft.year) : '', 'Not set');
  $('#pf-year').disabled = false;
  $('#pf-body').innerHTML = opts(cat.bodies, draft.body, 'Not set');
  $('#pf-paint').innerHTML = opts(
    cat.colors.map((c) => c.name),
    draft.paint,
    'Not set',
  );
  makeEl.disabled = $('#pf-body').disabled = $('#pf-paint').disabled = false;
  modelEl.disabled = !draft.make;
  paintCarCard();
  // ask the server whether it holds a photo of exactly this choice
  const ask = ++photoAsk;
  if (draft.make && draft.model) {
    const q = new URLSearchParams({ year: draft.year || '', make: draft.make, model: draft.model, body: draft.body, paint: draft.paint });
    fetch('/api/vehicle?' + q)
      .then((r) => r.json())
      .then((v) => {
        if (ask !== photoAsk || !draft) return;
        draft.photo = v.photo || '';
        paintCarCard();
      })
      .catch(() => {});
  } else draft.photo = '';
}
function paintCarCard() {
  const html = vehicleCard({ ...draft, vehicle: vehicleLabel(draft) });
  $('#pf-car').innerHTML = html;
  $('#pf-car').hidden = !html;
  // private until the driver says otherwise
  const any = Boolean(vehicleLabel(draft));
  $('#pf-share').checked = draft.showVehicle && any;
  $('#pf-share').disabled = !any;
  $('#pf-share-note').textContent = !any ? 'Pick a vehicle first.' : draft.showVehicle ? `Drivers near you see "${vehicleLabel(draft)}" and its picture.` : 'Off: saved to your profile, and only you see it.';
}
$('#pf-share').onchange = (e) => {
  draft.showVehicle = e.target.checked;
  paintCarCard();
};
$('#pf-year').onchange = (e) => {
  draft.year = Number(e.target.value) || 0;
  paintCar();
};
$('#pf-make').onchange = (e) => {
  draft.make = e.target.value;
  draft.model = '';
  paintCar();
};
$('#pf-model').onchange = (e) => {
  draft.model = e.target.value;
  // a model brings its usual body type with it; the driver can still change it
  const usual = modelBodies(draft.make, draft.model);
  if (usual.length && !usual.includes(draft.body)) draft.body = usual[0];
  paintCar();
};
$('#pf-body').onchange = (e) => {
  draft.body = e.target.value;
  paintCar();
};
$('#pf-paint').onchange = (e) => {
  draft.paint = e.target.value;
  paintCar();
};
$('#pf-bio').oninput = (e) => (draft.bio = e.target.value);
$('#pf-avatar').onclick = $('#pf-photo').onclick = () => $('#pf-file').click();
$('#pf-photo-remove').onclick = () => {
  draft.avatar = '';
  paintDraft();
};
$('#pf-file').onchange = async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    // shrink to a 160 px square on the phone, so the photo is small before it is ever sent
    const bmp = await (window.createImageBitmap ? createImageBitmap(file) : loadImg(file));
    const side = Math.min(bmp.width, bmp.height);
    const c = document.createElement('canvas');
    c.width = c.height = 160;
    c.getContext('2d').drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, 160, 160);
    draft.avatar = c.toDataURL('image/jpeg', 0.82);
    paintDraft();
  } catch {
    toast('That photo could not be read. Try another one.');
  }
};
function loadImg(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
  });
}
$('#pf-back').onclick = () => show('home');
$('#pf-save').onclick = () => {
  draft.name = draft.name.trim();
  if (!draft.name) {
    $('#pf-name').classList.add('bad');
    $('#pf-name').focus();
    return toast('Add a name so other drivers know what to call you.');
  }
  const vehicle = vehicleLabel(draft);
  store.profile = { name: draft.name, year: draft.year, make: draft.make, model: draft.model, body: draft.body, paint: draft.paint, vehicle, photo: draft.photo || '', showVehicle: Boolean(draft.showVehicle && vehicle), showLocation: !store.profile || store.profile.showLocation !== false, bio: draft.bio.trim(), color: draft.color, avatar: draft.avatar };
  persist();
  if (signedIn) net.send({ t: 'profile', profile: store.profile });
  else hello();
  renderHome();
  show('home');
};

/* -------------------------------------------------------------------- home */
function roomChoice() {
  if (S.tab === 'channel') {
    const ch = cfg.channels.find((c) => c.key === S.channel) || cfg.channels[0];
    return { mode: 'channel', channel: ch ? ch.key : 'cb19', label: ch ? ch.name : 'Channel' };
  }
  if (S.tab === 'convoy') return { mode: 'convoy', code: S.convoy, label: S.convoy ? 'Convoy ' + S.convoy : 'Convoy' };
  return { mode: 'everyone', label: 'Everyone Nearby' };
}

function renderHome() {
  if (!store.profile) return;
  const p = store.profile;
  $('#me-card').innerHTML = `${avatarHtml(p)}<span class="who"><strong>${esc(p.name)}</strong><small>${esc(p.vehicle ? p.vehicle + (p.showVehicle ? '' : ' (private)') : 'Add what you drive')}</small></span><span class="edit">Edit</span>`;
  const log = store.log;
  const lc = $('#log-card');
  lc.hidden = !(log.drives || p.thanks);
  lc.innerHTML = `<span><strong>Your road log</strong><small>${log.drives} ${log.drives === 1 ? 'drive' : 'drives'} · ${fmtTrip(log.metres, S.units)} · ${log.met.length} drivers heard${p.thanks ? ` · thanked ${p.thanks === 1 ? 'once' : p.thanks + ' times'}` : ''}</small></span><span class="edit">Open</span>`;
  const chip = $('#plan-chip');
  chip.textContent = plan === 'plus' ? 'Plus' : 'Free';
  chip.classList.toggle('is-plus', plan === 'plus');

  renderTab();

  const range = $('#range');
  range.min = cfg.ranges.min;
  range.max = maxRange();
  S.range = Math.min(S.range, maxRange());
  range.value = S.range;
  $('#range-out').textContent = fmtDist(S.range, S.units);
  $('#range-more').hidden = plan === 'plus';
  $('#range-more').textContent = `Reach up to ${fmtDist(cfg.ranges.plus, S.units)} with Plus`;

  setSeg($('#seg-mic'), S.micMode, (v) => {
    S.micMode = v;
    persist();
    renderHome();
  });
  $('#mic-note').textContent = S.micMode === 'open' ? 'Sends only while you are speaking. Nothing to touch.' : 'Hold the big button (or the space bar) while you speak.';
  setSeg($('#seg-src'), S.source, (v) => {
    S.source = v;
    persist();
    renderHome();
  });
  $('#src-note').textContent = S.source === 'sim' ? 'A virtual road. Steer with the on-screen stick, so phones in the same room can drive apart.' : "Uses this phone's GPS. Direction follows the way you are travelling.";
  $('#demo').checked = S.demo;
  renderConn();
}

/* The part of the home screen that depends on the chosen tab and on live room counts. */
function renderTab() {
  for (const b of $$('.tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === S.tab));
  const body = $('#tab-body');
  const n = lobby ? lobby.everyone : 0;
  if (S.tab === 'everyone') {
    body.innerHTML = `<p>Hear every driver inside your range. Closer is louder, and left sounds like left. ${n ? `<strong style="color:var(--paint)">${n} in this room now.</strong>` : ''}</p>`;
  } else if (S.tab === 'channel') {
    body.innerHTML = cfg.channels
      .map((c) => {
        const count = lobby ? lobby.channels[c.key] || 0 : 0;
        return `<button class="chan" role="radio" aria-checked="${c.key === S.channel}" data-ch="${c.key}"><span class="radio"></span><span class="cn"><strong>${esc(c.name)}</strong><small>${esc(c.desc)}</small></span><span class="count">${count} on</span></button>`;
      })
      .join('') + `<p class="row-note" style="margin:8px 2px 0">Channels carry ${cfg.channelReach || 5} times farther than your earshot range, like a CB: up to ${fmtDist(maxRange() * (cfg.channelReach || 5), S.units)} on your plan.</p>`;
    for (const b of $$('.chan', body)) {
      b.onclick = () => {
        S.channel = b.dataset.ch;
        persist();
        renderTab();
      };
    }
  } else {
    body.innerHTML = `<p>A private room for people driving together. Everyone who enters the same code hears each other up to ${fmtDist(cfg.convoyRange, S.units)} apart, with direction.</p>
      <div class="convoy-row"><input id="convoy-code" type="text" maxlength="8" placeholder="CODE" autocapitalize="characters" autocomplete="off" spellcheck="false" aria-label="Convoy code" value="${esc(S.convoy)}"><button class="btn btn-ghost" id="convoy-new">New code</button></div>
      <button class="btn btn-ghost btn-wide" id="convoy-invite" style="margin-top:10px">${icon.share}&nbsp;Invite with a link or QR code</button>`;
    $('#convoy-invite').onclick = openInvite;
    $('#convoy-code').oninput = (e) => {
      S.convoy = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
      e.target.value = S.convoy;
      persist();
      $('#jump-tab').textContent = roomChoice().label;
    };
    $('#convoy-new').onclick = () => net.send({ t: 'newcode' });
  }
  $('#jump-tab').textContent = roomChoice().label;
}

function renderConn() {
  const line = $('#conn-line');
  const dot = $('.dot', line);
  const text = $('span', line);
  dot.className = 'dot ' + (net.status === 'online' && signedIn ? 'on' : net.status === 'offline' ? 'off' : '');
  if (net.status === 'online' && !signedIn) text.textContent = 'Signing in…';
  else if (net.status === 'online') {
    const others = lobby ? Math.max(0, lobby.online - 1) : 0;
    text.textContent = `Connected. ${others === 0 ? 'No other drivers online yet.' : others === 1 ? '1 other driver online.' : others + ' other drivers online.'}`;
  } else text.textContent = net.status === 'connecting' ? 'Connecting to the server…' : 'Server not reachable. Retrying…';
}

for (const b of $$('.tabs button')) {
  b.onclick = () => {
    S.tab = b.dataset.tab;
    persist();
    renderHome();
  };
}
$('#me-card').onclick = () => openProfile(false);
$('#plan-chip').onclick = () => openPlus();
$('#range-more').onclick = () => openPlus();
$('#home-settings').onclick = () => openSettings();
$('#range').oninput = (e) => {
  S.range = Number(e.target.value);
  $('#range-out').textContent = fmtDist(S.range, S.units);
  persist();
};
$('#demo').onchange = (e) => {
  S.demo = e.target.checked;
  persist();
};
$('#btn-jump').onclick = () => jump();

/* -------------------------------------------------------------------- live */
async function jump() {
  if (live) return;
  const choice = roomChoice();
  if (choice.mode === 'convoy' && choice.code.length < 3) return toast('Enter a convoy code, or tap New code.');
  if (net.status !== 'online' || !signedIn) return toast('Not connected to the server yet.');
  const btn = $('#btn-jump');
  btn.classList.add('busy');
  const geo = S.source === 'gps' ? new GpsSource() : new SimSource();
  speaker.prime(); // phones only let a page talk if speech first started inside a tap
  try {
    // Both permission prompts have to start inside this tap.
    const geoStart = geo.start().then(
      () => null,
      (err) => err,
    );
    await audio.start({ output: S.output, micMode: S.micMode, sensitivity: S.sensitivity });
    const geoErr = await geoStart;
    if (geoErr) throw geoErr;
  } catch (err) {
    btn.classList.remove('busy');
    geo.stop();
    await audio.stop();
    return toast(geo.note || (err && err.message) || 'Could not start audio on this device.', 4000);
  }
  btn.classList.remove('busy');

  live = {
    geo,
    choice,
    label: choice.label,
    convoy: choice.mode === 'convoy',
    range: choice.mode === 'convoy' ? cfg.convoyRange : S.range,
    peers: new Map(),
    lastTs: performance.now(),
    lastPosAt: 0,
    lastFix: -1,
    lastHud: 0,
    lastAudioAt: 0,
    joinedAt: performance.now(),
    input: { steer: 0, throttle: 0 },
    keys: new Set(),
    driving: false,
    slowSince: 0,
    selfMuted: false,
    hazards: new Map(), // road reports near us: id -> { id, e, n, kind, count, age, right, fwd, dist, announced, asked }
    myReports: new Set(),
    reportedAt: 0,
    tape: [], // the last 20 seconds of voice that came in: { at, sid, pcm }
    replay: null, // timer while "Say again" is playing
    role: '', // in a convoy: 'lead', 'sweep' or ''
    sos: null, // { at, told } while our own SOS is on
    sosTimer: null, // the 5-second countdown before it is sent
    lost: new Map(), // convoy members who fell out of range: pid -> name
    stats: { startedAt: Date.now(), metres: 0, heard: new Set(), signalsOut: 0, signalsIn: 0, reports: 0 },
  };
  audio.setMuted(false);
  audio.setVoiceStyle(S.voiceStyle);
  hideCard();
  paintSos();
  armMediaKeys();
  audio.onFrame = (pcm) => net.sendAudio(pcm);
  sendJoin();
  $('#live-room').textContent = live.label;
  $('#sim-controls').hidden = geo.kind !== 'sim';
  $('#btn-auto').classList.toggle('is-on', false);
  $('#scr-live').classList.remove('is-driving');
  $('#hud-lock').hidden = true;
  paintTalk();
  paintPrivacy();
  show('live');
  applyView();
  radar.resize();
  requestWake();
  requestAnimationFrame(loop);
  clearInterval(live.bgTimer);
  live.bgTimer = setInterval(() => {
    // keeps position and audio updating when the browser stops painting (screen dimmed, tab behind)
    if (live && performance.now() - live.lastTs > 400) step(performance.now());
  }, 500);
  if (audio.listenOnly) toast('Listening only: ' + audio.micError, 4500);
}

function sendJoin() {
  if (!live) return;
  const c = live.choice;
  net.send({ t: 'join', mode: c.mode, channel: c.channel, code: c.code, range: S.range });
  net.send({ t: 'demo', on: S.demo, count: 6 });
  live.lastPosAt = 0;
  live.lastFix = -1;
}

async function leave() {
  if (!live) return;
  const l = live;
  live = null;
  clearInterval(l.bgTimer);
  clearInterval(l.replay);
  clearInterval(l.sosTimer);
  paintSos();
  net.send({ t: 'leave' });
  l.geo.stop();
  audio.onFrame = null;
  await audio.stop();
  closeSheet();
  if (wakeLock) wakeLock.release().catch(() => {});
  wakeLock = null;
  speaker.stop();
  hideCard();
  // the road log: totals over every drive, kept on this phone only
  const st = l.stats;
  const recap = { seconds: Math.round((Date.now() - st.startedAt) / 1000), metres: Math.round(st.metres), heard: st.heard.size, signals: st.signalsOut + st.signalsIn, reports: st.reports, room: l.label };
  const log = store.log;
  if (recap.seconds >= 20) {
    log.drives++;
    log.seconds += recap.seconds;
    log.metres += recap.metres;
    log.signals += recap.signals;
    log.reports += recap.reports;
    log.met = [...new Set([...log.met, ...st.heard])].slice(-500);
    persist();
  }
  renderHome();
  show('home');
  if (recap.seconds >= 20) openRecap(recap);
}

/* What the drive added up to, with a picture to share. */
function openRecap(r) {
  const log = store.log;
  const lines = [
    [fmtDuration(r.seconds), 'on the road'],
    [fmtTrip(r.metres, S.units), 'driven'],
    [String(r.heard), r.heard === 1 ? 'driver in earshot' : 'drivers in earshot'],
    [String(r.signals), r.signals === 1 ? 'signal' : 'signals'],
  ];
  openSheet(
    `${sheetHead('Drive recap')}
     <p class="hint">${esc(r.room)}</p>
     <div class="recap-grid">${lines.map(([big, small]) => `<div class="recap-tile"><strong>${esc(big)}</strong><span>${esc(small)}</span></div>`).join('')}</div>
     <p class="row-note" id="recap-log">Road log: ${log.drives} ${log.drives === 1 ? 'drive' : 'drives'} · ${fmtTrip(log.metres, S.units)} · ${log.met.length} ${log.met.length === 1 ? 'driver' : 'drivers'} heard${store.profile.thanks ? ` · thanked ${store.profile.thanks === 1 ? 'once' : store.profile.thanks + ' times'}` : ''}</p>
     <div class="btn-row"><button class="btn btn-ghost" id="recap-share">${icon.share}&nbsp;Share</button><button class="btn btn-sign" data-close>Done</button></div>`,
    () => {
      $('#recap-share').onclick = async () => {
        const canvas = recapImage({ title: 'My drive on Earshot', lines, footer: 'Proximity voice chat for drivers' });
        const how = await shareOut({ title: 'My drive on Earshot', text: `I drove ${fmtTrip(r.metres, S.units)} on Earshot and had ${r.heard} ${r.heard === 1 ? 'driver' : 'drivers'} in earshot.`, url: location.origin, canvas });
        if (how === 'copied') toast('Copied. Paste it anywhere.');
        else if (how === 'failed') toast('Sharing is not available in this browser.');
      };
    },
  );
}
function openLog() {
  const log = store.log;
  const tiles = [
    [String(log.drives), log.drives === 1 ? 'drive' : 'drives'],
    [fmtTrip(log.metres, S.units), 'driven'],
    [String(log.met.length), 'drivers heard'],
    [String(store.profile.thanks || 0), 'thank-yous received'],
    [fmtDuration(log.seconds), 'on the road'],
    [String(log.reports), log.reports === 1 ? 'road report' : 'road reports'],
  ];
  openSheet(`${sheetHead('Your road log')}
    <div class="recap-grid">${tiles.map(([big, small]) => `<div class="recap-tile"><strong>${esc(big)}</strong><span>${esc(small)}</span></div>`).join('')}</div>
    <p class="fine">Kept on this phone. Thank-yous are counted by the server: each driver can add one a day.</p>`);
}
$('#log-card').onclick = openLog;

/* Bring friends into a convoy with a link or a QR code: nobody has to type a code or share a number. */
function inviteUrl(code) {
  return `${location.origin}${location.pathname}?convoy=${encodeURIComponent(code)}`;
}
function openInvite() {
  const code = S.convoy;
  if (code.length < 3) return toast('Enter a convoy code, or tap New code.');
  const url = inviteUrl(code);
  openSheet(
    `${sheetHead('Invite to convoy ' + code)}
     <p class="hint">Anyone who opens this link lands on your convoy, ready to jump in. Scan it from the next car over, or send it to the group chat.</p>
     <div class="invite-qr" id="invite-qr"></div>
     <span class="invite-link" id="invite-link">${esc(url)}</span>
     <div class="btn-row"><button class="btn btn-ghost" id="invite-copy">Copy link</button><button class="btn btn-sign" id="invite-share">${icon.share}&nbsp;Share</button></div>`,
    () => {
      qrSvg(url).then(
        (svg) => {
          const el = $('#invite-qr');
          if (el) el.innerHTML = svg;
        },
        () => {
          const el = $('#invite-qr');
          if (el) el.remove();
        },
      );
      $('#invite-copy').onclick = async () => {
        try {
          await navigator.clipboard.writeText(url);
          toast('Link copied.');
        } catch {
          toast('Could not copy. Press and hold the link instead.');
        }
      };
      $('#invite-share').onclick = async () => {
        const how = await shareOut({ title: 'Join my Earshot convoy', text: `Join my convoy on Earshot. Code ${code}.`, url });
        if (how === 'copied') toast('Link copied.');
      };
    },
  );
}
$('#btn-leave').onclick = leave;

async function requestWake() {
  try {
    if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen');
  } catch {
    /* the screen may dim; audio keeps going while the page is visible */
  }
}
document.addEventListener('visibilitychange', () => {
  if (live && document.visibilityState === 'visible') requestWake();
});

function loop(ts) {
  if (!live) return;
  step(ts);
  requestAnimationFrame(loop);
}

function step(ts) {
  const l = live;
  const dt = Math.min(0.25, Math.max(0, (ts - l.lastTs) / 1000));
  l.lastTs = ts;
  const geo = l.geo;

  if (geo.kind === 'sim') {
    const k = l.keys;
    const ks = (k.has('ArrowRight') || k.has('d') ? 1 : 0) - (k.has('ArrowLeft') || k.has('a') ? 1 : 0);
    const kt = (k.has('ArrowUp') || k.has('w') ? 1 : 0) - (k.has('ArrowDown') || k.has('s') ? 1 : 0);
    geo.steer = ks || l.input.steer;
    geo.throttle = kt || l.input.throttle;
  }
  geo.update(dt);

  // tell the server where we are: 5 times a second on the Test Track, once per fix on GPS
  if (geo.kind === 'sim') {
    if (ts - l.lastPosAt > 200) {
      net.send(geo.payload());
      l.lastPosAt = ts;
    }
  } else if (geo.ready && (geo.fixSeq !== l.lastFix || (geo.sp < 1 && ts - l.lastPosAt > 1000))) {
    net.send(geo.payload());
    l.lastFix = geo.fixSeq;
    l.lastPosAt = ts;
  }

  // glide every driver toward their latest reported spot, then place their voice
  const h = (geo.hd * Math.PI) / 180;
  const cos = Math.cos(h);
  const sin = Math.sin(h);
  const k = 1 - Math.exp(-dt / 0.16);
  const list = [];
  const placeAudio = ts - l.lastAudioAt > 45; // 20 times a second is plenty for the ear
  if (placeAudio) l.lastAudioAt = ts;
  for (const p of l.peers.values()) {
    if (p.hidden) {
      // they keep their location to themselves: no spot on the radar, voice from no direction
      p.right = 0;
      p.fwd = 0;
      p.dist = 0;
    } else {
      p.de += (p.e - p.de) * k;
      p.dn += (p.n - p.dn) * k;
      p.right = p.de * cos - p.dn * sin;
      p.fwd = p.de * sin + p.dn * cos;
      p.dist = Math.hypot(p.de, p.dn);
    }
    p.talking = p.flagTalking || audio.peerLevel(p.sid) > 0.02;
    if (placeAudio) audio.updatePeer(p.sid, { right: p.right, fwd: p.fwd, range: p.R, audible: p.audible && !p.muted, unplaced: p.hidden });
    // a soft cue, from their side, when someone comes into or drops out of earshot
    const side = p.right / Math.max(1, p.dist);
    if (p.wasAudible !== undefined && p.wasAudible !== p.audible && ts - l.joinedAt > 2500) {
      if (S.chime) audio.cue(p.audible ? 'in' : 'out', side);
      if (S.announce && p.audible && !p.muted) speaker.say(`${p.name}${p.vehicle ? ', ' + p.vehicle : ''}${p.hidden ? '' : ', ' + whereWords(Math.atan2(p.right, p.fwd))}.`);
    }
    p.wasAudible = p.audible;
    if (p.sos && !p.sosTold && p.pid) {
      p.sosTold = true;
      sosAlert(p);
    } else if (!p.sos && p.sosTold) {
      p.sosTold = false;
      if (cardFor === 'sos-' + p.sid) hideCard();
      notice(`${p.name} says they are OK now.`);
    }
    if (p.audible) l.stats.heard.add(p.pid || 'sid-' + p.sid);
    // CB radio sound: the short beep a radio makes when someone lets go of the key
    if (audio.voiceStyle === 'cb' && p.wasTalking && !p.talking && p.audible && !p.muted) audio.cue('roger', side);
    p.wasTalking = p.talking;
    list.push(p);
  }
  l.stats.metres += Math.abs(geo.sp) * dt;

  // road reports: where they are from here, and a spoken warning for one coming up ahead
  const hazards = [];
  for (const hz of l.hazards.values()) {
    hz.right = hz.e * cos - hz.n * sin;
    hz.fwd = hz.e * sin + hz.n * cos;
    hz.dist = Math.hypot(hz.e, hz.n);
    hazards.push(hz);
    if (ts - l.joinedAt < 1500) continue;
    const mine = l.myReports.has(hz.id) || (l.reportedAt && ts - l.reportedAt < 3000 && hz.dist < 200);
    if (mine) hz.announced = hz.asked = true;
    if (!hz.announced && hz.dist < 900 && (hz.dist < 150 || (hz.fwd > 0 && Math.abs(hz.right) < hz.fwd * 1.3))) {
      hz.announced = true;
      hazardAlert(hz);
    } else if (hz.announced && !hz.asked && hz.dist < 120) {
      hz.asked = true;
      askHazard(hz);
    }
  }

  const shown = list.filter((p) => !p.hidden);
  if (S.view === 'map' && mapView.map) {
    // Test Track: a made-up road, so the map borrows a real place as its backdrop
    const place = geo.kind === 'gps' ? geo.place : { lat: SHOWCASE.lat + geo.y / 110540, lon: SHOWCASE.lon + geo.x / (111320 * Math.cos((SHOWCASE.lat * Math.PI) / 180)) };
    if (place) mapView.update({ me: { lat: place.lat, lon: place.lon, hd: geo.hd }, peers: shown, hazards, range: l.range, units: S.units });
  } else {
    radar.draw({
      me: { x: geo.x, y: geo.y, hd: geo.hd, talking: audio.talking },
      peers: shown,
      hazards,
      range: l.range,
      units: S.units,
      now: ts,
    });
  }

  // talk button follows the voice gate
  const tb = $('#btn-talk');
  tb.classList.toggle('is-talking', audio.talking);
  $('#talk-ring').style.transform = `scale(${0.92 + audio.micLevel * 0.16})`;

  if (ts - l.lastHud > 250) {
    l.lastHud = ts;
    hud(list);
  }
}

function hud(list) {
  const l = live;
  const geo = l.geo;
  const inEar = list.filter((p) => p.audible).length;
  const near = list.length - inEar;
  const off = list.filter((p) => p.hidden).length;
  $('#live-count').textContent = !geo.ready
    ? 'Waiting for GPS…'
    : inEar === 0 && near === 0
      ? 'Nobody in range yet'
      : `${inEar} in earshot${off ? `, ${off} not on the radar` : near ? `, ${near} more nearby` : ''}`;
  const badge = $('#nearby-badge');
  badge.hidden = list.length === 0;
  badge.textContent = list.length;
  $('#hud-speed').textContent = `${compassWord(geo.hd)} · ${fmtSpeed(Math.abs(geo.sp), S.units)}`;
  $('#hud-src').textContent = geo.kind === 'sim' ? (S.view === 'map' ? `Test Track · ${SHOWCASE.name} backdrop` : 'Test Track') : geo.accuracy != null ? `GPS ±${fmtDist(geo.accuracy, S.units)}` : 'GPS';
  const netEl = $('#live-net');
  netEl.textContent = net.status === 'online' ? (net.ping != null ? `${net.ping} ms` : 'online') : 'offline';
  netEl.classList.toggle('bad', net.status !== 'online');

  // banner: the one thing the driver should know right now
  const banner = $('#live-banner');
  let msg = '';
  let bad = false;
  if (net.status !== 'online') {
    msg = 'Connection lost. Reconnecting…';
    bad = true;
  } else if (geo.note) msg = geo.note;
  else if (audio.listenOnly) msg = 'Listening only. ' + audio.micError;
  banner.hidden = !msg;
  banner.textContent = msg;
  banner.classList.toggle('bad', bad);

  // drive mode on real GPS: lock everything except talk and leave above ~10 mph
  if (geo.kind === 'gps') {
    const now = performance.now();
    if (geo.sp > 4.5) {
      l.slowSince = 0;
      if (!l.driving) {
        l.driving = true;
        closeSheet();
      }
    } else if (l.driving) {
      if (!l.slowSince) l.slowSince = now;
      else if (now - l.slowSince > 3000 && geo.sp < 2) l.driving = false;
    }
    $('#scr-live').classList.toggle('is-driving', l.driving);
    $('#hud-lock').hidden = !l.driving;
  }
  if (sheetRefresh) sheetRefresh();
}

/* The two privacy switches on the talk screen. The server enforces both: with "Show vehicle"
   off it sends nobody the vehicle, with "Show location" off it sends nobody a position. */
function paintPrivacy() {
  const p = store.profile || {};
  const car = $('#live-car');
  const loc = $('#live-loc');
  car.disabled = !p.vehicle;
  car.checked = Boolean(p.vehicle && p.showVehicle);
  loc.checked = p.showLocation !== false;
  $('#live-car-note').textContent = !p.vehicle ? 'None on your card' : car.checked ? 'Drivers see it' : 'Private';
  $('#live-loc-note').textContent = loc.checked ? 'On the radar' : 'Hidden, voice only';
}
$('#live-car').onchange = (e) => {
  const on = e.target.checked;
  store.profile = { ...store.profile, showVehicle: on };
  persist();
  net.send({ t: 'privacy', showVehicle: on });
  paintPrivacy();
  toast(on ? `Drivers near you now see your ${store.profile.vehicle}.` : 'Your vehicle is hidden from other drivers.');
};
$('#live-loc').onchange = (e) => {
  const on = e.target.checked;
  store.profile = { ...store.profile, showLocation: on };
  persist();
  net.send({ t: 'privacy', showLocation: on });
  paintPrivacy();
  toast(on ? 'Drivers near you can see where you are again.' : 'Your location is hidden. Drivers in earshot still hear you, with no direction or distance.');
};

/* talk button: tap to mute in open-mic mode, hold to talk in push-to-talk mode */
function paintTalk() {
  const b = $('#btn-talk');
  const ptt = S.micMode === 'ptt';
  const off = audio.listenOnly;
  const muted = live && live.selfMuted;
  b.className = 'talk' + (off ? ' is-off' : ptt ? ' is-ptt' : muted ? ' is-muted' : '');
  $('#talk-ico').innerHTML = off || (!ptt && muted) ? icon.micOff : icon.mic;
  $('#talk-label').textContent = off ? 'No mic' : ptt ? 'Hold to talk' : muted ? 'Muted' : 'Mic live';
  b.setAttribute('aria-label', off ? 'Microphone unavailable' : ptt ? 'Hold to talk' : muted ? 'Unmute microphone' : 'Mute microphone');
  b.setAttribute('aria-pressed', String(Boolean(muted)));
}
function pttSet(down) {
  if (!live || S.micMode !== 'ptt' || audio.listenOnly) return;
  audio.setPtt(down);
  $('#btn-talk').classList.toggle('is-down', down);
  $('#talk-label').textContent = down ? 'Talking' : 'Hold to talk';
}
const talkBtn = $('#btn-talk');
talkBtn.addEventListener('pointerdown', (e) => {
  if (!live) return;
  if (audio.listenOnly) return toast('Microphone is off. ' + audio.micError, 4000);
  if (S.micMode === 'ptt') {
    talkBtn.setPointerCapture(e.pointerId);
    pttSet(true);
  }
});
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) talkBtn.addEventListener(ev, () => pttSet(false));
talkBtn.addEventListener('click', () => {
  if (!live || audio.listenOnly || S.micMode === 'ptt') return;
  live.selfMuted = !live.selfMuted;
  audio.setMuted(live.selfMuted);
  paintTalk();
});
talkBtn.addEventListener('contextmenu', (e) => e.preventDefault());

/* A steering-wheel, headset or car-screen play/pause button works the microphone, so talking
   never needs the phone: open mic = mute / unmute, push to talk = press to talk, press again to stop.
   (Phones decide which app gets these buttons; it works where the browser hands them to the page.) */
function mediaKey() {
  if (!live || audio.listenOnly) return;
  if (S.micMode === 'ptt') {
    live.latched = !live.latched;
    pttSet(live.latched);
    audio.cue(live.latched ? 'in' : 'out', 0);
  } else {
    live.selfMuted = !live.selfMuted;
    audio.setMuted(live.selfMuted);
    paintTalk();
    audio.cue(live.selfMuted ? 'out' : 'in', 0);
  }
}
function armMediaKeys() {
  if (!('mediaSession' in navigator)) return;
  try {
    if (window.MediaMetadata) navigator.mediaSession.metadata = new MediaMetadata({ title: live.label, artist: 'Earshot', album: 'Proximity voice chat' });
    for (const action of ['play', 'pause', 'stop']) navigator.mediaSession.setActionHandler(action, mediaKey);
    navigator.mediaSession.playbackState = 'playing';
  } catch {
    /* media buttons are a bonus */
  }
}

/* "Say again": play back the last 15 seconds that came in, each voice from where it is now.
   Live voices wait while it plays (they are still recorded), so nothing talks over the replay. */
function sayAgain() {
  if (!live) return;
  if (live.replay) return stopReplay();
  const now = performance.now();
  const frames = live.tape.filter((f) => now - f.at <= 15000);
  if (!frames.length) return toast('Nothing was said in the last 15 seconds.');
  // squeeze long silences so the replay gets to the point
  let shift = 0;
  let prev = frames[0].at;
  const plan = frames.map((f) => {
    if (f.at - prev > 400) shift += f.at - prev - 400;
    prev = f.at;
    return { due: f.at - frames[0].at - shift, sid: f.sid, pcm: f.pcm };
  });
  const started = performance.now();
  let i = 0;
  $('#btn-replay').classList.add('is-on');
  showCard(`<div class="card-row"><span class="card-ico">${icon.replay}</span><div class="who"><strong>Say again</strong><span>Replaying the last ${Math.max(1, Math.round((plan[plan.length - 1].due + 20) / 1000))} seconds of talk.</span></div><button class="iconbtn" data-stop aria-label="Stop the replay">${icon.close}</button></div>`, (el) => ($('[data-stop]', el).onclick = stopReplay), plan[plan.length - 1].due + 1500);
  live.replay = setInterval(() => {
    if (!live) return;
    const t = performance.now() - started;
    while (i < plan.length && plan[i].due <= t) {
      const f = plan[i++];
      const p = live.peers.get(f.sid);
      if (p && !p.muted) audio.playFrame(f.sid, f.pcm);
    }
    if (i >= plan.length) stopReplay();
  }, 20);
}
function stopReplay() {
  if (!live || !live.replay) return;
  clearInterval(live.replay);
  live.replay = null;
  $('#btn-replay').classList.remove('is-on');
  hideCard();
}
$('#btn-replay').onclick = sayAgain;

/* keyboard: space = talk, arrows / WASD = drive the test car */
window.addEventListener('keydown', (e) => {
  if (!live || e.target.tagName === 'INPUT') return;
  if (e.key === ' ') {
    e.preventDefault();
    if (!e.repeat) pttSet(true);
  } else live.keys.add(e.key.length === 1 ? e.key.toLowerCase() : e.key);
});
window.addEventListener('keyup', (e) => {
  if (!live) return;
  if (e.key === ' ') pttSet(false);
  else live.keys.delete(e.key.length === 1 ? e.key.toLowerCase() : e.key);
});

/* the drive stick: left / right steers, up / down is throttle */
const stick = $('#stick');
const knob = $('#stick-knob');
function stickMove(e) {
  if (!live) return;
  const r = stick.getBoundingClientRect();
  let x = (e.clientX - (r.left + r.width / 2)) / (r.width / 2);
  let y = (e.clientY - (r.top + r.height / 2)) / (r.height / 2);
  const m = Math.hypot(x, y);
  if (m > 1) {
    x /= m;
    y /= m;
  }
  live.input.steer = Math.abs(x) < 0.12 ? 0 : x;
  live.input.throttle = Math.abs(y) < 0.12 ? 0 : -y;
  knob.style.transform = `translate(${x * r.width * 0.3}px, ${y * r.height * 0.3}px)`;
}
function stickEnd() {
  if (live) live.input.steer = live.input.throttle = 0;
  knob.style.transform = '';
}
stick.addEventListener('pointerdown', (e) => {
  stick.setPointerCapture(e.pointerId);
  stickMove(e);
});
stick.addEventListener('pointermove', (e) => stick.hasPointerCapture(e.pointerId) && stickMove(e));
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) stick.addEventListener(ev, stickEnd);
$('#btn-auto').onclick = () => {
  if (!live || live.geo.kind !== 'sim') return;
  live.geo.auto = !live.geo.auto;
  $('#btn-auto').classList.toggle('is-on', live.geo.auto);
};

/* tap a driver on the radar */
$('#radar').addEventListener('click', (e) => {
  if (!live || live.driving) return;
  const r = e.target.getBoundingClientRect();
  const sid = radar.hit(e.clientX - r.left, e.clientY - r.top);
  if (sid != null) return openPeer(sid);
  const hz = radar.hitHazard(e.clientX - r.left, e.clientY - r.top);
  if (hz != null) openHazard(hz);
});
window.addEventListener('resize', () => radar.resize());

/* ------------------------------------------------------------------ sheets */
function personRow(p) {
  const az = Math.atan2(p.right, p.fwd);
  return `<button class="person ${p.talking && p.audible ? 'is-talking' : ''} ${p.audible ? '' : 'is-far'}" data-sid="${p.sid}">
    ${avatarHtml(p)}
    <span class="who"><strong>${esc(p.name)}${p.sos ? '<span class="tag is-sos">SOS</span>' : ''}${p.role ? `<span class="tag is-role">${p.role === 'lead' ? 'Lead' : 'Sweep'}</span>` : ''}${p.bot ? '<span class="tag">Demo</span>' : ''}${p.muted ? '<span class="tag">Muted</span>' : ''}</strong><small>${esc(p.vehicle || (p.audible ? 'In earshot' : 'Out of earshot'))}</small></span>
    ${p.hidden ? '<span class="where"><small>Location hidden</small></span>' : `<span class="where">${fmtDist(p.dist, S.units)}<small>${esc(whereWords(az))}</small></span>`}
  </button>`;
}
function openNearby() {
  const render = () => {
    const convoy = Boolean(live && live.convoy);
    // a convoy is listed in road order, front car first, with you in your place in the line
    const list = live ? [...live.peers.values()].sort(convoy ? (a, b) => (a.hidden ? -1e9 : b.fwd) - (b.hidden ? -1e9 : a.fwd) : (a, b) => (a.hidden ? 1e9 : a.dist) - (b.hidden ? 1e9 : b.dist)) : [];
    const el = $('#nearby-list');
    if (!el) return;
    const roleBar = $('#role-bar');
    if (roleBar && convoy) {
      for (const b of $$('button', roleBar)) b.setAttribute('aria-pressed', String(b.dataset.role === live.role));
    }
    let rows = list.map(personRow);
    if (convoy && list.length) {
      const me = `<div class="person is-me">${avatarHtml(store.profile)}<span class="who"><strong>You${live.role ? `<span class="tag is-role">${live.role === 'lead' ? 'Lead' : 'Sweep'}</span>` : ''}</strong><small>${esc(store.profile.name)}</small></span><span class="where"><small>your place in the line</small></span></div>`;
      const at = list.findIndex((p) => p.hidden || p.fwd < 0);
      rows.splice(at < 0 ? rows.length : at, 0, me);
    }
    const html = list.length
      ? rows.join('')
      : `<p class="empty">Nobody within ${fmtDist(live ? live.range * cfg.visibleFactor : 0, S.units)} of you in this room right now.${S.demo ? '' : ' Turn on Demo traffic on the home screen to hear how it sounds.'}</p>`;
    // redraw only when something changed, so a row is not swapped out from under a finger
    if (html !== el._html) {
      el._html = html;
      el.innerHTML = html;
    }
    el.onclick = (e) => {
      const row = e.target.closest('.person');
      if (row) openPeer(Number(row.dataset.sid));
    };
  };
  const convoy = Boolean(live && live.convoy);
  openSheet(
    `${sheetHead(convoy ? 'Convoy line-up' : 'Nearby drivers')}
     ${convoy ? `<div class="role-bar" id="role-bar"><span>Your role</span><button data-role="lead" aria-pressed="false">Lead car</button><button data-role="sweep" aria-pressed="false">Sweep car</button></div><p class="row-note" style="margin:0 0 10px">The lead sets the pace at the front; the sweep stays last and makes sure nobody is left behind. The convoy is told aloud if either drops out of range.</p>` : ''}
     <div class="list" id="nearby-list"></div>`,
    () => {
      for (const b of $$('#role-bar button')) {
        b.onclick = () => net.send({ t: 'role', role: live.role === b.dataset.role ? '' : b.dataset.role });
      }
      render();
    },
    render,
  );
}
$('#btn-nearby').onclick = openNearby;

function openPeer(sid) {
  const p = live && live.peers.get(sid);
  if (!p) return;
  const html = () => {
    const az = Math.atan2(p.right, p.fwd);
    return `${sheetHead('Driver')}
    <div class="peer-top">${avatarHtml(p, 'lg')}<div class="who"><strong>${esc(p.name)}${p.bot ? '<span class="tag">Demo</span>' : ''}</strong><small>${esc(p.vehicle || 'Vehicle not shared')}</small>${p.thanks ? `<small class="thanks">${icon.heart} Thanked ${p.thanks === 1 ? 'once' : p.thanks + ' times'} by other drivers</small>` : ''}<small id="peer-where">${p.hidden ? 'In earshot. Location hidden.' : `${fmtDist(p.dist, S.units)}, ${esc(whereWords(az))}${p.audible ? '' : ', out of earshot'}`}</small></div></div>
    ${vehicleCard(p)}
    ${p.bio ? `<p class="hint">${esc(p.bio)}</p>` : ''}
    <div class="signals">
      <div class="sig-head"><strong>Send a signal</strong><small>${p.audible && !p.muted ? 'Spoken to this driver only, from your direction.' : 'Available while this driver is in earshot.'}</small></div>
      <div class="sig-grid">${cfg.signals.map((sg) => `<button class="sig ${sg.group === 'headsup' ? 'is-headsup' : ''}" data-sig="${esc(sg.key)}" ${p.audible && !p.muted ? '' : 'disabled'}>${esc(sg.label)}</button>`).join('')}</div>
    </div>
    <div class="actions">
      <button class="act ${p.muted ? 'is-on' : ''}" id="peer-mute">${p.muted ? icon.volumeOff : icon.volume}<span>${p.muted ? 'Unmute' : 'Mute'}</span></button>
      <button class="act warn" id="peer-block">${icon.block}<span>Block</span></button>
      <button class="act warn" id="peer-report">${icon.flag}<span>Report</span></button>
    </div>
    <p class="fine">Mute lasts for this drive. Block is permanent and works both ways: neither of you will see or hear the other.</p>`;
  };
  const mount = () => {
    $('#peer-mute').onclick = () => {
      p.muted = !p.muted;
      net.send({ t: 'mute', sid: p.sid, on: p.muted });
      openSheet(html(), mount, refresh);
    };
    $('#peer-block').onclick = () => {
      net.send({ t: 'block', pid: p.pid, name: p.name });
      dropPeer(p.sid);
      closeSheet();
      toast(`${p.name} is blocked.`);
    };
    $('#peer-report').onclick = () => openReport(p);
    for (const b of $$('[data-sig]')) {
      b.onclick = () => {
        sendSignal(p.sid, b.dataset.sig);
        closeSheet();
      };
    }
  };
  const refresh = () => {
    const el = $('#peer-where');
    if (!el || !live || !live.peers.has(sid)) return;
    el.textContent = p.hidden ? 'In earshot. Location hidden.' : `${fmtDist(p.dist, S.units)}, ${whereWords(Math.atan2(p.right, p.fwd))}${p.audible ? '' : ', out of earshot'}`;
  };
  openSheet(html(), mount, refresh);
}

function openReport(p) {
  const reasons = ['Harassment or threats', 'Hate speech', 'Sexual content', 'Encouraging dangerous driving', 'False SOS', 'Spam or advertising', 'Something else'];
  openSheet(
    `${sheetHead('Report ' + p.name)}<p class="hint">Reports go to the moderation log on the server. Reporting also blocks this driver for you.</p>
    <div class="reasons">${reasons.map((r) => `<button data-r="${esc(r)}">${esc(r)}</button>`).join('')}</div>`,
    (root) => {
      for (const b of $$('.reasons button', root)) {
        b.onclick = () => {
          net.send({ t: 'report', pid: p.pid, name: p.name, reason: b.dataset.r });
          net.send({ t: 'block', pid: p.pid, name: p.name });
          dropPeer(p.sid);
          closeSheet();
          toast('Report sent. You will not hear them again.');
        };
      }
    },
  );
}

function openSettings() {
  const inLive = Boolean(live);
  const html = `${sheetHead('Settings')}
    <div class="card">
      <div class="row"><div class="row-head"><span>Microphone</span></div>
        <div class="seg" id="st-mic"><button data-v="open">Open mic</button><button data-v="ptt">Push to talk</button></div>
        <div class="row-head" style="margin-top:6px"><label for="st-sens">Open-mic sensitivity</label><output id="st-sens-out"></output></div>
        <input type="range" id="st-sens" min="0" max="1" step="0.05" value="${S.sensitivity}">
        <p class="row-note">Lower it if road noise keeps opening your mic. Raise it if your first words get cut off.</p></div>
      <div class="row"><div class="row-head"><span>Sound</span></div>
        <div class="seg" id="st-out"><button data-v="3d">Headphones (3D)</button><button data-v="stereo">Speakers (stereo)</button></div>
        <p class="row-note">3D places voices all around you and needs both ears. Stereo is for car or phone speakers: left and right only, with voices behind you slightly muffled.</p>
        <button class="btn btn-ghost btn-wide" id="st-check" ${inLive ? '' : 'disabled'}>Play a left, then right, test tone</button>
        ${inLive ? '' : '<p class="row-note">The test tone is available once you have jumped in.</p>'}</div>
      <div class="row row-inline"><div><label for="st-chime">Arrival chime</label><p class="row-note">A soft two-note cue, from their side, when a driver comes into earshot or drops out. No need to look at the screen.</p></div>
        <label class="switch"><input type="checkbox" id="st-chime" ${S.chime ? 'checked' : ''}><i></i></label></div>
      <div class="row row-inline"><div><label for="st-speak">Spoken alerts</label><p class="row-note">Says road reports coming up ahead, and tells a convoy when someone falls out of range.</p></div>
        <label class="switch"><input type="checkbox" id="st-speak" ${S.speak ? 'checked' : ''}><i></i></label></div>
      <div class="row row-inline"><div><label for="st-announce">Say who arrives</label><p class="row-note">Speaks the name, shared vehicle and side of each driver who comes into earshot.</p></div>
        <label class="switch"><input type="checkbox" id="st-announce" ${S.announce ? 'checked' : ''}><i></i></label></div>
      <div class="row"><div class="row-head"><span>Voice sound</span></div>
        <div class="seg" id="st-style"><button data-v="natural">Natural</button><button data-v="cb">CB radio</button></div>
        <p class="row-note">CB radio narrows every voice like a radio speaker and adds the short beep when someone stops talking.</p></div>
      <div class="row"><div class="row-head"><span>Your signal voice</span></div>
        <div class="seg" id="st-sigvoice"><button data-v="a">Voice A</button><button data-v="b">Voice B</button></div>
        <p class="row-note">The voice that speaks your quick signals, such as "Thank you!", to another driver.</p></div>
      ${inLive && !live.convoy ? `<div class="row"><div class="row-head"><label for="st-range">Earshot range</label><output id="st-range-out">${fmtDist(S.range, S.units)}</output></div><input type="range" id="st-range" min="${cfg.ranges.min}" max="${maxRange()}" step="10" value="${S.range}"><p class="row-note">Range is mutual. You hear each other when you are inside both drivers' ranges, so nobody can listen in from farther than they can be heard.</p></div>` : ''}
      <div class="row"><div class="row-head"><span>Units</span></div>
        <div class="seg" id="st-units"><button data-v="imperial">Feet and miles</button><button data-v="metric">Metres and km</button></div></div>
    </div>
    <div class="card"><div class="row"><div class="row-head"><span>Blocked drivers</span></div><div class="list" id="st-blocked"></div></div></div>
    <div class="card"><div class="row"><div class="row-head"><span>Connection</span></div><dl class="kv" id="st-conn"></dl></div></div>
    ${inLive ? '' : '<button class="btn btn-danger" id="st-delete">Delete my profile from this server</button>'}
    ${inLive ? '' : '<p class="fine"><a href="credits.html" target="_blank" rel="noopener">Vehicle photo credits</a> · <a href="about.html" target="_blank" rel="noopener">About Earshot</a></p>'}`;
  const paintBlocked = () => {
    const el = $('#st-blocked');
    if (!el) return;
    el.innerHTML = blocked.length ? blocked.map((b) => `<div class="person"><span class="who"><strong>${esc(b.name)}</strong></span><button class="link" data-pid="${esc(b.pid)}">Unblock</button></div>`).join('') : '<p class="row-note">Nobody is blocked.</p>';
    for (const b of $$('[data-pid]', el)) b.onclick = () => net.send({ t: 'unblock', pid: b.dataset.pid });
  };
  let cert = '…';
  const paintConn = () => {
    const el = $('#st-conn');
    if (!el) return;
    el.innerHTML = `<dt>Server</dt><dd>${esc(location.host)}</dd><dt>Status</dt><dd>${net.status}${net.ping != null ? ` · ${net.ping} ms` : ''}</dd><dt>Transport</dt><dd>${esc(net.transport || '-')}</dd><dt>Certificate</dt><dd>${esc(cert)}</dd>${inLive ? `<dt>Voice frames</dt><dd>${audio.framesSent} sent · ${audio.framesPlayed} played</dd><dt>Audio</dt><dd>${audio.ctx ? Math.round(audio.ctx.sampleRate / 1000) + ' kHz · ' + audio.ctx.state : '-'}</dd>` : ''}`;
  };
  openSheet(
    html,
    () => {
      setSeg($('#st-mic'), S.micMode, (v) => {
        S.micMode = v;
        persist();
        audio.setMicMode(v);
        if (live) {
          live.selfMuted = false;
          audio.setMuted(false);
          paintTalk();
        } else renderHome();
      });
      const sens = $('#st-sens');
      const sensOut = () => ($('#st-sens-out').textContent = S.sensitivity < 0.34 ? 'Low' : S.sensitivity > 0.66 ? 'High' : 'Medium');
      sensOut();
      sens.oninput = () => {
        S.sensitivity = Number(sens.value);
        audio.sensitivity = S.sensitivity;
        sensOut();
        persist();
      };
      setSeg($('#st-out'), S.output, (v) => {
        S.output = v;
        persist();
        if (audio.running) audio.setOutput(v);
      });
      $('#st-check').onclick = () => audio.soundCheck();
      $('#st-chime').onchange = (e) => {
        S.chime = e.target.checked;
        persist();
        if (S.chime) audio.cue('in', 0);
      };
      $('#st-speak').onchange = (e) => {
        S.speak = e.target.checked;
        persist();
        if (S.speak) {
          speaker.prime();
          speaker.say('Spoken alerts are on.');
        } else speaker.stop();
      };
      $('#st-announce').onchange = (e) => {
        S.announce = e.target.checked;
        persist();
        if (S.announce) speaker.prime();
      };
      setSeg($('#st-style'), S.voiceStyle, (v) => {
        S.voiceStyle = v;
        persist();
        audio.setVoiceStyle(v);
        if (audio.running && v === 'cb') audio.cue('roger', 0);
      });
      setSeg($('#st-sigvoice'), S.signalVoice, (v) => {
        S.signalVoice = v;
        persist();
      });
      setSeg($('#st-units'), S.units, (v) => {
        S.units = v;
        persist();
        if (!live) renderHome();
        const o = $('#st-range-out');
        if (o) o.textContent = fmtDist(S.range, S.units);
      });
      const sr = $('#st-range');
      if (sr) {
        sr.oninput = () => {
          S.range = Number(sr.value);
          $('#st-range-out').textContent = fmtDist(S.range, S.units);
          persist();
          net.send({ t: 'range', m: S.range });
        };
      }
      const del = $('#st-delete');
      if (del) {
        del.onclick = () => {
          if (del.dataset.armed) {
            net.send({ t: 'delete' });
          } else {
            del.dataset.armed = '1';
            del.textContent = 'Tap again to delete everything';
          }
        };
      }
      paintBlocked();
      paintConn();
      fetch('/api/health')
        .then((r) => r.json())
        .then((j) => {
          cert = j.cert === 'tailscale' ? 'Tailscale (trusted)' : j.cert === 'self-signed' ? 'test certificate' : j.cert;
          paintConn();
        })
        .catch(() => {});
    },
    () => {
      paintConn();
    },
  );
  openSettings.paintBlocked = paintBlocked;
}
$('#btn-live-settings').onclick = openSettings;

function openPlus() {
  const on = plan === 'plus';
  openSheet(
    `${sheetHead('Earshot Plus')}
    <div class="plus-hero"><strong>Reach farther.<br>Bring your own crew.</strong><span>$4.99 a month or $39.99 a year. Prices are a starting guess to test.</span></div>
    <table class="compare"><thead><tr><th></th><th>Free</th><th>Plus</th></tr></thead><tbody>
      <tr><td>Everyone Nearby and Channels</td><td>Yes</td><td>Yes</td></tr>
      <tr><td>Earshot range</td><td>${fmtDist(cfg.ranges.free, S.units)}</td><td>${fmtDist(cfg.ranges.plus, S.units)}</td></tr>
      <tr><td>Channel reach (${cfg.channelReach || 5}x range)</td><td>${fmtDist(cfg.ranges.free * (cfg.channelReach || 5), S.units)}</td><td>${fmtDist(cfg.ranges.plus * (cfg.channelReach || 5), S.units)}</td></tr>
      <tr><td>Signals, road reports, Say again</td><td>Yes</td><td>Yes</td></tr>
      <tr><td>Join a convoy, lead or sweep</td><td>Yes</td><td>Yes</td></tr>
      <tr><td>Host private convoys</td><td>-</td><td>Planned</td></tr>
      <tr><td>Create your own channel</td><td>-</td><td>Planned</td></tr>
      <tr><td>Card flair and badge</td><td>-</td><td>Planned</td></tr>
      <tr><td>Sponsor messages</td><td>Some</td><td>None</td></tr>
    </tbody></table>
    <p class="row-note">Plus never makes you louder than anyone else. Range is mutual, so it only reaches other drivers whose range also covers the gap.</p>
    <button class="btn btn-sign" id="plus-toggle">${on ? 'Switch back to Free' : 'Turn on Plus for testing'}</button>
    <p class="fine">Prototype: no payment is taken. The real app will use App Store and Google Play subscriptions.</p>`,
    () => {
      $('#plus-toggle').onclick = () => {
        net.send({ t: 'plan', plan: on ? 'free' : 'plus' });
        closeSheet();
      };
    },
  );
}

/* ------------------------------------------------------------------ server */
/* Commands from a native shell: a lock-screen button, a steering wheel, Android Auto. */
async function nativeCmd(name, arg) {
  if (name === 'join') {
    if (!store.agreed || !store.profile) return;
    const mode = arg.mode === 'channel' || arg.mode === 'convoy' ? arg.mode : 'everyone';
    const code = String(arg.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    if (mode === 'convoy' && code.length < 3) return;
    const same = live && live.choice.mode === mode && (mode !== 'channel' || live.choice.channel === arg.channel) && (mode !== 'convoy' || live.choice.code === code);
    if (same) return;
    if (live) {
      await leave();
      closeSheet(); // the drive recap can wait: we are going straight into another room
    }
    S.tab = mode;
    if (mode === 'channel' && cfg.channels.some((c) => c.key === arg.channel)) S.channel = arg.channel;
    if (mode === 'convoy') S.convoy = code;
    persist();
    renderHome();
    await jump();
    return;
  }
  if (!live) return;
  if (name === 'mediaKey') mediaKey();
  else if (name === 'mute' || name === 'unmute') {
    const quiet = name === 'mute';
    if (S.micMode === 'ptt') {
      live.latched = !quiet;
      pttSet(!quiet);
    } else {
      live.selfMuted = quiet;
      audio.setMuted(quiet);
      paintTalk();
    }
  } else if (name === 'leave') await leave();
  else if (name === 'sayAgain') sayAgain();
  else if (name === 'whoAround') $('#btn-who').click();
  else if (name === 'sos') startSos();
}

function hello() {
  if (!store.profile || net.status !== 'online') return;
  net.send({ t: 'hello', id: store.id, token: store.token, profile: store.profile });
}

function dropPeer(sid, why) {
  if (!live) return;
  const p = live.peers.get(sid);
  // in a convoy, say so when someone falls out of range or leaves: nobody should have to watch the screen for it
  if (p && why === 'gone' && live.convoy && !p.bot && performance.now() - live.joinedAt > 3000) {
    if (!p.hidden && p.dist > live.range * cfg.visibleFactor * 0.8) {
      live.lost.set(p.pid, p.name);
      notice(`${p.role ? (p.role === 'lead' ? 'Lead car ' : 'Sweep car ') : ''}${p.name} is out of range ${p.fwd >= 0 ? 'ahead' : 'behind'}.`);
    } else notice(`${p.name} left the convoy.`);
  }
  live.peers.delete(sid);
  audio.removePeer(sid);
}

/* Something the driver should know without looking: on screen, and aloud if spoken alerts are on. */
function notice(text) {
  toast(text, 3600);
  if (S.speak) speaker.say(text);
}

/* ------------------------------------------------------------ radar or street map */
mapView.onPeer = (sid) => {
  if (live && !live.driving) openPeer(sid);
};
mapView.onHazard = (id) => {
  if (live && !live.driving) openHazard(id);
};
async function applyView() {
  const want = Boolean(live) && S.view === 'map';
  const btn = $('#btn-view');
  btn.innerHTML = `<span>${want ? icon.radar : icon.map}</span><b>${want ? 'Radar' : 'Map'}</b>`;
  $('#map').hidden = !want;
  $('#radar').style.visibility = want ? 'hidden' : '';
  if (!want) return;
  try {
    await mapView.open();
    mapView.resize();
  } catch {
    S.view = 'radar';
    persist();
    toast('The street map could not start on this device. Showing the radar.', 3600);
    applyView();
  }
}
$('#btn-view').onclick = () => {
  S.view = S.view === 'map' ? 'radar' : 'map';
  persist();
  applyView();
};
window.addEventListener('resize', () => mapView.resize());

/* ---------------------------------------------------- cards on the talk screen */
let cardTimer;
let cardFor = ''; // what the card on screen is about, so the right one can be taken down
function showCard(html, mount, ms = 9000) {
  cardFor = '';
  const el = $('#live-card');
  el.innerHTML = html;
  el.hidden = false;
  for (const b of $$('[data-x]', el)) b.onclick = hideCard;
  if (mount) mount(el);
  clearTimeout(cardTimer);
  cardTimer = setTimeout(hideCard, ms);
}
function hideCard() {
  cardFor = '';
  clearTimeout(cardTimer);
  $('#live-card').hidden = true;
  $('#live-card').innerHTML = '';
}

/* --------------------------------------------------------------- quick signals */
const REPLIES = { hello: ['hello'], thanks: ['ok'], sorry: ['ok'], merge: ['thanks'], ok: [], coming: ['thanks'] };
function sendSignal(sid, kind) {
  net.send({ t: 'signal', sid, kind, voice: S.signalVoice });
}
function onSignal(m) {
  const p = live.peers.get(m.from);
  const sg = cfg.signals.find((x) => x.key === m.kind);
  if (m.kind === 'coming' && live.sos) {
    // someone is answering our SOS; they may be too far away for us to have their card
    const name = p ? p.name : m.name || 'A driver';
    live.stats.signalsIn++;
    audio.cue('signal', p && !p.hidden ? p.right / Math.max(1, p.dist) : 0);
    if (!p || !p.audible) sayAlways(`${name} is on the way.`);
    showCard(`<div class="card-row">${p ? avatarHtml(p) : `<span class="card-ico">${icon.wave}</span>`}<div class="who"><strong>${esc(name)} is on the way</strong><span>${p && !p.hidden ? esc(fmtDist(p.dist, S.units) + ' ' + whereWords(Math.atan2(p.right, p.fwd))) : 'Answering your SOS'}</span></div><button class="iconbtn" data-x aria-label="Dismiss">${icon.close}</button></div>`, null, 15000);
    return;
  }
  if (!p || !sg || p.muted) return;
  live.stats.signalsIn++;
  audio.cue('signal', p.hidden ? 0 : p.right / Math.max(1, p.dist));
  const replies = (REPLIES[sg.key] || ['thanks']).map((k) => cfg.signals.find((x) => x.key === k)).filter(Boolean);
  showCard(
    `<div class="card-row">${avatarHtml(p)}<div class="who"><strong>${esc(p.name)}</strong><span>${esc(sg.say)}</span></div><button class="iconbtn" data-x aria-label="Dismiss">${icon.close}</button></div>
     ${replies.length ? `<div class="card-actions">${replies.map((r) => `<button class="chip" data-reply="${r.key}">Reply: ${esc(r.label)}</button>`).join('')}</div>` : ''}`,
    (el) => {
      for (const b of $$('[data-reply]', el)) {
        b.onclick = () => {
          sendSignal(p.sid, b.dataset.reply);
          hideCard();
        };
      }
    },
  );
}

/* ------------------------------------------------------------------------ SOS
   "I need help." A five-second countdown (so a slip of the thumb can be taken back), then the
   drivers around are told aloud, with where you are, until you say you are OK. */
function sayAlways(text, opts) {
  const was = speaker.enabled;
  speaker.enabled = true; // safety messages are spoken even with spoken alerts switched off
  const spoke = speaker.say(text, opts);
  speaker.enabled = was;
  return spoke;
}
function paintSos() {
  const bar = $('#sos-bar');
  const on = Boolean(live && live.sos);
  bar.hidden = !on;
  $('#btn-sos').classList.toggle('is-on', on);
  $('#btn-sos').setAttribute('aria-pressed', String(on));
  if (on) {
    const n = live.sos.told;
    $('#sos-told').textContent = n ? `${n} ${n === 1 ? 'driver' : 'drivers'} told. They can see where you are.` : 'Nobody is in reach yet. Still calling.';
  }
}
function stopSosCountdown() {
  if (!live || !live.sosTimer) return;
  clearInterval(live.sosTimer);
  live.sosTimer = null;
  hideCard();
}
function startSos() {
  if (!live) return;
  if (live.sos) return toast("Your SOS is already on. Tap I'm OK to end it.");
  if (live.sosTimer) return stopSosCountdown();
  let left = 5;
  const who = live.convoy ? 'Your whole convoy' : `Drivers within ${fmtDist(cfg.sosRange, S.units)}`;
  const paint = () => {
    showCard(
      `<div class="card-row"><span class="card-ico is-sos">SOS</span><div class="who"><strong>Sending SOS in ${left}</strong><span>${esc(who)} will be told you need help and shown where you are, even with Show location off.</span></div></div>
       <div class="card-actions"><button class="chip is-wide" data-cancel>Cancel</button><button class="chip is-stop" data-now>Send now</button></div>
       <p class="card-fine">In an emergency call 911 first.</p>`,
      (el) => {
        $('[data-cancel]', el).onclick = () => {
          stopSosCountdown();
          toast('SOS cancelled. Nothing was sent.');
        };
        $('[data-now]', el).onclick = fire;
      },
      8000,
    );
    cardFor = 'sos-count';
  };
  const fire = () => {
    stopSosCountdown();
    net.send({ t: 'sos', on: true });
  };
  paint();
  sayAlways('Sending S O S in five seconds. Tap cancel to stop.', { interrupt: true });
  live.sosTimer = setInterval(() => {
    if (!live) return;
    left--;
    if (left <= 0) fire();
    else paint();
  }, 1000);
}
function endSos() {
  if (live && live.sos) net.send({ t: 'sos', on: false });
}
$('#btn-sos').onclick = startSos;
$('#sos-off').onclick = endSos;
/* Another driver needs help. */
function sosAlert(p) {
  const where = p.hidden ? '' : `${sayDist(p.dist, S.units)} ${whereWords(Math.atan2(p.right, p.fwd))}`;
  audio.cue('sos', p.hidden ? 0 : p.right / Math.max(1, p.dist));
  sayAlways(`S O S. ${p.name} needs help${where ? ', ' + where : ''}.`, { interrupt: true });
  showCard(
    `<div class="card-row"><span class="card-ico is-sos">SOS</span><div class="who"><strong>${esc(p.name)} needs help</strong><span>${esc([where && fmtDist(p.dist, S.units) + ' ' + whereWords(Math.atan2(p.right, p.fwd)), p.vehicle].filter(Boolean).join(' · ') || 'Nearby')}</span></div><button class="iconbtn" data-x aria-label="Dismiss">${icon.close}</button></div>
     <div class="card-actions"><button class="chip" data-coming>Reply: On my way</button></div>
     <p class="card-fine">Only stop if it is safe. If someone is in danger, call 911.</p>`,
    (el) => {
      $('[data-coming]', el).onclick = () => {
        sendSignal(p.sid, 'coming');
        hideCard();
      };
    },
    60000,
  );
  cardFor = 'sos-' + p.sid;
}

/* ---------------------------------------------------------------- road reports */
const hazardName = (kind) => (cfg.hazards.find((x) => x.key === kind) || { label: 'Road report' }).label;
function hazardAlert(hz) {
  const name = hazardName(hz.kind);
  const where = hz.dist < 150 ? 'right here' : `${sayDist(hz.dist, S.units)} ${whereWords(Math.atan2(hz.right, hz.fwd))}`;
  audio.cue('alert', hz.right / Math.max(1, hz.dist));
  if (S.speak) speaker.say(`${name} reported, ${where}.`);
  showCard(`<div class="card-row"><span class="card-ico warn">${icon.alert}</span><div class="who"><strong>${esc(name)} reported</strong><span>${esc(hz.dist < 150 ? 'Right here' : `${fmtDist(hz.dist, S.units)} ${whereWords(Math.atan2(hz.right, hz.fwd))}`)}${hz.count > 1 ? ` · confirmed by ${hz.count} drivers` : ''}</span></div><button class="iconbtn" data-x aria-label="Dismiss">${icon.close}</button></div>`);
}
function voteHazard(id, there) {
  net.send({ t: 'hazard-vote', id, there });
  if (!there && live) live.hazards.delete(id);
  toast(there ? 'Thanks. The report stays up.' : 'Thanks. Marked as gone.');
}
function askHazard(hz) {
  const name = hazardName(hz.kind);
  showCard(
    `<div class="card-row"><span class="card-ico warn">${icon.alert}</span><div class="who"><strong>${esc(name)}: still there?</strong><span>You are passing the spot.</span></div><button class="iconbtn" data-x aria-label="Dismiss">${icon.close}</button></div>
     <div class="card-actions"><button class="chip" data-vote="1">Still there</button><button class="chip" data-vote="0">Gone</button></div>`,
    (el) => {
      for (const b of $$('[data-vote]', el)) {
        b.onclick = () => {
          voteHazard(hz.id, b.dataset.vote === '1');
          hideCard();
        };
      }
    },
    12000,
  );
}
function openRoadReport() {
  if (!live) return;
  openSheet(
    `${sheetHead('Report on the road')}
     <p class="hint">Marks the spot you are at. Drivers coming up to it are warned aloud, whichever room they are in. Your name is not attached.</p>
     <div class="road-grid">${cfg.hazards.map((h) => `<button class="road-tile" data-kind="${esc(h.key)}">${icon.alert}<span>${esc(h.label)}</span></button>`).join('')}</div>
     <p class="fine">Only report what you can see. In an emergency call 911 first.</p>`,
    (root) => {
      for (const b of $$('.road-tile', root)) {
        b.onclick = () => {
          live.reportedAt = performance.now();
          net.send({ t: 'hazard', kind: b.dataset.kind });
          closeSheet();
        };
      }
    },
  );
}
function openHazard(id) {
  const hz = live && live.hazards.get(id);
  if (!hz) return;
  const near = hz.dist < 600;
  openSheet(
    `${sheetHead(hazardName(hz.kind))}
     <p class="hint">${fmtDist(hz.dist, S.units)} ${esc(whereWords(Math.atan2(hz.right, hz.fwd)))} · reported ${hz.age < 1 ? 'just now' : hz.age + ' min ago'}${hz.count > 1 ? ` · confirmed by ${hz.count} drivers` : ''}</p>
     <div class="actions"><button class="act" id="hz-yes" ${near ? '' : 'disabled'}>${icon.check}<span>Still there</span></button><button class="act warn" id="hz-no" ${near ? '' : 'disabled'}>${icon.close}<span>Gone</span></button></div>
     ${near ? '' : '<p class="fine">You can confirm or clear a report once you are at the spot.</p>'}`,
    () => {
      $('#hz-yes').onclick = () => {
        voteHazard(id, true);
        closeSheet();
      };
      $('#hz-no').onclick = () => {
        voteHazard(id, false);
        closeSheet();
      };
    },
  );
}

/* ------------------------------------------------- "Who's around?", read aloud */
function rollCall() {
  const ps = [...live.peers.values()].filter((p) => p.audible && !p.muted);
  const shown = ps.filter((p) => !p.hidden).sort((a, b) => a.dist - b.dist);
  const parts = [];
  if (!ps.length) parts.push('Nobody in earshot right now.');
  else {
    parts.push(ps.length === 1 ? 'One driver in earshot.' : `${ps.length} drivers in earshot.`);
    for (const p of shown.slice(0, 4)) parts.push(`${p.name}${p.vehicle ? ', ' + p.vehicle : ''}, ${sayDist(p.dist, S.units)} ${whereWords(Math.atan2(p.right, p.fwd))}.`);
    if (shown.length > 4) parts.push(`And ${shown.length - 4} more.`);
    const hid = ps.length - shown.length;
    if (hid) parts.push(hid === 1 ? 'One driver is not sharing their location.' : `${hid} drivers are not sharing their location.`);
  }
  const hz = [...live.hazards.values()].sort((a, b) => a.dist - b.dist)[0];
  if (hz) parts.push(`${hazardName(hz.kind)} reported, ${sayDist(hz.dist, S.units)} ${whereWords(Math.atan2(hz.right, hz.fwd))}.`);
  return parts.join(' ');
}
$('#btn-who').onclick = () => {
  if (!live) return;
  const text = rollCall();
  const was = speaker.enabled;
  speaker.enabled = true; // asked for by hand, so it speaks even with spoken alerts off
  const spoke = speaker.say(text, { interrupt: true });
  speaker.enabled = was;
  if (!spoke) showCard(`<div class="card-row"><span class="card-ico">${icon.speak}</span><div class="who"><strong>Who's around</strong><span>${esc(text)}</span></div><button class="iconbtn" data-x aria-label="Dismiss">${icon.close}</button></div>`, null, 12000);
};
$('#btn-road').onclick = openRoadReport;

net.on('status', () => {
  if (net.status !== 'online') signedIn = false;
  renderConn();
});
net.on('open', hello);
net.on('audio', ({ sid, pcm }) => {
  if (!live) return;
  const p = live.peers.get(sid);
  if (!p || p.muted) return;
  // keep the last 20 seconds of what was heard, for "Say again"
  const at = performance.now();
  live.tape.push({ at, sid, pcm });
  while (live.tape.length && at - live.tape[0].at > 20000) live.tape.shift();
  if (!live.replay) audio.playFrame(sid, pcm);
});
net.on('msg', (m) => {
  switch (m.t) {
    case 'welcome':
      signedIn = true;
      cfg = m.cfg;
      plan = m.plan;
      lobby = m.lobby;
      blocked = m.blocked || [];
      store.profile = { ...store.profile, ...m.profile };
      persist();
      if (live) {
        // we were mid-drive when the connection dropped: walk straight back in
        for (const sid of [...live.peers.keys()]) dropPeer(sid);
        sendJoin();
      } else renderHome();
      break;
    case 'lobby':
      lobby = m.lobby;
      if (!live && !$('#scr-home').hidden) {
        renderConn();
        if (S.tab !== 'convoy') renderTab();
      }
      break;
    case 'joined':
      if (live) {
        live.label = m.label;
        live.convoy = m.convoy;
        live.range = m.convoy ? cfg.convoyRange : m.range;
        $('#live-room').textContent = m.label;
      }
      break;
    case 'peer': {
      if (!live) break;
      const old = live.peers.get(m.sid);
      const p = old || { sid: m.sid, e: 0, n: 0, de: 0, dn: 0, hd: 0, sp: 0, R: live.range, audible: false, muted: false, right: 0, fwd: 0, dist: 0, fresh: true };
      Object.assign(p, { pid: m.pid, bot: m.bot, name: m.name || 'Driver', vehicle: m.vehicle || '', year: m.year || 0, make: m.make || '', model: m.model || '', body: m.body || '', paint: m.paint || '', photo: m.photo || '', bio: m.bio || '', color: m.color || '#ffc533', avatar: m.avatar || '', thanks: m.thanks || 0, role: m.role || '' });
      live.peers.set(m.sid, p);
      if (!old && live.convoy && live.lost.has(m.pid)) {
        live.lost.delete(m.pid);
        notice(`${p.name} is back in range.`);
      }
      break;
    }
    case 'role':
      if (!live) break;
      if (m.by && live.role) notice(`${m.by} took over as ${live.role} car.`);
      live.role = m.role;
      if (sheetRefresh) sheetRefresh();
      break;
    case 'signal':
      if (live) onSignal(m);
      break;
    case 'signal-ok': {
      if (!live) break;
      const p = live.peers.get(m.sid);
      const sg = cfg.signals.find((x) => x.key === m.kind);
      live.stats.signalsOut++;
      if (p && sg) toast(`Sent to ${p.name}: "${sg.say}"`);
      break;
    }
    case 'signal-no':
      toast(m.why === 'slow' ? 'One signal every few seconds. Try again in a moment.' : 'That driver is out of earshot now.');
      break;
    case 'hazard-ok': {
      if (!live) break;
      live.myReports.add(m.id);
      live.stats.reports++;
      const def = cfg.hazards.find((x) => x.key === m.kind);
      toast(`${m.merged ? 'Confirmed' : 'Reported'}: ${def ? def.label : 'road report'}. Drivers within ${fmtDist(cfg.hazardRange, S.units)} are told as they approach.`, 3600);
      break;
    }
    case 'hazard-no':
      toast('One road report every 15 seconds.');
      break;
    case 'sos-ok':
      if (!live) break;
      if (m.on) {
        live.sos = { at: Date.now(), told: 0 };
        audio.cue('sos', 0);
        sayAlways('S O S sent. If you are in danger, call 9 1 1.', { interrupt: true });
      } else {
        live.sos = null;
        toast('SOS ended. Drivers are told you are OK.', 3600);
      }
      paintSos();
      break;
    case 'sos-end':
      if (!live) break;
      live.sos = null;
      paintSos();
      notice(`Your SOS ended after ${cfg.sosMinutes} minutes. Send it again if you still need help.`);
      break;
    case 'sos-no':
      toast('SOS can be sent once a minute.');
      break;
    case 's': {
      if (!live) break;
      const seen = new Set();
      for (const [sid, e, n, hd, sp, flags, R] of m.p) {
        seen.add(sid);
        let p = live.peers.get(sid);
        if (!p) {
          p = { sid, pid: '', name: 'Driver', vehicle: '', bio: '', color: '#ffc533', avatar: '', de: e, dn: n, muted: false, fresh: true, right: 0, fwd: 0, dist: 0 };
          live.peers.set(sid, p);
        }
        p.hidden = Boolean(flags & 4); // they keep their location private: the server sends no position
        if (!p.hidden) {
          p.e = e;
          p.n = n;
          if (p.wasHidden) p.fresh = true; // do not glide in from a stale spot
        }
        p.wasHidden = p.hidden;
        if (p.fresh && !p.hidden) {
          p.de = e;
          p.dn = n;
          p.fresh = false;
        }
        p.hd = hd;
        p.sp = sp;
        p.flagTalking = Boolean(flags & 1);
        p.audible = Boolean(flags & 2);
        p.sos = Boolean(flags & 8); // they raised an SOS: the server shows us where they are
        p.R = R;
      }
      for (const sid of [...live.peers.keys()]) if (!seen.has(sid)) dropPeer(sid, 'gone');
      if (live.sos) {
        if (typeof m.sos === 'number') {
          if (m.sos !== live.sos.told) {
            live.sos.told = m.sos;
            paintSos();
          }
        } else if (Date.now() - live.sos.at > 4000) {
          // the server no longer has it (we reconnected): do not leave a false "SOS is on" up
          live.sos = null;
          paintSos();
        }
      }
      const seenHz = new Set();
      for (const [id, e, n, kind, count, age] of m.h || []) {
        seenHz.add(id);
        let hz = live.hazards.get(id);
        if (!hz) {
          hz = { id, announced: false, asked: false, right: 0, fwd: 0, dist: Math.hypot(e, n) };
          live.hazards.set(id, hz);
        }
        Object.assign(hz, { e, n, kind, count, age });
      }
      for (const id of [...live.hazards.keys()]) if (!seenHz.has(id)) live.hazards.delete(id);
      if (!live.convoy) live.range = m.r;
      break;
    }
    case 'range':
      S.range = m.m;
      persist();
      break;
    case 'plan':
      plan = m.plan;
      S.range = Math.min(S.range, m.maxRange);
      persist();
      toast(plan === 'plus' ? 'Plus is on. Range now reaches ' + fmtDist(cfg.ranges.plus, S.units) + '.' : 'Back on the free plan.');
      if (!live) renderHome();
      break;
    case 'blocked':
      blocked = m.list;
      if (openSettings.paintBlocked) openSettings.paintBlocked();
      break;
    case 'code':
      S.tab = 'convoy';
      S.convoy = m.code;
      persist();
      renderHome();
      toast('New convoy code: ' + m.code + '. Share it with your group.');
      break;
    case 'profile':
      store.profile = m.profile;
      persist();
      paintPrivacy();
      break;
    case 'deleted':
      wipeStore();
      location.reload();
      break;
    case 'err':
      if (m.code === 'replaced') {
        net.close();
        if (live) leave();
        toast('Earshot was opened somewhere else with this profile.', 6000);
      } else if (m.code === 'auth') {
        // this browser's saved key no longer matches the server: start clean
        wipeStore();
        toast('This profile could not be verified. Starting fresh.', 5000);
        setTimeout(() => location.reload(), 1800);
      } else if (m.code === 'banned') {
        net.close();
        if (live) leave();
        toast(m.msg, 9000);
      } else toast(m.msg || 'Something went wrong.');
      break;
    default:
  }
});

/* -------------------------------------------------------------------- boot */
function boot() {
  if (!window.isSecureContext) {
    const url = `https://${location.hostname}:8443${location.pathname}`;
    $('#blocked-link').href = url;
    $('#blocked-link').textContent = url.replace('https://', '');
    return show('blocked');
  }
  // an invite link: remember the convoy, so it is waiting once the profile exists
  const invited = (new URLSearchParams(location.search).get('convoy') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (invited.length >= 3) {
    S.convoy = invited;
    S.tab = 'convoy';
    persist();
    history.replaceState(null, '', location.pathname);
  }
  if (!store.agreed || !store.profile) show('welcome');
  else {
    renderHome();
    show('home');
    if (invited.length >= 3) toast(`Convoy ${invited} is ready. Tap Jump in when your group is.`, 4200);
  }
  if (store.agreed && !store.profile) openProfile(true);
  net.connect();
  // a native shell (the Android app) drives the same screens through this
  installNative({
    state: () => ({
      ready: Boolean(store.agreed && store.profile),
      live: Boolean(live),
      label: live ? live.label : '',
      mode: live ? live.choice.mode : '',
      count: live ? [...live.peers.values()].filter((p) => p.audible).length : 0,
      micMode: S.micMode,
      muted: Boolean(live && (S.micMode === 'ptt' ? !live.latched : live.selfMuted)),
      talking: Boolean(live && audio.talking),
      listenOnly: Boolean(live && audio.listenOnly),
      sos: Boolean(live && live.sos),
      channels: cfg && cfg.channels ? cfg.channels.map((c) => ({ key: c.key, name: c.name })) : [],
      channel: S.channel || '',
      convoyCode: S.convoy || '',
    }),
    cmd: nativeCmd,
  });
  // expose a few internals for the automated browser test and for poking around in the console
  window.__earshot = { store, net, audio, radar, speaker, mediaKey, get live() { return live; }, get plan() { return plan; } };
}
boot();

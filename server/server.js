'use strict';
/*
 * Earshot prototype server.
 *
 * One Node process that does everything the production backend will later split
 * into separate services:
 *   - serves the web client (public/)
 *   - stores profiles, block lists and reports (data/store.json)
 *   - tracks every driver's live position (memory only, never written to disk)
 *   - decides who is in earshot of whom, five times a second
 *   - relays voice frames only between drivers who are in earshot
 *   - tells each client where nearby drivers are RELATIVE to them
 *     (metres east / north) - absolute coordinates never leave the server
 *   - runs the demo traffic (recorded voices driving around you)
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { WebSocketServer } = require('ws');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const DATA = path.join(ROOT, 'data');
const STORE_DIR = process.env.EARSHOT_STORE_DIR || DATA; // tests point this at a throwaway folder
const CERTS = path.join(ROOT, 'certs');

const CFG = {
  httpPort: Number(process.env.EARSHOT_HTTP_PORT) || 8600,
  httpsPort: Number(process.env.EARSHOT_HTTPS_PORT) || 8443,
  bind: process.env.EARSHOT_BIND || 'tailnet', // 'tailnet' = loopback + Tailscale only, 'all' = every interface
  tickMs: 200, // proximity + state broadcast
  frameMs: 20, // voice frame length
  sampleRate: 16000,
  ranges: { min: 50, def: 200, free: 300, plus: 1000 },
  convoyRange: 1500,
  visibleFactor: 1.5, // you can see a car on the radar a little before you can hear it
  maxAudible: 8, // nearest N voices only
  simAnchor: { lat: 10, lon: -150 }, // the virtual "Test Track" sits in the middle of the Pacific
  channelReach: 5, // in a channel your range carries this many times farther (CB-style: news from miles ahead)
  hazardRange: 1500, // road reports reach this far, whatever the earshot range is
  sosRange: 1500, // an SOS reaches drivers in the room this far away (a whole convoy at any distance)
  sosMinutes: 15, // an SOS ends by itself after this long
  sosEveryMs: 60000, // and cannot be raised again sooner than this
  hazards: [
    // ttl = minutes a report lives without being confirmed again
    { key: 'crash', label: 'Crash', ttl: 30 },
    { key: 'object', label: 'Object on road', ttl: 20 },
    { key: 'stopped', label: 'Stopped vehicle', ttl: 20 },
    { key: 'jam', label: 'Traffic jam', ttl: 15 },
    { key: 'police', label: 'Police', ttl: 30 },
  ],
  channels: [
    { key: 'cb19', name: 'CB 19', desc: 'Truckers and long-haul' },
    { key: 'commute', name: 'Commuters', desc: 'Traffic, shortcuts, small talk' },
    { key: 'meets', name: 'Car Meets', desc: 'Cruise nights and meet-ups' },
    { key: 'roadtrip', name: 'Road Trip', desc: 'Long drives, good company' },
    { key: 'moto', name: 'Two Wheels', desc: 'Riders with helmet comms' },
  ],
};

const M_PER_DEG_LAT = 110540;
const mPerDegLon = (lat) => 111320 * Math.cos((lat * Math.PI) / 180);
const rad = (deg) => (deg * Math.PI) / 180;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const rnd = (lo, hi) => lo + Math.random() * (hi - lo);
const now = () => Date.now();
const log = (...a) => console.log(new Date().toTimeString().slice(0, 8), ...a);

/* ----------------------------------------------------------------------------
 * Persistent store (profiles, blocks, reports). Positions and audio are never stored.
 * -------------------------------------------------------------------------- */
fs.mkdirSync(STORE_DIR, { recursive: true });
const STORE_FILE = path.join(STORE_DIR, 'store.json');
let store = { profiles: {}, reports: [], bans: {}, sos: [] };
try {
  store = { profiles: {}, reports: [], bans: {}, sos: [], ...JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')) };
  store.profiles ||= {};
  store.reports ||= [];
} catch {
  /* first run */
}
let saveTimer = null;
function saveStore() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const tmp = STORE_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(store), (err) => {
      if (err) return log('store write failed', err.message);
      fs.rename(tmp, STORE_FILE, () => {});
    });
  }, 400);
}
const pidOf = (id) => crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 12);
const hashToken = (t) => crypto.createHash('sha256').update('earshot:' + t).digest('hex');

const clean = (s, max) =>
  String(s ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/* ----------------------------------------------------------------------------
 * Vehicles: a fixed catalogue (make -> model -> body types) and a photo library.
 *
 * A profile stores only choices from the catalogue, never free text. Photos are
 * plain files in public/vehicles/photos/ named after the choice they show:
 *
 *   <year>_<make>_<model>_<body>_<colour>.jpg   2021_toyota_tacoma_truck_silver.jpg
 *   <from>-<to>_<make>_<model>_...              2016-2023_toyota_tacoma_silver.jpg
 *   <make>_<model>_<body>_<colour>.jpg          toyota_tacoma_truck_silver.jpg   (any year)
 *
 * After the year come make and model, then body and colour, each of which may be left out.
 * Lower case, anything that is not a letter or digit becomes "-" (mercedes-benz_c-class).
 * A photo for the driver's exact year beats a photo with no year; within each, the file
 * naming more of the choice wins. No file: the app draws the body type.
 *
 * A vehicle is private until its owner switches "show my vehicle" on: other drivers
 * are then sent the name and picture, otherwise nothing about it at all.
 * -------------------------------------------------------------------------- */
const VEHICLES = JSON.parse(fs.readFileSync(path.join(PUBLIC, 'data', 'vehicles.json'), 'utf8'));
const PHOTO_DIR = process.env.EARSHOT_PHOTO_DIR || path.join(PUBLIC, 'vehicles', 'photos');
const PHOTO_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const BODIES = new Set(VEHICLES.bodies);
const PAINTS = new Set(VEHICLES.colors.map((c) => c.name));
const slug = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

const YEAR_MIN = VEHICLES.yearMin || 1990;
const yearMax = () => new Date().getFullYear() + 1; // next year's models are on sale already

/* "toyota_tacoma_truck_silver" -> [{ file, from, to }], from/to = 0 when the name has no year */
let photoIndex = new Map();
let photoIndexAt = 0;
function photos() {
  if (Date.now() - photoIndexAt < 10000) return photoIndex;
  photoIndexAt = Date.now();
  const next = new Map();
  try {
    for (const f of fs.readdirSync(PHOTO_DIR)) {
      const ext = path.extname(f).toLowerCase();
      if (!PHOTO_EXT.has(ext)) continue;
      const m = /^(?:(\d{4})(?:-(\d{4}))?_)?(.+)$/.exec(f.slice(0, -ext.length).toLowerCase());
      const from = Number(m[1] || 0);
      const entry = { file: f, from, to: Number(m[2] || from) };
      if (!next.has(m[3])) next.set(m[3], []);
      next.get(m[3]).push(entry);
    }
  } catch {
    /* no photo folder yet */
  }
  photoIndex = next;
  return photoIndex;
}

function cleanVehicle(p = {}) {
  const str = (x) => (typeof x === 'string' ? x : '');
  const models = Object.hasOwn(VEHICLES.makes, str(p.make)) ? VEHICLES.makes[p.make] : null;
  const make = models ? p.make : '';
  const model = models && Object.hasOwn(models, str(p.model)) ? p.model : '';
  const y = typeof p.year === 'number' || /^\d{4}$/.test(str(p.year)) ? Number(p.year) : 0;
  const year = Number.isInteger(y) && y >= YEAR_MIN && y <= yearMax() ? y : 0;
  return { year, make, model, body: BODIES.has(p.body) ? p.body : '', paint: PAINTS.has(p.paint) ? p.paint : '' };
}

/* "Silver 2021 Toyota Tacoma", "Blue Honda Hatch", "Red Truck" */
function vehicleLabel(v) {
  const parts = [v.paint, v.year || '', v.make, v.model || v.body].filter(Boolean);
  if (parts.length && !v.make && !v.body) parts.push('vehicle');
  return parts.join(' ');
}

function vehiclePhoto(v) {
  if (!v.make || !v.model) return '';
  const idx = photos();
  const mm = `${slug(v.make)}_${slug(v.model)}`;
  const b = v.body && slug(v.body);
  const c = v.paint && slug(v.paint);
  const keys = [b && c && `${mm}_${b}_${c}`, c && `${mm}_${c}`, b && `${mm}_${b}`, mm].filter(Boolean);
  const url = (e) => '/vehicles/photos/' + encodeURIComponent(e.file);
  if (v.year) {
    // the exact year first; of several that cover it, the narrowest span of years
    for (const key of keys) {
      const hits = (idx.get(key) || []).filter((e) => e.from && e.from <= v.year && v.year <= e.to).sort((x, y) => x.to - x.from - (y.to - y.from));
      if (hits.length) return url(hits[0]);
    }
  }
  for (const key of keys) {
    const any = (idx.get(key) || []).find((e) => !e.from);
    if (any) return url(any);
  }
  if (!b) {
    // No body chosen, and the library only has this model by body ("..._civic_sedan").
    // Show the model's usual body (the first the catalogue lists) of the right years:
    // the app says which body the photo shows.
    const m = VEHICLES.makes[v.make];
    const bodies = (m && Object.hasOwn(m, v.model) && m[v.model]) || [];
    for (const body of bodies) {
      const list = idx.get(`${mm}_${slug(body)}`) || [];
      const hit = v.year ? list.filter((e) => e.from && e.from <= v.year && v.year <= e.to).sort((x, y) => x.to - x.from - (y.to - y.from))[0] : list.find((e) => !e.from);
      if (hit) return url(hit);
    }
  }
  return '';
}

const VEHICLE_KEYS = ['year', 'make', 'model', 'body', 'paint', 'vehicle', 'photo'];
/* What other drivers are sent: the vehicle only if its owner made it public. */
function publicProfile(p) {
  const out = { ...p };
  if (!p.showVehicle) for (const k of VEHICLE_KEYS) out[k] = k === 'year' ? 0 : '';
  delete out.showVehicle;
  delete out.showLocation; // sent with every position update instead, as a flag
  return out;
}

/* A stored record as a live profile. "thanks" is counted by the server and never taken from the phone. */
function profileOf(rec) {
  return { ...sanitizeProfile(rec), thanks: Math.max(0, Math.floor(Number(rec.thanks) || 0)) };
}

function sanitizeProfile(p = {}) {
  const avatar = typeof p.avatar === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(p.avatar) && p.avatar.length <= 90000 ? p.avatar : '';
  const v = cleanVehicle(p);
  return {
    name: clean(p.name, 24) || 'Driver',
    ...v,
    vehicle: vehicleLabel(v),
    photo: vehiclePhoto(v),
    showVehicle: p.showVehicle === true,
    showLocation: p.showLocation !== false, // on unless the driver turned it off
    bio: clean(p.bio, 100),
    color: /^#[0-9a-fA-F]{6}$/.test(p.color) ? p.color.toLowerCase() : '#ffb547',
    avatar,
  };
}

/* ----------------------------------------------------------------------------
 * Demo traffic voices
 * -------------------------------------------------------------------------- */
const BOT_DEFS = JSON.parse(fs.readFileSync(path.join(__dirname, 'bots.json'), 'utf8'));
const FRAME_BYTES = (CFG.sampleRate * CFG.frameMs * 2) / 1000; // 640
for (const def of BOT_DEFS) {
  def.clips = [];
  const dir = path.join(DATA, 'voices', def.key);
  for (let i = 0; i < def.lines.length; i++) {
    try {
      def.clips.push(fs.readFileSync(path.join(dir, `${i}.pcm`)));
    } catch {
      /* missing clip: bot stays silent */
    }
  }
}

/* ----------------------------------------------------------------------------
 * Quick signals: short spoken lines one driver sends to one other driver
 * ("Thank you!", "Heads up. Your lights are off."). The clip is streamed to the
 * receiver as if the sender had said it, so it comes from the sender's direction.
 * -------------------------------------------------------------------------- */
const SIGNALS = JSON.parse(fs.readFileSync(path.join(__dirname, 'signals.json'), 'utf8'));
const SIGNAL_VOICES = { a: 'en_US-amy-medium', b: 'en_US-ryan-medium' }; // what a person can pick
const signalClips = new Map(); // "<voice>/<key>" -> Buffer
function signalClip(voice, key) {
  const id = `${voice}/${key}`;
  if (!signalClips.has(id)) {
    let clip = null;
    try {
      clip = fs.readFileSync(path.join(DATA, 'voices', 'signals', voice, `${key}.pcm`));
    } catch {
      /* no clip: the signal still arrives, silently */
    }
    signalClips.set(id, clip);
  }
  return signalClips.get(id);
}
const THANKS_EVERY_MS = 20 * 3600 * 1000; // one counted thank-you per pair of drivers per day

/* ----------------------------------------------------------------------------
 * Road reports: a driver marks the spot they are at ("crash", "object on road").
 * Drivers approaching it are told, whatever room they are in. No name is attached.
 * -------------------------------------------------------------------------- */
const hazards = new Map(); // id -> { id, kind, lat, lon, at, exp, by:Set<pid>, gone:Set<pid> }
let nextHazardId = 1;
const hazardDef = (kind) => CFG.hazards.find((h) => h.key === kind);
const metresBetween = (aLat, aLon, bLat, bLon) => Math.hypot((bLon - aLon) * mPerDegLon(aLat), (bLat - aLat) * M_PER_DEG_LAT);

/* ----------------------------------------------------------------------------
 * Sessions
 * -------------------------------------------------------------------------- */
let nextSid = 1;
const sessions = new Map(); // sid -> session (humans only)
const byId = new Map(); // profile id -> session
const convoyCodes = new Set();

function newSession(conn) {
  const s = {
    sid: nextSid++,
    conn,
    id: null,
    pid: null,
    profile: null,
    plan: 'free',
    room: null, // 'everyone' | 'ch:<key>' | 'cv:<CODE>'
    range: CFG.ranges.def,
    hasPos: false,
    lat: 0,
    lon: 0,
    hd: 0,
    sp: 0,
    posAt: 0,
    lastAudioAt: 0,
    audioBudget: 0,
    audioBudgetAt: 0,
    mutes: new Set(), // sids this session has muted
    known: new Set(), // sids whose profile card we already sent
    hears: new Set(), // sids currently audible to this session
    listeners: [], // sessions that currently receive this session's voice
    demo: false,
    demoCount: 5,
    bots: [],
    nextBotTalkAt: 0,
    role: '', // in a convoy: 'lead', 'sweep' or ''
    sos: null, // { at } while this driver's SOS is on
    lastSosAt: 0,
    clips: [], // spoken signals waiting to be streamed to this session: { sid, clip, pos, start, sent }
    lastSignalAt: 0,
    lastHazardAt: 0,
    demoHazard: null, // a road report only this session sees, so the feature can be tried alone
    framesIn: 0,
    framesOut: 0,
  };
  if (nextSid > 60000) nextSid = 1;
  return s;
}

function send(s, obj) {
  if (s.conn.open) s.conn.send(JSON.stringify(obj));
}

function blockedEitherWay(a, b) {
  const pa = store.profiles[a.id];
  const pb = b.bot ? null : store.profiles[b.id];
  return Boolean((pa && pa.blocked && pa.blocked.includes(b.pid)) || (pb && pb.blocked && pb.blocked.includes(a.pid)));
}

function roomLabel(room) {
  if (!room) return '';
  if (room === 'everyone') return 'Everyone Nearby';
  if (room.startsWith('ch:')) return CFG.channels.find((c) => 'ch:' + c.key === room)?.name || 'Channel';
  return 'Convoy ' + room.slice(3);
}

function maxRangeFor(s) {
  return s.plan === 'plus' ? CFG.ranges.plus : CFG.ranges.free;
}
/* How far this driver's voice carries in the room they are in. */
function reach(s) {
  return s.room && s.room.startsWith('ch:') ? s.range * CFG.channelReach : s.range;
}

function lobbyCounts() {
  const out = { everyone: 0, channels: {}, online: sessions.size };
  for (const c of CFG.channels) out.channels[c.key] = 0;
  for (const s of sessions.values()) {
    if (s.room === 'everyone') out.everyone++;
    else if (s.room && s.room.startsWith('ch:')) out.channels[s.room.slice(3)] = (out.channels[s.room.slice(3)] || 0) + 1;
  }
  return out;
}

/* Position right now, extrapolated a little from the last report so 1 Hz GPS looks smooth. */
function livePos(s, t) {
  if (s.bot || s.sp < 1) return s;
  const dt = Math.min(1.5, (t - s.posAt) / 1000);
  if (dt <= 0) return s;
  const d = s.sp * dt;
  return {
    lat: s.lat + (d * Math.cos(rad(s.hd))) / M_PER_DEG_LAT,
    lon: s.lon + (d * Math.sin(rad(s.hd))) / mPerDegLon(s.lat),
  };
}

/* ----------------------------------------------------------------------------
 * Message handling
 * -------------------------------------------------------------------------- */
function onText(s, raw) {
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  if (!m || typeof m.t !== 'string') return;
  if (m.t === 'ping') return send(s, { t: 'pong', ts: m.ts, now: now() });
  if (m.t === 'hello') return onHello(s, m);
  if (!s.id) return; // everything else needs a profile

  switch (m.t) {
    case 'profile': {
      Object.assign(store.profiles[s.id], sanitizeProfile(m.profile));
      s.profile = profileOf(store.profiles[s.id]);
      saveStore();
      send(s, { t: 'profile', profile: s.profile });
      // everyone who knows this driver gets the new card on the next tick
      for (const o of sessions.values()) o.known.delete(s.sid);
      break;
    }
    case 'privacy': {
      // the two switches on the talk screen: change who sees what without resending the card
      if (typeof m.showVehicle === 'boolean') s.profile.showVehicle = m.showVehicle && Boolean(s.profile.vehicle);
      if (typeof m.showLocation === 'boolean') s.profile.showLocation = m.showLocation;
      Object.assign(store.profiles[s.id], s.profile);
      saveStore();
      send(s, { t: 'profile', profile: s.profile });
      for (const o of sessions.values()) o.known.delete(s.sid);
      break;
    }
    case 'role': {
      // Convoy roles: one lead car in front, one sweep car at the back. Taking a role frees it from whoever had it.
      if (!s.room || !s.room.startsWith('cv:')) break;
      const role = m.role === 'lead' || m.role === 'sweep' ? m.role : '';
      for (const o of sessions.values()) {
        if (o.room !== s.room) continue;
        if (o !== s && role && o.role === role) {
          o.role = '';
          send(o, { t: 'role', role: '', by: s.profile.name });
        }
        o.known.delete(s.sid);
        s.known.delete(o.sid);
      }
      s.role = role;
      send(s, { t: 'role', role });
      break;
    }
    case 'signal': {
      const sg = SIGNALS.find((x) => x.key === m.kind);
      if (!sg || !s.room) break;
      const t = now();
      const no = (why) => send(s, { t: 'signal-no', sid: m.sid, kind: sg.key, why });
      if (t - s.lastSignalAt < 3000) return no('slow');
      const bot = s.bots.find((b) => b.sid === m.sid);
      const target = bot || sessions.get(m.sid);
      // both ways in earshot. A driver who muted or blocked you looks the same as one out of range.
      // The one exception: anyone an SOS reached may answer it, however far away they are.
      const answeringSos = Boolean(sg.key === 'coming' && !bot && target && sosReaches(target, s));
      if (!answeringSos && (!target || !s.hears.has(target.sid) || (!bot && (target.room !== s.room || !target.hears.has(s.sid))))) return no('far');
      s.lastSignalAt = t;
      send(s, { t: 'signal-ok', sid: target.sid, kind: sg.key });
      if (bot) {
        // demo drivers answer, in their own voice
        const answer = { hello: 'hello', thanks: 'ok', sorry: 'ok', ok: '', merge: 'thanks' }[sg.key];
        bot.replyKind = answer === undefined ? 'thanks' : answer;
        bot.replyAt = bot.replyKind ? t + rnd(1300, 2200) : 0;
        break;
      }
      deliverSignal(target, s.sid, sg.key, SIGNAL_VOICES[m.voice] || SIGNAL_VOICES.a, answeringSos ? s.profile.name : undefined);
      if (sg.key === 'thanks') countThanks(target, s);
      break;
    }
    case 'sos': {
      // "I need help": tells the drivers around (the whole convoy, in a convoy) and shows them where
      // this driver is until it is cancelled, even with "Show location" off. The phone says so first.
      if (!s.room) break;
      if (m.on === false) {
        if (s.sos) log(`sos cancelled by ${s.profile.name}`);
        s.sos = null;
        send(s, { t: 'sos-ok', on: false });
        break;
      }
      if (s.sos) {
        send(s, { t: 'sos-ok', on: true, minutes: CFG.sosMinutes });
        break;
      }
      const t = now();
      if (t - s.lastSosAt < CFG.sosEveryMs) {
        send(s, { t: 'sos-no', why: 'slow' });
        break;
      }
      s.lastSosAt = t;
      s.sos = { at: t };
      store.sos.push({ at: new Date().toISOString(), pid: s.pid, name: s.profile.name, room: s.room });
      if (store.sos.length > 500) store.sos.shift();
      saveStore();
      send(s, { t: 'sos-ok', on: true, minutes: CFG.sosMinutes });
      log(`SOS from ${s.profile.name} in ${s.room}`);
      // demo traffic: the nearest demo driver answers
      const near = s.bots.filter((b) => s.hears.has(b.sid))[0] || s.bots[0];
      if (near) {
        near.replyKind = 'coming';
        near.replyAt = t + rnd(2600, 3600);
      }
      break;
    }
    case 'hazard': {
      const def = hazardDef(m.kind);
      if (!def || !s.hasPos) break;
      const t = now();
      if (t - s.lastHazardAt < 15000) return send(s, { t: 'hazard-no', why: 'slow' });
      s.lastHazardAt = t;
      const here = livePos(s, t);
      let h = [...hazards.values()].find((x) => x.kind === def.key && metresBetween(here.lat, here.lon, x.lat, x.lon) < 150);
      const merged = Boolean(h);
      if (!h) {
        h = { id: nextHazardId++, kind: def.key, lat: here.lat, lon: here.lon, at: t, exp: 0, by: new Set(), gone: new Set() };
        hazards.set(h.id, h);
      }
      h.by.add(s.pid);
      h.gone.delete(s.pid);
      h.exp = t + def.ttl * 60000;
      send(s, { t: 'hazard-ok', id: h.id, kind: h.kind, merged });
      log(`road report: ${def.label}${merged ? ' (confirmed)' : ''}`);
      break;
    }
    case 'hazard-vote': {
      const t = now();
      if (s.demoHazard && s.demoHazard.id === m.id) {
        if (m.there === false) s.demoHazard = { gone: true, againAt: t + 45000 };
        break;
      }
      const h = hazards.get(m.id);
      if (!h || !s.hasPos) break;
      const here = livePos(s, t);
      if (metresBetween(here.lat, here.lon, h.lat, h.lon) > 600) break; // only people who are there get a say
      if (m.there === false) {
        h.gone.add(s.pid);
        const onlyReporter = h.by.size === 1 && h.by.has(s.pid);
        h.by.delete(s.pid);
        if (onlyReporter || h.gone.size >= 2) hazards.delete(h.id);
      } else if (m.there === true) {
        h.by.add(s.pid);
        h.gone.delete(s.pid);
        h.exp = t + hazardDef(h.kind).ttl * 60000;
      }
      break;
    }
    case 'join': {
      let room = 'everyone';
      if (m.mode === 'channel' && CFG.channels.some((c) => c.key === m.channel)) room = 'ch:' + m.channel;
      else if (m.mode === 'convoy') {
        const code = clean(m.code, 8).toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (code.length < 3) return send(s, { t: 'err', code: 'badcode', msg: 'Convoy codes are 3 to 8 letters or numbers.' });
        convoyCodes.add(code);
        room = 'cv:' + code;
      }
      s.room = room;
      s.known.clear();
      s.mutes.clear();
      s.hears.clear();
      if (Number.isFinite(m.range)) s.range = clamp(m.range, CFG.ranges.min, maxRangeFor(s));
      s.role = '';
      s.sos = null; // an SOS belongs to the room it was raised in
      send(s, { t: 'joined', room, label: roomLabel(room), range: reach(s), convoy: room.startsWith('cv:') });
      syncBots(s);
      log(`join  ${s.profile.name} -> ${room}`);
      break;
    }
    case 'leave': {
      leaveRoom(s);
      send(s, { t: 'left' });
      break;
    }
    case 'pos': {
      const hd = Number(m.hd);
      const sp = Number(m.sp);
      let lat;
      let lon;
      if (Number.isFinite(m.x) && Number.isFinite(m.y)) {
        // Test Track: metres east/north of the virtual anchor
        lat = CFG.simAnchor.lat + clamp(m.y, -50000, 50000) / M_PER_DEG_LAT;
        lon = CFG.simAnchor.lon + clamp(m.x, -50000, 50000) / mPerDegLon(CFG.simAnchor.lat);
      } else {
        lat = Number(m.lat);
        lon = Number(m.lon);
      }
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
      s.lat = lat;
      s.lon = lon;
      if (Number.isFinite(hd)) s.hd = ((hd % 360) + 360) % 360;
      s.sp = Number.isFinite(sp) ? clamp(sp, 0, 90) : 0;
      s.posAt = now();
      const first = !s.hasPos;
      s.hasPos = true;
      if (first) syncBots(s);
      break;
    }
    case 'range': {
      if (Number.isFinite(m.m)) s.range = clamp(m.m, CFG.ranges.min, maxRangeFor(s));
      send(s, { t: 'range', m: s.range });
      break;
    }
    case 'plan': {
      // Prototype only: flips the plan with no payment. Production reads this from the store receipt.
      s.plan = m.plan === 'plus' ? 'plus' : 'free';
      store.profiles[s.id].plan = s.plan;
      saveStore();
      s.range = clamp(s.range, CFG.ranges.min, maxRangeFor(s));
      send(s, { t: 'plan', plan: s.plan, range: s.range, maxRange: maxRangeFor(s) });
      break;
    }
    case 'mute': {
      const sid = Number(m.sid);
      if (m.on) s.mutes.add(sid);
      else s.mutes.delete(sid);
      break;
    }
    case 'block':
    case 'unblock': {
      const pid = clean(m.pid, 24);
      if (!pid || pid === s.pid) break;
      const p = store.profiles[s.id];
      p.blocked ||= [];
      p.blockedNames ||= {};
      if (m.t === 'block') {
        if (!p.blocked.includes(pid)) p.blocked.push(pid);
        p.blockedNames[pid] = clean(m.name, 24) || 'Driver';
      } else {
        p.blocked = p.blocked.filter((x) => x !== pid);
        delete p.blockedNames[pid];
      }
      saveStore();
      send(s, { t: 'blocked', list: p.blocked.map((x) => ({ pid: x, name: p.blockedNames[x] || 'Driver' })) });
      break;
    }
    case 'report': {
      const pid = clean(m.pid, 24);
      if (!pid) break;
      store.reports.push({ at: new Date().toISOString(), from: s.pid, fromName: s.profile.name, about: pid, aboutName: clean(m.name, 24), reason: clean(m.reason, 40), note: clean(m.note, 300), room: s.room });
      if (store.reports.length > 2000) store.reports.shift();
      saveStore();
      send(s, { t: 'reported', pid });
      log(`report ${s.profile.name} -> ${clean(m.name, 24)} (${clean(m.reason, 40)})`);
      break;
    }
    case 'demo': {
      s.demo = Boolean(m.on);
      if (Number.isFinite(m.count)) s.demoCount = clamp(Math.round(m.count), 1, BOT_DEFS.length);
      syncBots(s);
      break;
    }
    case 'newcode': {
      let code;
      do {
        code = Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[crypto.randomInt(24)]).join('');
      } while (convoyCodes.has(code));
      convoyCodes.add(code);
      send(s, { t: 'code', code });
      break;
    }
    case 'delete': {
      // Delete my account and everything stored about me.
      delete store.profiles[s.id];
      saveStore();
      send(s, { t: 'deleted' });
      s.conn.close();
      break;
    }
    default:
  }
}

function onHello(s, m) {
  const id = String(m.id || '');
  const token = String(m.token || '');
  if (!/^[A-Za-z0-9-]{8,64}$/.test(id) || token.length < 16 || token.length > 128) return send(s, { t: 'err', code: 'badhello', msg: 'Bad sign-in.' });
  if (store.bans && store.bans[pidOf(id)]) {
    send(s, { t: 'err', code: 'banned', msg: 'This profile has been removed for breaking the rules of the road.' });
    return s.conn.close();
  }
  let p = store.profiles[id];
  if (p && p.token !== hashToken(token)) {
    send(s, { t: 'err', code: 'auth', msg: 'This profile belongs to another device.' });
    return s.conn.close();
  }
  const fresh = sanitizeProfile(m.profile);
  if (!p) {
    p = store.profiles[id] = { token: hashToken(token), plan: 'free', blocked: [], blockedNames: {}, createdAt: new Date().toISOString(), ...fresh };
    log(`new profile: ${fresh.name}`);
  } else if (m.profile) Object.assign(p, fresh);
  p.lastSeen = new Date().toISOString();
  saveStore();

  const old = byId.get(id);
  if (old && old !== s) {
    send(old, { t: 'err', code: 'replaced', msg: 'Signed in from another tab or device.' });
    old.conn.close();
    dropSession(old);
  }
  s.id = id;
  s.pid = pidOf(id);
  s.plan = p.plan === 'plus' ? 'plus' : 'free';
  s.profile = profileOf(p);
  sessions.set(s.sid, s);
  byId.set(id, s);
  send(s, {
    t: 'welcome',
    sid: s.sid,
    pid: s.pid,
    profile: s.profile,
    plan: s.plan,
    blocked: (p.blocked || []).map((x) => ({ pid: x, name: (p.blockedNames || {})[x] || 'Driver' })),
    cfg: {
      ranges: CFG.ranges,
      convoyRange: CFG.convoyRange,
      channels: CFG.channels,
      maxAudible: CFG.maxAudible,
      visibleFactor: CFG.visibleFactor,
      bots: BOT_DEFS.length,
      channelReach: CFG.channelReach,
      signals: SIGNALS.map(({ key, label, say, group }) => ({ key, label, say, group })),
      hazards: CFG.hazards.map(({ key, label }) => ({ key, label })),
      hazardRange: CFG.hazardRange,
      sosRange: CFG.sosRange,
      sosMinutes: CFG.sosMinutes,
    },
    lobby: lobbyCounts(),
  });
}

function onBinary(s, buf) {
  if (!s.id || !s.room || !s.hasPos) return;
  if (buf.length < 160 || buf.length > 1920 || buf.length % 2) return;
  // token bucket: at most ~60 frames a second
  const t = now();
  s.audioBudget = Math.min(30, s.audioBudget + ((t - s.audioBudgetAt) / 1000) * 60);
  s.audioBudgetAt = t;
  if (s.audioBudget < 1) return;
  s.audioBudget -= 1;
  s.lastAudioAt = t;
  s.framesIn++;
  if (!s.listeners.length) return;
  const out = Buffer.allocUnsafe(buf.length + 2);
  out.writeUInt16LE(s.sid, 0);
  buf.copy(out, 2);
  for (const l of s.listeners) {
    if (l.conn.open && l.conn.buffered() < 200000) {
      l.conn.send(out);
      l.framesOut++;
    }
  }
}

function leaveRoom(s) {
  if (s.room) log(`leave ${s.profile?.name} <- ${s.room}`);
  s.room = null;
  s.hasPos = false;
  s.hears.clear();
  s.known.clear();
  s.listeners = [];
  s.bots = [];
  s.clips = [];
  s.demoHazard = null;
  s.role = '';
  s.sos = null;
}

/* Hand a spoken signal to a driver: a note for the screen, and the clip as voice frames
   that carry the sender's id, so the phone places it where the sender is. */
/* Does this driver's SOS reach that one? Same room, neither blocked the other, and close enough
   (a convoy is told wherever its members are). */
function sosReaches(from, to) {
  if (!from.sos || from === to || !from.room || from.room !== to.room || !from.hasPos || !to.hasPos) return false;
  if (blockedEitherWay(from, to)) return false;
  if (from.room.startsWith('cv:')) return true;
  const kx = mPerDegLon(from.lat);
  return Math.hypot((to.lon - from.lon) * kx, (to.lat - from.lat) * M_PER_DEG_LAT) <= CFG.sosRange;
}

function deliverSignal(target, fromSid, kind, voice, name) {
  // the name rides along when answering an SOS: the sender may be too far away to have that driver's card
  send(target, { t: 'signal', from: fromSid, kind, name });
  const clip = signalClip(voice, kind);
  if (clip && target.clips.length < 4) target.clips.push({ sid: fromSid, clip, pos: 0, start: 0, sent: 0 });
}
function streamClips(s, t) {
  const c = s.clips[0];
  if (!c) return;
  if (!c.start) c.start = t;
  const due = Math.floor((t - c.start) / CFG.frameMs) + 1 - c.sent;
  for (let k = 0; k < Math.min(due, 6); k++) {
    if (c.pos + FRAME_BYTES > c.clip.length) {
      s.clips.shift();
      return;
    }
    if (s.conn.open && s.conn.buffered() < 200000) {
      const out = Buffer.allocUnsafe(FRAME_BYTES + 2);
      out.writeUInt16LE(c.sid, 0);
      c.clip.copy(out, 2, c.pos, c.pos + FRAME_BYTES);
      s.conn.send(out);
      s.framesOut++;
    }
    c.pos += FRAME_BYTES;
    c.sent++;
  }
}
/* "Thank you" doubles as reputation: each driver can add one to another's count per day. */
function countThanks(target, from) {
  const rec = store.profiles[target.id];
  if (!rec) return;
  const t = now();
  rec.thanksFrom = rec.thanksFrom || {};
  if (rec.thanksFrom[from.pid] && t - rec.thanksFrom[from.pid] < THANKS_EVERY_MS) return;
  rec.thanksFrom[from.pid] = t;
  rec.thanks = (Number(rec.thanks) || 0) + 1;
  target.profile.thanks = rec.thanks;
  saveStore();
  send(target, { t: 'profile', profile: target.profile });
  for (const o of sessions.values()) o.known.delete(target.sid);
}

function dropSession(s) {
  leaveRoom(s);
  sessions.delete(s.sid);
  if (byId.get(s.id) === s) byId.delete(s.id);
}

/* ----------------------------------------------------------------------------
 * Demo traffic: recorded voices that drive past, across and around you.
 * Only the driver who switched it on can see or hear their bots.
 * -------------------------------------------------------------------------- */
const BOT_SID_BASE = 61000;
const PATTERNS = ['orbit', 'pass', 'parked', 'oncoming', 'cross', 'orbit'];

function syncBots(s) {
  if (!s.room || !s.hasPos || !s.demo) {
    s.bots = [];
    return;
  }
  while (s.bots.length > s.demoCount) s.bots.pop();
  while (s.bots.length < s.demoCount) {
    const i = s.bots.length;
    const def = BOT_DEFS[i];
    const bot = {
      bot: true,
      owner: s,
      sid: BOT_SID_BASE + i,
      pid: 'bot-' + def.key,
      def,
      profile: { ...sanitizeProfile({ ...def, showVehicle: true }), thanks: def.thanks || 0 },
      range: CFG.ranges.plus,
      lat: 0,
      lon: 0,
      hd: 0,
      sp: 0,
      pattern: PATTERNS[i % PATTERNS.length],
      clip: null,
      clipPos: 0,
      clipStart: 0,
      framesSent: 0,
      lineIdx: Math.floor(Math.random() * def.clips.length),
      respawnAt: 0,
      lastAudioAt: 0,
      replyAt: 0,
      replyKind: '',
    };
    spawnBot(bot, true);
    s.bots.push(bot);
  }
  s.nextBotTalkAt = now() + 1200;
}

function placeRelative(bot, owner, fwd, right) {
  const h = rad(owner.hd);
  const e = fwd * Math.sin(h) + right * Math.cos(h);
  const n = fwd * Math.cos(h) - right * Math.sin(h);
  bot.lat = owner.lat + n / M_PER_DEG_LAT;
  bot.lon = owner.lon + e / mPerDegLon(owner.lat);
}

function spawnBot(bot, first) {
  const o = bot.owner;
  const R = Math.min(o.range, 400);
  if (!first && bot.pattern !== 'orbit') {
    const options = ['pass', 'oncoming', 'cross', 'parked'];
    bot.pattern = options[Math.floor(Math.random() * options.length)];
  }
  switch (bot.pattern) {
    case 'pass': // overtakes you in the left lane
      placeRelative(bot, o, first ? -R * 0.55 : -R * 1.15, -3.7);
      bot.hd = o.hd;
      bot.sp = o.sp + rnd(7, 11);
      break;
    case 'oncoming': // comes toward you on the other side of the road
      placeRelative(bot, o, first ? R * 0.8 : R * 1.25, -9);
      bot.hd = (o.hd + 180) % 360;
      bot.sp = rnd(11, 16);
      break;
    case 'cross': // crosses an intersection ahead of you, right to left
      placeRelative(bot, o, R * rnd(0.15, 0.35) + o.sp * 6, first ? R * 0.7 : R * 1.2);
      bot.hd = (o.hd + 270) % 360;
      bot.sp = rnd(9, 13);
      break;
    case 'parked': // pulled over ahead on the right
      placeRelative(bot, o, R * rnd(0.18, 0.35) + o.sp * 8, R * rnd(0.06, 0.14));
      bot.hd = o.hd;
      bot.sp = 0;
      break;
    case 'orbit': // circles you: best for checking left / right / behind
    default:
      bot.orbitF = bot.orbitF || (bot.sid % 2 ? rnd(0.68, 0.78) : rnd(0.35, 0.42)); // fraction of the owner's range
      bot.orbitDir = bot.sid % 2 ? -1 : 1;
      bot.orbitA = bot.orbitA ?? rnd(0, Math.PI * 2);
      bot.sp = rnd(7, 10);
      break;
  }
}

function moveBots(s, dt, t) {
  const o = s;
  const R = Math.min(o.range, 400);
  for (const bot of s.bots) {
    if (bot.pattern === 'orbit') {
      bot.orbitR = Math.max(12, bot.orbitF * R);
      bot.orbitA += (bot.orbitDir * bot.sp * dt) / bot.orbitR;
      const e = Math.sin(bot.orbitA) * bot.orbitR;
      const n = Math.cos(bot.orbitA) * bot.orbitR;
      bot.lat = o.lat + n / M_PER_DEG_LAT;
      bot.lon = o.lon + e / mPerDegLon(o.lat);
      bot.hd = (((bot.orbitA * 180) / Math.PI + (bot.orbitDir > 0 ? 90 : -90)) % 360 + 360) % 360;
      continue;
    }
    const d = bot.sp * dt;
    bot.lat += (d * Math.cos(rad(bot.hd))) / M_PER_DEG_LAT;
    bot.lon += (d * Math.sin(rad(bot.hd))) / mPerDegLon(bot.lat);
    const e = (bot.lon - o.lon) * mPerDegLon(o.lat);
    const n = (bot.lat - o.lat) * M_PER_DEG_LAT;
    const dist = Math.hypot(e, n);
    if (dist > R * 1.5 + 30) {
      // out of sight: come back as something else after a short gap
      if (!bot.respawnAt) bot.respawnAt = t + rnd(1500, 5000);
      else if (t >= bot.respawnAt) {
        bot.respawnAt = 0;
        spawnBot(bot, false);
      }
    } else bot.respawnAt = 0;
  }
}

function botSpeech(s, t) {
  // start a new line now and then, from a bot the owner can actually hear
  if (t >= s.nextBotTalkAt) {
    const talking = s.bots.filter((b) => b.clip).length;
    const audible = s.bots.filter((b) => !b.clip && s.hears.has(b.sid) && b.def.clips.length);
    if (talking < 2 && audible.length) {
      const bot = audible[Math.floor(Math.random() * audible.length)];
      bot.lineIdx = (bot.lineIdx + 1) % bot.def.clips.length;
      bot.clip = bot.def.clips[bot.lineIdx];
      bot.clipPos = 0;
      bot.clipStart = t;
      bot.framesSent = 0;
      s.nextBotTalkAt = t + rnd(2600, 6000);
    } else s.nextBotTalkAt = t + 500;
  }
  for (const bot of s.bots) {
    if (!bot.clip) continue;
    const due = Math.floor((t - bot.clipStart) / CFG.frameMs) + 1 - bot.framesSent;
    for (let k = 0; k < Math.min(due, 6); k++) {
      if (bot.clipPos + FRAME_BYTES > bot.clip.length) {
        bot.clip = null;
        break;
      }
      bot.lastAudioAt = t;
      if (s.hears.has(bot.sid) && s.conn.open && s.conn.buffered() < 200000) {
        const out = Buffer.allocUnsafe(FRAME_BYTES + 2);
        out.writeUInt16LE(bot.sid, 0);
        bot.clip.copy(out, 2, bot.clipPos, bot.clipPos + FRAME_BYTES);
        s.conn.send(out);
        s.framesOut++;
      }
      bot.clipPos += FRAME_BYTES;
      bot.framesSent++;
    }
  }
}

let lastBotTick = now();
setInterval(() => {
  const t = now();
  const dt = Math.min(0.25, (t - lastBotTick) / 1000);
  lastBotTick = t;
  for (const s of sessions.values()) {
    streamClips(s, t);
    if (!s.bots.length) continue;
    moveBots(s, dt, t);
    botSpeech(s, t);
    for (const bot of s.bots) {
      if (bot.replyAt && t >= bot.replyAt) {
        bot.replyAt = 0;
        if (s.hears.has(bot.sid) || (bot.replyKind === 'coming' && s.sos)) deliverSignal(s, bot.sid, bot.replyKind, bot.def.voice);
      }
    }
  }
}, CFG.frameMs);

/* ----------------------------------------------------------------------------
 * The proximity tick: who can see and hear whom.
 * (Production replaces this O(n^2) loop with geographic cells.)
 * -------------------------------------------------------------------------- */
function tick() {
  const t = now();
  for (const h of hazards.values()) if (t > h.exp) hazards.delete(h.id);
  for (const s of sessions.values()) {
    if (s.sos && t - s.sos.at > CFG.sosMinutes * 60000) {
      s.sos = null;
      send(s, { t: 'sos-end', why: 'time' });
    }
  }
  const rooms = new Map();
  for (const s of sessions.values()) {
    s.listeners = [];
    if (!s.room || !s.hasPos) continue;
    s.live = livePos(s, t);
    if (!rooms.has(s.room)) rooms.set(s.room, []);
    rooms.get(s.room).push(s);
  }
  for (const [room, members] of rooms) {
    const convoy = room.startsWith('cv:');
    for (const a of members) {
      const me = a.live;
      const kx = mPerDegLon(me.lat);
      const list = [];
      let sosTold = 0; // how many drivers this driver's own SOS is reaching
      const consider = (b, pos) => {
        const e = (pos.lon - me.lon) * kx;
        const n = (pos.lat - me.lat) * M_PER_DEG_LAT;
        const dist = Math.hypot(e, n);
        const R = b.bot ? a.range : convoy ? CFG.convoyRange : Math.min(reach(a), reach(b));
        if (blockedEitherWay(a, b)) return;
        const inSos = convoy || dist <= CFG.sosRange;
        if (a.sos && inSos) sosTold++;
        // a driver whose SOS is on is shown, with their position, to everyone it reaches
        const sos = Boolean(!b.bot && b.sos && inSos);
        if (!sos) {
          if (dist > R * CFG.visibleFactor) return;
          // a driver who hides their location exists for others only while in earshot,
          // so the "nearby but not audible" band cannot be used to close in on them
          if (!b.bot && b.profile.showLocation === false && dist > R) return;
        }
        list.push({ b, e, n, dist, R, sos });
      };
      for (const b of members) if (b !== a) consider(b, b.live);
      for (const b of a.bots) consider(b, b);
      list.sort((x, y) => x.dist - y.dist);

      const hears = new Set();
      const peers = [];
      const hiddenPeers = []; // kept apart: the list below is in distance order, which would give them away
      const inView = new Set(); // a driver who leaves and comes back gets their card sent again
      let audibleCount = 0;
      for (const it of list) {
        const { b } = it;
        inView.add(b.sid);
        let flags = 0;
        if (t - b.lastAudioAt < 400) flags |= 1; // talking
        if (it.sos) flags |= 8; // SOS
        if (it.dist <= it.R && audibleCount < CFG.maxAudible) {
          audibleCount++;
          flags |= 2; // in earshot
          if (!a.mutes.has(b.sid)) {
            hears.add(b.sid);
            if (!b.bot) b.listeners.push(a);
          }
        }
        if (!a.known.has(b.sid)) send(a, { t: 'peer', sid: b.sid, pid: b.pid, bot: Boolean(b.bot), role: b.role || '', ...publicProfile(b.profile) });
        if (!b.bot && b.profile.showLocation === false && !it.sos) {
          // location hidden: no position, heading or speed leaves the server
          hiddenPeers.push([b.sid, null, null, null, null, flags | 4, it.R]);
        } else {
          peers.push([b.sid, Math.round(it.e * 10) / 10, Math.round(it.n * 10) / 10, Math.round(b.hd), Math.round(b.sp * 10) / 10, flags, it.R]);
        }
      }
      a.known = inView;
      a.hears = hears;
      hiddenPeers.sort((x, y) => x[0] - y[0]);
      for (const h of hiddenPeers) peers.push(h);
      // road reports near this driver: [id, metres east, metres north, kind, drivers who confirmed it, minutes old]
      const hz = [];
      for (const h of hazards.values()) {
        const e = (h.lon - me.lon) * kx;
        const n = (h.lat - me.lat) * M_PER_DEG_LAT;
        if (Math.hypot(e, n) <= CFG.hazardRange) hz.push([h.id, Math.round(e), Math.round(n), h.kind, h.by.size, Math.round((t - h.at) / 60000)]);
      }
      demoHazard(a, me, t);
      if (a.demoHazard && a.demoHazard.id) {
        const h = a.demoHazard;
        hz.push([h.id, Math.round((h.lon - me.lon) * kx), Math.round((h.lat - me.lat) * M_PER_DEG_LAT), h.kind, 1, Math.round((t - h.at) / 60000)]);
      }
      send(a, { t: 's', p: peers, h: hz, r: reach(a), fi: a.framesIn, fo: a.framesOut, sos: a.sos ? sosTold : undefined });
    }
  }
}
/* With demo traffic on, keep one made-up road report about half a kilometre ahead of the
   driver, so the alert can be heard and seen without a second person. */
function demoHazard(s, me, t) {
  if (!s.demo) {
    s.demoHazard = null;
    return;
  }
  const h = s.demoHazard;
  if (h && h.gone) {
    if (t < h.againAt) return;
  } else if (h) {
    const d = metresBetween(me.lat, me.lon, h.lat, h.lon);
    if (d <= CFG.hazardRange * 0.9 && t - h.at < 6 * 60000) return;
  }
  const kinds = ['stopped', 'object', 'jam', 'crash'];
  const ahead = 420 + Math.random() * 160;
  s.demoHazard = {
    id: -(1 + Math.floor(Math.random() * 1e6)),
    kind: kinds[Math.floor(Math.random() * kinds.length)],
    lat: me.lat + (Math.cos(rad(s.hd)) * ahead) / M_PER_DEG_LAT,
    lon: me.lon + (Math.sin(rad(s.hd)) * ahead) / mPerDegLon(me.lat),
    at: t,
  };
}
setInterval(tick, CFG.tickMs);
setInterval(() => {
  const lobby = lobbyCounts();
  for (const s of sessions.values()) send(s, { t: 'lobby', lobby });
}, 3000);

/* ----------------------------------------------------------------------------
 * Transports. WebSocket is the normal one. The HTTP streaming fallback exists
 * because some phones refuse WebSockets to a self-signed certificate.
 * -------------------------------------------------------------------------- */
function attach(conn) {
  const s = newSession(conn);
  conn.onmessage = (data, isBinary) => {
    try {
      if (isBinary) onBinary(s, data);
      else onText(s, data.toString());
    } catch (err) {
      log('handler error', err);
    }
  };
  conn.onclose = () => dropSession(s);
}

function wsConn(ws) {
  const conn = {
    open: true,
    send: (d) => ws.send(d, { binary: typeof d !== 'string' }),
    buffered: () => ws.bufferedAmount,
    close: () => ws.close(),
    onmessage: null,
    onclose: null,
  };
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('message', (data, isBinary) => conn.onmessage && conn.onmessage(data, isBinary));
  ws.on('close', () => {
    conn.open = false;
    conn.onclose && conn.onclose();
  });
  ws.on('error', () => {});
  return conn;
}

const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
wss.on('connection', (ws) => attach(wsConn(ws)));
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 15000);

// --- HTTP streaming fallback: POST /t/open, GET /t/down?k=, POST /t/up?k=
// Wire format in both directions: [u32 length][u8 kind: 0 text, 1 binary, 2 keepalive][payload]
const pollConns = new Map();
function frameMsg(d) {
  const body = typeof d === 'string' ? Buffer.from(d) : d;
  const out = Buffer.allocUnsafe(5 + body.length);
  out.writeUInt32LE(body.length, 0);
  out.writeUInt8(typeof d === 'string' ? 0 : 1, 4);
  body.copy(out, 5);
  return out;
}
function handleTransport(req, res, url) {
  if (url.pathname === '/t/open' && req.method === 'POST') {
    const k = crypto.randomBytes(16).toString('hex');
    const conn = { open: true, res: null, queue: [], onmessage: null, onclose: null, lastUp: now() };
    conn.send = (d) => {
      const f = frameMsg(d);
      if (conn.res) conn.res.write(f);
      else if (conn.queue.length < 500) conn.queue.push(f);
    };
    conn.buffered = () => (conn.res ? conn.res.writableLength : 0);
    conn.close = () => {
      if (!conn.open) return;
      conn.open = false;
      pollConns.delete(k);
      if (conn.res) conn.res.end();
      conn.onclose && conn.onclose();
    };
    pollConns.set(k, conn);
    attach(conn);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ k }));
  }
  const conn = pollConns.get(url.searchParams.get('k'));
  if (!conn) {
    res.writeHead(410);
    return res.end();
  }
  if (url.pathname === '/t/down' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
    res.write(Buffer.alloc(5 * 410).fill(Buffer.from([0, 0, 0, 0, 2]))); // padding of keepalives so the browser starts streaming at once
    conn.res = res;
    for (const f of conn.queue) res.write(f);
    conn.queue = [];
    req.on('close', () => conn.close());
    return;
  }
  if (url.pathname === '/t/up' && req.method === 'POST') {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 512 * 1024) req.destroy();
      else chunks.push(c);
    });
    req.on('end', () => {
      conn.lastUp = now();
      const buf = Buffer.concat(chunks);
      let off = 0;
      while (off + 5 <= buf.length) {
        const len = buf.readUInt32LE(off);
        const kind = buf.readUInt8(off + 4);
        off += 5;
        if (off + len > buf.length) break;
        if (kind < 2 && conn.onmessage) conn.onmessage(buf.subarray(off, off + len), kind === 1);
        off += len;
      }
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
    });
    return;
  }
  res.writeHead(404);
  res.end();
}
setInterval(() => {
  const t = now();
  const keep = Buffer.from([0, 0, 0, 0, 2]);
  for (const conn of pollConns.values()) {
    if (t - conn.lastUp > 30000) conn.close();
    else if (conn.res) conn.res.write(keep);
  }
}, 10000);

/* ----------------------------------------------------------------------------
 * HTTP(S)
 * -------------------------------------------------------------------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.crt': 'application/x-x509-ca-cert',
  '.apk': 'application/vnd.android.package-archive',
  '.woff2': 'font/woff2',
};

let certInfo = { kind: 'none' };

/* ----------------------------------------------------------------------------
 * Moderation: read the reports, remove a driver, let one back in.
 * Every request needs the admin key (EARSHOT_ADMIN_KEY, or the one kept in data/admin.key).
 * -------------------------------------------------------------------------- */
const ADMIN_KEY_FILE = path.join(STORE_DIR, 'admin.key');
let ADMIN_KEY = process.env.EARSHOT_ADMIN_KEY || '';
if (!ADMIN_KEY) {
  try {
    ADMIN_KEY = fs.readFileSync(ADMIN_KEY_FILE, 'utf8').trim();
  } catch {
    ADMIN_KEY = crypto.randomBytes(18).toString('base64url');
    fs.writeFileSync(ADMIN_KEY_FILE, ADMIN_KEY + '\n', { mode: 0o600 });
  }
}
function adminSummary() {
  const byDriver = new Map();
  for (const r of store.reports) {
    if (!byDriver.has(r.about)) byDriver.set(r.about, { pid: r.about, name: r.aboutName, reports: [], reporters: new Set() });
    const d = byDriver.get(r.about);
    d.name = r.aboutName || d.name;
    d.reports.push({ at: r.at, reason: r.reason, note: r.note, room: r.room, fromName: r.fromName, from: r.from });
    d.reporters.add(r.from);
  }
  const online = new Map([...sessions.values()].map((x) => [x.pid, x]));
  const drivers = [...byDriver.values()]
    .map((d) => ({ pid: d.pid, name: d.name, count: d.reports.length, reporters: d.reporters.size, last: d.reports[d.reports.length - 1].at, online: online.has(d.pid), banned: Boolean(store.bans[d.pid]), demo: d.pid.startsWith('bot-'), reports: d.reports.slice(-20).reverse() }))
    .sort((a, b) => (a.last < b.last ? 1 : -1));
  return { drivers, bans: Object.entries(store.bans).map(([pid, b]) => ({ pid, ...b })), online: sessions.size, profiles: Object.keys(store.profiles).length, reports: store.reports.length, sos: store.sos.slice(-20).reverse() };
}
function handleAdmin(req, res, url) {
  const json = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  };
  const key = String(req.headers['x-admin-key'] || '');
  const good = key.length === ADMIN_KEY.length && crypto.timingSafeEqual(Buffer.from(key), Buffer.from(ADMIN_KEY));
  if (!good) return json(401, { error: 'Wrong or missing admin key.' });
  if (req.method === 'GET' && url.pathname === '/api/admin/summary') return json(200, adminSummary());
  if (req.method === 'POST' && (url.pathname === '/api/admin/ban' || url.pathname === '/api/admin/unban')) {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 4000) req.destroy();
    });
    req.on('end', () => {
      let m;
      try {
        m = JSON.parse(body || '{}');
      } catch {
        return json(400, { error: 'Bad request.' });
      }
      const pid = clean(m.pid, 24);
      if (!/^[a-f0-9]{12}$/.test(pid)) return json(400, { error: 'Not a driver id.' });
      if (url.pathname.endsWith('/unban')) {
        delete store.bans[pid];
        log(`admin: let ${pid} back in`);
      } else {
        store.bans[pid] = { at: new Date().toISOString(), name: clean(m.name, 24), reason: clean(m.reason, 80) };
        for (const x of [...sessions.values()]) {
          if (x.pid !== pid) continue;
          send(x, { t: 'err', code: 'banned', msg: 'This profile has been removed for breaking the rules of the road.' });
          x.conn.close();
          dropSession(x);
        }
        log(`admin: removed ${pid} (${clean(m.name, 24)})`);
      }
      saveStore();
      json(200, adminSummary());
    });
    return undefined;
  }
  return json(404, { error: 'No such admin action.' });
}

function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/t/')) return handleTransport(req, res, url);
  if (url.pathname.startsWith('/api/admin/')) return handleAdmin(req, res, url);
  if (url.pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: true, online: sessions.size, cert: certInfo.kind, uptime: Math.round(process.uptime()) }));
  }
  if (url.pathname === '/ca.crt') {
    const ca = path.join(CERTS, 'ca.crt');
    if (!fs.existsSync(ca)) {
      res.writeHead(404);
      return res.end('No local certificate authority on this server.');
    }
    res.writeHead(200, { 'Content-Type': MIME['.crt'], 'Content-Disposition': 'attachment; filename="earshot-test-ca.crt"' });
    return fs.createReadStream(ca).pipe(res);
  }
  if (url.pathname === '/api/vehicle') {
    // which label and photo a choice of make / model / body / colour would get
    const v = cleanVehicle(Object.fromEntries(url.searchParams));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ...v, vehicle: vehicleLabel(v), photo: vehiclePhoto(v) }));
  }
  let rel;
  try {
    rel = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400);
    return res.end();
  }
  if (rel.endsWith('/')) rel += 'index.html';
  const photoPrefix = '/vehicles/photos/';
  const base = rel.startsWith(photoPrefix) ? PHOTO_DIR : PUBLIC;
  const file = path.normalize(path.join(base, rel.startsWith(photoPrefix) ? rel.slice(photoPrefix.length) : rel));
  if (!file.startsWith(base + path.sep)) {
    res.writeHead(403);
    return res.end();
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      if (rel === photoPrefix + 'credits.json') {
        // no photo credits yet is not an error: the library is simply empty
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
        return res.end('{}');
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'Content-Length': st.size, 'Last-Modified': st.mtime.toUTCString() });
    fs.createReadStream(file).pipe(res);
  });
}

function upgrade(req, socket, head) {
  if (new URL(req.url, 'http://x').pathname !== '/ws') return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
}

function tailscaleInfo() {
  try {
    const j = JSON.parse(execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 4000 }));
    return { name: (j.Self.DNSName || '').replace(/\.$/, ''), ips: j.Self.TailscaleIPs || [] };
  } catch {
    return { name: '', ips: [] };
  }
}

function localAddrs() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) for (const a of list) if (a.family === 'IPv4') out.push({ name, address: a.address, internal: a.internal });
  return out;
}

function ensureCerts(ts) {
  fs.mkdirSync(CERTS, { recursive: true });
  const tsCrt = path.join(CERTS, 'ts.crt');
  const tsKey = path.join(CERTS, 'ts.key');
  if (fs.existsSync(tsCrt) && fs.existsSync(tsKey)) {
    certInfo = { kind: 'tailscale' };
    return { cert: fs.readFileSync(tsCrt), key: fs.readFileSync(tsKey) };
  }
  const crt = path.join(CERTS, 'server.crt');
  const key = path.join(CERTS, 'server.key');
  const sans = ['DNS:localhost', 'IP:127.0.0.1'];
  if (ts.name) sans.push('DNS:' + ts.name, 'DNS:' + ts.name.split('.')[0]);
  for (const a of localAddrs()) if (!a.internal) sans.push('IP:' + a.address);
  const sanLine = [...new Set(sans)].join(',');
  const stamp = path.join(CERTS, 'server.san');
  const upToDate = fs.existsSync(crt) && fs.existsSync(key) && fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === sanLine;
  if (!upToDate) {
    const run = (args) => execFileSync('openssl', args, { stdio: 'ignore' });
    const caKey = path.join(CERTS, 'ca.key');
    const caCrt = path.join(CERTS, 'ca.crt');
    if (!fs.existsSync(caCrt) || !fs.existsSync(caKey)) {
      run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKey, '-out', caCrt, '-days', '3650', '-subj', '/CN=Earshot Test CA/O=Earshot prototype', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
    }
    const csr = path.join(CERTS, 'server.csr');
    const ext = path.join(CERTS, 'server.ext');
    run(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', csr, '-subj', `/CN=${ts.name || 'earshot.local'}`]);
    fs.writeFileSync(ext, `basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=${sanLine}\n`);
    run(['x509', '-req', '-in', csr, '-CA', caCrt, '-CAkey', caKey, '-CAcreateserial', '-out', crt, '-days', '397', '-sha256', '-extfile', ext]);
    fs.writeFileSync(stamp, sanLine);
    fs.chmodSync(key, 0o600);
    fs.chmodSync(caKey, 0o600);
  }
  certInfo = { kind: 'self-signed' };
  return { cert: fs.readFileSync(crt), key: fs.readFileSync(key) };
}

function start() {
  const ts = tailscaleInfo();
  const tsIp = ts.ips.find((ip) => ip.includes('.')) || localAddrs().find((a) => a.name.startsWith('tailscale'))?.address;
  const hosts = CFG.bind === 'all' ? ['0.0.0.0'] : ['127.0.0.1', ...(tsIp ? [tsIp] : [])];
  let tls = null;
  try {
    tls = ensureCerts(ts);
  } catch (err) {
    log('could not prepare an HTTPS certificate:', err.message);
  }
  const redirecting = (req, res) => {
    // Phones need HTTPS for the microphone. Plain HTTP is only useful on this machine itself.
    const host = (req.headers.host || '').split(':')[0];
    if (tls && host && host !== 'localhost' && host !== '127.0.0.1') {
      res.writeHead(302, { Location: `https://${host}:${CFG.httpsPort}${req.url}` });
      return res.end();
    }
    handler(req, res);
  };
  for (const host of hosts) {
    const h = http.createServer(redirecting);
    h.on('upgrade', upgrade);
    h.on('error', (e) => log(`http ${host}:${CFG.httpPort} failed: ${e.message}`));
    h.listen(CFG.httpPort, host);
    if (tls) {
      const hs = https.createServer(tls, handler);
      hs.on('upgrade', upgrade);
      hs.on('error', (e) => log(`https ${host}:${CFG.httpsPort} failed: ${e.message}`));
      hs.listen(CFG.httpsPort, host);
    }
  }
  log('Earshot prototype server is up.');
  log(`  On this machine:        http://localhost:${CFG.httpPort}`);
  if (tls) {
    if (ts.name) log(`  Phones on your tailnet: https://${ts.name}:${CFG.httpsPort}`);
    if (tsIp) log(`  ...or by address:       https://${tsIp}:${CFG.httpsPort}`);
    log(`  Certificate: ${certInfo.kind}${certInfo.kind === 'self-signed' ? ' (phones will show a warning - see README, "Trusted HTTPS")' : ''}`);
  }
  log(`  Moderation page: /admin.html   (key: ${process.env.EARSHOT_ADMIN_KEY ? 'from EARSHOT_ADMIN_KEY' : ADMIN_KEY_FILE})`);
  log(`  Listening on: ${hosts.join(', ')}   demo voices: ${BOT_DEFS.filter((b) => b.clips.length).length}/${BOT_DEFS.length}`);
}

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
start();

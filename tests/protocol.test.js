'use strict';
/*
 * Server protocol test. Starts a private copy of the server on spare ports with a
 * throwaway data folder, connects fake drivers and checks the rules that matter:
 * who sees whom, who hears whom, blocking, muting, plans, demo traffic, both transports.
 *
 *   npm test
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const WebSocket = require('ws');

const PORT = Number(process.env.EARSHOT_TEST_PORT) || 8611; // set EARSHOT_TEST_PORT if something else holds this port
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'earshot-test-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
let passes = 0;
function check(name, cond, detail = '') {
  if (cond) {
    passes++;
    console.log(`  ok    ${name}`);
  } else {
    failures++;
    console.log(`  FAIL  ${name} ${detail}`);
  }
}

/* The server saves a moment after a change; on a busy machine that moment stretches. */
async function readStore(tmp) {
  for (let i = 0; i < 30; i++) {
    try {
      return JSON.parse(fs.readFileSync(path.join(tmp, 'store.json'), 'utf8'));
    } catch {
      await sleep(150);
    }
  }
  return JSON.parse(fs.readFileSync(path.join(tmp, 'store.json'), 'utf8'));
}

class Driver {
  constructor(name) {
    this.name = name;
    this.id = 'test-' + name + '-' + Math.random().toString(36).slice(2, 10);
    this.token = 'tok-' + Math.random().toString(36).repeat(2);
    this.msgs = [];
    this.frames = [];
    this.state = null;
    this.peers = new Map();
  }
  connect(token = this.token) {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
      this.ws.on('open', () => this.send({ t: 'hello', id: this.id, token, profile: { name: this.name, make: 'Toyota', model: 'Camry', paint: 'Blue', vehicle: 'free text is ignored', showVehicle: true, color: '#ff0000' } }));
      this.ws.on('message', (data, isBinary) => {
        if (isBinary) return this.frames.push({ sid: data.readUInt16LE(0), len: data.length - 2 });
        const m = JSON.parse(data.toString());
        this.msgs.push(m);
        if (m.t === 's') this.state = m;
        if (m.t === 'peer') this.peers.set(m.sid, m);
        if (m.t === 'welcome') {
          this.sid = m.sid;
          this.pid = m.pid;
          this.welcome = m;
          resolve(m);
        }
        if (m.t === 'err') resolve(m);
      });
      this.ws.on('error', reject);
    });
  }
  send(o) {
    this.ws.send(JSON.stringify(o));
  }
  pos(x, y, hd = 0, sp = 0) {
    this.send({ t: 'pos', x, y, hd, sp });
  }
  talk(n = 5) {
    for (let i = 0; i < n; i++) this.ws.send(Buffer.alloc(640, 1));
  }
  sees(other) {
    return this.state?.p.find((p) => p[0] === other.sid);
  }
  last(type) {
    return [...this.msgs].reverse().find((m) => m.t === type);
  }
  heardFrom(other) {
    return this.frames.filter((f) => f.sid === other.sid).length;
  }
  reset() {
    this.frames = [];
  }
}

async function main() {
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')], {
    env: { ...process.env, EARSHOT_HTTP_PORT: PORT, EARSHOT_HTTPS_PORT: PORT + 1, EARSHOT_STORE_DIR: tmp, EARSHOT_PHOTO_DIR: path.join(tmp, 'photos'), EARSHOT_ADMIN_KEY: 'test-admin-key' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => (serverLog += d));
  server.stderr.on('data', (d) => (serverLog += d));
  await sleep(1200);
  if (/EADDRINUSE/.test(serverLog)) {
    // another server already holds the port: the checks would run against that one, not this code
    console.log(`Port ${PORT} is in use. Stop what holds it, or run with EARSHOT_TEST_PORT=<a free port>.`);
    server.kill();
    process.exit(2);
  }

  try {
    console.log('Sign-in');
    const a = new Driver('Ana');
    const b = new Driver('Ben');
    const w = await a.connect();
    await b.connect();
    check('welcome carries a session id and the channel list', w.t === 'welcome' && w.sid > 0 && w.cfg.channels.length >= 3);
    check('new profiles start on the free plan', w.plan === 'free');

    console.log('Everyone Nearby');
    a.send({ t: 'join', mode: 'everyone', range: 200 });
    b.send({ t: 'join', mode: 'everyone', range: 200 });
    a.pos(0, 0);
    b.pos(100, 0);
    await sleep(500);
    const ab = a.sees(b);
    const ba = b.sees(a);
    check('A sees B 100 m to the east', ab && Math.abs(ab[1] - 100) < 1 && Math.abs(ab[2]) < 1, JSON.stringify(ab));
    check('B sees A 100 m to the west', ba && Math.abs(ba[1] + 100) < 1, JSON.stringify(ba));
    check('both are flagged in earshot', ab && ba && ab[5] & 2 && ba[5] & 2);
    check('A received B\'s profile card', a.peers.get(b.sid)?.name === 'Ben');
    check('profile card does not leak the account id or token', !JSON.stringify(a.peers.get(b.sid)).includes(b.id) && !JSON.stringify(a.peers.get(b.sid)).includes(b.token));
    check('state never contains absolute coordinates', !JSON.stringify(a.state).includes('lat') && !JSON.stringify(a.state).includes('-150'));

    a.reset();
    b.reset();
    a.talk(5);
    await sleep(300);
    check('B hears A', b.heardFrom(a) === 5, `got ${b.heardFrom(a)}`);
    check('A does not hear their own voice back', a.frames.length === 0);
    check('B shows A as talking', (b.sees(a)?.[5] & 1) === 1);

    console.log('Distance');
    b.pos(250, 0);
    await sleep(500);
    b.reset();
    a.talk(5);
    await sleep(300);
    check('at 250 m (range 200) B is still on the radar', Boolean(a.sees(b)));
    check('...but not in earshot', a.sees(b) && !(a.sees(b)[5] & 2));
    check('...and no voice is forwarded', b.heardFrom(a) === 0, `got ${b.heardFrom(a)}`);
    b.pos(400, 0);
    await sleep(500);
    check('at 400 m B is off the radar entirely', !a.sees(b));
    const cardsBefore = a.msgs.filter((m) => m.t === 'peer' && m.sid === b.sid).length;
    b.pos(100, 0);
    await sleep(500);
    const cardsAfter = a.msgs.filter((m) => m.t === 'peer' && m.sid === b.sid).length;
    check('when B comes back into view, B\'s card is sent again', cardsAfter === cardsBefore + 1, `${cardsBefore} -> ${cardsAfter}`);
    b.pos(400, 0);
    await sleep(500);

    console.log('Range and plans');
    a.send({ t: 'range', m: 900 });
    await sleep(100);
    check('free plan caps range at 300 m', a.last('range')?.m === 300, JSON.stringify(a.last('range')));
    a.send({ t: 'plan', plan: 'plus' });
    b.send({ t: 'plan', plan: 'plus' });
    await sleep(100);
    a.send({ t: 'range', m: 900 });
    b.send({ t: 'range', m: 900 });
    await sleep(500);
    check('Plus allows 900 m', a.last('range')?.m === 900);
    check('with both on 900 m, B at 400 m is back in earshot', a.sees(b) && (a.sees(b)[5] & 2) === 2);
    b.send({ t: 'range', m: 200 });
    await sleep(500);
    check('range is mutual: if B shrinks to 200 m neither hears the other', a.sees(b) === undefined || !(a.sees(b)[5] & 2));
    a.send({ t: 'plan', plan: 'free' });
    b.send({ t: 'plan', plan: 'free' });
    a.send({ t: 'range', m: 200 });
    b.send({ t: 'range', m: 200 });
    b.pos(60, 80); // 100 m away, north-east
    await sleep(500);

    console.log('Mute, block, report');
    b.send({ t: 'mute', sid: a.sid, on: true });
    await sleep(400);
    b.reset();
    a.talk(5);
    await sleep(300);
    check('muted driver is not forwarded', b.heardFrom(a) === 0);
    check('...but still shown on the radar', Boolean(b.sees(a)));
    b.send({ t: 'mute', sid: a.sid, on: false });
    await sleep(400);
    b.reset();
    a.talk(5);
    await sleep(300);
    check('unmute restores voice', b.heardFrom(a) === 5);

    b.send({ t: 'block', pid: a.pid, name: 'Ana' });
    await sleep(500);
    b.reset();
    a.reset();
    a.talk(5);
    b.talk(5);
    await sleep(300);
    check('blocked driver vanishes for the blocker', !b.sees(a));
    check('...and the blocker vanishes for them', !a.sees(b));
    check('...and no voice crosses in either direction', b.heardFrom(a) === 0 && a.heardFrom(b) === 0);
    check('block list is returned', b.last('blocked')?.list.some((x) => x.pid === a.pid));
    b.send({ t: 'unblock', pid: a.pid });
    await sleep(500);
    check('unblock brings them back', Boolean(b.sees(a)));
    b.send({ t: 'report', pid: a.pid, name: 'Ana', reason: 'harassment' });
    await sleep(700);
    const saved = await readStore(tmp);
    check('report is saved for review', saved.reports.length === 1 && saved.reports[0].reason === 'harassment');
    check('positions are never written to disk', !JSON.stringify(saved).includes('"lat"') && !JSON.stringify(saved).includes('"lon"'));
    check('tokens are stored hashed', !JSON.stringify(saved).includes(a.token));

    console.log('Channels and convoys');
    b.send({ t: 'join', mode: 'channel', channel: 'cb19' });
    b.pos(60, 80);
    await sleep(500);
    check('drivers in different rooms do not see each other', !a.sees(b) && !b.sees(a));
    a.send({ t: 'newcode' });
    await sleep(100);
    const code = a.last('code')?.code;
    check('server issues a convoy code', /^[A-Z]{4}$/.test(code || ''), code);
    a.send({ t: 'join', mode: 'convoy', code });
    b.send({ t: 'join', mode: 'convoy', code: code.toLowerCase() });
    a.pos(0, 0);
    b.pos(0, 1200);
    await sleep(500);
    check('convoy members hear each other at 1.2 km', a.sees(b) && (a.sees(b)[5] & 2) === 2);
    check('convoy code is case-insensitive', b.last('joined')?.label === 'Convoy ' + code);
    const lobby = a.last('lobby');
    check('lobby counts are broadcast', !lobby || typeof lobby.lobby.everyone === 'number');

    console.log('Demo traffic');
    a.send({ t: 'join', mode: 'everyone', range: 300 });
    a.pos(5000, 5000);
    a.send({ t: 'demo', on: true, count: 5 });
    a.reset();
    await sleep(6500);
    const bots = [...a.peers.values()].filter((p) => p.bot);
    check('five demo drivers appear', bots.length === 5, `got ${bots.length}`);
    check('demo drivers drive vehicles from the catalogue', bots.length > 0 && bots.every((p) => p.make && p.model && p.vehicle.includes(p.make)), JSON.stringify(bots.map((p) => p.vehicle)));
    check('demo drivers are placed around the owner', a.state.p.filter((p) => p[0] >= 61000).length >= 2);
    check('demo voices arrive as audio frames', a.frames.filter((f) => f.sid >= 61000).length > 20, `got ${a.frames.length}`);
    check('demo frames are 20 ms of 16 kHz audio', a.frames.every((f) => f.len === 640));
    check('another driver never sees someone else\'s demo traffic', ![...b.peers.values()].some((p) => p.bot));
    a.send({ t: 'demo', on: false });
    await sleep(500);
    check('demo traffic can be switched off', a.state.p.filter((p) => p[0] >= 61000).length === 0);

    console.log('Vehicles');
    const getJson = (p) =>
      new Promise((resolve) =>
        http.get(`http://127.0.0.1:${PORT}${p}`, (res) => {
          let d = '';
          res.on('data', (c) => (d += c));
          res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body: d }));
        }),
      );
    const setCar = async (drv, car) => {
      drv.send({ t: 'profile', profile: { name: drv.name, color: '#ff0000', showVehicle: true, ...car } });
      await sleep(250);
      return drv.last('profile').profile;
    };
    check('the vehicle name is built from the choices, never from free text', a.welcome.profile.vehicle === 'Blue Toyota Camry', a.welcome.profile.vehicle);
    let pr = await setCar(a, { make: 'Toyota', model: 'Tacoma', body: 'Truck', paint: 'Silver' });
    check('make, model, body and colour are all kept', pr.make === 'Toyota' && pr.model === 'Tacoma' && pr.body === 'Truck' && pr.paint === 'Silver' && pr.vehicle === 'Silver Toyota Tacoma', JSON.stringify(pr));
    pr = await setCar(a, {});
    check('every part is optional', pr.make === '' && pr.model === '' && pr.body === '' && pr.paint === '' && pr.vehicle === '');
    pr = await setCar(a, { body: 'Truck', paint: 'Red' });
    check('body and colour work without a make', pr.vehicle === 'Red Truck', pr.vehicle);
    pr = await setCar(a, { make: '<img src=x>', model: 'Tacoma', body: 'Spaceship', paint: 'Glitter' });
    check('anything not in the catalogue is dropped', pr.make === '' && pr.model === '' && pr.body === '' && pr.paint === '' && pr.vehicle === '', JSON.stringify(pr));
    pr = await setCar(a, { make: 'Honda', model: 'Tacoma' });
    check('a model must belong to its make', pr.make === 'Honda' && pr.model === '' && pr.vehicle === 'Honda', JSON.stringify(pr));
    pr = await setCar(a, { make: '__proto__', model: 'constructor' });
    check('odd names cannot reach the catalogue internals', pr.make === '' && pr.model === '');
    pr = await setCar(a, { year: 2021, make: 'Toyota', model: 'Tacoma', body: 'Truck', paint: 'Silver' });
    check('the model year is kept and named', pr.year === 2021 && pr.vehicle === 'Silver 2021 Toyota Tacoma', JSON.stringify(pr));
    pr = await setCar(a, { year: '2019', make: 'Toyota', model: 'Sienna', body: 'Van' });
    check('Van is a body type, and a year sent as text still counts', pr.body === 'Van' && pr.year === 2019 && pr.vehicle === '2019 Toyota Sienna', JSON.stringify(pr));
    const nextYear = new Date().getFullYear() + 1;
    const yearsOut = [];
    for (const y of [1989, nextYear + 1, 2021.5, '20x1', -2021, null]) yearsOut.push((await setCar(a, { year: y, make: 'Toyota', model: 'Camry' })).year);
    check('years outside 1990 to next year, or not a year at all, are dropped', yearsOut.every((y) => y === 0), JSON.stringify(yearsOut));
    pr = await setCar(a, { year: nextYear, make: 'Toyota', model: 'Camry' });
    check('next year\'s model is allowed', pr.year === nextYear);

    const photoDir = path.join(tmp, 'photos');
    fs.mkdirSync(photoDir, { recursive: true });
    const png = fs.readFileSync(path.join(__dirname, '..', 'public', 'icon-192.png'));
    fs.writeFileSync(path.join(photoDir, 'honda_civic.png'), png);
    fs.writeFileSync(path.join(photoDir, 'honda_civic_hatch_blue.png'), png);
    fs.writeFileSync(path.join(photoDir, 'mercedes-benz_c-class_black.JPG'), png);
    fs.writeFileSync(path.join(photoDir, 'notes.txt'), 'not a photo');
    fs.writeFileSync(path.join(photoDir, '2021_honda_civic_hatch_blue.png'), png);
    fs.writeFileSync(path.join(photoDir, '2016-2019_honda_civic.png'), png);
    fs.writeFileSync(path.join(photoDir, '2012-2020_honda_civic.png'), png);
    fs.writeFileSync(path.join(photoDir, '2018-2022_honda_accord_sedan.png'), png);
    fs.writeFileSync(path.join(photoDir, '2018-2022_honda_accord_coupe.png'), png);
    await sleep(10500); // the server looks at the photo folder again every 10 s
    pr = await setCar(a, { make: 'Honda', model: 'Civic', body: 'Hatch', paint: 'Blue' });
    check('the photo of the exact body and colour is chosen', pr.photo === '/vehicles/photos/honda_civic_hatch_blue.png', pr.photo);
    pr = await setCar(a, { make: 'Honda', model: 'Civic', body: 'Coupe', paint: 'Red' });
    check('otherwise the plain make and model photo is used', pr.photo === '/vehicles/photos/honda_civic.png', pr.photo);
    pr = await setCar(a, { make: 'Mercedes-Benz', model: 'C-Class', body: 'Sedan', paint: 'Black' });
    check('names with dashes and upper-case file endings match', pr.photo === '/vehicles/photos/mercedes-benz_c-class_black.JPG', pr.photo);
    pr = await setCar(a, { year: 2021, make: 'Honda', model: 'Civic', body: 'Hatch', paint: 'Blue' });
    check('a photo of the exact year is chosen first', pr.photo === '/vehicles/photos/2021_honda_civic_hatch_blue.png', pr.photo);
    pr = await setCar(a, { year: 2018, make: 'Honda', model: 'Civic', body: 'Hatch', paint: 'Blue' });
    check('a span of years covers every year in it, the narrowest span first', pr.photo === '/vehicles/photos/2016-2019_honda_civic.png', pr.photo);
    pr = await setCar(a, { year: 2014, make: 'Honda', model: 'Civic', body: 'Coupe', paint: 'Red' });
    check('...and a wider span is used where the narrow one stops', pr.photo === '/vehicles/photos/2012-2020_honda_civic.png', pr.photo);
    pr = await setCar(a, { year: 2005, make: 'Honda', model: 'Civic', body: 'Hatch', paint: 'Blue' });
    check('a photo for another year is never shown; the any-year photo is', pr.photo === '/vehicles/photos/honda_civic_hatch_blue.png', pr.photo);
    pr = await setCar(a, { make: 'Honda', model: 'Civic', body: 'Hatch', paint: 'Blue' });
    check('with no year chosen, only any-year photos match', pr.photo === '/vehicles/photos/honda_civic_hatch_blue.png', pr.photo);
    pr = await setCar(a, { year: 2020, make: 'Honda', model: 'Accord', paint: 'Red' });
    check('with no body chosen, a photo of the model\'s usual body for that year is shown', pr.photo === '/vehicles/photos/2018-2022_honda_accord_sedan.png', pr.photo);
    pr = await setCar(a, { year: 2020, make: 'Honda', model: 'Accord', body: 'Coupe' });
    check('...and a chosen body gets its own photo', pr.photo === '/vehicles/photos/2018-2022_honda_accord_coupe.png', pr.photo);
    pr = await setCar(a, { year: 2010, make: 'Honda', model: 'Accord' });
    check('...but never one from other years', pr.photo === '', pr.photo);
    pr = await setCar(a, { make: 'Toyota', model: 'Tacoma', body: 'Truck', paint: 'Silver' });
    check('no photo on file means no photo', pr.photo === '');
    const api = await getJson('/api/vehicle?year=2021&make=Honda&model=Civic&body=Hatch&paint=Blue');
    check('the lookup address answers for the profile editor', JSON.parse(api.body).photo === '/vehicles/photos/2021_honda_civic_hatch_blue.png' && JSON.parse(api.body).vehicle === 'Blue 2021 Honda Civic');
    const img = await getJson('/vehicles/photos/honda_civic_hatch_blue.png');
    check('photos are served as images', img.status === 200 && img.type === 'image/png', `${img.status} ${img.type}`);
    const apkPage = await getJson('/android.html');
    check('the Android install page is served', apkPage.status === 200 && /Download the app/.test(apkPage.body));
    const iosPage = await getJson('/iphone.html');
    check('the iPhone setup page is served and says there is no app to download yet', iosPage.status === 200 && /Add to Home Screen/.test(iosPage.body) && /no iPhone app to download yet/.test(iosPage.body));
    const noCredits = await getJson('/vehicles/photos/credits.json');
    check('with no photo credits file, the credits are an empty list, not an error', noCredits.status === 200 && noCredits.body === '{}');
    const escape = await getJson('/vehicles/photos/..%2F..%2Fstore.json');
    check('the photo address cannot reach other files', escape.status === 403 || escape.status === 404, String(escape.status));
    b.send({ t: 'leave' });
    a.send({ t: 'leave' });
    await sleep(300);
    a.send({ t: 'join', mode: 'everyone', range: 200 });
    b.send({ t: 'join', mode: 'everyone', range: 200 });
    a.pos(0, 0);
    b.pos(50, 0);
    await sleep(700);
    const seen = b.peers.get(a.sid);
    check('a public vehicle reaches other drivers', seen && seen.vehicle === 'Silver Toyota Tacoma' && seen.make === 'Toyota' && seen.photo === '', JSON.stringify(seen));
    pr = await setCar(a, { year: 2021, make: 'Honda', model: 'Civic', body: 'Hatch', paint: 'Blue', showVehicle: false });
    await sleep(500);
    const hidden = b.peers.get(a.sid);
    check('the owner still gets their private vehicle and its photo back', pr.showVehicle === false && pr.vehicle === 'Blue 2021 Honda Civic' && pr.photo.includes('2021_honda_civic_hatch_blue'), JSON.stringify(pr));
    check('switching to private takes the vehicle away from drivers already in view', hidden && hidden.name === 'Ana' && !/Honda|Civic|Hatch|Blue|2021|photos/.test(JSON.stringify(hidden)), JSON.stringify(hidden));
    const fresh = new Driver('Gil');
    await fresh.connect();
    fresh.send({ t: 'profile', profile: { name: 'Gil', make: 'Ford', model: 'F-150', paint: 'Red' } });
    await sleep(250);
    check('a vehicle is private unless its owner switches it on', fresh.last('profile').profile.showVehicle === false);
    check('"switched on" has to be a real yes', (await setCar(fresh, { make: 'Ford', model: 'F-150', showVehicle: 'true' })).showVehicle === false);
    fresh.ws.close();
    const savedCar = (await readStore(tmp)).profiles[a.id];
    check('the vehicle and its photo are saved with the profile', savedCar && savedCar.year === 2021 && savedCar.model === 'Civic' && savedCar.photo.includes('2021_honda_civic_hatch_blue') && savedCar.showVehicle === false, JSON.stringify(savedCar).slice(0, 300));

    console.log('Location privacy');
    check('location is shown unless the driver switches it off', a.last('profile').profile.showLocation === true);
    let row = b.sees(a);
    check('a shown location reaches drivers in view', row && typeof row[1] === 'number' && !(row[5] & 4), JSON.stringify(row));
    a.send({ t: 'privacy', showLocation: 'no' });
    await sleep(300);
    check('only a real yes or no changes the switch', a.last('profile').profile.showLocation === true);
    a.send({ t: 'privacy', showLocation: false });
    await sleep(600);
    row = b.sees(a);
    check('hidden location: no position, heading or speed is sent', row && row[1] === null && row[2] === null && row[3] === null && row[4] === null && (row[5] & 4) === 4, JSON.stringify(row));
    check('...the driver still counts as in earshot', row && (row[5] & 2) === 2);
    const heardBefore = b.heardFrom(a);
    a.talk(5);
    await sleep(400);
    check('...and is still heard', b.heardFrom(a) > heardBefore);
    check('...and still sees where others are', a.sees(b) && typeof a.sees(b)[1] === 'number', JSON.stringify(a.sees(b)));
    check('the owner is told the switch is off', a.last('profile').profile.showLocation === false);
    check('the choice is saved with the profile', (await readStore(tmp)).profiles[a.id].showLocation === false);
    const cy = new Driver('Cy');
    await cy.connect();
    cy.send({ t: 'join', mode: 'everyone', range: 200 });
    cy.pos(150, 0);
    await sleep(600);
    const order = b.state.p.map((r) => r[0]);
    check('a hidden driver is listed last, not in distance order', order.includes(cy.sid) && order[order.length - 1] === a.sid, JSON.stringify(b.state.p));
    cy.ws.close();
    b.pos(230, 0); // past earshot (200 m) but inside the "nearby" band
    await sleep(600);
    check('outside earshot a hidden driver is not listed at all', !b.sees(a), JSON.stringify(b.state.p));
    check('...while the hidden driver still sees the other one nearby', Boolean(a.sees(b)));
    b.pos(50, 0);
    a.send({ t: 'privacy', showLocation: true, showVehicle: true });
    await sleep(600);
    row = b.sees(a);
    check('switching location back on sends the position again', row && typeof row[1] === 'number' && !(row[5] & 4), JSON.stringify(row));
    check('the same message can make the vehicle public', b.peers.get(a.sid).vehicle === 'Blue 2021 Honda Civic', JSON.stringify(b.peers.get(a.sid)).slice(0, 200));
    check('other drivers are never sent the switch settings themselves', !('showLocation' in b.peers.get(a.sid)) && !('showVehicle' in b.peers.get(a.sid)));

    console.log('Quick signals');
    check('the welcome lists the signals and the kinds of road report', a.welcome.cfg.signals.length === 11 && a.welcome.cfg.hazards.length === 5 && a.welcome.cfg.signals.every((x) => x.key && x.label && x.say));
    let heard0 = b.heardFrom(a);
    a.send({ t: 'signal', sid: b.sid, kind: 'thanks' });
    await sleep(1500);
    check('a signal reaches the driver it was sent to', b.last('signal') && b.last('signal').from === a.sid && b.last('signal').kind === 'thanks', JSON.stringify(b.last('signal')));
    check('...spoken, as voice that comes from the sender', b.heardFrom(a) - heard0 > 20, `frames ${b.heardFrom(a) - heard0}`);
    check('the sender is told it went out', a.last('signal-ok') && a.last('signal-ok').sid === b.sid);
    check('"Thank you" adds one to the receiver\'s count', b.last('profile').profile.thanks === 1, JSON.stringify(b.last('profile')).slice(0, 200));
    await sleep(600);
    check('...and other drivers see the count on the card', a.peers.get(b.sid).thanks === 1, JSON.stringify(a.peers.get(b.sid)).slice(0, 200));
    a.send({ t: 'signal', sid: b.sid, kind: 'hello' });
    await sleep(300);
    check('signals are limited to one every few seconds', a.last('signal-no') && a.last('signal-no').why === 'slow', JSON.stringify(a.last('signal-no')));
    await sleep(3000);
    const signalsBefore = b.msgs.filter((m) => m.t === 'signal').length;
    a.send({ t: 'signal', sid: b.sid, kind: 'thanks' });
    await sleep(500);
    check('a second thank-you the same day is delivered but not counted again', b.msgs.filter((m) => m.t === 'signal').length === signalsBefore + 1 && b.last('profile').profile.thanks === 1);
    a.send({ t: 'profile', profile: { name: 'Ana', thanks: 999 } });
    await sleep(300);
    check('a phone cannot set its own thank-you count', a.last('profile').profile.thanks === 0, JSON.stringify(a.last('profile')).slice(0, 160));
    b.send({ t: 'mute', sid: a.sid, on: true });
    await sleep(3200);
    a.send({ t: 'signal', sid: b.sid, kind: 'lights' });
    await sleep(400);
    check('a driver who muted you gets no signals, and it looks like "out of range"', a.last('signal-no').why === 'far' && b.last('signal').kind === 'thanks');
    b.send({ t: 'mute', sid: a.sid, on: false });
    a.send({ t: 'signal', sid: 59999, kind: 'hello' });
    a.send({ t: 'signal', sid: b.sid, kind: 'made-up' });
    await sleep(300);
    check('signals to nobody, or of an unknown kind, go nowhere', b.last('signal').kind === 'thanks');

    console.log('Road reports');
    a.send({ t: 'hazard', kind: 'crash' });
    await sleep(600);
    const hzId = a.last('hazard-ok') && a.last('hazard-ok').id;
    check('a road report is confirmed to the reporter', a.last('hazard-ok') && a.last('hazard-ok').kind === 'crash' && a.last('hazard-ok').merged === false, JSON.stringify(a.last('hazard-ok')));
    let hz = b.state.h;
    check('drivers nearby are sent the report: where, what, how many confirmed, how old', hz.length === 1 && hz[0][0] === hzId && Math.abs(hz[0][1] + 50) < 3 && Math.abs(hz[0][2]) < 3 && hz[0][3] === 'crash' && hz[0][4] === 1 && hz[0][5] === 0, JSON.stringify(hz));
    check('...with nothing that says who reported it', hz[0].length === 6 && !JSON.stringify(b.state.h).includes(a.pid));
    a.send({ t: 'hazard', kind: 'object' });
    await sleep(300);
    check('reports are limited to one every 15 seconds', a.last('hazard-no') && a.last('hazard-no').why === 'slow' && b.state.h.length === 1);
    b.send({ t: 'hazard', kind: 'crash' });
    await sleep(600);
    check('the same report from a second driver nearby confirms the first', b.last('hazard-ok').merged === true && b.last('hazard-ok').id === hzId && a.state.h.length === 1 && a.state.h[0][4] === 2, JSON.stringify(a.state.h));
    const far = new Driver('Far');
    await far.connect();
    far.send({ t: 'join', mode: 'channel', channel: 'cb19', range: 200 });
    far.pos(900, 0);
    await sleep(600);
    check('a report reaches drivers in other rooms and beyond earshot', far.state.h.length === 1 && Math.abs(far.state.h[0][1] + 900) < 5, JSON.stringify(far.state.h));
    far.send({ t: 'hazard-vote', id: hzId, there: false });
    far.pos(2500, 0);
    await sleep(600);
    check('...but not past 1.5 km', far.state.h.length === 0);
    check('a driver who is not at the spot cannot clear it', a.state.h.length === 1);
    far.ws.close();
    b.send({ t: 'hazard-vote', id: hzId, there: false });
    await sleep(500);
    check('one driver saying "gone" takes back their confirmation', a.state.h.length === 1 && a.state.h[0][4] === 1, JSON.stringify(a.state.h));
    a.send({ t: 'hazard-vote', id: hzId, there: false });
    await sleep(500);
    check('the report goes when the last reporter, or two drivers, say it is gone', a.state.h.length === 0 && b.state.h.length === 0);
    a.send({ t: 'hazard', kind: 'made-up' });
    await sleep(300);
    check('an unknown kind of report is ignored', a.state.h.length === 0);
    a.send({ t: 'demo', on: true });
    await sleep(900);
    const demoHz = a.state.h.find((h) => h[0] < 0);
    check('demo traffic brings one made-up report ahead, seen only by its owner', demoHz && Math.hypot(demoHz[1], demoHz[2]) > 380 && Math.hypot(demoHz[1], demoHz[2]) < 620 && b.state.h.length === 0, JSON.stringify(a.state.h));
    const demoBot = a.state.p.find((r) => r[0] >= 61000 && (r[5] & 2));
    if (demoBot) {
      await sleep(2000);
      heard0 = a.frames.filter((f) => f.sid === demoBot[0]).length;
      const sig0 = a.msgs.filter((m) => m.t === 'signal').length;
      a.send({ t: 'signal', sid: demoBot[0], kind: 'lights' });
      await sleep(3600);
      check('a demo driver answers a signal', a.msgs.filter((m) => m.t === 'signal').length === sig0 + 1 && a.last('signal').from === demoBot[0] && a.last('signal').kind === 'thanks', JSON.stringify(a.last('signal')));
    } else check('a demo driver answers a signal', false, 'no demo driver in earshot: ' + JSON.stringify(a.state.p));
    a.send({ t: 'demo', on: false });
    await sleep(500);
    check('switching demo traffic off removes its report', a.state.h.length === 0);

    console.log('Channels reach farther');
    const t1 = new Driver('Tess');
    const t2 = new Driver('Tom');
    await t1.connect();
    await t2.connect();
    for (const d of [t1, t2]) d.send({ t: 'join', mode: 'channel', channel: 'cb19', range: 200 });
    t1.pos(5000, 5000);
    t2.pos(5600, 5000);
    await sleep(700);
    check('the welcome says how much farther a channel carries', t1.welcome.cfg.channelReach === 5);
    check('in a channel, range carries five times farther', t1.last('joined').range === 1000 && t1.state.r === 1000 && t1.sees(t2) && (t1.sees(t2)[5] & 2) === 2 && t1.sees(t2)[6] === 1000, JSON.stringify(t1.sees(t2)));
    for (const d of [t1, t2]) d.send({ t: 'join', mode: 'everyone', range: 200 });
    t1.pos(5000, 5000);
    t2.pos(5600, 5000);
    await sleep(700);
    check('in Everyone Nearby the same two drivers are out of range', !t1.sees(t2) && t1.state.r === 200, JSON.stringify(t1.state.p));

    console.log('Convoy lead and sweep');
    for (const d of [t1, t2]) d.send({ t: 'join', mode: 'convoy', code: 'ROLE9' });
    t1.pos(5000, 5000);
    t2.pos(5100, 5000);
    await sleep(700);
    t1.send({ t: 'role', role: 'lead' });
    t2.send({ t: 'role', role: 'sweep' });
    await sleep(600);
    check('a convoy member can take the lead, another the sweep, and the others see it', t1.last('role').role === 'lead' && t2.peers.get(t1.sid).role === 'lead' && t1.peers.get(t2.sid).role === 'sweep', JSON.stringify([t2.peers.get(t1.sid), t1.peers.get(t2.sid)]).slice(0, 200));
    t2.send({ t: 'role', role: 'lead' });
    await sleep(600);
    check('taking a role frees it from whoever had it, and tells them', t1.last('role').role === '' && t1.last('role').by === 'Tom' && t1.peers.get(t2.sid).role === 'lead' && t2.peers.get(t1.sid).role === '');
    t2.send({ t: 'role', role: 'boss' });
    await sleep(500);
    check('an unknown role clears the role', t1.peers.get(t2.sid).role === '');
    t2.send({ t: 'role', role: 'lead' });
    await sleep(300);
    for (const d of [t1, t2]) d.send({ t: 'join', mode: 'everyone', range: 200 });
    t1.pos(5000, 5000);
    t2.pos(5100, 5000);
    await sleep(700);
    t1.send({ t: 'role', role: 'sweep' });
    await sleep(500);
    check('roles exist only inside a convoy, and do not follow a driver out of it', t2.peers.get(t1.sid).role === '' && t1.peers.get(t2.sid).role === '');

    console.log('SOS');
    t1.pos(5000, 5000);
    t2.pos(6200, 5000);
    await sleep(700);
    check('before an SOS, a driver 1.2 km away is not shown', !t1.sees(t2) && !t2.sees(t1));
    t2.send({ t: 'privacy', showLocation: false });
    await sleep(250);
    t2.send({ t: 'sos', on: true });
    await sleep(700);
    check('an SOS is confirmed, and says how long it lasts', t2.last('sos-ok') && t2.last('sos-ok').on === true && t2.last('sos-ok').minutes === 15 && t2.welcome.cfg.sosRange === 1500, JSON.stringify(t2.last('sos-ok')));
    let sosRow = t1.sees(t2);
    check('drivers in reach are shown the driver in trouble: flagged, with a position, though out of earshot and with location hidden', Boolean(sosRow) && (sosRow[5] & 8) === 8 && (sosRow[5] & 4) === 0 && (sosRow[5] & 2) === 0 && Math.abs(sosRow[1] - 1200) < 5, JSON.stringify(sosRow));
    check('...and are sent their card', t1.peers.get(t2.sid) && t1.peers.get(t2.sid).name === 'Tom');
    check('the sender is told how many drivers it reached, and sees nobody extra', t2.state.sos === 1 && !t2.sees(t1), JSON.stringify(t2.state));
    const t3 = new Driver('Uma');
    await t3.connect();
    t3.send({ t: 'join', mode: 'everyone', range: 200 });
    t3.pos(9000, 5000);
    await sleep(700);
    check('a driver beyond SOS reach is not told', !t3.sees(t2) && t2.state.sos === 1);
    t3.send({ t: 'block', pid: t2.pid, name: 'Tom' });
    t3.pos(6400, 5000);
    await sleep(700);
    check('...nor is one who blocked them, however close', !t3.sees(t2) && t2.state.sos === 1, JSON.stringify(t3.state.p));
    t3.ws.close();
    t1.send({ t: 'signal', sid: t2.sid, kind: 'hello' });
    await sleep(300);
    check('from out of earshot, an ordinary signal is still refused', t1.last('signal-no') && t1.last('signal-no').why === 'far');
    t1.send({ t: 'signal', sid: t2.sid, kind: 'coming' });
    await sleep(400);
    const cameSig = t2.last('signal');
    check('...but "On my way" gets through, with the helper\'s name', t1.last('signal-ok') && t1.last('signal-ok').kind === 'coming' && cameSig && cameSig.kind === 'coming' && cameSig.name === 'Tess' && cameSig.from === t1.sid, JSON.stringify(cameSig));
    t2.send({ t: 'sos', on: false });
    await sleep(700);
    check('"I\'m OK" ends it: off everyone\'s screen again, location hidden again', t2.last('sos-ok').on === false && !t1.sees(t2) && t2.state.sos === undefined);
    t2.send({ t: 'sos', on: true });
    await sleep(400);
    check('an SOS cannot be raised again within a minute', t2.last('sos-no') && t2.last('sos-no').why === 'slow' && !t1.sees(t2));
    t2.send({ t: 'privacy', showLocation: true });
    for (const d of [t1, t2]) d.send({ t: 'join', mode: 'convoy', code: 'HELP9' });
    t1.pos(5000, 5000);
    t2.pos(15000, 5000);
    await sleep(700);
    check('in a convoy, a member 10 km away is normally out of sight', !t2.sees(t1));
    t1.send({ t: 'sos', on: true });
    await sleep(700);
    sosRow = t2.sees(t1);
    check('...but an SOS reaches the whole convoy, at any distance', Boolean(sosRow) && (sosRow[5] & 8) === 8 && Math.abs(sosRow[1] + 10000) < 20 && t1.state.sos === 1, JSON.stringify(sosRow));
    for (const d of [t1, t2]) d.send({ t: 'join', mode: 'everyone', range: 200 });
    t1.pos(5000, 5000);
    t2.pos(5100, 5000);
    await sleep(700);
    check('leaving the room ends the SOS', t1.state.sos === undefined && t2.sees(t1) && (t2.sees(t1)[5] & 8) === 0);

    console.log('Moderation');
    const admin = (pth, { key = 'test-admin-key', body } = {}) =>
      new Promise((resolve) => {
        const req = http.request(`http://127.0.0.1:${PORT}/api/admin/${pth}`, { method: body ? 'POST' : 'GET', headers: { 'x-admin-key': key, 'Content-Type': 'application/json' } }, (res) => {
          let d = '';
          res.on('data', (c) => (d += c));
          res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(d || '{}') }));
        });
        if (body) req.write(JSON.stringify(body));
        req.end();
      });
    check('the moderation interface refuses a wrong or missing key', (await admin('summary', { key: 'nope' })).status === 401 && (await admin('summary', { key: '' })).status === 401);
    t1.send({ t: 'report', pid: t2.pid, name: 'Tom', reason: 'Harassment or threats' });
    await sleep(300);
    let sum = (await admin('summary')).data;
    const reported = sum.drivers.find((d) => d.pid === t2.pid);
    check('a report shows up for the moderator: who, why, by whom, online or not', reported && reported.count === 1 && reported.online === true && reported.banned === false && reported.reports[0].reason === 'Harassment or threats' && reported.reports[0].fromName === 'Tess', JSON.stringify(reported));
    check('the summary never includes sign-in keys', !JSON.stringify(sum).includes('token'));
    check('the moderator sees who raised an SOS and when', sum.sos.length === 2 && sum.sos[0].name === 'Tess' && sum.sos[1].name === 'Tom' && Boolean(sum.sos[0].at), JSON.stringify(sum.sos));
    sum = (await admin('ban', { body: { pid: t2.pid, name: 'Tom', reason: 'Harassment or threats' } })).data;
    await sleep(500);
    check('removing a driver disconnects them at once', sum.bans.some((b) => b.pid === t2.pid) && t2.last('err') && t2.last('err').code === 'banned' && t2.ws.readyState !== 1 && !t1.sees(t2), JSON.stringify(t2.last('err')));
    const again = new Driver('Tom');
    again.id = t2.id;
    again.token = t2.token;
    const back = await again.connect();
    check('...and that profile is refused from then on', back.t === 'err' && back.code === 'banned');
    check('a made-up driver id cannot be removed', (await admin('ban', { body: { pid: 'DROP TABLE', name: 'x' } })).status === 400);
    await admin('unban', { body: { pid: t2.pid } });
    const again2 = new Driver('Tom');
    again2.id = t2.id;
    again2.token = t2.token;
    check('a moderator can let the driver back in', (await again2.connect()).t === 'welcome');
    again2.ws.close();
    t1.ws.close();

    console.log('Account safety');
    const thief = new Driver('Thief');
    thief.id = a.id;
    const r = await thief.connect('not-the-real-token-000000');
    check('another device cannot take over a profile', r.t === 'err' && r.code === 'auth');
    const hostile = new Driver('<script>alert(1)</script>'.repeat(3));
    hostile.id = 'test-hostile-00000001';
    const hw = await hostile.connect();
    check('names are length-limited', hw.t === 'welcome' && hw.profile.name.length <= 24, JSON.stringify(hw).slice(0, 120));
    const bad = new Driver('Bad');
    bad.id = '<script>';
    const br = await bad.connect();
    check('malformed sign-ins are refused', br.t === 'err' && br.code === 'badhello');

    console.log('Fallback transport (HTTP streaming)');
    const post = (p, body) =>
      new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'POST' }, (res) => {
          let d = '';
          res.on('data', (c) => (d += c));
          res.on('end', () => resolve({ status: res.statusCode, body: d }));
        });
        req.on('error', reject);
        req.end(body);
      });
    const opened = JSON.parse((await post('/t/open')).body);
    const got = [];
    const down = http.get({ host: '127.0.0.1', port: PORT, path: '/t/down?k=' + opened.k }, (res) => {
      let buf = Buffer.alloc(0);
      res.on('data', (c) => {
        buf = Buffer.concat([buf, c]);
        while (buf.length >= 5) {
          const len = buf.readUInt32LE(0);
          if (buf.length < 5 + len) break;
          const kind = buf[4];
          if (kind === 0) got.push(JSON.parse(buf.subarray(5, 5 + len).toString()));
          buf = buf.subarray(5 + len);
        }
      });
    });
    const text = Buffer.from(JSON.stringify({ t: 'hello', id: 'fallback-driver-0001', token: 'fallback-token-000000000', profile: { name: 'Fay' } }));
    const hdr = Buffer.alloc(5);
    hdr.writeUInt32LE(text.length, 0);
    const up = await post('/t/up?k=' + opened.k, Buffer.concat([hdr, text]));
    await sleep(400);
    check('fallback upload is accepted', up.status === 204, String(up.status));
    check('fallback stream delivers the welcome', got.some((m) => m.t === 'welcome' && m.profile.name === 'Fay'));
    down.destroy();

    const health = await new Promise((resolve) => http.get(`http://127.0.0.1:${PORT}/api/health`, (res) => res.on('data', (d) => resolve(JSON.parse(d)))));
    check('health endpoint answers', health.ok === true);
  } catch (err) {
    failures++;
    console.log('  FAIL  test crashed:', err);
  } finally {
    server.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passes} passed, ${failures} failed`);
  if (failures) console.log('\nServer log:\n' + serverLog);
  process.exit(failures ? 1 : 0);
}
main();

'use strict';
/*
 * End-to-end test in real (headless) Chrome with a fake microphone.
 *
 *   npm run test:browser            run the checks
 *   npm run test:browser -- --shots also save a screenshot of every screen to tests/shots/
 *
 * Two "phones" (browser windows) join the Test Track. The test checks that the
 * screens work, that demo voices arrive and are placed on the correct side,
 * that one phone's microphone is heard on the other, and that distance mutes it.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const puppeteer = require('puppeteer-core');

const PORT = Number(process.env.EARSHOT_TEST_PORT) || 8621; // set EARSHOT_TEST_PORT if something else holds this port
const SHOTS = process.argv.includes('--shots');
const shotDir = path.join(__dirname, 'shots');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'earshot-browser-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CHROME = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));

let passes = 0;
let failures = 0;
function check(name, cond, detail = '') {
  if (cond) {
    passes++;
    console.log(`  ok    ${name}`);
  } else {
    failures++;
    console.log(`  FAIL  ${name} ${detail}`);
  }
}

async function phone(browser, name) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && page.errors.push(m.text()));
  page.shot = async (file) => {
    if (!SHOTS) return;
    fs.mkdirSync(shotDir, { recursive: true });
    // a passing toast would cover what the picture is meant to show
    await page.evaluate(() => document.querySelector('#toast') && (document.querySelector('#toast').style.visibility = 'hidden'));
    await page.screenshot({ path: path.join(shotDir, file) });
    await page.evaluate(() => document.querySelector('#toast') && (document.querySelector('#toast').style.visibility = ''));
  };
  page.who = name;
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'networkidle0' });
  return page;
}

/* car: { year, make, model, body, paint } picked from the dropdowns, or nothing (it is all optional).
   checks: also verify how the dropdowns behave. photo: the server holds a photo of this car.
   share: switch "show my vehicle to other drivers" on. */
async function onboard(page, { name, car, shots, checks, photo, share }) {
  if (shots) await page.shot('01-welcome.png');
  await page.click('#agree');
  await page.click('#btn-start');
  await page.type('#pf-name', name);
  await page.waitForFunction(() => document.querySelector('#pf-make').options.length > 5, { timeout: 5000 });
  if (checks) {
    check('every vehicle choice starts as "Not set"', await page.evaluate(() => ['year', 'make', 'model', 'body', 'paint'].every((k) => document.querySelector('#pf-' + k).value === '')));
    check('the model list waits for a make', await page.$eval('#pf-model', (el) => el.disabled));
    check('body offers Sedan, Coupe, Hatch, Truck, SUV, Van', await page.$eval('#pf-body', (el) => [...el.options].map((o) => o.value).join() === ',Sedan,Coupe,Hatch,Truck,SUV,Van'));
    check('year runs from next year back to 1990', await page.$eval('#pf-year', (el) => el.options[1].value === String(new Date().getFullYear() + 1) && el.options[el.options.length - 1].value === '1990'));
    check('the "show my vehicle" switch is off and waits for a vehicle', await page.$eval('#pf-share', (el) => !el.checked && el.disabled));
  }
  if (car) {
    await page.select('#pf-make', car.make);
    if (checks) check('picking a make lists only its models', await page.$eval('#pf-model', (el) => !el.disabled && [...el.options].some((o) => o.value === 'Tacoma') && ![...el.options].some((o) => o.value === 'Civic')));
    await page.select('#pf-model', car.model);
    if (checks) check('a model brings its usual body type', await page.$eval('#pf-body', (el) => el.value === 'Truck'));
    if (car.year) await page.select('#pf-year', String(car.year));
    if (car.body) await page.select('#pf-body', car.body);
    if (car.paint) await page.select('#pf-paint', car.paint);
    if (checks) check('the vehicle stays private until switched on', await page.$eval('#pf-share', (el) => !el.checked && !el.disabled));
    if (share) await page.click('.car-share .switch');
    if (checks) check('the choice is drawn on a white card', await page.$eval('#pf-car', (el) => !el.hidden && Boolean(el.querySelector('svg'))));
    if (photo) {
      await page.waitForSelector('#pf-car img', { timeout: 4000 }).catch(() => {});
      check('a stored photo of that exact car replaces the drawing', await page.$eval('#pf-car', (el, want) => el.querySelector('img')?.getAttribute('src') === want, photo));
    }
  }
  await page.type('#pf-bio', 'Testing the prototype');
  if (shots) await page.shot('02-profile.png');
  await page.click('#pf-save');
  await page.waitForSelector('#scr-home:not([hidden])');
  await page.waitForFunction(() => document.querySelector('#conn-line span').textContent.startsWith('Connected'), { timeout: 8000 });
}

const levels = (page) => page.evaluate(() => window.__earshot.audio.outputLevels());
const peers = (page) =>
  page.evaluate(() => [...(window.__earshot.live?.peers.values() || [])].map((p) => ({ sid: p.sid, name: p.name, bot: p.bot, right: p.right, fwd: p.fwd, dist: p.dist, audible: p.audible, talking: p.talking })));

async function main() {
  if (!CHROME) {
    console.log('No Chrome or Chromium found. Set CHROME=/path/to/chrome');
    process.exit(2);
  }
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')], {
    env: { ...process.env, EARSHOT_HTTP_PORT: PORT, EARSHOT_HTTPS_PORT: PORT + 1, EARSHOT_STORE_DIR: tmp, EARSHOT_PHOTO_DIR: path.join(tmp, 'photos'), EARSHOT_ADMIN_KEY: 'test-admin-key' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // a stand-in "photo" of one exact car, to check that the lookup finds it
  fs.mkdirSync(path.join(tmp, 'photos'));
  fs.copyFileSync(path.join(__dirname, '..', 'public', 'icon-192.png'), path.join(tmp, 'photos', '2021_honda_civic_hatch_blue.png'));
  // ...and a library photo as the photo tool makes them: no colour in the name, a credit, a paint mask
  fs.copyFileSync(path.join(__dirname, '..', 'public', 'icon-192.png'), path.join(tmp, 'photos', '2017-2025_mazda_cx-5.png'));
  fs.mkdirSync(path.join(tmp, 'photos', 'masks'));
  fs.copyFileSync(path.join(__dirname, '..', 'public', 'icon-192.png'), path.join(tmp, 'photos', 'masks', '2017-2025_mazda_cx-5.png'));
  fs.copyFileSync(path.join(__dirname, '..', 'public', 'icon-192.png'), path.join(tmp, 'photos', '2017-2022_kia_sportage.png'));
  fs.copyFileSync(path.join(__dirname, '..', 'public', 'icon-192.png'), path.join(tmp, 'photos', '2018-2022_honda_accord_sedan.png'));
  fs.writeFileSync(
    path.join(tmp, 'photos', 'credits.json'),
    JSON.stringify({
      '2017-2025_mazda_cx-5.png': { source: 'https://commons.wikimedia.org/wiki/File:Example_CX-5.jpg', author: 'Example Photographer', licence: 'CC BY-SA 4.0', licenceUrl: 'https://creativecommons.org/licenses/by-sa/4.0/', colour: 'White', mask: true, changes: 'background removed' },
      '2017-2022_kia_sportage.png': { source: 'https://commons.wikimedia.org/wiki/File:Example_Sportage.jpg', author: 'Another Photographer', licence: 'CC0', licenceUrl: 'https://creativecommons.org/publicdomain/zero/1.0/', colour: 'Silver', mask: false, changes: 'background removed' },
    }),
  );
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

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: [
      '--use-fake-ui-for-media-stream', // auto-accept the microphone prompt
      '--use-fake-device-for-media-stream', // a beeping fake microphone
      `--use-file-for-fake-audio-capture=${path.join(__dirname, '..', 'data', 'voices', 'ray', 'sample.wav')}`,
      '--autoplay-policy=no-user-gesture-required',
      '--no-sandbox',
      '--enable-unsafe-swiftshader', // software WebGL, so the street map can be drawn without a graphics card
      '--use-angle=swiftshader',
      '--ignore-gpu-blocklist',
    ],
  });

  try {
    console.log('Onboarding');
    const a = await phone(browser, 'A');
    check('first visit shows the welcome screen', await a.$eval('#scr-welcome', (el) => !el.hidden));
    check('cannot continue before agreeing', await a.$eval('#btn-start', (el) => el.disabled));
    await onboard(a, { name: 'Night Owl', car: { year: 2021, make: 'Toyota', model: 'Tacoma', paint: 'Silver' }, shots: true, checks: true });
    check('profile saved and home screen shown', await a.$eval('#me-card strong', (el) => el.textContent === 'Night Owl'));
    check('home card names the vehicle, year included, and marks it private', await a.$eval('#me-card small', (el) => el.textContent === 'Silver 2021 Toyota Tacoma (private)'));
    await a.shot('03-home-everyone.png');
    await a.click('#tab-channel');
    check('channels tab lists channels', (await a.$$('.chan')).length >= 4);
    await a.shot('04-home-channels.png');
    await a.click('#tab-convoy');
    await a.click('#convoy-new');
    await a.waitForFunction(() => /^[A-Z]{4}$/.test(document.querySelector('#convoy-code')?.value || ''), { timeout: 4000 });
    check('convoy tab issues a code', true);
    await sleep(2800);
    await a.shot('05-home-convoy.png');
    await a.click('#plan-chip');
    await a.waitForSelector('#sheet:not([hidden])');
    await sleep(350);
    await a.shot('06-plus.png');
    await a.click('[data-close]');
    await a.click('#home-settings');
    await a.waitForSelector('#sheet:not([hidden])');
    await sleep(350);
    await a.shot('07-settings.png');
    await a.click('[data-close]');
    await a.click('#tab-everyone');

    console.log('Jump in with demo traffic');
    await a.click('#btn-jump');
    await a.waitForSelector('#scr-live:not([hidden])', { timeout: 8000 });
    check('live screen opens', true);
    check('microphone started (not listen-only)', await a.evaluate(() => !window.__earshot.audio.listenOnly), await a.evaluate(() => window.__earshot.audio.micError));
    await sleep(5000);
    let ps = await peers(a);
    check('six demo drivers are on the radar', ps.filter((p) => p.bot).length === 6, `got ${ps.length}`);
    check('demo voices are being played', (await a.evaluate(() => window.__earshot.audio.framesPlayed)) > 30);
    let loudest = 0; // demo drivers pause between lines, so listen for a few seconds
    for (let i = 0; i < 40 && loudest < 0.002; i++) {
      await sleep(150);
      const lv = await levels(a);
      loudest = Math.max(loudest, lv.left + lv.right);
    }
    check('sound is coming out', loudest > 0.002, `peak ${loudest}`);
    await a.shot('08-live-demo.png');

    // Left / right: sample for a while and compare each talking bot's side with the louder ear.
    let agree = 0;
    let judged = 0;
    const why = { silent: 0, several: 0, one: 0, centre: 0, quiet: 0 };
    // sample until enough clear moments were judged: a driver talking straight ahead or behind tells nothing
    for (let i = 0; i < 200 && judged < 6; i++) {
      await sleep(150);
      const now = (await peers(a)).filter((p) => p.talking && p.audible);
      why[now.length === 0 ? 'silent' : now.length > 1 ? 'several' : 'one']++;
      if (now.length !== 1) continue; // only judge moments with a single voice
      const p = now[0];
      const side = p.right / Math.max(1, p.dist);
      if (Math.abs(side) < 0.5 || p.dist < 15) {
        why.centre++;
        continue; // clearly to one side
      }
      const l = await levels(a);
      if (l.left + l.right < 0.004) {
        why.quiet++;
        continue;
      }
      judged++;
      if (side > 0 === l.right > l.left) agree++;
    }
    check('a voice on your right is louder in the right ear (and left in left)', judged >= 3 && agree / judged > 0.85, `${agree}/${judged} samples agreed ${JSON.stringify(why)}`);

    await a.click('#btn-nearby');
    await a.waitForSelector('.person');
    await sleep(350);
    await a.shot('09-nearby.png');
    await a.evaluate(() => document.querySelector('.person').click()); // the list redraws as drivers move, so click in the page
    await a.waitForSelector('#peer-mute');
    await sleep(350);
    check('driver sheet names the vehicle and shows a picture of it', await a.evaluate(() => /\S/.test(document.querySelector('.peer-top small').textContent) && Boolean(document.querySelector('.sheet .car-card svg'))));
    await a.shot('10-driver.png');
    await a.click('#peer-report');
    await a.waitForSelector('.reasons');
    await sleep(350);
    await a.shot('11-report.png');
    await a.click('[data-close]');
    await a.click('#btn-live-settings');
    await a.waitForSelector('#st-out');
    await sleep(350);
    await a.shot('12-live-settings.png');
    await a.click('#st-style [data-v="cb"]');
    check('the CB radio voice sound can be switched on', await a.evaluate(() => window.__earshot.audio.voiceStyle === 'cb' && window.__earshot.store.settings.voiceStyle === 'cb' && window.__earshot.audio.cues.includes('roger')));
    await a.click('#st-style [data-v="natural"]');
    await a.click('[data-close]');

    console.log('Signals, road reports and spoken alerts');
    const said = () => a.evaluate(() => window.__earshot.speaker.log.slice());
    check('the made-up road report ahead is announced: tone, voice and card', await a.evaluate(() => window.__earshot.audio.cues.includes('alert')) && (await said()).some((t) => /reported, .*(feet|mile|metres|kilometre)/.test(t)), JSON.stringify(await said()));
    check('...and it is marked on the radar', await a.evaluate(() => window.__earshot.live.hazards.size === 1 && window.__earshot.radar.hazardHits.length === 1));
    await a.click('#btn-who');
    await sleep(300);
    const roll = (await said()).at(-1);
    check('"Who\'s around" reads out the drivers in earshot, with distance and side', /in earshot\./.test(roll) && /(feet|mile|metres|kilometre)/.test(roll) && /(ahead|behind|left|right)/.test(roll), roll);
    await a.evaluate(() => document.querySelector('#live-card [data-x]')?.click());
    await a.click('#btn-nearby');
    await a.waitForSelector('.person:not(.is-far)');
    await a.evaluate(() => document.querySelector('.person:not(.is-far)').click());
    await a.waitForSelector('[data-sig]');
    await sleep(350);
    check('a driver\'s sheet offers eleven signals and shows how often they were thanked', (await a.$$('[data-sig]:not([disabled])')).length === 11 && (await a.$eval('.peer-top .thanks', (el) => /Thanked \d+ times/.test(el.textContent))));
    await a.shot('12b-driver-signals.png');
    await a.click('[data-sig="lights"]');
    await a.waitForFunction(() => /^Sent to .*lights are off/.test(document.querySelector('#toast').textContent), { timeout: 4000 });
    check('a signal goes out and the sender is told', true);
    await a.waitForSelector('#live-card:not([hidden]) [data-reply]', { timeout: 7000 });
    check('the demo driver answers: a tone, their words on a card, and a one-tap reply', await a.evaluate(() => window.__earshot.audio.cues.includes('signal') && /Thank you!/.test(document.querySelector('#live-card').textContent) && document.querySelector('#live-card [data-reply]').dataset.reply === 'ok'));
    await a.shot('12c-signal-card.png');
    await sleep(3200);
    await a.evaluate(() => document.querySelector('#live-card [data-reply]')?.click());
    await a.waitForFunction(() => /^Sent to .*No worries/.test(document.querySelector('#toast').textContent), { timeout: 4000 });
    check('the one-tap reply is sent', await a.$eval('#live-card', (el) => el.hidden));
    await a.click('#btn-road');
    await a.waitForSelector('.road-tile');
    await sleep(350);
    check('the road report sheet offers five kinds', (await a.$$('.road-tile')).length === 5);
    await a.shot('12d-road-report.png');
    await a.click('.road-tile[data-kind="crash"]');
    await a.waitForFunction(() => /^Reported: Crash/.test(document.querySelector('#toast').textContent), { timeout: 4000 });
    await sleep(900);
    const mine = await a.evaluate(() => {
      const l = window.__earshot.live;
      const h = [...l.hazards.values()].find((x) => l.myReports.has(x.id));
      return h && { id: h.id, mine: h.kind === 'crash', dist: h.dist };
    });
    check('my own report is on the radar, at my position, and is not read back to me', mine && mine.mine && mine.dist < 60 && !(await said()).some((t) => /^Crash reported, right here/.test(t)), JSON.stringify(mine));
    await a.evaluate((id) => window.__earshot.net.send({ t: 'hazard-vote', id, there: false }), mine.id);
    await sleep(700);
    check('the reporter can take it back', await a.evaluate((id) => !window.__earshot.live.hazards.has(id), mine.id));

    console.log('Two phones');
    const b = await phone(browser, 'B');
    await onboard(b, { name: 'Maria', car: { year: 2021, make: 'Honda', model: 'Civic', body: 'Hatch', paint: 'Blue' }, photo: '/vehicles/photos/2021_honda_civic_hatch_blue.png', share: true });
    // quiet rooms for a clean measurement: no demo traffic, known positions
    for (const pg of [a, b]) await pg.evaluate(() => window.__earshot.net.send({ t: 'demo', on: false }));
    await b.evaluate(() => (window.__earshot.store.settings.demo = false));
    await b.click('#btn-jump');
    await b.waitForSelector('#scr-live:not([hidden])', { timeout: 8000 });
    const place = (pg, x, y, hd) =>
      pg.evaluate(
        (x, y, hd) => {
          const g = window.__earshot.live.geo;
          g.x = x;
          g.y = y;
          g.hd = hd;
          g.sp = 0;
        },
        x,
        y,
        hd,
      );
    await place(a, 0, 0, 0); // A at the origin facing north
    await place(b, 60, 0, 0); // B 60 m east of A = on A's right
    await sleep(2500);
    ps = await peers(a);
    const seenB = ps.find((p) => p.name === 'Maria');
    check('phone A sees phone B on the radar', Boolean(seenB), JSON.stringify(ps));
    check('B is about 60 m to A\'s right', seenB && Math.abs(seenB.right - 60) < 6 && Math.abs(seenB.fwd) < 6, JSON.stringify(seenB));
    const cardB = await a.evaluate(() => {
      const p = [...window.__earshot.live.peers.values()].find((x) => x.name === 'Maria');
      return p && { vehicle: p.vehicle, photo: p.photo };
    });
    check('B made their vehicle public, so A is told it and its photo', cardB && cardB.vehicle === 'Blue 2021 Honda Civic' && cardB.photo === '/vehicles/photos/2021_honda_civic_hatch_blue.png', JSON.stringify(cardB));
    const cardA = await b.evaluate(() => {
      const p = [...window.__earshot.live.peers.values()].find((x) => x.name === 'Night Owl');
      return p && { vehicle: p.vehicle, make: p.make, year: p.year, photo: p.photo };
    });
    check('A left theirs private, so B is told nothing about it', cardA && cardA.vehicle === '' && cardA.make === '' && !cardA.year && cardA.photo === '', JSON.stringify(cardA));
    const played0 = await a.evaluate(() => window.__earshot.audio.framesPlayed);
    await sleep(3000);
    const played1 = await a.evaluate(() => window.__earshot.audio.framesPlayed);
    check('B\'s microphone is heard on A', played1 - played0 > 20, `frames ${played1 - played0}`);
    let l = { left: 0, right: 0 };
    for (let i = 0; i < 12; i++) {
      await sleep(200);
      const s = await levels(a);
      l.left += s.left;
      l.right += s.right;
    }
    check('B on the right is louder in A\'s right ear', l.right > l.left * 1.3, JSON.stringify(l));
    const nearLevel = l.left + l.right;
    await a.shot('13-live-two-phones.png');

    console.log('Privacy switches on the talk screen');
    const sw = (pg) => pg.evaluate(() => ({ car: document.querySelector('#live-car').checked, carOff: document.querySelector('#live-car').disabled, loc: document.querySelector('#live-loc').checked, carNote: document.querySelector('#live-car-note').textContent, locNote: document.querySelector('#live-loc-note').textContent }));
    const maria = () => a.evaluate(() => {
      const p = [...window.__earshot.live.peers.values()].find((x) => x.name === 'Maria');
      return p && { hidden: Boolean(p.hidden), right: p.right, fwd: p.fwd, audible: p.audible, e: p.e };
    });
    let sA = await sw(a);
    let sB = await sw(b);
    check('A starts with vehicle private and location shown', !sA.car && !sA.carOff && sA.loc && sA.carNote === 'Private', JSON.stringify(sA));
    check('B starts with vehicle and location both shown', sB.car && sB.loc, JSON.stringify(sB));
    await b.click('#live-privacy .priv:nth-child(2) .switch');
    await sleep(1200);
    sB = await sw(b);
    check('B switches location off on the talk screen', !sB.loc && sB.locNote === 'Hidden, voice only' && (await b.$eval('#toast', (el) => !el.hidden && /hidden/.test(el.textContent))), JSON.stringify(sB));
    let mB = await maria();
    check('A no longer has a position for B, who stays in earshot', mB && mB.hidden && mB.audible && mB.right === 0 && mB.fwd === 0, JSON.stringify(mB));
    check('A\'s header says one driver is not on the radar', await a.$eval('#live-count', (el) => /1 not on the radar/.test(el.textContent)), await a.$eval('#live-count', (el) => el.textContent));
    l = { left: 0, right: 0 };
    for (let i = 0; i < 12; i++) {
      await sleep(200);
      const s = await levels(a);
      l.left += s.left;
      l.right += s.right;
    }
    check('B is still heard, now equally in both ears', l.left + l.right > 0.02 && Math.abs(l.left - l.right) < 0.15 * Math.max(l.left, l.right), JSON.stringify(l));
    await a.click('#btn-nearby');
    await sleep(400);
    check('the nearby list says "Location hidden" in place of a distance', await a.evaluate(() => [...document.querySelectorAll('#nearby-list .person')].some((el) => /Maria/.test(el.textContent) && /Location hidden/.test(el.textContent) && !/\d\s?(m|ft)\b/.test(el.querySelector('.where').textContent))));
    await a.shot('13b-nearby-location-hidden.png');
    await a.evaluate(() => document.querySelector('#backdrop').click());
    await sleep(300);
    await b.shot('13c-live-location-off.png');
    await b.click('#live-privacy .priv:nth-child(2) .switch');
    await sleep(1500);
    mB = await maria();
    check('switching it back on puts B back on A\'s radar, 60 m to the right', mB && !mB.hidden && Math.abs(mB.right - 60) < 6, JSON.stringify(mB));
    const owl = () => b.evaluate(() => [...window.__earshot.live.peers.values()].find((x) => x.name === 'Night Owl').vehicle);
    await a.click('#live-privacy .priv:nth-child(1) .switch');
    await sleep(1200);
    check('A switches the vehicle on from the talk screen and B is told it', (await owl()) === 'Silver 2021 Toyota Tacoma' && (await sw(a)).carNote === 'Drivers see it');
    await a.click('#live-privacy .priv:nth-child(1) .switch');
    await sleep(1200);
    check('...and off again takes it away from B', (await owl()) === '');

    await place(a, 0, 0, 180); // A turns around: B is now on the left
    await sleep(1200);
    l = { left: 0, right: 0 };
    for (let i = 0; i < 12; i++) {
      await sleep(200);
      const s = await levels(a);
      l.left += s.left;
      l.right += s.right;
    }
    check('after A turns around, B is louder in the left ear', l.left > l.right * 1.3, JSON.stringify(l));

    await place(a, 0, 0, 0);
    await place(b, 170, 0, 0); // near the edge of the 200 m range
    await sleep(2500);
    l = { left: 0, right: 0 };
    for (let i = 0; i < 12; i++) {
      await sleep(200);
      const s = await levels(a);
      l.left += s.left;
      l.right += s.right;
    }
    check('at 170 m B is much quieter than at 60 m', l.left + l.right < nearLevel * 0.35, `${(l.left + l.right).toFixed(4)} vs ${nearLevel.toFixed(4)}`);

    await place(b, 260, 0, 0); // beyond earshot, still on the radar
    await sleep(2500);
    const p0 = await a.evaluate(() => window.__earshot.audio.framesPlayed);
    await sleep(2000);
    const p1 = await a.evaluate(() => window.__earshot.audio.framesPlayed);
    const far = (await peers(a)).find((p) => p.name === 'Maria');
    check('at 260 m B is on the radar but out of earshot', far && !far.audible, JSON.stringify(far));
    check('...and no voice is delivered', p1 - p0 === 0, `frames ${p1 - p0}`);

    console.log('Controls');
    await a.click('#btn-talk');
    check('tapping the mic button mutes', await a.$eval('#btn-talk', (el) => el.classList.contains('is-muted')));
    await a.shot('14-live-muted.png');
    await a.click('#btn-talk');
    await a.evaluate(() => {
      window.__earshot.store.settings.micMode = 'ptt';
      window.__earshot.audio.setMicMode('ptt');
    });
    await place(b, 40, 30, 0);
    await sleep(1500);
    const s0 = await a.evaluate(() => window.__earshot.audio.framesSent);
    await sleep(1200);
    const s1 = await a.evaluate(() => window.__earshot.audio.framesSent);
    check('push-to-talk sends nothing until held', s1 - s0 === 0, `frames ${s1 - s0}`);
    await a.keyboard.down(' ');
    await sleep(1200);
    await a.keyboard.up(' ');
    const s2 = await a.evaluate(() => window.__earshot.audio.framesSent);
    check('holding talk sends voice', s2 - s1 > 30, `frames ${s2 - s1}`);

    await a.click('#btn-leave');
    await a.waitForSelector('#scr-home:not([hidden])');
    check('leave returns to the home screen', true);
    check('microphone is released on leave', await a.evaluate(() => !window.__earshot.audio.running));
    await sleep(600);
    check('B no longer sees A', !(await peers(b)).some((p) => p.name === 'Night Owl'));

    console.log('Real GPS (simulated fixes), drive mode, reconnect');
    // C drives east at 22 mph; D stands 80 m north of C, so D is on C's left.
    const lat0 = 30.3322;
    const lon0 = -81.6557;
    const gpsPhone = async (name, fix) => {
      const pg = await phone(browser, name);
      await pg.evaluateOnNewDocument((f) => {
        Geolocation.prototype.watchPosition = function (ok) {
          const send = () => ok({ coords: { latitude: f.lat, longitude: f.lon, accuracy: 5, speed: f.speed, heading: f.heading, altitude: null, altitudeAccuracy: null }, timestamp: Date.now() });
          send();
          return setInterval(send, 500);
        };
        Geolocation.prototype.clearWatch = function (id) {
          clearInterval(id);
        };
      }, fix);
      await pg.reload({ waitUntil: 'networkidle0' });
      await onboard(pg, { name }); // no vehicle at all: it is optional
      await pg.click('#seg-src button[data-v="gps"]');
      await pg.evaluate(() => (window.__earshot.store.settings.demo = false));
      await pg.click('#btn-jump');
      await pg.waitForSelector('#scr-live:not([hidden])', { timeout: 8000 });
      return pg;
    };
    const c = await gpsPhone('Carla', { lat: lat0, lon: lon0, speed: 10, heading: 90 });
    const d = await gpsPhone('Dan', { lat: lat0 + 80 / 110540, lon: lon0, speed: 0, heading: null });
    await sleep(3000);
    const cd = (await peers(c)).find((p) => p.name === 'Dan');
    check('on real GPS, C sees D about 80 m away', cd && Math.abs(cd.dist - 80) < 12, JSON.stringify(cd));
    check('D is to the north, C is heading east, so D is on C\'s left', cd && cd.right < -60 && Math.abs(cd.fwd) < 25, JSON.stringify(cd));
    check('drive mode locks C\'s screen above 10 mph', await c.$eval('#scr-live', (el) => el.classList.contains('is-driving')));
    check('...while the talk and leave buttons stay available', await c.evaluate(() => getComputedStyle(document.querySelector('#btn-talk')).visibility === 'visible' && getComputedStyle(document.querySelector('#btn-nearby')).visibility === 'hidden'));
    check('D is standing still, so D is not locked', await d.$eval('#scr-live', (el) => !el.classList.contains('is-driving')));
    await c.shot('15-live-gps-drive-mode.png');

    await c.evaluate(() => window.__earshot.net._conn.close()); // the connection drops mid-drive
    await sleep(4000);
    check('...and C reconnects and rejoins by itself', await c.evaluate(() => window.__earshot.net.status === 'online' && Boolean(window.__earshot.live)));
    check('...and sees D again', (await peers(c)).some((p) => p.name === 'Dan'), JSON.stringify(await peers(c)));
    check('...and D sees C again', (await peers(d)).some((p) => p.name === 'Carla'));

    console.log('SOS between two phones');
    // C is moving, so C's screen is in drive mode: SOS has to work from there
    await c.click('#btn-sos');
    await sleep(500);
    const counting = await c.evaluate(() => ({ card: document.querySelector('#live-card').textContent, timer: Boolean(window.__earshot.live.sosTimer), said: window.__earshot.speaker.log.some((x) => /Sending S O S in five seconds/.test(x)), driving: document.querySelector('#scr-live').classList.contains('is-driving') }));
    check('SOS works in drive mode and starts a five-second countdown', counting.driving && counting.timer && /Sending SOS in [45]/.test(counting.card) && /even with Show location off/.test(counting.card) && counting.said, JSON.stringify(counting));
    await c.evaluate(() => document.querySelector('#live-card [data-cancel]').click());
    await sleep(700);
    check('...and Cancel sends nothing', await c.evaluate(() => !window.__earshot.live.sos && !window.__earshot.live.sosTimer && document.querySelector('#sos-bar').hidden) && !(await d.evaluate(() => [...window.__earshot.live.peers.values()].some((p) => p.sos))));
    await c.click('#btn-sos');
    await sleep(300);
    await c.evaluate(() => document.querySelector('#live-card [data-now]').click());
    await sleep(1800);
    const sosOn = await c.evaluate(() => ({ on: Boolean(window.__earshot.live.sos), bar: !document.querySelector('#sos-bar').hidden, told: document.querySelector('#sos-told').textContent, call: document.querySelector('.sos-call').getAttribute('href'), lit: document.querySelector('#btn-sos').classList.contains('is-on') }));
    check('once sent, a red bar offers Call 911 and I\'m OK, and says who was told', sosOn.on && sosOn.bar && sosOn.lit && sosOn.call === 'tel:911' && /^1 driver told/.test(sosOn.told), JSON.stringify(sosOn));
    await c.shot('22-sos-sent.png');
    const got = await d.evaluate(() => ({ card: document.querySelector('#live-card').textContent, flagged: [...window.__earshot.live.peers.values()].some((p) => p.name === 'Carla' && p.sos), said: window.__earshot.speaker.log.filter((x) => /S O S\. Carla needs help/.test(x)), cue: window.__earshot.audio.cues.includes('sos') }));
    check('the other driver is told aloud, with where, and shown a card', got.flagged && got.cue && got.said.length === 1 && /Carla needs help/.test(got.card) && /On my way/.test(got.card), JSON.stringify(got));
    await d.shot('23-sos-received.png');
    await d.evaluate(() => document.querySelector('#live-card [data-coming]').click());
    await sleep(900);
    check('"On my way" reaches the driver who needs help', await c.evaluate(() => /Dan is on the way/.test(document.querySelector('#live-card').textContent)), await c.evaluate(() => document.querySelector('#live-card').textContent));
    await c.click('#sos-off');
    await sleep(1500);
    const ended = { c: await c.evaluate(() => !window.__earshot.live.sos && document.querySelector('#sos-bar').hidden), d: await d.evaluate(() => ![...window.__earshot.live.peers.values()].some((p) => p.sos) && window.__earshot.speaker.log.some((x) => /Carla says they are OK now/.test(x))) };
    check('"I\'m OK" ends it and tells the other driver', ended.c && ended.d, JSON.stringify(ended));
    check('no JavaScript errors on the GPS phones', c.errors.length === 0 && d.errors.length === 0, [...c.errors, ...d.errors].join(' | '));

    console.log('Invite link, street map and drive recap');
    const e = await phone(browser, 'E');
    await e.goto(`http://localhost:${PORT}/?convoy=road-7x`, { waitUntil: 'networkidle0' });
    await onboard(e, { name: 'Eve' });
    check('an invite link lands on the convoy tab with the code filled in', await e.evaluate(() => document.querySelector('#tab-convoy').getAttribute('aria-selected') === 'true' && document.querySelector('#convoy-code').value === 'ROAD7X' && !location.search));
    await e.click('#convoy-invite');
    await e.waitForSelector('#invite-qr svg', { timeout: 5000 });
    await sleep(350);
    check('the invite sheet shows a QR code and the link', await e.$eval('#invite-link', (el) => /\?convoy=ROAD7X$/.test(el.textContent)));
    await e.shot('16-convoy-invite.png');
    await e.click('[data-close]');
    await e.click('#btn-jump');
    await e.waitForFunction(() => window.__earshot.live && !document.querySelector('#scr-live').hidden, { timeout: 8000 });
    const jumpedAt = Date.now();
    await sleep(2500);
    await e.click('#btn-view');
    await sleep(6000);
    const mapState = await e.evaluate(() => ({ view: window.__earshot.store.settings.view, canvas: Boolean(document.querySelector('#map canvas')), me: Boolean(document.querySelector('#map .mk-me')), drivers: document.querySelectorAll('#map .mk').length, hidden: document.querySelector('#map').hidden, button: document.querySelector('#btn-view b').textContent }));
    check('the street map opens with the drivers on it', mapState.view === 'map' && mapState.canvas && mapState.me && mapState.drivers >= 1 && !mapState.hidden && mapState.button === 'Radar', JSON.stringify(mapState));
    await e.shot('17-live-map.png');
    if (mapState.view === 'map') await e.click('#btn-view');
    await sleep(400);
    check('...and one tap goes back to the radar', await e.evaluate(() => window.__earshot.store.settings.view === 'radar' && document.querySelector('#map').hidden && document.querySelector('#radar').style.visibility !== 'hidden'));

    console.log('Convoy line-up, say again, wheel button');
    await e.click('#btn-nearby');
    await e.waitForSelector('#role-bar', { timeout: 4000 });
    await sleep(500);
    await e.evaluate(() => document.querySelector('#role-bar [data-role="lead"]').click());
    await sleep(900);
    const lineup = await e.evaluate(() => ({ title: document.querySelector('#sheet-body h2').textContent, role: window.__earshot.live.role, pressed: document.querySelector('#role-bar [data-role="lead"]').getAttribute('aria-pressed'), me: (document.querySelector('.person.is-me') || {}).textContent || '', rows: document.querySelectorAll('#nearby-list .person').length }));
    check('the convoy sheet is a line-up in road order with you in it, and you can take the lead', lineup.title === 'Convoy line-up' && lineup.role === 'lead' && lineup.pressed === 'true' && /You\s*Lead/.test(lineup.me) && lineup.rows >= 2, JSON.stringify(lineup));
    await e.shot('19-convoy-lineup.png');
    await e.evaluate(() => document.querySelector('#role-bar [data-role="lead"]').click());
    await sleep(700);
    check('...and tapping it again gives the role up', await e.evaluate(() => window.__earshot.live.role === ''));
    await e.click('[data-close]');
    await sleep(Math.max(0, 9000 - (Date.now() - jumpedAt)));
    const taped = await e.evaluate(() => window.__earshot.live.tape.length);
    await e.click('#btn-replay');
    await sleep(600);
    const rp = await e.evaluate(() => ({ on: Boolean(window.__earshot.live.replay), card: document.querySelector('#live-card').textContent, lit: document.querySelector('#btn-replay').classList.contains('is-on') }));
    check('Say again replays the last seconds of talk', taped > 20 && rp.on && rp.lit && /Say again/.test(rp.card), JSON.stringify({ taped, ...rp }));
    await e.shot('20-say-again.png');
    await e.click('#btn-replay');
    await sleep(300);
    check('...and a second tap stops it', await e.evaluate(() => !window.__earshot.live.replay && document.querySelector('#live-card').hidden));
    const wheel = await e.evaluate(() => {
      const x = window.__earshot;
      const before = x.live.selfMuted;
      x.mediaKey();
      const mid = x.live.selfMuted;
      x.mediaKey();
      return { before, mid, after: x.live.selfMuted, label: navigator.mediaSession.playbackState };
    });
    check('a steering-wheel or headset play/pause button mutes and unmutes the mic', wheel.before === false && wheel.mid === true && wheel.after === false && wheel.label === 'playing', JSON.stringify(wheel));
    await sleep(Math.max(0, 21000 - (Date.now() - jumpedAt)));
    await e.click('#btn-leave');
    await e.waitForSelector('.recap-tile', { timeout: 5000 });
    await sleep(350);
    check('leaving shows a drive recap and adds the drive to the road log', (await e.$$('.recap-tile')).length === 4 && /Road log: 1 drive /.test(await e.$eval('#recap-log', (el) => el.textContent)), await e.$eval('#sheet-body', (el) => el.textContent.slice(0, 300)));
    await e.shot('18-drive-recap.png');
    await e.click('[data-close]');
    check('the road log card is on the home screen', await e.$eval('#log-card', (el) => !el.hidden && /1 drive /.test(el.textContent)));
    check('no JavaScript errors on phone E', e.errors.length === 0, e.errors.join(' | '));

    console.log('Library photos: credit, colour note, tint');
    const cards = await a.evaluate(async () => {
      const m = await import('/js/vehicles.js');
      await m.loadCatalogue();
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;left:0;top:0;width:320px;opacity:0.01';
      document.body.appendChild(host);
      const show = async (v) => {
        host.innerHTML = m.vehicleCard(v);
        await new Promise((r) => setTimeout(r, 700));
        const cv = host.querySelector('canvas.car-tint');
        const cap = host.querySelector('figcaption');
        return { canvas: Boolean(cv), done: cv ? cv.dataset.done : '', img: Boolean(host.querySelector('img')), caption: cap ? cap.textContent : '', link: cap && cap.querySelector('a') ? cap.querySelector('a').href : '' };
      };
      const out = {
        tinted: await show({ make: 'Mazda', model: 'CX-5', year: 2020, paint: 'Red', photo: '/vehicles/photos/2017-2025_mazda_cx-5.png' }),
        same: await show({ make: 'Mazda', model: 'CX-5', year: 2020, paint: 'White', photo: '/vehicles/photos/2017-2025_mazda_cx-5.png' }),
        other: await show({ make: 'Kia', model: 'Sportage', year: 2020, paint: 'Blue', photo: '/vehicles/photos/2017-2022_kia_sportage.png' }),
        body: await show({ make: 'Honda', model: 'Accord', year: 2020, paint: 'Silver', photo: '/vehicles/photos/2018-2022_honda_accord_sedan.png' }),
        named: await show({ make: 'Honda', model: 'Civic', year: 2021, body: 'Hatch', paint: 'Blue', photo: '/vehicles/photos/2021_honda_civic_hatch_blue.png' }),
      };
      host.remove();
      return out;
    });
    check('a library photo with a paint mask is tinted to the driver\'s colour, and says so', cards.tinted.canvas && cards.tinted.done === 'yes' && /^Photo tinted red/.test(cards.tinted.caption), JSON.stringify(cards.tinted));
    check('...and is shown as it is when the colour already matches', cards.same.img && !cards.same.canvas && !/tinted|shows/.test(cards.same.caption), JSON.stringify(cards.same));
    check('a photo with no mask in another colour says what it shows', cards.other.img && /^Photo shows a silver one/.test(cards.other.caption), JSON.stringify(cards.other));
    check('every library photo carries its credit and licence, linked to the original', /Photo: Example Photographer, CC BY-SA 4\.0/.test(cards.tinted.caption) && cards.tinted.link === 'https://commons.wikimedia.org/wiki/File:Example_CX-5.jpg' && /Photo: Another Photographer, CC0/.test(cards.other.caption), JSON.stringify(cards.tinted));
    check('a photo of one body type, shown to a driver who chose none, says which body it is', /^Photo shows the sedan/.test(cards.body.caption), JSON.stringify(cards.body));
    check('a photo you add yourself, named with its colour, needs no note', cards.named.img && cards.named.caption === '', JSON.stringify(cards.named));
    const cred = await phone(browser, 'CREDITS');
    await cred.goto(`http://localhost:${PORT}/credits.html`, { waitUntil: 'networkidle0' });
    check('the credits page lists every library photo', await cred.evaluate(() => document.querySelectorAll('.item').length === 2 && /2 photos/.test(document.querySelector('#count').textContent) && /Example Photographer/.test(document.body.textContent)) && cred.errors.length === 0, cred.errors.join(' | '));

    console.log('Native app hook');
    const n = await phone(browser, 'N');
    await n.evaluateOnNewDocument(() => {
      // what the Android app puts in the page before it loads
      window.EarshotNative = { hi: 0, states: [], hello() { this.hi++; }, state(json) { this.states.push(json); } };
    });
    // The Android app also supplies the phone's speech voice, because its web view has none:
    // take the browser's away and run the app's own stand-in script, read from its source.
    const speechKt = path.join(__dirname, '..', 'native', 'android', 'app', 'src', 'main', 'java', 'app', 'earshot', 'android', 'Speech.kt');
    const polyfill = fs.existsSync(speechKt) ? (/const val POLYFILL = """([\s\S]*?)"""/.exec(fs.readFileSync(speechKt, 'utf8')) || [])[1] : '';
    if (polyfill) {
      await n.evaluateOnNewDocument((src) => {
        delete window.speechSynthesis;
        delete window.SpeechSynthesisUtterance;
        window.EarshotSpeech = { said: [], cancels: 0, speak(t, r) { this.said.push([t, r]); }, cancel() { this.cancels++; } };
        new Function(src)();
      }, polyfill);
    }
    await n.reload({ waitUntil: 'networkidle0' });
    await onboard(n, { name: 'Nia' });
    await sleep(900);
    const nat = () => n.evaluate(() => ({ hi: window.EarshotNative.hi, count: window.EarshotNative.states.length, last: JSON.parse(window.EarshotNative.states[window.EarshotNative.states.length - 1] || '{}') }));
    let ns = await nat();
    check('a native shell gets a hello and the state: ready, not in a room, the channel list', ns.hi === 1 && ns.last.ready === true && ns.last.live === false && ns.last.channels.length >= 3 && ns.last.channels.every((x) => x.key && x.name), JSON.stringify(ns.last).slice(0, 300));
    await n.evaluate(() => window.__earshotNative.cmd('join', JSON.stringify({ mode: 'channel', channel: 'cb19' })));
    await n.waitForFunction(() => window.__earshot.live && !document.querySelector('#scr-live').hidden, { timeout: 8000 });
    await sleep(1200);
    ns = await nat();
    check('"join" from the shell (Android Auto) goes into that room', ns.last.live === true && ns.last.mode === 'channel' && ns.last.channel === 'cb19' && /19/.test(ns.last.label) && ns.last.muted === false, JSON.stringify(ns.last).slice(0, 300));
    if (polyfill) {
      await n.evaluate(() => window.__earshotNative.cmd('whoAround'));
      await sleep(700);
      const sp = await n.evaluate(() => ({ native: window.speechSynthesis && window.speechSynthesis.native === true, said: window.EarshotSpeech.said }));
      check('with the Android app\'s speech stand-in, "Who\'s around" is spoken through the phone\'s voice', sp.native && sp.said.length >= 1 && typeof sp.said[sp.said.length - 1][0] === 'string' && sp.said[sp.said.length - 1][0].length > 5, JSON.stringify(sp).slice(0, 300));
    }
    await n.evaluate(() => window.__earshotNative.cmd('mute'));
    await sleep(600);
    const mutedState = (await nat()).last.muted;
    await n.evaluate(() => window.__earshotNative.cmd('mediaKey'));
    await sleep(600);
    check('"mute" and the media key work the microphone, and the shell is told', mutedState === true && (await nat()).last.muted === false && (await n.evaluate(() => window.__earshot.live.selfMuted)) === false);
    await n.evaluate(() => window.__earshotNative.cmd('join', { mode: 'convoy', code: 'nat-77' }));
    await n.waitForFunction(() => window.__earshot.live && window.__earshot.live.label === 'Convoy NAT77', { timeout: 8000 });
    await sleep(600);
    check('"join" while in a room switches rooms, with no sheet left open', (await nat()).last.label === 'Convoy NAT77' && (await n.evaluate(() => document.querySelector('#sheet').hidden)));
    await n.evaluate(() => window.__earshotNative.cmd('leave'));
    await sleep(900);
    ns = await nat();
    check('"leave" goes back to the home screen', ns.last.live === false && (await n.evaluate(() => !window.__earshot.live && !document.querySelector('#scr-home').hidden)));
    check('no JavaScript errors on the native-hook phone', n.errors.length === 0, n.errors.join(' | '));

    console.log('Moderation page');
    await c.evaluate(() => {
      const x = window.__earshot;
      const p = [...x.live.peers.values()].find((q) => q.name === 'Dan');
      x.net.send({ t: 'report', pid: p.pid, name: p.name, reason: 'Harassment or threats', note: 'Kept shouting at people.' });
    });
    await sleep(400);
    const adm = await phone(browser, 'ADMIN');
    await adm.goto(`http://localhost:${PORT}/admin.html`, { waitUntil: 'networkidle0' });
    await adm.type('#key', 'wrong-key');
    await adm.click('#key-form button');
    await sleep(500);
    check('the moderation page refuses a wrong key', await adm.evaluate(() => document.querySelector('#body').hidden && /Wrong or missing/.test(document.querySelector('#msg').textContent)));
    await adm.evaluate(() => (document.querySelector('#key').value = ''));
    await adm.type('#key', 'test-admin-key');
    await adm.click('#key-form button');
    await adm.waitForSelector('[data-ban]', { timeout: 5000 });
    check('...and with the right key lists the reported driver and the reason', await adm.evaluate(() => /Harassment or threats/.test(document.querySelector('#drivers').textContent) && /Kept shouting/.test(document.querySelector('#drivers').textContent)));
    check('...and the SOS call sent earlier, with who sent it', await adm.evaluate(() => document.querySelectorAll('#sos .drv').length >= 1 && /Everyone Nearby|everyone/i.test(document.querySelector('#sos').textContent)), await adm.evaluate(() => document.querySelector('#sos').textContent.slice(0, 200)));
    await adm.shot('21-moderation.png');
    const bannedName = await adm.$eval('[data-ban]', (el) => el.dataset.name);
    await adm.click('[data-ban]');
    await adm.waitForSelector('#bans [data-unban]', { timeout: 5000 });
    await sleep(1200);
    const victim = bannedName === 'Dan' ? d : null;
    check('removing a driver from the page puts them on the removed list', await adm.evaluate(() => /Driver removed/.test(document.querySelector('#msg').textContent)) && Boolean(bannedName));
    check('...and their phone is put back on the home screen and told why', Boolean(victim) && await victim.evaluate(() => !window.__earshot.live && /removed/.test(document.querySelector('#toast').textContent)), bannedName);
    const admErrors = adm.errors.filter((x) => !/401/.test(x)); // the wrong-key try above is meant to be refused
    check('no JavaScript errors on the moderation page', admErrors.length === 0, admErrors.join(' | '));

    check('no JavaScript errors on phone A', a.errors.length === 0, a.errors.join(' | '));
    check('no JavaScript errors on phone B', b.errors.length === 0, b.errors.join(' | '));
  } catch (err) {
    failures++;
    console.log('  FAIL  test crashed:', err);
  } finally {
    await browser.close();
    server.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passes} passed, ${failures} failed`);
  if (failures) console.log('\nServer log:\n' + serverLog);
  if (SHOTS) console.log('Screenshots: ' + shotDir);
  process.exit(failures ? 1 : 0);
}
main();

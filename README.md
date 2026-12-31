# Earshot (working title)

Proximity voice chat for drivers. The car beside you is loud, the truck a block back is
faint, and someone on your left sounds like they are on your left.

This folder is the **working prototype**: a small server plus a phone web app. It proves the
core experience before any app-store work. "Earshot" is a placeholder name and has not been
checked against trademarks.

Two companion pages live on claude.ai (private to the owner's account):

- Project requirements, backend to app-store release: https://claude.ai/artifact/FdFkiifoW444Z6JoF2u9Kp
- App screens for showing to partners and investors: https://claude.ai/artifact/9yPsKfnwLHnrXhdpgBzufo

## Try it

The server is started with:

```bash
cd ~/earshot
scripts/start.sh        # runs in the background, log in data/server.log
scripts/stop.sh         # stops it
```

| Where | Address |
| --- | --- |
| This machine | http://localhost:8600 |
| Phones on your tailnet | https://mason.tail2fa69c.ts.net:8443 |
| Phones, by address | `https://<the server's Tailscale address>:8443` (find it with `tailscale ip -4`) |

On a phone: connect to Tailscale, open the address, accept the certificate warning (see
below), make a profile, tap **Jump into Proximity Chat**, allow the microphone. With
**Test Track** and **Demo traffic** on (the defaults) six recorded drivers start moving
around you straight away. Wear earbuds for the full left/right/behind effect.

The in-app **How to test this prototype** page (bottom of the home screen) walks through
solo, two-phone and real-GPS testing.

### Trusted HTTPS (removes the phone warning)

Phones only allow the microphone on an https page. Out of the box the server makes its own
test certificate, so phones show "connection is not private" once and you tap through it.
If a phone then refuses the live connection, the app falls back to a slower HTTP stream by
itself; Settings > Connection shows which transport is in use.

To get a real certificate with no warning:

1. In the Tailscale admin console, DNS page, turn on **HTTPS Certificates**.
2. Run `sudo scripts/tailscale-https.sh`
3. Run `scripts/stop.sh && scripts/start.sh`

Alternative without Tailscale certificates: open `https://<server>:8443/ca.crt` on the
phone and install it as a trusted certificate authority (iPhone: Settings > General > VPN &
Device Management, then Settings > General > About > Certificate Trust Settings).

## What works

- Profile: name, radar colour, one-line bio, optional photo (shrunk on the phone).
- Vehicle, all optional: Make, then Model, then Year, Body (Sedan, Coupe, Hatch, Truck, SUV,
  Van) and Colour, each a dropdown. It is saved to the profile as a name ("Silver 2021
  Toyota Tacoma") and a picture, and stays private until the driver switches on "Show my
  vehicle to other drivers". See "Vehicles and photos" below.
- Two privacy switches on the talk screen, usable mid-drive: **Show vehicle** (off by
  default) and **Show location** (on by default). With location off the server sends nobody
  your position: you are not on any radar, and drivers in earshot hear you at one fixed
  volume with no left or right.
- Three rooms: **Everyone Nearby**, **Channels** (CB-style, opt-in; a channel carries five
  times farther than your earshot range, so up to 1.5 km free and 5 km on Plus), **Convoy**
  (shared code, hears up to 1.5 km).
- **Convoy tools**: invite by link or QR code (`/?convoy=CODE` lands on the convoy, ready to
  jump in); a line-up in road order, front car first; one **lead car** and one **sweep car**;
  a spoken notice when a member drops out of range or comes back.
- **Quick signals**: tap a driver, then Hello, Thank you, Sorry, You go ahead, or a heads-up
  (lights off, brake light out, something open, low tire, loose load). They hear it spoken,
  from the sender's direction, and get one-tap replies. Each "Thank you" (one per pair per
  day) adds to the "Thanked N times" count on a driver's card.
- **Road reports**: Crash, Object on road, Stopped vehicle, Traffic jam, Police. Anonymous,
  reach 1.5 km, spoken with distance and side ("Crash reported, half a mile ahead"), expire
  by themselves, and drivers who pass are asked "Still there?".
- **SOS**: a button on the talk screen (it stays available in drive mode). A five-second
  countdown that can be cancelled, then drivers in the room within 1.5 km (a whole convoy,
  at any distance) are told aloud that you need help and shown where you are, even with
  Show location off, until you tap I'm OK. They can answer "On my way" with one tap. The
  bar offers Call 911. Ends by itself after 15 minutes or when you leave; one a minute at
  most; every SOS is listed on the moderation page.
- **Say again**: replays the last 15 seconds of talk, each voice from where it is now.
- **Who's around**: a spoken roll call (who, how far, which side), so nobody reads the
  screen. Optional spoken arrivals.
- **Street map** view next to the radar (Map / Radar button): heading-up, drivers and road
  reports on real streets. On the Test Track it uses Las Vegas as a backdrop.
- **Wheel and headset buttons**: play/pause mutes and unmutes (or talks, in push-to-talk).
  Works where the browser hands those buttons to the page; the native apps own them.
- **Native app hook** (`public/js/native.js`): a native shell wraps this same client in a web
  view and drives it with `window.__earshotNative.cmd(...)` (mediaKey, mute, unmute, leave,
  sayAgain, whoAround, sos, join), and is told the state through `EarshotNative.state(json)`.
  See `native/` for the Android and iOS shells.
- **CB radio sound**: optional band-limited voices with a roger beep.
- **Drive recap** when you leave (time, distance, drivers heard, signals) with a picture to
  share, and a running **road log** on the home screen.
- **Moderation page** at `/admin.html`: reports grouped by driver, Remove driver (cut off at
  once, profile refused afterwards), Let back in. The key is printed nowhere: it is in
  `data/admin.key`, or set `EARSHOT_ADMIN_KEY`.
- Microphone: voice-activated open mic (default) or push-to-talk. Driver's choice.
- Sound: distance fade, left/right/behind placement, muffling with distance. Headphone (3D)
  and speaker (stereo) modes. A soft chime, from their side, when someone enters or leaves
  earshot.
- Radar: you at the centre, nose up. Lit disc = earshot, outer band = close but not audible.
- Safety: mute (this drive), block (permanent, both directions), report (logged on the
  server and blocks). Drive mode locks everything but talk and leave above ~10 mph on GPS.
- Position: real GPS (direction from travel course, compass when stopped) or the Test Track,
  a virtual road you steer, so phones in one room can "drive apart".
- Demo traffic: six recorded voices that pass, cross and circle you.
- Free / Plus switch (no payment): Plus raises the range cap from 300 m to 1 km.
- Reconnects and rejoins by itself if the connection drops.

## How it is built

```
earshot/
  server/server.js     the whole backend: web server, profiles, proximity, voice relay, demo traffic
  server/bots.json     the demo drivers and their lines
  public/              the phone web app (no build step)
    index.html, app.css, help.html
    js/app.js          screens and glue
    js/audio.js        microphone, voice gate, 3D placement
    js/worklets.js     audio-thread code: capture and jitter buffer
    js/net.js          WebSocket with HTTP-stream fallback, auto-reconnect
    js/geo.js          GPS and Test Track position sources
    js/radar.js        the radar drawing
  data/                profiles and reports (store.json), demo voice clips, server log
  certs/               HTTPS certificates
  scripts/             start, stop, Tailscale certificate helper
  tests/               automated tests (see below)
  tools/               voice-clip and icon generators
```

Design rules the prototype already follows, which carry into the real product:

- **The server decides who hears whom.** Voice is only forwarded between drivers inside each
  other's range, in the same room, who have not blocked or muted each other.
- **Range is mutual.** Two drivers hear each other only inside the smaller of their two
  ranges. Nobody can listen from farther away than they can be heard, and paying never makes
  anyone louder.
- **Other people's locations never leave the server.** Each phone is told only where nearby
  drivers are relative to itself (metres east/north), never coordinates.
- **Positions are never written to disk.** Only profiles, block lists and reports are stored.
- **Nearest eight voices only**, so a traffic jam does not become a wall of noise.

Prototype shortcuts that the real product must replace: voice is uncompressed 16 kHz audio
relayed over a WebSocket (production: Opus over WebRTC through an SFU such as LiveKit); the
proximity check compares every pair of drivers (production: geographic cells); sign-in is a
random key kept in the browser (production: phone number or Sign in with Apple/Google);
reports go to a file (production: a moderation queue).

## Tests

```bash
npm test                       # server rules: 152 checks, about 70 s
npm run test:browser           # real (headless) Chrome "phones" with fake microphones: 109 checks
npm run test:browser -- --shots  # same, and saves a screenshot of every screen to tests/shots/
```

The browser test measures actual audio output: a voice on the right is louder in the right
ear, it flips when you turn around, it is quieter at 170 m than at 60 m, and it is silent
past the range. It also runs two phones on simulated GPS fixes and checks drive mode and
reconnection.

Each suite starts its own server (ports 8611 and 8621) with a throwaway data folder, and
stops with a clear message if the port is taken. To use another port:
`EARSHOT_TEST_PORT=8641 npm test`.

## Settings

Environment variables for `server/server.js`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `EARSHOT_HTTPS_PORT` | 8443 | https port for phones |
| `EARSHOT_HTTP_PORT` | 8600 | plain http, for this machine only (others are redirected to https) |
| `EARSHOT_BIND` | `tailnet` | `tailnet` = this machine and Tailscale only. `all` = also your local network |
| `EARSHOT_PHOTO_DIR` | `public/vehicles/photos` | folder of vehicle photos |

Demo voices are generated with Piper (open-source text to speech). To change the lines, edit
`server/bots.json` and rerun `tools/gen_voices.py` (instructions at the top of that file).

## Vehicles and photos

- **Catalogue:** `public/data/vehicles.json` holds 45 makes and 412 models, each model with
  the body types it comes in, plus 12 colour names. It is a hand-written starter list, not a
  complete one. A profile can only hold values from this file; the server drops anything else.
- **Year:** 1990 to next year. The list is the same for every model: the catalogue does not
  know which years a model was sold, so "2024 Scion tC" can be picked.
- **Private by default:** the vehicle and its picture are stored with the profile. Other
  drivers are sent nothing about it unless its owner switches "Show my vehicle to other
  drivers" on; switching it off removes it from drivers who already had it.
- **Picture:** if `public/vehicles/photos/` holds a photo for the choice, drivers see the
  photo. If not, they see a drawing of the body type in the chosen colour, labelled as a
  drawing. The naming rules are in `public/vehicles/photos/README.md`.
- **The photo library holds 634 photos** covering 331 of the 412 models (42 of 45 makes),
  one per generation (run of model years), gathered on 2026-12-29 from Wikimedia Commons.
  Every photo is public domain, CC0, CC BY or CC BY-SA; `credits.json` in the same folder
  records the photographer, licence, source page, the colour of the photographed vehicle and
  what was changed (background removed, placed on white, plate blurred). The app shows the
  credit under every photo and lists them all at `/credits.html`.
- **A photo matches the model and the years, not the colour or trim.** There is one photo per
  generation, in whatever colour that vehicle was. Where the driver's colour differs the card
  says so ("Photo shows a silver one"). Six white vehicles have a hand-checked paint mask
  (`photos/masks/`) and are tinted to the driver's colour instead, labelled "Photo tinted
  red". With no body type chosen, a model that comes in several shows its usual one and says
  which ("Photo shows the sedan"). With no year chosen there is no photo, only the drawing.
- **Known weak spots in the library:** about 230 photos were not taken in the US or Canada
  and show the same body as sold abroad (64 are probably right-hand drive); a few show a
  sportier trim than the base car; white, silver and gray are often confused by the colour
  rule, so the app treats silver and gray as one when deciding whether to add a colour note.
  Year spans come from the Wikipedia generation infobox (542 exact model-year matches, 32
  from production years, 60 set by hand for facelifts). Missing popular entries include the
  2026 Model Y, Model S, Cybertruck, 2014-2019 Corolla sedan, 2006-2011 Civic sedan, most
  F-250 generations, Freightliner Cascadia and Kenworth T680.
- **Looking through the library:** contact sheets of every photo are in `docs/photo-sheets/`
  (`final_01.jpg` to `final_27.jpg`, 24 photos each; `tint_*.jpg` show the tint trials).
- **Adding to it:** `tools/photos/run.sh "model y" sierra` searches, cuts out, blurs plates and
  publishes for the named models; `tools/photos/generations.tsv` is the list of generations.
  It needs about 5 GB of scratch space for models and downloads; set `EARSHOT_PHOTO_SCRATCH`
  to a folder that survives a reboot (the default is a temporary folder). Look at each new
  photo before keeping it (`sheets.py`, `review.py`).
- **Exact colour and trim, studio quality, every model year:** that is still a licensed
  product. A web search on 2026-12-28 found paid services only: CarsXE (vehicle images API,
  billed per request, commercial use needs the right licence type) and VinAudit (about
  38,000 colour-matched stock images). EVOX, Izmo and IMAGIN.studio are other vendors to
  price; they were not checked. The folder and naming rules work the same for those files.
- **Not included yet:** trim level, and a driver uploading a photo of their own vehicle.

## Native apps

Both are thin shells: the web client above runs inside a web view, and native code adds what
a browser cannot do (voice with the screen locked, lock-screen and steering-wheel buttons,
the car screen). They talk to the page through `public/js/native.js`.

| | Android (`native/android/`) | iPhone (`native/ios/`) |
| --- | --- | --- |
| State | Builds here to a 3 MB debug app | Source only. Never compiled: no Mac here |
| Screen-locked voice | Foreground service with microphone, location and media types | `audio` and `location` background modes, play-and-record audio session |
| Lock screen, headset, wheel | Media session: play/pause is the microphone; Say again, Who's around, Leave | Now Playing and remote commands, the same mapping |
| Car screen | Android Auto as a media app: room list, then now-playing | CarPlay audio app: room list, then Now Playing |
| Tested | The native half, on an emulator (below) | Nothing |
| Needed to go further | A real Android phone | A Mac with Xcode, an Apple developer account, Apple's CarPlay entitlement |

**On an iPhone today:** open `https://<server>:8443/iphone.html` on the phone. There is no
iPhone app to install yet; the page walks through Add to Home Screen, which runs the whole
web prototype full screen. The limit is that iOS pauses it when the phone locks or another
app is in front.

**Building the iPhone app without a Mac:** `.github/workflows/ios-build.yml` builds
`native/ios` on one of GitHub's Macs: once for the simulator (proves the Swift compiles)
and once as an unsigned `Earshot-unsigned.ipa`. It is untested, and it only runs after the
project is pushed to a GitHub repository. Getting the result onto a phone still needs
signing: an Apple developer account ($99 a year) and TestFlight is the dependable route.

**Install the Android app on a phone:** open `https://<server>:8443/android.html` on the
phone (the file is `public/downloads/earshot-android-debug.apk`; copy a fresh build there
after `./gradlew assembleDebug`). Rebuild with:

```bash
cd native/android && . ./env.sh && ./gradlew assembleDebug
```

**What is proven for Android, and what is not** (details in `native/android/README.md`):

- Proven on an emulator: the app builds, installs and shows its first-run screen; with the
  test feeding it the states the page would send, the foreground service starts with all
  three types, the notification and media session show the room and the count, a media key
  flips mute, and leaving tears it all down. The Android Auto room list answers "open the
  app once to finish setting up" on a fresh install.
- Proven in desktop Chrome (browser test, "Native app hook"): the page side of the same
  contract, including the app's own speech stand-in script run against the real client.
- **Not proven: the two halves together.** On this machine the emulator has no hardware
  acceleration (the account is not in the `kvm` group) and the web view's page process
  crashes under software emulation, on Android 17 and Android 14 images alike, and also in
  Google's own web view test app. So a real voice room inside the app, voice with the screen
  off, the permission prompts and Android Auto with real rooms have never been seen working.
  A real phone, or KVM access (`sudo usermod -aG kvm $USER`, then log in again) followed by
  `node native/android/scripts/e2e.js`, settles it in minutes.
- Google Play is unlikely to accept this as an Android Auto *media* app in its current form
  (media controls are being used for a microphone). It works for your own phones through
  Android Auto's "Unknown sources" developer switch.

`native/toolchain/` (12 GB: JDK 17, Android SDK, three emulator images, Gradle caches) is
self-contained and can be deleted; `native/android/README.md` says how to rebuild it. About
7 GB of it is emulator images that only the tests use. Installing the SDK accepted Google's
Android SDK licence.

## Known limits of a web prototype

- In a browser the page must stay open with the screen on. The native apps exist to fix
  that; see above for how far each has been proven.
- Over car Bluetooth, an active microphone forces the mono hands-free profile, so left/right
  is lost. Fixing this needs native audio routing and is the main reason the product must be
  a native app.
- Not tested by me on a physical iPhone or Android phone, only in desktop Chrome driving the
  same code. First things to check on a real phone: microphone prompt, sound through
  earbuds, GPS accuracy outdoors.

- The street map draws tiles from OpenFreeMap's public server, so that server sees which area
  a phone is looking at (never who). Check its terms, or host the tiles, before launch.
- Spoken alerts use the phone's built-in voice, which differs between phones.

## Third-party pieces

- Typeface: Overpass (SIL Open Font License), `public/fonts/`.
- MapLibre GL JS 4.7.1 (BSD-3-Clause), `public/vendor/maplibre-gl.*`, licence alongside.
- qrcode-generator 2.0.4 (MIT), `public/vendor/qrcode.js`.
- Map data: OpenStreetMap contributors, served by OpenFreeMap.
- Demo and signal voices: Piper text-to-speech voices, generated with `tools/`.
- Vehicle photos: Wikimedia Commons contributors, under the licences listed per photo in
  `public/vehicles/photos/credits.json` and shown at `/credits.html`. CC BY-SA photos, as
  changed here, stay under CC BY-SA: anyone may reuse those cut-outs under the same terms.

Marketing page (draft, built from real screenshots): `public/about.html`, served at
`/about.html`. Its pictures are in `public/site/`.

Market research: `docs/market-research-notes.md` (sources inline; figures marked with a
dagger came from search summaries and were not opened to confirm).

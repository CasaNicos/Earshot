# Earshot for Android (native shell)

The web prototype in `public/` already does the voice, the 3D sound, the radar and the rooms.
A browser tab cannot do three things a driver needs, and this app adds exactly those:

- **Talk with the screen locked.** A room keeps running, both ways, with the phone in a pocket.
- **Lock-screen, headset and steering-wheel buttons.** Play/pause is the microphone: mute and
  unmute in open mic, start and stop talking in push-to-talk.
- **Android Auto.** Earshot appears on the car screen as a media app: pick a room, see who is
  in earshot, mute, "Say again", "Who's around", leave.

It is a shell, not a rewrite. The app shows the same web client in a WebView and talks to it
through a small contract (below). Everything else on the phone screen is the web client.

Status: prototype, **not yet run on a real phone, and not yet seen holding a voice room**. The
native parts were tested on an emulator; the emulator could not run the web client. See
"What was tested" before relying on anything here.

## Build

Everything needed (JDK 17, Android SDK, Gradle caches, the test emulator) lives in
`native/toolchain/`. Nothing is installed system-wide and nothing is written to `~/.gradle` or
`~/.android`.

```bash
cd ~/earshot/native/android
. ./env.sh                      # JAVA_HOME, ANDROID_HOME, GRADLE_USER_HOME, PATH for this shell only
./gradlew assembleDebug         # about 1 minute; the first run downloads libraries
```

The app is then at `app/build/outputs/apk/debug/app-debug.apk` (about 3 MB). It is signed with
the stock Android debug key that the build generates for itself, which is fine for installing
on your own phones and not accepted by Google Play.

The server address the app offers on first run is a build setting:

```bash
./gradlew assembleDebug -Pearshot.defaultServer=https://your-server.example:8443
```

or change `earshot.defaultServer` in `gradle.properties`. It ships as
`https://mason.tail2fa69c.ts.net:8443`.

To rebuild the toolchain from nothing, see "Toolchain" at the end.

## Install on a phone

Android 8 or later.

**With a cable (adb).** On the phone: Settings > About phone, tap *Build number* seven times,
then Settings > System > Developer options > *USB debugging* on. Plug it in and accept the
prompt on the phone.

```bash
. ./env.sh
adb devices                                           # the phone should be listed
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

**Without a cable.** Copy `app-debug.apk` to the phone any way you like (a link, Drive, a USB
stick), tap it in the Files app, and allow "Install unknown apps" for the app you opened it
from when Android asks. Play Protect may ask to scan it first; that is expected for an app
that did not come from the store.

## First run

1. **Server address.** The app asks where the Earshot server is and offers the built-in
   default. The phone has to be able to reach it (for the tailnet address: Tailscale connected).
   The address must be `https://`; plain `http://` is accepted only for `localhost`, because
   Android gives the microphone to secure pages only.
2. **Permissions.** One screen explains, then Android asks for the microphone, location
   ("While using the app" is enough), notifications, and nearby devices (optional: lets a
   Bluetooth headset or car kit microphone be used).
3. The web client's own welcome and profile screens follow, exactly as in a browser.

**Changing the server later:** hold the Earshot icon on the home screen and choose *Server
address*. If the server cannot be reached the app also shows *Change server address* itself.
The profile is stored per server address (it lives in the web client's storage), so a new
address starts with a fresh profile.

The server needs a certificate the phone trusts. The Tailscale certificate set up by
`scripts/tailscale-https.sh` is one. The self-signed fallback certificate is refused: the app
has no "accept anyway" button.

## What it does while you are in a room

- A foreground service (types microphone, location and media playback) with a partial wake
  lock keeps the room alive with the screen off.
- A notification shows the room and how many drivers are in earshot, with **Mute / Unmute**
  (**Talk / Stop talking** in push-to-talk) and **Leave**.
- A media session makes play/pause, the headset button and steering-wheel buttons work the
  microphone. "Playing" means your mic is live, "paused" means muted. Its title is the room,
  its subtitle "6 in earshot". It also carries **Say again**, **Who's around** and **Leave** as
  custom actions, which is where the lock-screen and car-screen buttons come from.
- Spoken alerts ("Who's around", convoy notices) use the phone's own speech voice. WebView has
  no speech of its own, so the app supplies one to the page.
- The screen stays on while the app is open in a room, as the web client asks for.

Leaving the room (from the page, the notification, the lock screen or the car) stops the
service and removes the notification.

## Android Auto

Earshot shows up in Android Auto's app list as a media app.

- **Browse:** *Everyone Nearby*, one row per channel the server offers, and *Convoy CODE* when
  a convoy code is set on the phone. Choosing a row joins that room.
- **Now playing:** the room name and "N in earshot", play/pause for the microphone, and
  buttons for Say again, Who's around and Leave.
- If the app has never been set up (no server address, no profile, or the microphone or
  location permission missing), the list is a single row: *Open Earshot on your phone once to
  finish setting up*.

### Trying it without a car: the Desktop Head Unit

The Desktop Head Unit (DHU) is Google's car-screen simulator. It needs a real phone with
Android Auto and a computer with a screen; it does not run on a headless server, and it was
**not run** for this prototype.

1. On the phone, open Android Auto's settings (Settings > Connected devices > Connection
   preferences > Android Auto), scroll to *Version* and tap it ten times, then accept
   developer mode.
2. In the same screen: three-dot menu > *Developer settings* > switch on **Unknown sources**.
   Without this, Android Auto hides every app that was not installed from Google Play, which
   includes this one.
3. Three-dot menu > *Start head unit server*.
4. On the computer (with the phone on USB and `adb devices` listing it):

   ```bash
   . ./env.sh
   sdkmanager "extras;google;auto"          # installs the DHU into the SDK (accept its licence)
   adb forward tcp:5277 tcp:5277
   $ANDROID_HOME/extras/google/auto/desktop-head-unit
   ```

5. Open the app list on the simulated car screen and choose Earshot.

In a real car the same "Unknown sources" switch is what makes the app appear.

### What Google Play review will think of this

Plainly: **this is unlikely to pass review as an Android Auto app in its current form.**

Android Auto only allows a short list of app categories. There is none for live voice rooms.
"Media" is the one that can be made to work for a prototype, and that is what this uses, but
Google's car quality guidelines describe media apps as apps that *play audio content* (music,
radio, podcasts, audiobooks). This app uses the media controls to run a microphone: play/pause
means unmute/mute, the "tracks" are rooms, and there is no content to play. A reviewer can
reasonably call that a misuse of the category, and driver-distraction rules for a feature
where strangers talk to the driver will get attention of their own.

What this means in practice:

- For your own phones, demos and partner tests, the "Unknown sources" developer switch is
  enough. Nothing has to be approved.
- For a public release, expect to need a different route. The closest fit Google offers is the
  **calling** category (a room presented to the car as an ongoing call, built on Android's
  telecom framework with the Car App Library), which gives native mute and hang-up on the car
  screen and wheel. That is a different integration from this one and it is not built here.
  Whether Google accepts open, many-person rooms as "calls" is a question for them; this
  paragraph is a reading of their published categories, not an answer from Google.

## The contract with the web client

Native to page, through `evaluateJavascript`:

    window.__earshotNative && window.__earshotNative.cmd(name, arg)

`name` is one of `mediaKey`, `mute`, `unmute`, `leave`, `sayAgain`, `whoAround`, `sos`, or
`join` with `arg` = `{mode: 'everyone' | 'channel' | 'convoy', channel?, code?}`.

Page to native, through the object the app injects as `EarshotNative`:

- `EarshotNative.hello()` once the page can take commands. Commands sent before that are
  queued (for up to 20 seconds) and delivered when it arrives.
- `EarshotNative.state(json)` on every change and at least every 5 seconds in a room:
  `live`, `label`, `mode`, `count`, `micMode`, `muted`, `talking`, `listenOnly`, `channels`,
  `channel`, `convoyCode`, `ready` (and `sos`, which the app reads but does not use yet).

The web side of this is `public/js/native.js`. The app uses `mediaKey` for buttons (so the
page plays its own "mic on / mic off" cue), `join`, `leave`, `sayAgain` and `whoAround`. It
does not send `mute`, `unmute` or `sos` today.

## How it is put together

```
native/android/
  env.sh                       toolchain environment for this shell
  app/src/main/
    AndroidManifest.xml        permissions, the service, the Android Auto declaration
    java/app/earshot/android/
      EarshotApp.kt            starts the engine and the media session with the process
      Engine.kt                the one WebView, the bridge, commands, state, permissions for the page
      MainActivity.kt          phone screen: borrows the WebView, server address, permission prompts
      VoiceService.kt          foreground service + notification + Android Auto's media browser
      MediaHub.kt              media session: buttons, metadata, custom actions, the room list
      ActionReceiver.kt        the notification's buttons
      Speech.kt                the phone's speech voice for the page's spoken alerts
      RoomState.kt, Prefs.kt   the state the page reports; the few things the shell remembers
    res/xml/automotive_app_desc.xml   <uses name="media"/>
  app/src/androidTest/         on-device tests (see below)
  scripts/                     emulator and end-to-end test helpers
```

The WebView belongs to the process, not to the screen. `MainActivity` attaches it while the
app is visible and hands it back when it is not, so the page (and the room) carries on behind
the lock screen, and Android Auto can start the page with no phone screen at all. While a
room is live the WebView is told it is still visible; otherwise Chromium slows a hidden
page's timers and position updates would dry up.

## Tests

There are two kinds, and both need a device. On this machine that is a headless emulator.

```bash
. ./env.sh
scripts/emulator.sh                 # start the headless phone and wait (EARSHOT_AVD=earshot-atd for the lighter one)
./gradlew assembleDebug assembleDebugAndroidTest
node scripts/e2e.js                 # the phone-screen flow, end to end (starts its own test server)
```

`scripts/e2e.js` installs the app, taps through first run and the real permission dialogs,
makes a profile in the web client, joins a room, turns the screen off and watches voice flow
in both directions for 90 seconds, presses media buttons, and leaves from the notification.
A headless Chrome on the computer plays a second driver with a recorded voice.

The on-device tests play Android Auto: they connect to the app's media browser with no phone
screen, read the room list, join, mute with a media key, use the custom actions, switch rooms
and leave through the notification's own button.

```bash
adb install -r app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
adb shell am instrument -w -e class app.earshot.android.CarFlowTest app.earshot.android.test/androidx.test.runner.AndroidJUnitRunner
adb shell am instrument -w -e class app.earshot.android.LogicTest   app.earshot.android.test/androidx.test.runner.AndroidJUnitRunner
# on a freshly cleared app (adb shell pm clear app.earshot.android):
adb shell am instrument -w -e class app.earshot.android.SetupNeededTest app.earshot.android.test/androidx.test.runner.AndroidJUnitRunner
# the native half with no page and no server: clear the app, grant permissions with "adb shell pm grant", then
adb shell am instrument -w -e class app.earshot.android.NativeHalfTest  app.earshot.android.test/androidx.test.runner.AndroidJUnitRunner
```

`CarFlowTest` needs the app already set up against a reachable server, which is the state
`node scripts/e2e.js install launch permissions onboard` leaves behind.

## What was tested

Short version: **the app builds, installs and starts, and the native half works on an
emulator. The app has never run the real web client to the point of a voice room**, because
the only emulator this machine can run crashes the WebView's page process. Talking with the
screen off is therefore **not yet proven**. The first thing to do with this APK is install it
on a real phone.

Where it was tested: the Android emulator, headless: API 37 (WebView 149) for everything that
passed, plus one attempt on API 34 (WebView 113). This machine cannot
use KVM (the account is not in the `kvm` group), so the emulator ran on software CPU
emulation, 20 to 50 times slower than a phone.

**Passed (evidence in the test output):**

- The debug APK builds with the toolchain here and installs (`targetSdk=37`, `minSdk=26`).
- First run shows the server-address screen with the built-in default
  (`scripts/shots/first-run-server-address.png`; also read back through the UI dump).
- The debug-only `--es server http://localhost:8611` start made the WebView navigate to the
  test server (seen in the WebView's DevTools target list as `http://localhost:8611/`,
  attached and visible).
- `SetupNeededTest`, on a cleared app: the media browser (what Android Auto connects to)
  answers with one row, "Open Earshot on your phone once to finish setting up"; choosing a
  room puts the session in the error state with the same message; nothing starts.
- `NativeHalfTest`, with the test feeding in states exactly as the page's
  `EarshotNative.state(json)` would, and no page involved:
  - a live state starts the foreground service; Android accepted service types `0x8a`
    (microphone + location + media playback);
  - the notification reads "Channel 19" / "6 in earshot · Mic live" with actions Mute, Leave;
  - the media session is active, title "Channel 19", subtitle "6 in earshot", state playing,
    custom actions Say again, Who's around, Leave;
  - a play/pause media key flips it to muted: session paused, notification "6 in earshot ·
    Muted" with Unmute, Leave; a headset-hook key flips it back;
  - a count change updates the notification;
  - a not-live state stops the service, removes the notification and deactivates the session.
- `LogicTest`: address tidying, state parsing, browse ids to `join` commands. (Its first run
  caught a real bug, a nonsense address accepted as a server; fixed, then passed.)

**Not passed: everything that needs the web client actually running.** On the software-emulated
CPU the WebView's page process (the renderer) dies before the page's scripts ever answer:
`signal 5 (SIGTRAP)` inside `libwebviewchromium.so`. The app logs "web renderer gone", starts
a new one, and that dies too. What was tried, and what each run showed:

- API 37.2 `default` and `aosp_atd` images, WebView 149: renderer dies about a minute after
  starting.
- API 34 `default` image, WebView 113 (tried to see whether an older WebView behaves
  differently): the same trap. Left completely alone, with no debugger attached, the app's
  renderer died every 27 to 28 seconds, three times in a row. This image was also unstable in
  itself on software emulation (its system process was killed by its own watchdog twice
  during boot).
- Control: Google's own WebView test app (`org.chromium.webview_shell`) on the API 34 image,
  loading the same page. It sat for about three minutes without crashing and without
  finishing the load, then died with the same trap at the same code address about 70 seconds
  after a debugger was attached. One run only.

So the same crash happens in an app that contains none of this project's code, which points
at WebView on a software-emulated CPU. But the app's renderer died sooner and without any
debugger, so it is **not ruled out** that something the app does (the script it injects at
page start, the two bridge objects) brings the crash on. A real phone, or this emulator with
KVM, will settle it in minutes. Because of this, these were **not tested at all**:

- the page loading fully inside the app, and the `hello()` / `state()` bridge with the real
  client (`public/js/native.js`);
- the permission dialogs. The first-run explainer and the request code exist; they were
  never tapped through. (`NativeHalfTest` used `adb shell pm grant`.);
- onboarding, joining a room from the phone screen, microphone capture, geolocation in the
  WebView;
- **voice continuing with the screen off**, in either direction;
- a media key reaching the page (the key reaches the app and the app sends `mediaKey`; that
  the page then mutes was not observed);
- Leave from the notification reaching the page (the button sends `leave`; the page's answer
  was simulated);
- the browse tree with real channels and a convoy, and `join` from it (`CarFlowTest` is
  written for exactly this and has never been run);
- the spoken-alert stand-in (`Speech.kt`), whether this WebView needs it, and whether the
  "keep the page awake" trick does what it is meant to.

`scripts/e2e.js` and `CarFlowTest` cover all of the above and are ready to run on a phone
over USB, or on the emulator once KVM is available. Neither has completed a run, so expect to
fix the tests themselves on first use.

**Not testable on this machine at all:** a real phone, a real car or the Desktop Head Unit
(needs a screen and a phone with Android Auto), real Bluetooth headset or steering-wheel
buttons, Bluetooth microphone routing, behaviour next to a music app, battery use on a long
drive, phone makers' battery savers.

## Known limits

- **Unproven on real hardware.** See above. Treat the first install on a phone as the real test.
- **Starting a room from the car with the phone app closed may give a listen-only room.**
  Android does not let an app that is not on screen start microphone use. The app tries, falls
  back to a playback-only foreground service if refused, and the room then runs without your
  microphone. Opening Earshot on the phone before driving avoids it. Untested.
- **One app gets the buttons.** Android sends play/pause from the wheel or a headset to the
  app that most recently played sound. With a music app playing, the buttons may go to the
  music, not to Earshot.
- **Music and Earshot together** was not tried. The app does not ask for audio focus itself;
  whether the WebView does, and so pauses the driver's music on joining, is unknown.
- **Bluetooth microphones.** Routing is left to the WebView's own audio code (hence the
  optional "nearby devices" permission). Whether a car kit's microphone is picked up is unknown.
- **A stop key leaves the room.** Some car kits send "stop" when they disconnect.
- **If the page's process keeps crashing, the app keeps restarting it** with no pause and no
  message. Seen on the emulator; a real phone should not do it, but there is no brake.
- **No "accept this certificate" path.** A server with an untrusted certificate shows the
  "cannot reach" screen. Use the Tailscale certificate.
- **The room list is only shown to known car and system apps** (Android Auto, Automotive's
  media centre, the Assistant, Wear OS, the system media controls), checked by package name,
  because it contains the convoy code.
- **Debug build only.** No release signing, no shrinking, no Play listing. The `--es server`
  start option exists only in debug builds.
- `sos` is in the contract and the state; the app has no button for it.

## Toolchain

`native/toolchain/` is about 12 GB (7 GB of it the three emulator system images; only `platform-tools`, `platforms`, `build-tools`, the JDK and `gradle-home` are needed to build) and can be deleted and rebuilt:

```bash
T=~/earshot/native/toolchain; mkdir -p $T/jdk $T/sdk/cmdline-tools $T/dl
curl -L -o $T/dl/jdk17.tar.gz https://api.adoptium.net/v3/binary/latest/17/ga/linux/x64/jdk/hotspot/normal/eclipse
tar -xzf $T/dl/jdk17.tar.gz -C $T/jdk --strip-components=1
curl -L -o $T/dl/cmdline-tools.zip https://dl.google.com/android/repository/commandlinetools-linux-17093898_latest.zip
unzip -q $T/dl/cmdline-tools.zip -d $T/sdk/cmdline-tools && mv $T/sdk/cmdline-tools/cmdline-tools $T/sdk/cmdline-tools/latest
. ~/earshot/native/android/env.sh
sdkmanager "platform-tools" "platforms/android-37.2" "build-tools/37.0.0"      # needed to build
# only for the tests: "default" has a notification shade (scripts/e2e.js needs it), "aosp_atd" is lighter
sdkmanager "emulator" "system-images/android-37.2/default/x86_64" "system-images/android-37.2/aosp_atd/x86_64"
avdmanager create avd -n earshot     -k "system-images;android-37.2;default;x86_64"  -d pixel_5
avdmanager create avd -n earshot-atd -k "system-images;android-37.2;aosp_atd;x86_64" -d pixel_5
# (a third one, earshot-34 from "system-images/android-34/default/x86_64", was made for one experiment and can go)
```

Installing SDK packages accepts Google's Android SDK licence (`sdk/licenses/android-sdk-license`).
Versions used: Temurin JDK 17.0.21, Gradle 9.9.4 (through the wrapper), Android Gradle plugin
9.5.3 with its built-in Kotlin, compile SDK 37.2, target SDK 37, minimum SDK 26 (Android 8).

The emulator is far faster with hardware virtualisation. On this machine `/dev/kvm` exists
but the user account is not in the `kvm` group, so the emulator runs on software CPU
emulation. `sudo usermod -aG kvm $USER` (then log in again) would fix that; `scripts/emulator.sh`
uses KVM automatically when it can.

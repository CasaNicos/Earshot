# Earshot for iPhone (source only, not yet built)

**Status: written, never compiled.** This was written on a Linux machine with no Xcode, so
nothing here has been built, run or tested. Expect small compile errors on the first build.
It is a starting point for whoever has a Mac, not a finished app.

It is the same design as the Android app in `../android/`, which *has* been built and run:
the existing web client runs inside a web view, and a thin native layer adds what a browser
cannot do.

| File | What it does |
| --- | --- |
| `project.yml` | XcodeGen project: bundle id, permissions text, background modes, the two scenes (phone and CarPlay), the CarPlay entitlement, the server address |
| `Earshot/Engine.swift` | Owns the one web view. Sends commands to the page, receives its state, keeps the audio session active while in a room, and feeds the page GPS fixes so position keeps flowing with the screen locked |
| `Earshot/NowPlaying.swift` | Lock screen, Control Centre, headset and steering-wheel buttons: play / pause works the microphone |
| `Earshot/CarPlaySceneDelegate.swift` | CarPlay: a list of rooms, then the Now Playing screen with Say again, Who's around and Leave |
| `Earshot/SceneDelegate.swift`, `AppDelegate.swift` | The phone screen and app start-up |

## To build it

1. A Mac with Xcode 15 or later, and an Apple Developer account ($99 a year).
2. `brew install xcodegen`, then in this folder: `xcodegen` and `open Earshot.xcodeproj`.
3. Put your team id in `project.yml` (`DEVELOPMENT_TEAM`) and, if the server is not at the
   address in `EarshotServerURL`, change that too.
4. Run on a real iPhone. The simulator has no useful microphone or GPS.

## What must be checked on a real iPhone first

These are the open risks, in the order they matter. None could be tested here.

1. **Does the microphone keep working inside the web view with the screen locked?** The app
   sets the `audio` background mode and keeps a play-and-record audio session active while in
   a room. Whether WebKit keeps capturing in that state is the make-or-break question. If it
   does not, the voice path (capture, the 16 kHz frames over the WebSocket, playback and
   left/right placement) has to move into native code with AVAudioEngine. The server protocol
   is small and is documented in the main README.
2. **Do the lock-screen controls appear?** iOS shows them for the app it considers to be
   playing. The page plays through Web Audio, which iOS does not always count. If they do not
   appear, playing the incoming voices through a native audio node fixes it.
3. **Does the page keep running when only CarPlay is open** (the phone app was never brought
   to the front)? A web view that is not on screen can be slowed down by iOS.
4. Left/right over car Bluetooth while the microphone is on. Phones switch to the mono
   hands-free profile; this is the same limit the web prototype has.

## Apple's part

- **CarPlay needs Apple's permission.** The entitlement in this project
  (`com.apple.developer.carplay-audio`) only works once Apple grants it to your account. Ask
  at https://developer.apple.com/contact/carplay/. There is no CarPlay category for live voice
  rooms; "audio" is the closest, and Apple may say no.
- **Push to Talk.** Apple has a framework (PushToTalk) made for walkie-talkie apps: a system
  talk button on the lock screen and wake-on-incoming-voice. It needs Apple push notifications
  from the server. It is the right next step after the questions above are answered, and it is
  not in this project yet.
- App Store review: see the "Risks and rules" section of the market research. The rule about
  "random or anonymous chat" is the one to plan for.

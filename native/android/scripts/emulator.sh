#!/usr/bin/env bash
# Start the headless test phone ("earshot" AVD under native/toolchain/avd) and wait until it has booted.
#
#   scripts/emulator.sh          start (if not running) and wait for boot
#   scripts/emulator.sh stop     stop the one this script started
#
# With /dev/kvm usable the phone boots in under a minute. Without it (this machine: the user is
# not in the "kvm" group) the emulator falls back to software CPU emulation, which works but is
# slow: several minutes to boot, and everything on it runs many times slower than a real phone.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
. "$here/../env.sh"
run="$EARSHOT_TOOLCHAIN/run"
mkdir -p "$run"
export ANDROID_SERIAL=emulator-5560

if [ "${1:-}" = "stop" ]; then
  if [ -f "$run/emulator.pid" ] && kill "$(cat "$run/emulator.pid")" 2>/dev/null; then echo "emulator stopped"; fi
  rm -f "$run/emulator.pid"
  exit 0
fi

if ! adb get-state >/dev/null 2>&1; then
  accel=()
  if ! [ -r /dev/kvm ] || ! [ -w /dev/kvm ]; then
    echo "No access to /dev/kvm: using software CPU emulation (slow)."
    export ANDROID_I_WANT_MY_TCG=yes
    # thread=multi: one host thread per virtual CPU. Without it all eight share a single host core.
    accel=(-accel off -qemu -accel tcg,thread=multi)
  fi
  nohup emulator -avd "${EARSHOT_AVD:-earshot}" -port 5560 -no-window -no-audio -no-boot-anim -no-snapshot -no-metrics \
    -gpu swiftshader_indirect "${accel[@]}" > "$run/emulator.log" 2>&1 &
  echo $! > "$run/emulator.pid"
fi

echo "Waiting for the phone to boot..."
adb wait-for-device
until [ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ]; do sleep 5; done
# no animations: fewer frames to draw, and taps land where the screen dump says things are
adb shell settings put global window_animation_scale 0
adb shell settings put global transition_animation_scale 0
adb shell settings put global animator_duration_scale 0
adb shell settings put system screen_off_timeout 1800000
echo "Booted: $(adb shell getprop ro.build.version.release_or_codename | tr -d '\r') (API $(adb shell getprop ro.build.version.sdk | tr -d '\r')), WebView $(adb shell dumpsys package com.android.webview | grep -m1 versionName | tr -d ' \r')"

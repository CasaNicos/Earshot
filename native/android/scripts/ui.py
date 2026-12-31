#!/usr/bin/env python3
"""Tiny screen driver for the emulator tests, built on "uiautomator dump".

  ui.py dump                 list what is on screen (text, description, id, bounds)
  ui.py tap  <regex>         tap the first element whose text / description / id matches
  ui.py wait <regex> [secs]  wait until such an element is on screen (default 120 s)

Needs adb on PATH (source ../env.sh) and ANDROID_SERIAL if more than one device is attached.
"""
import os
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

ADB_HOME = os.path.join(os.environ.get("EARSHOT_TOOLCHAIN", ""), "android-user", "adb-home")
ENV = dict(os.environ, HOME=ADB_HOME) if os.environ.get("EARSHOT_TOOLCHAIN") else None


def adb(*args, timeout=180):
    return subprocess.run(["adb", *args], capture_output=True, timeout=timeout, env=ENV)


def nodes():
    adb("shell", "uiautomator", "dump", "/sdcard/earshot-ui.xml")
    out = adb("exec-out", "cat", "/sdcard/earshot-ui.xml").stdout.decode("utf-8", "replace")
    start = out.find("<?xml")
    if start < 0:
        return []
    try:
        root = ET.fromstring(out[start:])
    except ET.ParseError:
        return []
    found = []
    for n in root.iter("node"):
        b = re.findall(r"\d+", n.get("bounds", ""))
        if len(b) != 4:
            continue
        x1, y1, x2, y2 = map(int, b)
        found.append({
            "text": n.get("text", ""), "desc": n.get("content-desc", ""), "id": n.get("resource-id", ""),
            "pkg": n.get("package", ""), "x": (x1 + x2) // 2, "y": (y1 + y2) // 2, "bounds": n.get("bounds"),
        })
    return found


def find(pattern):
    rx = re.compile(pattern, re.I)
    found = nodes()
    # A slow emulator shows "... isn't responding" now and then. Answer "Wait" and look again.
    wait = next((n for n in found if n["id"] == "android:id/aerr_wait"), None)
    if wait and not rx.search("android:id/aerr_wait"):
        adb("shell", "input", "tap", str(wait["x"]), str(wait["y"]))
        time.sleep(2)
        return None
    for n in found:
        if rx.search(n["text"]) or rx.search(n["desc"]) or rx.search(n["id"]):
            return n
    return None


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    cmd = sys.argv[1]
    if cmd == "dump":
        for n in nodes():
            if n["text"] or n["desc"]:
                print(f'{n["bounds"]:>24}  {n["pkg"]}  text="{n["text"]}" desc="{n["desc"]}" id={n["id"]}')
        return 0
    pattern = sys.argv[2]
    secs = float(sys.argv[3]) if len(sys.argv) > 3 else 120.0
    end = time.time() + secs
    while True:
        n = find(pattern)
        if n:
            break
        if time.time() > end:
            print(f"not on screen: {pattern}")
            return 1
        time.sleep(1)
    if cmd == "tap":
        adb("shell", "input", "tap", str(n["x"]), str(n["y"]))
        print(f'tapped "{n["text"] or n["desc"] or n["id"]}" at {n["x"]},{n["y"]}')
    else:
        print(f'on screen: "{n["text"] or n["desc"] or n["id"]}" {n["bounds"]}')
    return 0


if __name__ == "__main__":
    sys.exit(main())

"""Generate the demo drivers' voice clips (16 kHz mono 16-bit PCM) with Piper TTS.

Only needed if you change bots.json. The generated clips live in data/voices/.

Usage:
  PYTHONPATH=<dir with piper-tts installed> python3 tools/gen_voices.py <dir with .onnx voices>
"""
import json
import sys
import wave
from pathlib import Path

import numpy as np
from piper import PiperVoice

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "voices"
RATE = 16000


def resample(x: np.ndarray, src: int, dst: int) -> np.ndarray:
    """Low-pass (windowed sinc) then linear-interpolate to the target rate."""
    if src == dst:
        return x
    cutoff = 0.45 * dst / src  # as a fraction of the source sample rate
    n = 101
    t = np.arange(n) - (n - 1) / 2
    h = 2 * cutoff * np.sinc(2 * cutoff * t) * np.hamming(n)
    h /= h.sum()
    y = np.convolve(x, h, mode="same")
    pos = np.arange(0, len(y) - 1, src / dst)
    return np.interp(pos, np.arange(len(y)), y)


def main() -> None:
    voice_dir = Path(sys.argv[1])
    bots = json.loads((ROOT / "server" / "bots.json").read_text())
    for bot in bots:
        voice = PiperVoice.load(str(voice_dir / f"{bot['voice']}.onnx"))
        out_dir = OUT / bot["key"]
        out_dir.mkdir(parents=True, exist_ok=True)
        for old in out_dir.glob("*.pcm"):
            old.unlink()
        for i, line in enumerate(bot["lines"]):
            parts, rate = [], RATE
            for chunk in voice.synthesize(line):
                parts.append(chunk.audio_float_array)
                rate = chunk.sample_rate
            x = np.concatenate(parts).astype(np.float64)
            x = resample(x, rate, RATE)
            # trim leading/trailing silence, then normalise loudness
            loud = np.where(np.abs(x) > 0.01)[0]
            if len(loud):
                x = x[max(0, loud[0] - 400): loud[-1] + 1600]
            rms = np.sqrt(np.mean(x ** 2)) or 1.0
            x = x * (0.09 / rms)
            x = np.tanh(x * 1.4) / 1.4  # soft limit
            pcm = (np.clip(x, -1, 1) * 32767).astype("<i2")
            (out_dir / f"{i}.pcm").write_bytes(pcm.tobytes())
            print(f"{bot['key']}/{i}.pcm  {len(pcm) / RATE:.1f}s  {line}")
        # one wav per bot for a quick listen
        with wave.open(str(out_dir / "sample.wav"), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(RATE)
            w.writeframes((out_dir / "0.pcm").read_bytes())


if __name__ == "__main__":
    main()

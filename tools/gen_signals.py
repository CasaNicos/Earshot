"""Generate the spoken quick signals ("Thank you!", "Heads up. Your lights are off.")
as 16 kHz mono 16-bit PCM with Piper TTS, one set per voice.

Only needed if you change server/signals.json. Output: data/voices/signals/<voice>/<key>.pcm

Usage:
  PYTHONPATH=<dir with piper-tts installed> python3 tools/gen_signals.py <dir with .onnx voices>
"""
import json
import sys
from pathlib import Path

import numpy as np
from piper import PiperVoice

sys.path.insert(0, str(Path(__file__).resolve().parent))
from gen_voices import RATE, ROOT, resample  # noqa: E402

OUT = ROOT / "data" / "voices" / "signals"


def main() -> None:
    voice_dir = Path(sys.argv[1])
    signals = json.loads((ROOT / "server" / "signals.json").read_text())
    voices = sorted({b["voice"] for b in json.loads((ROOT / "server" / "bots.json").read_text())})
    for name in voices:
        voice = PiperVoice.load(str(voice_dir / f"{name}.onnx"))
        out_dir = OUT / name
        out_dir.mkdir(parents=True, exist_ok=True)
        for sg in signals:
            parts, rate = [], RATE
            for chunk in voice.synthesize(sg["say"]):
                parts.append(chunk.audio_float_array)
                rate = chunk.sample_rate
            x = resample(np.concatenate(parts).astype(np.float64), rate, RATE)
            loud = np.where(np.abs(x) > 0.01)[0]
            if len(loud):
                x = x[max(0, loud[0] - 400): loud[-1] + 1600]
            rms = np.sqrt(np.mean(x ** 2)) or 1.0
            x = np.tanh(x * (0.11 / rms) * 1.4) / 1.4
            pcm = (np.clip(x, -1, 1) * 32767).astype("<i2")
            (out_dir / f"{sg['key']}.pcm").write_bytes(pcm.tobytes())
            print(f"{name}/{sg['key']}.pcm  {len(pcm) / RATE:.1f}s")


if __name__ == "__main__":
    main()

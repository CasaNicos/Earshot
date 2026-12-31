"""Second look at the published pictures for licence plates that were not blurred.

  platecheck.py [words]     (run with the scratch venv's python, like process.py)
  platecheck.py --sheets    only rebuild the sheets from the last run's list

The plate detector is run again on every published JPEG. A box that is still sharp inside
(a blurred plate has almost no fine detail left) is suspicious; so is a picture in which
no plate area was ever found. Both kinds are cut out, enlarged, and put on contact sheets
SCRATCH/sheets/platecheck_01.jpg ... to be looked at; the list is SCRATCH/platecheck.json.
Fix what is found with:  review.py plate <key> x0,y0,x1,y1   (pixels of the published picture)
"""
import sys

import cv2
import numpy as np
from PIL import Image

from common import *
from process import detect, iou
from sheets import sheet


MIN_SCORE = 0.3


def sharpness(gray, box):
    x0, y0, x1, y1 = [int(round(v)) for v in box]
    part = gray[max(0, y0):y1, max(0, x0):x1]
    if part.size < 30:
        return 0.0
    return float(np.abs(cv2.Laplacian(part.astype(np.float32), cv2.CV_32F)).mean())


def main():
    words = [a.lower() for a in sys.argv[1:]]
    credits = read_json(PHOTO_DIR / 'credits.json', {})
    over = read_json(OVERRIDES, {}) or {}
    tmp = SCRATCH / 'platecrops'
    tmp.mkdir(exist_ok=True)
    report, cells = {}, []
    cached = read_json(SCRATCH / 'platecheck.json', {}) if '--sheets' in sys.argv else None
    words = [w for w in words if not w.startswith('-')]
    for n in sorted(credits):
        key = n[:-4]
        if words and not any(w in key for w in words):
            continue
        im = Image.open(PHOTO_DIR / n).convert('RGB')
        w, h = im.size
        gray = np.asarray(im.convert('L'))
        r = read_json(WORK / key / 'ranking.json') or {'results': []}
        hit = [x for x in r['results'] if x.get('source') == credits[n]['source']]
        done = [list(b) for b in (hit[0].get('platesOut', []) if hit else [])] + over.get(key, {}).get('plates', [])
        found = [tuple(f) for f in cached.get(key, {}).get('found', [])] if cached is not None else []
        for _, score, b in (detect(im, ['a license plate'], 0.10) if cached is None else []):
            bw, bh = b[2] - b[0], b[3] - b[1]
            if bw < 8 or bh < 5 or bw > 0.3 * w or not (0.8 <= bw / bh <= 7) or (b[1] + b[3]) / 2 < 0.3 * h:
                continue
            if any(iou(b, f[1]) > 0.3 for f in found):
                continue
            found.append((round(float(score), 3), [round(float(v), 1) for v in b], round(sharpness(gray, b), 2)))
        sharp = [f for f in found if f[2] >= 6.0 and f[0] >= MIN_SCORE]   # weaker boxes are grilles, vents and badges
        report[key] = {'blurred': len(done), 'found': found, 'sharp': len(sharp)}
        shots = [(f[1], f'sharp {f[2]} score {f[0]}') for f in sharp[:2]]
        if not done and not sharp:
            shots.append(([0.0, h * 0.40, float(w), h * 0.97], 'no plate found'))
        for b, tag in shots:
            bw, bh = b[2] - b[0], b[3] - b[1]
            g = 1.5 if tag != 'no plate found' else 0
            box = (int(max(0, b[0] - g * bw)), int(max(0, b[1] - g * bh)), int(min(w, b[2] + g * bw)), int(min(h, b[3] + g * bh)))
            crop = im.crop(box)
            f = tmp / f'check_{key}_{len(cells)}.png'
            crop.save(f)
            cells.append((f, [key, tag, 'box ' + ','.join(str(int(v)) for v in b)], (0, 0, 0)))
    write_json_atomic(SCRATCH / 'platecheck.json', report)
    for old in SHEETS.glob('platecheck_*.jpg'):
        old.unlink()
    per = 32
    for i in range(0, len(cells), per):
        print(sheet(cells[i:i + per], SHEETS / f'platecheck_{i // per + 1:02d}.jpg', cols=8, cell=(320, 210)))
    print(len(report), 'pictures,', sum(1 for v in report.values() if v['sharp']), 'with a sharp plate-like box,',
          sum(1 for v in report.values() if not v['blurred'] and not v['sharp']), 'with no plate area found')


if __name__ == '__main__':
    main()

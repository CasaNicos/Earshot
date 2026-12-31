"""Contact sheets for looking at the results (written to SCRATCH/sheets/).

  sheets.py final            the published library, 24 per sheet: final_01.jpg ...
  sheets.py best [words]     what publish.py would publish, before it does: best_01.jpg ...
  sheets.py cands <key>...   every candidate looked at for those entries: cands_<key>.jpg
  sheets.py plates           close-ups of every plate area of the published pictures: plates_01.jpg ...
"""
import sys

import cv2
import numpy as np
from PIL import Image, ImageDraw

from common import *

CELL_W, CELL_H, COLS, ROWS = 400, 290, 6, 4


def sheet(cells, path, cols=COLS, cell=(CELL_W, CELL_H)):
    """cells: [(image path, [label lines], colour for the first line)]. Labels are drawn with
    OpenCV because this Pillow build has no FreeType."""
    cw, ch = cell
    rows = (len(cells) + cols - 1) // cols
    im = Image.new('RGB', (cols * cw, rows * ch), (225, 225, 225))
    d = ImageDraw.Draw(im)
    for i, (src, lines, col) in enumerate(cells):
        x, y = (i % cols) * cw, (i // cols) * ch
        d.rectangle([x + 2, y + 2, x + cw - 3, y + ch - 3], fill=(255, 255, 255))
        try:
            p = Image.open(src).convert('RGB')
            p.thumbnail((cw - 8, ch - 50))
            im.paste(p, (x + (cw - p.width) // 2, y + 4 + (ch - 50 - p.height) // 2))
        except Exception:
            pass
    arr = np.asarray(im).copy()
    for i, (src, lines, col) in enumerate(cells):
        x, y = (i % cols) * cw, (i // cols) * ch
        for k, line in enumerate(lines[:3]):
            text = line.encode('ascii', 'replace').decode()[:int(cw / 6.6)]
            cv2.putText(arr, text, (x + 6, y + ch - 36 + k * 14), cv2.FONT_HERSHEY_SIMPLEX, 0.36, col if k == 0 else (60, 60, 60), 1, cv2.LINE_AA)
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(arr).save(path, quality=88)
    return path


def final():
    credits = read_json(PHOTO_DIR / 'credits.json', {})
    names = sorted(credits, key=lambda n: (n.split('_', 1)[1], n))
    for old in SHEETS.glob('final_*.jpg'):
        old.unlink()
    for i in range(0, len(names), COLS * ROWS):
        cells = []
        for n in names[i:i + COLS * ROWS]:
            c = credits[n]
            cells.append((PHOTO_DIR / n, [n[:-4], f"{c['colour']} | {c['licence']} | {c['spanCheck']}{' | mask' if c.get('mask') else ''}", c['title'][5:60]], (0, 0, 0)))
        print(sheet(cells, SHEETS / f'final_{i // (COLS * ROWS) + 1:02d}.jpg'))


def best(words):
    """The candidate publish.py would take for each entry, before anything is published: best_01.jpg ..."""
    from publish import choose, rejects
    from spans import load_generations
    rej, over = rejects(), read_json(OVERRIDES, {}) or {}
    cells = []
    for e in load_generations():
        if words and not any(w in f"{e['make']} {e['model']}".lower() or w == e['key'] for w in words):
            continue
        x = choose(e, rej, over.get(e['key'], {}))
        if x:
            cells.append((WORK / e['key'] / (x['id'] + '.jpg'), [e['key'], f"{over.get(e['key'], {}).get('colour') or x.get('colour')} | plates {len(x.get('plates', []))} | {' '.join(x.get('flags', []))} | {x.get('score')}", x['title'][5:60]], (0, 0, 0)))
    for old in SHEETS.glob('best_*.jpg'):
        old.unlink()
    for i in range(0, len(cells), COLS * ROWS):
        print(sheet(cells[i:i + COLS * ROWS], SHEETS / f'best_{i // (COLS * ROWS) + 1:02d}.jpg'))


def cands(keys):
    for key in keys:
        r = read_json(WORK / key / 'ranking.json')
        if not r:
            print('no ranking for', key)
            continue
        cells = []
        for k, x in enumerate(r['results']):
            col = (0, 120, 0) if x['ok'] else (190, 0, 0)
            cells.append((WORK / key / (x['id'] + '.jpg'), [f"#{k} {x.get('score')} {'ok' if x['ok'] else x['why']}",
                          f"{x.get('colour')} plates {len(x.get('plates', []))} {' '.join(x.get('flags', []))} v{x.get('view', [0])[0]}",
                          x['title'][5:]], col))
        print(sheet(cells, SHEETS / f'cands_{key}.jpg', cols=4))


def plates():
    """The part of each published picture where a plate was blurred, enlarged, to check nothing is readable."""
    credits = read_json(PHOTO_DIR / 'credits.json', {})
    over = read_json(OVERRIDES, {}) or {}
    cells = []
    tmp = SCRATCH / 'platecrops'
    tmp.mkdir(exist_ok=True)
    for n in sorted(credits):
        key = n[:-4]
        r = read_json(WORK / key / 'ranking.json') or {'results': []}
        hit = [x for x in r['results'] if x.get('source') == credits[n]['source']]
        boxes = (hit[0].get('platesOut', []) if hit else []) + over.get(key, {}).get('plates', [])
        im = Image.open(PHOTO_DIR / n).convert('RGB')
        if not boxes:
            # no plate found: show the lower middle of the picture instead
            w, h = im.size
            boxes = [[0.0, h * 0.42, w, h * 0.95]]
            tag = 'no plate found'
        else:
            tag = f'{len(boxes)} blurred'
        for b in boxes[:2]:
            bw, bh = b[2] - b[0], b[3] - b[1]
            g = 1.2 if tag != 'no plate found' else 0
            crop = im.crop((int(max(0, b[0] - g * bw)), int(max(0, b[1] - g * bh)), int(min(im.width, b[2] + g * bw)), int(min(im.height, b[3] + g * bh))))
            f = tmp / f'{key}_{len(cells)}.png'
            crop.save(f)
            cells.append((f, [key, tag], (0, 0, 0)))
    for old in SHEETS.glob('plates_*.jpg'):
        old.unlink()
    per = 40
    for i in range(0, len(cells), per):
        print(sheet(cells[i:i + per], SHEETS / f'plates_{i // per + 1:02d}.jpg', cols=8, cell=(300, 150)))


if __name__ == '__main__':
    what = sys.argv[1] if len(sys.argv) > 1 else 'final'
    {'final': final, 'plates': plates, 'best': lambda: best([w.lower() for w in sys.argv[2:]])}.get(what, lambda: cands(sys.argv[2:]))()

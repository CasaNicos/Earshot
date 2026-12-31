"""Publish the best usable candidate of each entry and write credits.json.

  publish.py            every entry that has a ranking
  publish.py camry      only matching entries (others are left as they are)

rejects.tsv   "<File:title>\\t<reason>" never use that Commons file;
              "key:<entry key>\\t<reason>" publish nothing for that entry
overrides.json  {"<entry key>": {"pick": "File:...", "colour": "White", "us": true (US/Canada photos only),
                 "plates": [[x0, y0, x1, y1], ...]  extra boxes to blank, in pixels of the published picture}}

Only files this script published (those listed in credits.json) are ever replaced or removed.
Images are written as <name>.tmp and renamed, because the server re-reads the folder.
"""
import io
import os
import sys

import numpy as np
from PIL import Image

import cv2

from common import *
from candidates import colour_hint
from process import blank_boxes, guess_colour, jpeg_bytes
from spans import load_generations


def rejects():
    """rejects.tsv -> {title or 'key:<key>': set of entry keys it applies to, or None for all}.
    A line is "<File:title>\t<key>: reason" (that entry only), "<File:title>\treason" (everywhere)
    or "key:<key>\treason" (publish nothing for the entry)."""
    out = {}
    if REJECTS.exists():
        for line in REJECTS.read_text().splitlines():
            if not line.strip() or line.startswith('#'):
                continue
            t, _, why = line.partition('\t')
            t = t.strip()
            scope = why.split(':', 1)[0].strip() if ':' in why and '_' in why.split(':', 1)[0] and ' ' not in why.split(':', 1)[0].strip() else None
            if scope is None:
                out[t] = None
            elif out.get(t, set()) is not None:
                out.setdefault(t, set()).add(scope)
    return out


def rejected(rej, title, key):
    return title in rej and (rej[title] is None or key in rej[title])


def choose(e, rej, over):
    r = read_json(WORK / e['key'] / 'ranking.json')
    if not r or ('key:' + e['key']) in rej:
        return None
    usable = [x for x in r['results'] if not rejected(rej, x['title'], e['key']) and (WORK / e['key'] / (x['id'] + '.jpg')).exists()]
    pick = over.get('pick')
    if pick:
        hit = [x for x in usable if x['title'] == pick]
        return hit[0] if hit else None
    usable = [x for x in usable if x['ok'] and 'needs-pick' not in x.get('flags', [])]
    if over.get('us'):   # the car was sold with a different look elsewhere: only photos taken in the US or Canada
        usable = [x for x in usable if 'US' in x.get('flags', [])]
    return usable[0] if usable else None


def install(src_bytes, dest):
    tmp = dest.with_name(dest.name + '.tmp')
    tmp.write_bytes(src_bytes)
    os.replace(tmp, dest)


def main():
    only = [a.lower() for a in sys.argv[1:] if not a.startswith('-')]
    spans = read_json(SCRATCH / 'spans.json', {})
    over_all = read_json(OVERRIDES, {}) or {}
    rej = rejects()
    credits = read_json(PHOTO_DIR / 'credits.json', {}) or {}
    PHOTO_DIR.mkdir(parents=True, exist_ok=True)
    gens = load_generations()
    live = {e['key'] for e in gens}
    n = 0
    for e in gens:
        if only and not any(o in f"{e['make']} {e['model']}".lower() or o == e['key'] for o in only):
            continue
        name = e['key'] + '.jpg'
        s = spans.get(e['key'])
        over = over_all.get(e['key'], {})
        best = choose(e, rej, over) if s and s['status'] != 'mismatch' else None
        if best is None:
            if name in credits:
                (PHOTO_DIR / name).unlink(missing_ok=True)
                (MASK_DIR / (e['key'] + '.png')).unlink(missing_ok=True)
                del credits[name]
                print('removed', name)
            continue
        src = WORK / e['key'] / (best['id'] + '.jpg')
        data = src.read_bytes()
        changes = ['background removed', 'placed on white with a drawn ground shadow', 'resized']
        boxes = list(over.get('plates', []))
        if best.get('plates') or boxes:
            changes.append('licence plate blurred')
        if boxes:
            arr = np.asarray(Image.open(io.BytesIO(data)).convert('RGB')).copy()
            data = jpeg_bytes(blank_boxes(arr, boxes, grow=0.05))
        install(data, PHOTO_DIR / name)
        has_mask = (MASK_DIR / (e['key'] + '.png')).exists() and credits.get(name, {}).get('source') == best['source'] and credits.get(name, {}).get('mask')
        if not has_mask:
            (MASK_DIR / (e['key'] + '.png')).unlink(missing_ok=True)
        colour = over.get('colour') or colour_hint(best['title'], best.get('cats') or '')
        if not colour:
            a = cv2.imread(str(WORK / e['key'] / (best['id'] + '_a.png')), cv2.IMREAD_GRAYSCALE)
            colour = guess_colour(np.asarray(Image.open(src).convert('RGB')), a)[0]
        credits[name] = dict(
            title=best['title'] + ' on Wikimedia Commons', source=best['source'], author=best['author'], credit=best['credit'],
            licence=best['licence'], licenceUrl=best['licenceUrl'] or best['source'] + '#Licensing',
            colour=colour, changes='; '.join(changes), mask=bool(has_mask),
            generation=e['generation'], spanSource=s['spanSource'], spanCheck=s['status'])
        n += 1
    for name in list(credits):
        if name[:-4] not in live:
            (PHOTO_DIR / name).unlink(missing_ok=True)
            (MASK_DIR / (name[:-4] + '.png')).unlink(missing_ok=True)
            del credits[name]
            print('removed (no longer in generations.tsv)', name)
    write_json_atomic(PHOTO_DIR / 'credits.json', credits)
    print(f'published {n}; credits.json lists {len(credits)}')


if __name__ == '__main__':
    main()

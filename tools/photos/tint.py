"""Paint masks for white vehicles, and previews of what multiplying a colour over them gives.

  tint.py preview <key>...   mask + tint preview from the published picture (nothing is published):
                             SCRATCH/tint/<key>.jpg  (photo, mask, Red, Blue, Black, Gray, Green)
  tint.py publish <key>...   write public/vehicles/photos/masks/<key>.png and set "mask": true in credits.json
  tint.py unpublish <key>... remove the mask again
  tint.py sheet              one sheet per 8 previews: SCRATCH/sheets/tint_01.jpg ...

The mask is white where a pixel is body paint: inside the vehicle, light and colourless (the
photographed car must be white), and not inside a wheel, light, window, grille or plate found
by the detector (OWLv2 boxes, cut out exactly with SAM).
"""
import sys

import cv2
import numpy as np
import torch
from PIL import Image

from common import *
import process
from process import DEVICE, detect

TINT = SCRATCH / 'tint'
PARTS = ['a car wheel', 'a headlight', 'a tail light', 'a car window', 'a windshield', 'a front grille', 'a license plate', 'a fog light']
PREVIEW = ['Red', 'Blue', 'Black', 'Gray', 'Green']
_sam = None


def sam():
    global _sam
    if _sam is None:
        from transformers import SamModel, SamProcessor
        _sam = (SamModel.from_pretrained('facebook/sam-vit-base').to(DEVICE).eval(), SamProcessor.from_pretrained('facebook/sam-vit-base'))
    return _sam


@torch.no_grad()
def sam_masks(im, boxes):
    if not boxes:
        return []
    m, p = sam()
    inp = p(im, input_boxes=[[list(b) for b in boxes]], return_tensors='pt').to(DEVICE)
    out = m(**inp, multimask_output=False)
    masks = p.image_processor.post_process_masks(out.pred_masks.cpu(), inp['original_sizes'].cpu(), inp['reshaped_input_sizes'].cpu())[0]
    return [x[0].numpy().astype(np.uint8) for x in masks]


def smooth(x):
    x = np.clip(x, 0, 1)
    return x * x * (3 - 2 * x)


def paint_mask(rgb, a):
    """-> (mask uint8, info). rgb: published picture, a: its alpha."""
    h, w = a.shape
    im = Image.fromarray(rgb)
    lab = cv2.cvtColor(rgb.astype(np.float32) / 255, cv2.COLOR_RGB2Lab)
    L, C = lab[..., 0], np.hypot(lab[..., 1], lab[..., 2])
    car = a.astype(np.float32) / 255
    sel = (car > 0.9) & (C < 12) & (L > 45)
    if sel.sum() < 2000:
        return None, dict(why='no light paint')
    ref = float(np.percentile(L[sel], 80))
    lo = max(26.0, ref * 0.36)
    m = car * smooth((L - lo) / 12) * (1 - smooth((C - 16) / 12))
    exclude = np.zeros((h, w), np.float32)
    mean = cv2.blur(L, (7, 7))
    busy = (np.sqrt(np.maximum(cv2.blur(L * L, (7, 7)) - mean * mean, 0)) > 6).astype(np.float32)   # local texture
    busy = cv2.dilate(busy, np.ones((5, 5), np.uint8))
    found = {}
    dets = [d for d in detect(im, PARTS, 0.12)]
    boxes, kinds = [], []
    for label, score, b in dets:
        bw, bh = b[2] - b[0], b[3] - b[1]
        if bw < 6 or bh < 6 or bw * bh > 0.35 * w * h:
            continue
        found[label] = found.get(label, 0) + 1
        if label == 'a car wheel':
            if score < 0.2:
                continue
            boxes.append(b)      # cut out exactly: an ellipse over the box would also cover the wheel arch
            kinds.append(label)
        elif label == 'a license plate':
            cv2.rectangle(exclude, (int(b[0] - 2), int(b[1] - 2)), (int(b[2] + 2), int(b[3] + 2)), 1.0, -1)
        else:
            boxes.append(b)
            kinds.append(label)
    for b, kind, sm in zip(boxes, kinds, sam_masks(im, boxes)):
        box_area = (b[2] - b[0]) * (b[3] - b[1])
        inside = sm[int(b[1]):int(b[3]) + 1, int(b[0]):int(b[2]) + 1].sum()
        if sm.sum() == 0 or sm.sum() > 1.15 * box_area or inside < 0.8 * sm.sum():
            continue
        part = cv2.dilate(sm, np.ones((3, 3), np.uint8)).astype(np.float32)
        if kind == 'a front grille':
            # the box of a grille often takes the painted bumper around it along: keep what is
            # smooth and as light as the paint, drop the bars, mesh and openings
            part *= np.maximum(busy, (L < ref * 0.62).astype(np.float32))
        exclude = np.maximum(exclude, part)
    m = m * (1 - exclude)
    # drop specks, soften the edge
    m = cv2.morphologyEx(m, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    m = cv2.GaussianBlur(m, (0, 0), 0.9)
    cover = float((m > 0.5).sum() / max(1, (car > 0.5).sum()))
    return (np.clip(m, 0, 1) * 255 + 0.5).astype(np.uint8), dict(ref=round(ref), cover=round(cover, 2), parts=found)


def tinted(rgb, mask, hexcolour):
    """What the app does: multiply the colour over the masked area."""
    c = np.array([int(hexcolour[i:i + 2], 16) for i in (1, 3, 5)], np.float32) / 255
    f = rgb.astype(np.float32) / 255
    m = (mask.astype(np.float32) / 255)[..., None]
    return (np.clip(f * (1 - m) + f * c * m, 0, 1) * 255 + 0.5).astype(np.uint8)


def alpha_for(key):
    credits = read_json(PHOTO_DIR / 'credits.json', {})
    c = credits.get(key + '.jpg')
    r = read_json(WORK / key / 'ranking.json')
    if not c or not r:
        return None
    hit = [x for x in r['results'] if x.get('source') == c['source']]
    return cv2.imread(str(WORK / key / (hit[0]['id'] + '_a.png')), cv2.IMREAD_GRAYSCALE) if hit else None


def preview(key):
    rgb = np.asarray(Image.open(PHOTO_DIR / (key + '.jpg')).convert('RGB'))
    a = alpha_for(key)
    if a is None or a.shape != rgb.shape[:2]:
        print(key, 'no alpha')
        return None
    mask, info = paint_mask(rgb, a)
    if mask is None:
        print(key, info)
        return None
    TINT.mkdir(exist_ok=True)
    cv2.imwrite(str(TINT / (key + '.png')), mask)
    colours = {c['name']: c['hex'] for c in catalogue()['colors']}
    row = [rgb, cv2.cvtColor(mask, cv2.COLOR_GRAY2RGB)] + [tinted(rgb, mask, colours[n]) for n in PREVIEW]
    Image.fromarray(np.concatenate(row, 1)).save(TINT / (key + '.jpg'), quality=85)
    print(key, info, flush=True)
    return info


def publish(key, on=True):
    credits = read_json(PHOTO_DIR / 'credits.json', {})
    name = key + '.jpg'
    if name not in credits:
        return
    dest = MASK_DIR / (key + '.png')
    if on:
        src = TINT / (key + '.png')
        if not src.exists():
            return
        MASK_DIR.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(dest.name + '.tmp')
        tmp.write_bytes(src.read_bytes())
        tmp.replace(dest)
    else:
        dest.unlink(missing_ok=True)
    credits[name]['mask'] = bool(on)
    write_json_atomic(PHOTO_DIR / 'credits.json', credits)


def sheet():
    files = sorted(TINT.glob('*.jpg'))
    for old in SHEETS.glob('tint_*.jpg'):
        old.unlink()
    for i in range(0, len(files), 6):
        rows = []
        for f in files[i:i + 6]:
            im = Image.open(f).convert('RGB')
            im = im.resize((2800, round(im.height * 2800 / im.width)))
            arr = np.asarray(im).copy()
            cv2.putText(arr, f.stem, (8, 16), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (200, 0, 0), 1, cv2.LINE_AA)
            rows.append(arr)
        out = SHEETS / f'tint_{i // 6 + 1:02d}.jpg'
        Image.fromarray(np.concatenate(rows, 0)).save(out, quality=85)
        print(out)


if __name__ == '__main__':
    cmd, keys = (sys.argv[1] if len(sys.argv) > 1 else 'sheet'), sys.argv[2:]
    if cmd == 'preview':
        for k in keys:
            preview(k)
    elif cmd in ('publish', 'unpublish'):
        for k in keys:
            publish(k, cmd == 'publish')
    else:
        sheet()

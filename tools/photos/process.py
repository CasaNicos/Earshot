"""Download, judge, cut out and compose the candidate photos of each entry.

For each entry the candidates from candidates.py are tried in order until a few usable ones are
found. Every candidate that is looked at leaves, in SCRATCH/work/<key>/:
  <id>.jpg     the vehicle on white, 800 px wide, plates blurred
  <id>_a.png   its alpha (which pixels are vehicle), same size, for the paint mask
  <id>.json    scores, colour guess, plate boxes, credits
and ranking.json lists them best first. Nothing is published here (see publish.py).

  process.py                 every entry that has candidates and no ranking yet
  process.py camry "f-150"   only entries whose "make model" or key contains one of the words
  --redo                     look at the candidates again
  --want N / --tries N       stop after N usable candidates (3) or N looked at (8)
"""
import hashlib
import io
import math
import os
import re
import sys

import cv2
import numpy as np
import torch
from PIL import Image

from common import *
from spans import load_generations

DEVICE = os.environ.get('EARSHOT_PHOTO_DEVICE') or ('cuda' if torch.cuda.is_available() else 'cpu')
OUT_W, MAX_CAR_H, MAX_BYTES = 800, 500, 150_000
SEMI = set(catalogue()['semiMakes'])

VIEW_PROMPTS = ['a photo of the front of a car', 'a photo of the rear of a car', 'a photo of the side of a car']
SCENE_PROMPTS = [
    'a photo of one whole car parked outdoors',
    'a photo of a car interior',
    'a close-up photo of a part of a car',
    'a photo of a car with people standing in front of it',
    'a photo of a car covered in snow or mud',
    'a photo of a racing car or police car with decals',
    'a photo of a car with its doors or hood open',
]


class Models:
    _seg = _clip = _owl = None

    @classmethod
    def seg(cls):
        if cls._seg is None:
            from transformers import AutoModelForImageSegmentation
            m = AutoModelForImageSegmentation.from_pretrained('ZhengPeng7/BiRefNet', trust_remote_code=True)
            cls._seg = m.to(DEVICE).eval()
            if DEVICE == 'cuda':
                cls._seg = cls._seg.half()
        return cls._seg

    @classmethod
    def clip(cls):
        if cls._clip is None:
            from transformers import CLIPModel, CLIPProcessor
            # on the CPU: it is small, and the GPU is shared with other programs
            cls._clip = (CLIPModel.from_pretrained('openai/clip-vit-base-patch32').eval(),
                         CLIPProcessor.from_pretrained('openai/clip-vit-base-patch32'))
        return cls._clip

    @classmethod
    def owl(cls):
        if cls._owl is None:
            from transformers import Owlv2ForObjectDetection, Owlv2Processor
            m = Owlv2ForObjectDetection.from_pretrained('google/owlv2-base-patch16-ensemble').to(DEVICE).eval()
            if DEVICE == 'cuda':
                m = m.half()
            cls._owl = (m, Owlv2Processor.from_pretrained('google/owlv2-base-patch16-ensemble'))
        return cls._owl


@torch.no_grad()
def clip_probs(im, prompts):
    m, p = Models.clip()
    i = p(text=prompts, images=im, return_tensors='pt', padding=True)
    return m(**i).logits_per_image.softmax(-1)[0].float().numpy()


@torch.no_grad()
def segment(im):
    """Alpha of the salient object (BiRefNet), float32 0..1, same size as the image."""
    m = Models.seg()
    x = cv2.resize(np.asarray(im), (1024, 1024), interpolation=cv2.INTER_AREA).astype(np.float32) / 255
    x = (x - [0.485, 0.456, 0.406]) / [0.229, 0.224, 0.225]
    x = torch.from_numpy(x.transpose(2, 0, 1)[None]).to(DEVICE)
    x = x.half() if DEVICE == 'cuda' else x.float()
    a = m(x)[-1].sigmoid().float().cpu().numpy()[0, 0]
    del x
    if DEVICE == 'cuda':
        torch.cuda.empty_cache()
    return cv2.resize(a, im.size, interpolation=cv2.INTER_LINEAR)


@torch.no_grad()
def detect(im, labels, threshold=0.1):
    """Open-vocabulary boxes (OWLv2): [(label, score, (x0, y0, x1, y1))] in image pixels."""
    m, p = Models.owl()
    inp = p(text=[labels], images=im, return_tensors='pt').to(DEVICE)
    if DEVICE == 'cuda':
        inp['pixel_values'] = inp['pixel_values'].half()
    out = m(**inp)
    s = max(im.size)
    r = p.post_process_grounded_object_detection(out, threshold=threshold, target_sizes=torch.tensor([[s, s]]), text_labels=[labels])[0]
    del inp, out
    if DEVICE == 'cuda':
        torch.cuda.empty_cache()
    return [(l, float(sc), tuple(float(v) for v in b)) for b, sc, l in zip(r['boxes'].float().cpu(), r['scores'].float().cpu(), r['text_labels'])]


def iou(a, b):
    x0, y0, x1, y1 = max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])
    inter = max(0, x1 - x0) * max(0, y1 - y0)
    return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter + 1e-6)


def find_plates(im, alpha, bbox, threshold=0.14):
    """Licence plate boxes on the vehicle, in image pixels."""
    x0, y0, x1, y1 = bbox
    crop = im.crop((x0, y0, x1, y1))
    cw, ch = crop.size
    out = []
    for _, score, b in sorted(detect(crop, ['a license plate'], threshold), key=lambda d: -d[1]):
        bx0, by0, bx1, by1 = b[0] + x0, b[1] + y0, b[2] + x0, b[3] + y0
        w, h = bx1 - bx0, by1 - by0
        if w <= 4 or h <= 4 or not (0.02 * cw <= w <= 0.3 * cw) or not (0.8 <= w / h <= 7) or h > 0.3 * ch:
            continue
        if (by0 + by1) / 2 < y0 + 0.38 * ch:
            continue   # plates sit low; boxes on the windscreen are stickers and reflections
        inside = alpha[int(max(0, by0)):int(by1), int(max(0, bx0)):int(bx1)]
        if inside.size == 0 or (inside > 0.5).mean() < 0.6:
            continue
        box = (bx0, by0, bx1, by1)
        if any(iou(box, o[1]) > 0.3 for o in out):
            continue
        out.append((round(score, 3), box))
    return out


def blank_boxes(rgb, boxes, grow=0.14):
    """Make each box unreadable: its pixels are replaced by a smooth blur of themselves."""
    h, w = rgb.shape[:2]
    for (x0, y0, x1, y1) in boxes:
        gx, gy = (x1 - x0) * grow + 2, (y1 - y0) * grow + 2
        a, b, c, d = int(max(0, x0 - gx)), int(max(0, y0 - gy)), int(min(w, x1 + gx)), int(min(h, y1 + gy))
        if c - a < 3 or d - b < 3:
            continue
        region = rgb[b:d, a:c].astype(np.float32)
        tiny = cv2.resize(region, (3, 2), interpolation=cv2.INTER_AREA)
        flat = cv2.resize(tiny, (c - a, d - b), interpolation=cv2.INTER_CUBIC)
        m = np.zeros((d - b, c - a), np.float32)
        r = max(2, int(min(c - a, d - b) * 0.18))
        cv2.rectangle(m, (r, r), (c - a - r - 1, d - b - r - 1), 1.0, -1)
        m = cv2.GaussianBlur(cv2.dilate(m, np.ones((r, r), np.uint8)), (0, 0), max(1.0, r * 0.5))[..., None]
        rgb[b:d, a:c] = np.clip(flat * m + region * (1 - m), 0, 255).astype(np.uint8)
    return rgb


def foreground(img, alpha, r=61):
    """Colours of the object without the background mixed in at its edge (blur-fusion estimate)."""
    def fuse(image, F, B, a, r):
        a3 = a[..., None]
        ba = cv2.blur(a, (r, r))[..., None]
        bF = cv2.blur(F * a3, (r, r)) / (ba + 1e-5)
        bB = cv2.blur(B * (1 - a3), (r, r)) / ((1 - ba) + 1e-5)
        F = bF + a3 * (image - a3 * bF - (1 - a3) * bB)
        return np.clip(F, 0, 1), bB
    F, B = fuse(img, img, img, alpha, r)
    return fuse(img, F, B, alpha, 7)[0]


def main_object(alpha):
    """Keep the largest blob; -> (alpha, bbox, share of other big blobs)."""
    binary = (alpha > 0.5).astype(np.uint8)
    n, lab, stats, _ = cv2.connectedComponentsWithStats(binary, 8)
    if n <= 1:
        return alpha, None, 0
    areas = stats[1:, cv2.CC_STAT_AREA]
    k = 1 + int(np.argmax(areas))
    others = float(np.sort(areas)[-2] / areas.max()) if len(areas) > 1 else 0.0
    keep = cv2.dilate((lab == k).astype(np.uint8), np.ones((9, 9), np.uint8))
    alpha = alpha * keep
    x, y, w, h = stats[k, cv2.CC_STAT_LEFT], stats[k, cv2.CC_STAT_TOP], stats[k, cv2.CC_STAT_WIDTH], stats[k, cv2.CC_STAT_HEIGHT]
    return alpha, (int(x), int(y), int(x + w), int(y + h)), others


def ground_shadow(a, strength=0.42):
    """A soft shadow on the ground under the vehicle, from its silhouette (a: alpha at output size)."""
    h, w = a.shape
    binary = (a > 0.5).astype(np.uint8)
    pts = cv2.findNonZero(binary)
    if pts is None:
        return np.zeros_like(a)
    hull = np.zeros_like(binary)
    cv2.fillConvexPoly(hull, cv2.convexHull(pts), 1)
    ys = np.where(binary.any(1))[0]
    top, bottom = ys[0], ys[-1]
    car_h = bottom - top + 1
    # under the body: inside the hull, not vehicle, in the lowest third
    ramp = np.clip((np.arange(h, dtype=np.float32) - (bottom - 0.30 * car_h)) / (0.12 * car_h), 0, 1)[:, None]
    under = (hull & (1 - binary)).astype(np.float32) * ramp
    # a thin band of the hull pushed just below the tyres
    d = max(2, int(0.012 * w))
    low = np.zeros_like(a)
    low[d:] = hull[:-d].astype(np.float32)
    low *= np.clip((np.arange(h, dtype=np.float32) - (bottom - 0.10 * car_h)) / (0.08 * car_h), 0, 1)[:, None]
    s = np.maximum(under * 0.9, low * 0.75)
    s = cv2.GaussianBlur(s, (0, 0), sigmaX=0.012 * w, sigmaY=0.006 * w)
    return np.clip(s * strength, 0, 1)


def compose(rgb, alpha, bbox):
    """-> (output RGB uint8, output alpha uint8, scale, (ox, oy)) with the vehicle on white."""
    H, W = alpha.shape
    x0, y0, x1, y1 = bbox
    pad = int(0.03 * (x1 - x0)) + 8
    cx0, cy0, cx1, cy1 = max(0, x0 - pad), max(0, y0 - pad), min(W, x1 + pad), min(H, y1 + pad)
    a = np.clip((alpha[cy0:cy1, cx0:cx1] - 0.04) / 0.92, 0, 1)
    img = rgb[cy0:cy1, cx0:cx1].astype(np.float32) / 255
    fg = foreground(img, a)
    bw, bh = x1 - x0, y1 - y0
    scale = min(0.91 * OUT_W / bw, MAX_CAR_H / bh)
    interp = cv2.INTER_AREA if scale < 1 else cv2.INTER_CUBIC
    size = (max(1, round(fg.shape[1] * scale)), max(1, round(fg.shape[0] * scale)))
    fg, a = cv2.resize(fg, size, interpolation=interp), np.clip(cv2.resize(a, size, interpolation=interp), 0, 1)
    car_w, car_h = bw * scale, bh * scale
    top, bottom = round(0.05 * OUT_W), round(0.065 * OUT_W)
    out_h = int(round(car_h + top + bottom))
    canvas_a = np.zeros((out_h, OUT_W), np.float32)
    canvas_f = np.ones((out_h, OUT_W, 3), np.float32)
    ox = int(round((OUT_W - car_w) / 2 - (x0 - cx0) * scale))
    oy = int(round(top - (y0 - cy0) * scale))
    sx0, sy0 = max(0, -ox), max(0, -oy)
    dx0, dy0 = max(0, ox), max(0, oy)
    ww, hh = min(size[0] - sx0, OUT_W - dx0), min(size[1] - sy0, out_h - dy0)
    canvas_a[dy0:dy0 + hh, dx0:dx0 + ww] = a[sy0:sy0 + hh, sx0:sx0 + ww]
    canvas_f[dy0:dy0 + hh, dx0:dx0 + ww] = fg[sy0:sy0 + hh, sx0:sx0 + ww]
    shadow = ground_shadow(canvas_a)
    back = np.ones_like(canvas_f) * (1 - shadow[..., None])
    out = canvas_f * canvas_a[..., None] + back * (1 - canvas_a[..., None])
    return (np.clip(out, 0, 1) * 255 + 0.5).astype(np.uint8), (canvas_a * 255 + 0.5).astype(np.uint8), scale, (ox - cx0 * scale, oy - cy0 * scale)


def jpeg_bytes(arr, limit=MAX_BYTES):
    for q in (90, 86, 82, 78, 74, 70, 64, 58):
        buf = io.BytesIO()
        Image.fromarray(arr).save(buf, 'JPEG', quality=q, optimize=True, progressive=True, subsampling='4:2:0' if q < 86 else '4:4:4')
        if buf.tell() <= limit:
            break
    return buf.getvalue()


def guess_colour(out, a):
    """Catalogue colour name of the paint, from the body band of the composed picture."""
    ys = np.where((a > 128).any(1))[0]
    top, bottom = ys[0], ys[-1]
    h = bottom - top + 1
    band = slice(int(top + 0.30 * h), int(top + 0.80 * h))
    px = out[band][a[band] > 240]
    if len(px) < 500:
        return 'Gray', {}
    lab = cv2.cvtColor(px[None].astype(np.float32) / 255, cv2.COLOR_RGB2Lab)[0]
    rng = np.random.default_rng(0)
    sample = lab[rng.choice(len(lab), min(20000, len(lab)), replace=False)]
    _, labels, centers = cv2.kmeans(sample.astype(np.float32), 5, None, (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 30, 0.5), 3, cv2.KMEANS_PP_CENTERS)
    share = np.bincount(labels.ravel(), minlength=5) / len(sample)
    dark = sum(s for s, c in zip(share, centers) if c[0] < 24)
    chroma = lambda c: math.hypot(c[1], c[2])
    # paint is the big cluster that is not tyre/glass black, unless nearly everything is dark
    cand = [(s, c) for s, c in zip(share, centers) if c[0] >= 24]
    colourful = [(s, c) for s, c in cand if chroma(c) > 22 and s > 0.12]
    if dark > 0.62 and not colourful:
        return 'Black', dict(dark=round(float(dark), 2))
    if colourful:
        tot = sum(s for s, _ in colourful)
        L, A, B = (sum(s * c[i] for s, c in colourful) / tot for i in range(3))
    else:
        cand.sort(key=lambda sc: -sc[0])
        top2 = cand[:2] if len(cand) > 1 and cand[1][0] > 0.6 * cand[0][0] else cand[:1]
        tot = sum(s for s, _ in top2)
        L, A, B = (sum(s * c[i] for s, c in top2) / tot for i in range(3))
        L = max(L, max(c[0] for _, c in top2))  # the lit side of the body, not the shaded one
    C, hue = math.hypot(A, B), math.degrees(math.atan2(B, A)) % 360
    # colourless paint: reflections make single pixels useless, the median of the lit body is steadier
    # (tuned on hand-labelled cars: white 65-83, silver 57-69, gray 42-53; black is told by its dark share)
    lit = lab[lab[:, 0] > 28][:, 0]
    mid = float(np.percentile(lit, 50)) if len(lit) else 0.0
    plain = 'Black' if dark > 0.55 else 'White' if mid >= 70 else 'Silver' if mid >= 56 else 'Gray'
    info = dict(L=round(float(L)), C=round(float(C)), hue=round(hue), dark=round(float(dark), 2), mid=round(mid))
    if C < 11:
        name = plain
    elif hue < 20 or hue >= 335:
        name = 'Red' if C > 25 or L < 40 else 'Brown'
    elif hue < 50:
        name = 'Red' if (hue < 38 and C > 40) else ('Orange' if C > 45 and L > 45 else 'Brown' if L < 55 else 'Beige')
    elif hue < 72:
        name = 'Orange' if C > 50 and L > 50 else ('Brown' if L < 50 else 'Beige' if C < 40 else 'Yellow')
    elif hue < 105:
        name = 'Yellow' if C > 45 else ('Beige' if L > 55 else 'Brown') if C >= 14 else plain
    elif hue < 200:
        name = 'Green' if C >= 14 else plain
    elif hue < 300:
        name = 'Blue' if C >= 16 else plain
    else:
        name = 'Purple' if C > 20 else 'Gray'
    return name, info


def cand_id(title):
    return hashlib.sha1(title.encode()).hexdigest()[:12]


def evaluate(e, c, outdir):
    """Look at one candidate. -> result dict (saved as <id>.json)."""
    cid = cand_id(c['title'])
    res = dict(id=cid, title=c['title'], meta=c['meta'], flags=c['flags'], ok=False, why='')
    src = DL / (cid + '.jpg')
    if not download(c['thumb'], src):
        res['why'] = 'download failed'
        return res
    try:
        im = Image.open(src).convert('RGB')
    except Exception:
        res['why'] = 'unreadable'
        return res
    W, H = im.size
    rgb = np.asarray(im).copy()
    scene = clip_probs(im, SCENE_PROMPTS)
    res['scene'] = [round(float(x), 2) for x in scene]
    alpha = segment(im)
    alpha, bbox, others = main_object(alpha)
    if bbox is None:
        res['why'] = 'nothing found'
        return res
    x0, y0, x1, y1 = bbox
    bw, bh = x1 - x0, y1 - y0
    res.update(bbox=bbox, size=[W, H], others=round(others, 3), aspect=round(bw / bh, 2), carWidth=bw)
    problems = []
    if x0 <= 2 or y0 <= 2 or x1 >= W - 2 or y1 >= H - 2:
        problems.append('cut off by the frame')
    if bw < 500:
        problems.append('too small')
    semi = e['make'] in SEMI
    if not semi and not (1.35 <= bw / bh <= 3.7):
        problems.append('odd shape or angle')
    if semi and not (0.8 <= bw / bh <= 3.7):
        problems.append('odd shape or angle')
    if others > 0.12:
        problems.append('second object')
    if scene[0] < 0.35 and scene[1] + scene[2] > 0.5:
        problems.append('interior or detail')
    plates = find_plates(im, alpha, bbox)
    res['plates'] = [[s, [round(v) for v in b]] for s, b in plates]
    rgb = blank_boxes(rgb, [b for _, b in plates])
    out, out_a, scale, (ox, oy) = compose(rgb, alpha, bbox)
    cut = Image.fromarray(out)
    view = clip_probs(cut, VIEW_PROMPTS)
    res['view'] = [round(float(x), 2) for x in view]
    aspect = bw / bh
    angle = 1.0 if 1.7 <= aspect <= 2.75 else 0.6 if aspect <= 3.3 else 0.3   # three-quarter, side, long
    good = float(view[0] + 0.4 * view[2]) * angle
    bad = float(view[1])
    if bad > 0.45:
        problems.append('rear view')
    res['platesOut'] = [[round((b[0]) * scale + ox), round(b[1] * scale + oy), round(b[2] * scale + ox), round(b[3] * scale + oy)] for _, b in plates]
    colour, cinfo = guess_colour(out, out_a)
    res.update(colourGuess=colour, colourInfo=cinfo, colour=c.get('colourHint') or colour, scale=round(scale, 3))
    if scale > 1.45:
        problems.append('low resolution')
    score = c['meta'] + 5 * good - 5 * bad + 2 * min(1.0, bw / 900) - 3 * float(scene[3] + scene[4] + scene[5] + scene[6]) - 4 * others
    res.update(score=round(score, 2), ok=not problems, why='; '.join(problems))
    (outdir / (cid + '.jpg')).write_bytes(jpeg_bytes(out))
    cv2.imwrite(str(outdir / (cid + '_a.png')), out_a)
    for k in ('licence', 'licenceUrl', 'author', 'credit', 'source', 'colourHint', 'cats', 'desc'):
        res[k] = c.get(k)
    return res


def run(e, want=3, tries=8, redo=False):
    cands = read_json(SCRATCH / 'cands' / (e['key'] + '.json'))
    if not cands:
        return None
    outdir = WORK / e['key']
    outdir.mkdir(parents=True, exist_ok=True)
    from publish import rejected, rejects
    rej = rejects()
    results, good, looked = [], 0, 0
    for c in cands['candidates']:
        if rejected(rej, c['title'], e['key']):
            continue
        f = outdir / (cand_id(c['title']) + '.json')
        r = None if redo else read_json(f)
        if r is None:
            if good >= want or looked >= tries:
                continue
            r = evaluate(e, c, outdir)
            write_json_atomic(f, r)
        looked += 1
        good += bool(r['ok'])
        results.append(r)
    results.sort(key=lambda r: (not r['ok'], -r.get('score', -99)))
    write_json_atomic(outdir / 'ranking.json', dict(key=e['key'], results=results))
    best = results[0] if results else None
    print(f"{e['key']}: looked at {looked}, usable {good}" + (f", best {best['title'][5:60]} ({best.get('score')}, {best.get('colour')}, plates {len(best.get('plates', []))})" if best and best['ok'] else ''), flush=True)
    return results


def main():
    args = sys.argv[1:]
    opt = lambda name, d: int(args[args.index(name) + 1]) if name in args else d
    want, tries, redo = opt('--want', 3), opt('--tries', 8), '--redo' in args
    only = [a.lower() for i, a in enumerate(args) if not a.startswith('-') and (i == 0 or args[i - 1] not in ('--want', '--tries'))]
    for e in load_generations():
        if only and not any(o in f"{e['make']} {e['model']}".lower() or o == e['key'] for o in only):
            continue
        if not (SCRATCH / 'cands' / (e['key'] + '.json')).exists():
            continue
        cands, ranking = SCRATCH / 'cands' / (e['key'] + '.json'), WORK / e['key'] / 'ranking.json'
        if not only and not redo and ranking.exists() and ranking.stat().st_mtime >= cands.stat().st_mtime and '--more' not in args:
            continue   # nothing new since this entry was last looked at
        run(e, want, tries, redo)


if __name__ == '__main__':
    main()

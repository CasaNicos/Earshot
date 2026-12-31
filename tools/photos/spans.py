"""Check each line of generations.tsv against the English Wikipedia infoboxes.

For every entry the model's article (and the generation articles it links with {{main}}) is
read, every vehicle infobox is parsed, and the span is compared with the infobox years:

  model-years   an infobox "model_years" range equals the span
  production    no equal model-year range, but the span fits an infobox production range
                (first model year = first production year or the year after; same for the end)
  manual        the line carries an "ok: ..." note (a facelift span, or a span trimmed on purpose)
  mismatch      nothing fits: the entry is NOT used until the line is fixed

Result: SCRATCH/spans.json, keyed by the photo base name.
"""
import re
import sys

from common import *

PRESENT = YEAR_MAX


def entry_key(e):
    parts = [f"{e['from']}-{e['to']}", slug(e['make']), slug(e['model'])]
    if e.get('body'):
        parts.append(slug(e['body']))
    return '_'.join(parts)


def load_generations():
    cat = catalogue()
    out = []
    for n, line in enumerate(GENERATIONS.read_text().splitlines(), 1):
        if not line.strip() or line.startswith('#'):
            continue
        c = [x.strip() for x in line.split('|')] + [''] * 9
        e = dict(make=c[0], model=c[1], generation=c[4], wiki=c[5] or f'{c[0]} {c[1]}',
                 commons=[x.strip() for x in c[6].split(';') if x.strip()], body=c[7], note=c[8], line=n)
        e['from'], e['to'] = max(YEAR_MIN, int(c[2])), min(YEAR_MAX, int(c[3]))
        bodies = cat['makes'].get(e['make'], {}).get(e['model'])
        if bodies is None:
            sys.exit(f'generations.tsv line {n}: {e["make"]} {e["model"]} is not in the catalogue')
        if len(bodies) > 1 and e['body'] not in bodies:
            sys.exit(f'generations.tsv line {n}: {e["make"]} {e["model"]} needs a body, one of {bodies}')
        if len(bodies) == 1:
            e['body'] = ''
        e['bodyShown'] = e['body'] or bodies[0]
        e['key'] = entry_key(e)
        out.append(e)
    return out


# ---------------------------------------------------------------- wikitext
def wikitexts(titles):
    """{title asked for: (title after redirects, wikitext)}, read in batches and cached per page."""
    out, missing = {}, []
    for t in dict.fromkeys(titles):
        c = cache_get('wikitext', t)
        if c is None:
            missing.append(t)
        else:
            out[t] = (c['title'], c['text'])
    asked = {}
    while missing:
        batch, missing = missing[:8], missing[8:]
        for t in batch:
            asked[t] = asked.get(t, 0) + 1
        d = api(ENWIKI, action='query', prop='revisions', rvprop='content', rvslots='main', redirects='1', titles='|'.join(batch))
        q = d.get('query') or {}
        if not q:
            print('  no answer for', batch, file=sys.stderr)
            continue
        alias = {t: t for t in batch}
        for step in ('normalized', 'redirects'):
            for n in q.get(step, []):
                for t in batch:
                    if alias[t] == n['from']:
                        alias[t] = n['to']
        pages = {p['title']: p for p in q.get('pages', [])}
        for t in batch:
            p = pages.get(alias[t])
            if p is None or p.get('missing') or p.get('invalid') or asked[t] > 3:
                text = ''
            elif 'revisions' not in p:
                missing.append(t)  # the answer was cut short: ask again
                continue
            else:
                text = p['revisions'][0]['slots']['main']['content']
            title = p['title'] if p else t
            cache_put('wikitext', t, dict(title=title, text=text))
            out[t] = (title, text)
    return out


def wikitext(title):
    return wikitexts([title]).get(title, (title, ''))


def templates(text, name_re):
    """Yield (start, body) of each {{name ...}} whose name matches, with nesting respected."""
    for m in re.finditer(r'\{\{\s*(' + name_re + r')\b', text, re.I):
        depth, i = 0, m.start()
        while i < len(text) - 1:
            two = text[i:i + 2]
            if two == '{{':
                depth += 1
                i += 2
            elif two == '}}':
                depth -= 1
                i += 2
                if depth == 0:
                    yield m.start(), text[m.start() + 2:i - 2]
                    break
            else:
                i += 1


def split_params(body):
    parts, depth, cur, i = [], 0, [], 0
    while i < len(body):
        two = body[i:i + 2]
        if two in ('{{', '[['):
            depth += 1
            cur.append(two)
            i += 2
        elif two in ('}}', ']]'):
            depth -= 1
            cur.append(two)
            i += 2
        elif body[i] == '|' and depth == 0:
            parts.append(''.join(cur))
            cur = []
            i += 1
        else:
            cur.append(body[i])
            i += 1
    parts.append(''.join(cur))
    out = {}
    for p in parts[1:]:
        if '=' in p:
            k, v = p.split('=', 1)
            out[k.strip().lower().replace(' ', '_')] = v.strip()
    return out


def plain(v):
    v = re.sub(r'<!--.*?-->', ' ', v, flags=re.S)
    v = re.sub(r'<ref[^>]*/>', ' ', v)
    v = re.sub(r'<ref.*?</ref>', ' ', v, flags=re.S)
    v = re.sub(r'\{\{\s*(snd|spaced ndash|ndash|en dash|endash|–)\s*\}\}', '-', v, flags=re.I)
    v = v.replace('&ndash;', '-').replace('&nbsp;', ' ').replace('–', '-').replace('—', '-').replace('−', '-')
    v = re.sub(r'<br\s*/?>', ' ; ', v)
    v = re.sub(r'<[^>]+>', ' ', v)
    return v


YEAR = r'(?:19|20)\d{2}'
MONTH = r'(?:(?:early|mid|late)[\s-]+)?(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+)?(?:\d{1,2},?\s+)?'


def year_ranges(v):
    """All (from, to) year ranges written in an infobox value; 'present' becomes YEAR_MAX."""
    v = plain(v).lower()
    v = re.sub(r'(' + YEAR + r')(?:\.5|½)', r'\1', v)
    out, used = [], []
    for m in re.finditer(MONTH + r'(' + YEAR + r')\s*-\s*' + MONTH + r'(' + YEAR + r'|present|current|\d{2}\b)?', v):
        a = int(m.group(1))
        b = m.group(2)
        if b is None or b in ('present', 'current'):
            b = PRESENT
        elif len(b) == 2:
            b = (a // 100) * 100 + int(b)
        else:
            b = int(b)
        if a <= b:
            out.append((a, b))
            used.append(m.span())
    for m in re.finditer(YEAR, v):
        if not any(s <= m.start() < e for s, e in used):
            y = int(m.group(0))
            tail = v[m.end():m.end() + 12]
            out.append((y, PRESENT if re.match(r'\s*(to|until)?\s*(present|current)', tail) else y))
    return out


def infoboxes(title, text):
    out = []
    heads = [(m.start(), m.group(2).strip()) for m in re.finditer(r'^(={2,4})\s*(.*?)\s*\1\s*$', text, re.M)]
    for pos, body in templates(text, r'infobox[ _](?:automobile|truck|electric[ _]vehicle|motor[ _]vehicle|car)[^|}\n]*'):
        p = split_params(body)
        my, prod = year_ranges(p.get('model_years', '')), year_ranges(p.get('production', ''))
        if not my and not prod:
            continue
        section = ''
        for hpos, h in heads:
            if hpos < pos:
                section = h
        raw_img = re.sub(r'<!--.*?-->|<ref[^>]*/>|<ref.*?</ref>', ' ', p.get('image', ''), flags=re.S)  # keep dashes as written
        img = re.sub(r'^\s*(?:\[\[)?(?:File|Image)\s*:\s*', '', raw_img, flags=re.I)
        img = re.split(r'[|\]]', img)[0].strip()
        out.append(dict(article=title, section=re.sub(r"'{2,}|\[\[|\]\]", '', section), name=plain(p.get('name', '')).strip()[:80],
                        model_years=my, production=prod, image=img,
                        raw_my=plain(p.get('model_years', '')).strip()[:120], raw_prod=plain(p.get('production', '')).strip()[:120]))
    return out


def linked_generation_articles(text, model_words):
    out = []
    for _, body in templates(text, r'main(?:[ _]article)?|see[ _]also|further'):
        for part in body.split('|')[1:]:
            t = part.split('#')[0].strip()
            if t and '=' not in t and any(w in t.lower() for w in model_words) and t not in out:
                out.append(t)
    return out


_boxes = {}


def model_words(wiki, model):
    words = [w for w in re.split(r'[^a-z0-9]+', (wiki + ' ' + model).lower()) if len(w) >= 3 and not w.isdigit()]
    return [w for w in words if w not in ('series', 'class', 'the', 'north', 'america')] or [model.lower()]


def prefetch(gens):
    """Read every article in as few requests as possible."""
    mains = wikitexts([e['wiki'] for e in gens])
    linked = []
    for e in gens:
        if e['wiki'] in mains:
            linked += linked_generation_articles(mains[e['wiki']][1], model_words(e['wiki'], e['model']))[:24]
    wikitexts(linked)


def boxes_for(wiki, model):
    if wiki in _boxes:
        return _boxes[wiki]
    title, text = wikitext(wiki)
    boxes = infoboxes(title, text)
    links = linked_generation_articles(text, model_words(wiki, model))[:24]
    for t, (t2, text2) in wikitexts(links).items():
        boxes += infoboxes(t2, text2)
    _boxes[wiki] = boxes
    return boxes


def span(r):
    return (min(a for a, _ in r), max(b for _, b in r)) if r else None


def check(e):
    """-> (status, infobox or None)"""
    f, t = e['from'], e['to']
    boxes = boxes_for(e['wiki'], e['model'])
    # an article about several generations starts with an infobox for the whole model line:
    # it must not stand in for a generation, so it is only used when it is all there is
    sectioned = {}
    for b in boxes:
        if b['section']:
            sectioned[b['article']] = sectioned.get(b['article'], 0) + 1
    boxes = [b for b in boxes if b['section'] or sectioned.get(b['article'], 0) < 2]
    boxes.sort(key=lambda b: not b['section'])
    clamp = lambda r: (max(YEAR_MIN, r[0]), min(YEAR_MAX, r[1]))
    words = [w for w in re.split(r'[^a-z0-9]+', e['generation'].lower()) if len(w) >= 2 and w not in ('generation', 'the', 'and')]
    main_title = wikitext(e['wiki'])[0]

    def likeness(b):
        text = re.sub(r'<[^>]+>', ' ', f"{b['article']} {b['section']} {b['name']}").lower()
        return (sum(w in text for w in words) + (0.5 if slug(e['model']) in slug(b['article']) else 0)
                + (0.25 if b['article'] == main_title else 0))

    exact = []
    for b in boxes:
        rs = [clamp(r) for r in b['model_years']]
        if (f, t) in rs or (rs and clamp(span(rs)) == (f, t)):
            exact.append(b)
    if exact:
        # several infoboxes can carry the same years (a variant's article, a sister model):
        # take the one that names this generation
        return 'model-years', max(exact, key=likeness)
    best = None
    for b in boxes:
        if not b['production']:
            continue
        for ps, pe in b['production'] + [span(b['production'])]:
            ok_from = f in (ps, ps + 1) or (ps < YEAR_MIN and f == YEAR_MIN)
            ok_to = t in (pe, pe + 1) or (pe >= PRESENT - 1 and t == PRESENT) or (pe == PRESENT and t >= PRESENT - 2)
            if ok_from and ok_to and not b['model_years']:
                return 'production', b
            if ok_from and ok_to and best is None:
                best = b
    if e['note'].lower().startswith('ok'):
        # a deliberate span: attach the generation infobox whose years contain it most tightly
        # (its photo is the starting point for finding pictures)
        fits = []
        for b in boxes:
            for r in b['model_years'] + b['production']:
                if r[0] - 1 <= f and t <= min(YEAR_MAX, r[1]) + 1:
                    fits.append((-likeness(b), min(YEAR_MAX, r[1]) - r[0], 0, id(b), b))
        if fits:
            return 'manual', min(fits)[4]
        return 'manual', None
    if best is not None:
        return 'mismatch', best
    return 'mismatch', None


def main():
    only = [a.lower() for a in sys.argv[1:] if not a.startswith('-')]
    verbose = '-v' in sys.argv
    gens = load_generations()
    result = read_json(SCRATCH / 'spans.json', {}) or {}
    counts = {}
    prefetch([e for e in gens if not only or any(o in f"{e['make']} {e['model']}".lower() for o in only)])
    for e in gens:
        if only and not any(o in f"{e['make']} {e['model']}".lower() for o in only):
            continue
        status, box = check(e)
        counts[status] = counts.get(status, 0) + 1
        result[e['key']] = dict(e, status=status, infobox=box,
                                spanSource='https://en.wikipedia.org/wiki/' + (box['article'] if box else e['wiki']).replace(' ', '_'))
        if status == 'mismatch' or verbose:
            print(f"{status:11} {e['key']}  [{e['generation']}]")
            if status == 'mismatch':
                for b in boxes_for(e['wiki'], e['model']):
                    print(f"      {b['article']} / {b['section']} | MY: {b['raw_my']} | prod: {b['raw_prod']}")
    keep = {e['key'] for e in gens}
    result = {k: v for k, v in result.items() if k in keep}
    write_json_atomic(SCRATCH / 'spans.json', result)
    print(counts)


if __name__ == '__main__':
    main()

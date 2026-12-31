"""Find freely licensed Commons photos for each checked generation.

Sources, in this order: the photo in the Wikipedia infobox of the generation, then the files of
the Commons categories that photo is in (or of the categories named in generations.tsv), and
one level of their sub-categories. Every file's licence, author and source are read from the
Commons API (imageinfo/extmetadata); a file is dropped unless all three are present and the
licence is public domain, CC0, CC BY or CC BY-SA.

Result: SCRATCH/cands/<key>.json, best guess first (file name, market and quality hints only;
the pixels are judged later by process.py).
"""
import html
import re
import sys

from common import *
from spans import load_generations

CANDS = SCRATCH / 'cands'
norm = lambda s: re.sub(r'[^a-z0-9]+', '', s.lower())

BAD = re.compile(
    r"\b(rear|back|heck|hinten|arri[eè]re|trasera|posteriore|interior|interieur|innenraum|inside|cockpit|dashboard|dash|"
    r"engine|motorraum|trunk|kofferraum|badge|logo|emblem|detail|close-?up|seats?|steering|rim|rims|tail ?lights?|"
    r"headlights?|grille|police|polizei|sheriff|trooper|patrol|taxi|taxicab|ambulance|fire (truck|dept|department)|"
    r"racing|race ?car|rally|nascar|tuning|tuned|modified|custom|lifted|lowrider|crash|crashed|accident|wreck|wrecked|"
    r"damaged?|burn(t|ed)|abandoned|scrap|junk(yard)?|snow|concept|prototype|camouflage|erlk[oö]nig|hearse|diecast|"
    r"toy|lego|drawing|sketch|render|brochure|advert(isement)?|cutaway|chassis|iihs|nhtsa|ncap|limousine stretch|"
    r"stretch|sema|drift|drag|pace car|safety car|art car|wrap(ped)?|decal|livery|postal|usps|mail|u-haul|uhaul|"
    r"tow truck|dump|plow|open (door|hood|trunk)|doors open|hood open|under the hood|underside|undercarriage|"
    r"dashcam|overpass|interstate|highway|exit|road sign|billboard|dealership|showroom|key|fob|screen|infotainment|gauge|cluster|shifter|charging port|charge port|frunk|cargo|bed|tailgate|roof|"
    r"side ?view mirror|exhaust|badging|sticker|plate|vin|speedometer|odometer|wheel|wheels|tire|tyre)\b", re.I)
SHOW = re.compile(r'\b(motor ?show|auto ?show|autoshow|iaa|salon|naias|mondial|expo|exhibition|messe|show)\b', re.I)
WAGON = re.compile(r'\b(wagon|estate|touring|variant|avant|kombi|tourer|sportwagen|sport ?wagon|shooting ?brake|combi|sw|break)\b', re.I)
OPEN = re.compile(r'\b(cabrio(let)?|convertible|roadster|spider|spyder|volante|targa|drop ?top)\b', re.I)
ROADSTERS = {'MX-5 Miata', 'Z4', 'S2000', '124 Spider', 'SL', '718 Boxster', 'F-Type', '4C', 'Viper', 'Corvette', 'Wrangler', 'Bronco', '911', 'Mustang', 'Camaro', 'TT', 'LC', 'R8', 'AMG GT', '370Z', 'Z', 'Beetle', 'Cooper'}
BODY_WORDS = {
    'Sedan': re.compile(r'\b(sedans?|saloons?|limousine|4[- ]?door|4dr|notchback)\b', re.I),
    'Hatch': re.compile(r'\b(hatchbacks?|hatch|5[- ]?door|3[- ]?door|sportback|liftback|5dr|3dr)\b', re.I),
    'Coupe': re.compile(r'\b(coup[eé]s?|2[- ]?door|2dr)\b', re.I),
}
US = re.compile(
    r"\b(united states|usa|u\.s\.|canada|ontario|quebec|british columbia|alberta|alabama|alaska|arizona|arkansas|california|"
    r"colorado|connecticut|delaware|florida|georgia|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|"
    r"maryland|massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new hampshire|new jersey|"
    r"new mexico|new york|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|rhode island|south carolina|"
    r"south dakota|tennessee|texas|utah|vermont|virginia|washington|wisconsin|wyoming|toronto|vancouver|montreal|"
    r"los angeles|chicago|houston|san francisco|seattle|detroit|boston|miami|dallas|atlanta|denver|phoenix|las vegas|"
    r"san diego|portland|brooklyn|manhattan|queens)\b", re.I)
RHD = re.compile(r"\b(australia|australian|united kingdom|uk|england|scotland|wales|london|japan|tokyo|osaka|new zealand|"
                 r"south africa|india|thailand|malaysia|indonesia|hong kong|singapore|ireland|pakistan|sri lanka|kenya|"
                 r"sydney|melbourne|perth|brisbane|adelaide|fremantle|victoria, australia|bangkok|jakarta|kuala lumpur|"
                 r"ascent|altise|atara|sx6|\w+r\))\b", re.I)
ABROAD = re.compile(r"\b(germany|deutschland|france|italy|spain|netherlands|poland|russia|china|korea|taiwan|brazil|mexico|"
                    r"chile|argentina|sweden|norway|finland|denmark|austria|switzerland|belgium|czech|turkey|ukraine|"
                    r"vietnam|philippines|israel|dubai|uae|saudi|egypt|berlin|paris|moscow|beijing|shanghai|seoul|"
                    r"stuttgart|munich|münchen|düsseldorf|hamburg|frankfurt|geneva|genf|leipzig)\b", re.I)
COLOUR_WORDS = [('White', r'white|blanc|wei[sß]|frost|snow|alabaster|ivory'), ('Black', r'black|schwarz|noir|onyx|ebony|obsidian'),
                ('Silver', r'silver|silber|argent'), ('Gray', r'gr[ae]y|grau|gunmetal|graphite|charcoal|granite|slate|magnetic'),
                ('Red', r'red|rot|maroon|burgundy|crimson|ruby|scarlet|rouge'), ('Blue', r'blue|blau|navy|bleu'),
                ('Green', r'green|gr[uü]n|olive'), ('Brown', r'brown|bronze|braun|mocha|espresso'),
                ('Beige', r'beige|tan|champagne|gold|sand|sandstone|cashmere'), ('Yellow', r'yellow|gelb'), ('Orange', r'orange'),
                ('Purple', r'purple|violet|plum')]


def colour_hint(title, cats):
    """Catalogue colour named by the uploader: a paint name in the file name ('in Lunar Silver
    Metallic') or a colour category ('Silver Toyota sedans'). '' when nothing says."""
    name = re.sub(r'\.\w+$', '', title[5:] if title.startswith('File:') else title)
    m = re.search(r'\bin ([A-Z][A-Za-z -]{2,40}?)(?:,| [Ff]ront| [Rr]ear| [Ll]eft| [Rr]ight| \d|$)', name)
    texts = [m.group(1)] if m else []
    texts += re.findall(r'(?:^|\|)\s*([A-Z][a-z]+) [A-Z][\w-]+(?: [A-Z][\w-]+)? (?:automobiles|vehicles|cars|sedans|trucks|pickups|SUVs|hatchbacks|coupes|vans|station wagons)', cats or '')
    for text in texts:
        for colour, rx in COLOUR_WORDS:
            if re.search(r'\b(' + rx + r')\b', text, re.I):
                return colour
    return ''


def strip_html(s):
    s = re.sub(r'<(style|script)[^>]*>.*?</\1>', ' ', s or '', flags=re.S | re.I)
    s = html.unescape(re.sub(r'<[^>]+>', ' ', s))
    return re.sub(r'\s+', ' ', s).strip()


def licence_of(meta):
    """-> (name, url) for PD / CC0 / CC BY / CC BY-SA, else None."""
    g = lambda k: strip_html(str((meta.get(k) or {}).get('value', '')))
    code, short, url = g('License').lower(), g('LicenseShortName'), g('LicenseUrl')
    if not code or not short:
        return None
    if 'nc' in re.split(r'[-\s]', code) or 'nd' in re.split(r'[-\s]', code):
        return None
    if code == 'cc0':
        return 'CC0 1.0', url or 'https://creativecommons.org/publicdomain/zero/1.0/'
    if code == 'pd' or code.startswith('pd-'):
        if g('Copyrighted').lower() != 'false':
            return None
        return 'Public domain', url
    m = re.fullmatch(r'cc-by(-sa)?-(\d\.\d)(-[a-z]{2,5})?', code)
    if m and url and 'creativecommons.org/licenses/by' in url:
        name = 'CC BY' + ('-SA' if m.group(1) else '') + ' ' + m.group(2) + (' ' + m.group(3)[1:].upper() if m.group(3) else '')
        return name, url.replace('http://', 'https://')
    return None


def gen_codes(e):
    """Chassis or platform codes in the generation label: 'fourth generation (W205)' -> ['w205']."""
    codes = []
    for code in re.findall(r'\(([^)]*)\)', e['generation']):
        for c in re.split(r'[/,; ]+', code):
            if re.fullmatch(r'[A-Za-z]{1,4}\d{1,4}[A-Za-z0-9]{0,3}|[A-Z]{2,4}\d?|\d{3}', c) and c.lower() not in ('us', 'mk', 'na'):
                codes.append(c.lower())
    return codes


def code_in(codes, text):
    """Is one of the codes written in the text, as its own word ('W 205' counts for w205)?"""
    flat = ' ' + re.sub(r'[^a-z0-9]+', ' ', text.lower()) + ' '
    for c in codes:
        m = re.fullmatch(r'([a-z]+)(\d.*)', c)
        rx = (m.group(1) + r' ?' + m.group(2)) if m else c
        if re.search(r'(?<![a-z0-9])' + rx + r'(?![0-9])', flat):
            return True
    return False


def name_ok(e, text, siblings):
    """Does the text (file name, categories) name this make's model, and not a sister model?"""
    make, model = e['make'], e['model']
    flat = ' ' + re.sub(r'[^a-z0-9]+', ' ', text.lower().replace('-', '')) + ' '   # "CR-V" -> "crv", "F-150" -> "f150"
    longer = [s for s in siblings if s != model and norm(model) in norm(s)]
    for sname in longer:
        flat = flat.replace(' ' + ' '.join(re.sub(r'[^a-z0-9]+', ' ', sname.lower().replace('-', '')).split()) + ' ', ' | ')
    words = re.sub(r'[^a-z0-9]+', ' ', model.lower().replace('-', '')).split()
    mk = re.sub(r'[^a-z0-9]+', ' ', make.lower().replace('-', '')).split()
    if make in ('GMC', 'Ram', 'Scion', 'Genesis', 'Polestar') and (' ' + mk[0] + ' ') not in flat:
        return code_in(gen_codes(e), text) and make not in ('GMC', 'Ram')
    phrase = ' '.join(words)
    heavy = re.search(r'(2500|3500|(?<=F-)[23]50)', model)
    if heavy and not re.search(r'(?<![0-9])f?' + heavy.group(1) + r'(?![0-9])', flat):
        return False   # the heavy-duty trucks share articles, categories and codes with their lighter sisters
    if len(norm(model)) <= 3 or norm(model).isdigit():
        # short names ("IS", "Z", "86", "500") only count right after the make: "Lexus IS 350"
        hit = re.search(r' ' + re.escape(mk[-1]) + r' (?:\w+ )?' + re.escape(phrase) + r'(?: |\d)', flat) if phrase.isalpha() else             re.search(r' ' + re.escape(mk[-1]) + r' (?:\w+ )?' + re.escape(phrase) + r' ', flat)
    else:
        hit = (' ' + phrase + ' ') in flat
        if not hit and len(words) == 2 and words[1] == '1500':   # "Silverado 1500" is often just "Silverado"
            hit = (' ' + words[0] + ' ') in flat and not re.search(r' (2500|3500|2500hd|3500hd|hd|4500|5500) ', flat)
        if not hit and model == 'MX-5 Miata':
            hit = ' mx5 ' in flat or ' miata ' in flat
        if not hit and len(words) == 1:
            hit = re.search(r' ' + re.escape(phrase) + r'(?=\d| )', flat) is not None and phrase.isalpha() and len(phrase) >= 5
    return bool(hit) or code_in(gen_codes(e), text) or (bool(heavy) and (' ' + words[0] + ' ') in flat)


def file_info(titles):
    """{title: imageinfo} for Commons files, 40 per request, cached per file."""
    out, missing = {}, []
    for t in dict.fromkeys(t if t.startswith('File:') else 'File:' + t for t in titles):
        c = cache_get('file', t)
        if c is None:
            missing.append(t)
        elif c:
            out[t] = c
    for i in range(0, len(missing), 40):
        batch = missing[i:i + 40]
        d = api(COMMONS, action='query', prop='imageinfo', iiprop='url|size|mime|extmetadata', iiurlwidth='1280', titles='|'.join(batch))
        q = d.get('query')
        if q is None:
            continue
        alias = {n['from']: n['to'] for n in q.get('normalized', [])}
        pages = {p['title']: p for p in q.get('pages', [])}
        for t in batch:
            p = pages.get(alias.get(t, t)) or {}
            ii = (p.get('imageinfo') or [None])[0]
            cache_put('file', t, ii or {})
            if ii:
                out[t] = ii
    return out


def category(cat):
    """(files, sub-categories) of a Commons category: the first 250 members, with the files'
    licence data in the same request. Cached per category."""
    c = cache_get('category', cat)
    if c is not None:
        return c['files'], c['subcats']
    d = api(COMMONS, action='query', generator='categorymembers', gcmtitle='Category:' + cat, gcmtype='file|subcat', gcmlimit='250',
            prop='imageinfo', iiprop='url|size|mime|extmetadata', iiurlwidth='1280')
    if 'query' not in d and 'batchcomplete' not in d and 'continue' not in d:
        return [], []
    files, subcats = [], []
    for p in (d.get('query') or {}).get('pages', []):
        if p.get('ns') == 14:
            subcats.append(p['title'][9:])
        elif p.get('imageinfo'):
            cache_put('file', p['title'], p['imageinfo'][0])
            files.append(p['title'])
    cache_put('category', cat, dict(files=files, subcats=subcats))
    return files, subcats


def search(query):
    """Commons file search: the 50 best matches with their licence data, one request, cached."""
    c = cache_get('search', query)
    if c is not None:
        return c
    d = api(COMMONS, action='query', generator='search', gsrnamespace='6', gsrsearch=query, gsrlimit='50',
            prop='imageinfo', iiprop='url|size|mime|extmetadata', iiurlwidth='1280')
    if 'query' not in d and 'batchcomplete' not in d:
        return []
    files = []
    for p in sorted((d.get('query') or {}).get('pages', []), key=lambda p: p.get('index', 0)):
        if p.get('imageinfo'):
            cache_put('file', p['title'], p['imageinfo'][0])
            files.append(p['title'])
    cache_put('search', query, files)
    return files


def parents_of(cats):
    """{category: [parent categories]}, 40 per request, cached."""
    out, missing = {}, []
    for c in dict.fromkeys(cats):
        got = cache_get('parents', c)
        if got is None:
            missing.append(c)
        else:
            out[c] = got
    for i in range(0, len(missing), 40):
        batch = missing[i:i + 40]
        d = api(COMMONS, action='query', prop='categories', titles='|'.join('Category:' + c for c in batch), cllimit='500', clshow='!hidden')
        q = d.get('query')
        if q is None:
            continue
        pages = {p['title'][9:]: p for p in q.get('pages', [])}
        alias = {n['from'][9:]: n['to'][9:] for n in q.get('normalized', [])}
        for c in batch:
            ps = [x['title'][9:] for x in (pages.get(alias.get(c, c)) or {}).get('categories', [])]
            cache_put('parents', c, ps)
            out[c] = ps
    return out


def model_year_in_title(title):
    """A year the file name leads with is the model year ('2019 Toyota Camry LE')."""
    m = re.match(r'File:\s*(?:\d{2}[- ])?((?:19|20)\d{2})(?:\.5)?[ _-]+(?!\d{2}[-_ ]\d{2})', title)
    return int(m.group(1)) if m else None


def other_years(title):
    return [int(y) for y in re.findall(r'(?<![\d-])((?:19|20)\d{2})(?![\d]|-\d\d)', title)]


SUB_SKIP = re.compile(r'\b(in art|interiors?|engines?|logos?|advertis|videos?|models|miniatures|details?|parts|wheels|rear|dashboards?)\b', re.I)


def seed_title(box):
    return 'File:' + box['image'].replace('_', ' ') if box and box.get('image') else None


def own_categories(e, siblings, n_gens, box):
    """Commons categories of this generation: named in generations.tsv, else those of the infobox photo."""
    generic = {norm(e['make'] + e['model']), norm(e['model'])}
    cats = list(e['commons'])
    seed = seed_title(box)
    ii = file_info([seed]).get(seed) if seed else None
    if ii and not e['commons']:
        own = [c for c in strip_html((ii['extmetadata'].get('Categories') or {}).get('value', '')).split('|') if c]
        if name_ok(e, seed + ' ' + ' '.join(own), siblings):
            for c in own:
                if not name_ok(e, c, siblings) or BAD.search(c) or c in cats:
                    continue
                # a model with several generations: the category must name one ("... (XV70)",
                # "... (fourth generation)", "... Mk7"), not a trim or body style of all of them
                marked = re.search(r'\(|generation|\bmk ?\d|\b(19|20)\d{2}\b|\b[IVX]{1,4}\b', c) or code_in(gen_codes(e), c)
                if n_gens > 1 and (norm(c) in generic or not marked):
                    continue
                cats.append(c)
    if e['body'] and not e['commons']:
        # "Honda Civic (2015) hatchback" -> try "Honda Civic (2015) sedan" for the sedan entry
        mine = {'Sedan': ['sedan'], 'Hatch': ['hatchback'], 'Coupe': ['coupe', 'coupé']}[e['body']]
        swapped = []
        for c in cats:
            m = re.search(r'\b(sedan|saloon|hatchback|coup[eé]|liftback)\b', c, re.I)
            if m and not BODY_WORDS[e['body']].search(c):
                swapped += [c[:m.start()] + w + c[m.end():] for w in mine]
        cats = swapped + [c for c in cats if BODY_WORDS[e['body']].search(c) or not any(r.search(c) for r in BODY_WORDS.values())]
    return cats


def find(e, siblings, n_gens, box, deep=1, verbose=False):
    """deep 0: the infobox photo only; 1: plus its categories; 2: plus a Commons search, where a
    file only counts if its name leads with a model year of this generation or carries the
    generation's code; 3: plus parent and sub-categories."""
    generic = {norm(e['make'] + e['model']), norm(e['model'])}
    seed = seed_title(box)
    strict = bool(re.search(r'facelift|restyle|design', e.get('note', ''), re.I))
    if strict and seed and not (e['from'] <= (model_year_in_title(seed) or 0) <= e['to']):
        seed = None   # a span inside one infobox (a facelift): its photo may show the other look
    seed_titles = {seed} if seed and file_info([seed]).get(seed) else set()
    titles, cats = list(seed_titles), []
    if deep >= 1 and not (strict and not e['commons']):
        cats = own_categories(e, siblings, n_gens, box)
    if deep == 0 and e['commons']:
        cats = list(e['commons'])
    if cats:
        if deep >= 3 and not e['commons']:
            # "Toyota Camry (XV70, Australia, 2018)" -> also its parent "Toyota Camry (XV70)"
            for c, ps in parents_of([c for c in cats if re.search(r'\d{4}|,| in ', c)]).items():
                for p in ps:
                    if name_ok(e, p, siblings) and norm(p) not in generic and re.search(r'\(|generation|mk', p, re.I) and p not in cats and not BAD.search(p):
                        cats.append(p)
        seen = set()
        for c in cats[:4]:
            if c in seen:
                continue
            seen.add(c)
            files, subs = category(c)
            titles += files
            if deep >= 3:
                good = [s for s in subs if not BAD.search(s) and not SUB_SKIP.search(s)
                        and not (e['bodyShown'] in ('Sedan', 'Coupe') and WAGON.search(s))]
                # most useful first: US market, front views, the wanted body
                good.sort(key=lambda s: (not US.search(s), not re.search(r'front', s, re.I), bool(RHD.search(s))))
                for sname in good[:5]:
                    if sname not in seen:
                        seen.add(sname)
                        titles += category(sname)[0]
    searched = set()
    if deep >= 2:
        codes = gen_codes(e)
        body_word = {'Sedan': 'sedan', 'Hatch': 'hatchback', 'Coupe': 'coupe'}.get(e['body'], '')
        mid = (e['from'] + e['to']) // 2
        semi = e['make'] in catalogue()['semiMakes']
        # a plain search wants every word somewhere in the file page, which misses most photos;
        # the usual file name "<model year> <make> <model> ..." is found with a phrase in the title
        years = sorted(range(e['from'], e['to'] + 1), key=lambda y: (abs(y - mid), y))[:3]
        queries = [f'intitle:"{y} {e["make"]} {e["model"]}" {body_word}'.strip() for y in years]
        if semi:
            queries = [f'intitle:"{e["make"]} {e["model"]}"']
        for q in queries:
            for t in search(q):
                my = model_year_in_title(t)
                coded = code_in(codes, t)
                if re.search(r'\b(classic|heritage|select)\b', t, re.I):
                    continue
                if (my is not None and e['from'] <= my <= e['to']) or (my is None and coded and not strict) or (my is None and semi):
                    searched.add(t)
            if len(searched) >= 4:
                break   # enough: spare the next request
        titles += sorted(searched)
    titles = [t for t in dict.fromkeys(titles) if re.search(r'\.(jpe?g|png|webp)$', t, re.I)]
    wanted, dropped = [], {}

    def drop(t, why):
        dropped[why] = dropped.get(why, 0) + 1

    multi = bool(e['body'])
    for t in titles:
        name = t[5:]
        seed = t in seed_titles
        if BAD.search(name.replace('_', ' ')) and not seed:
            drop(t, 'name'); continue
        if e['bodyShown'] in ('Sedan', 'Coupe', 'Hatch') and WAGON.search(name) and e['model'] not in ('V60', 'V90', 'Outback'):
            drop(t, 'wagon'); continue
        if e['bodyShown'] in ('Sedan', 'Hatch', 'Coupe') and OPEN.search(name) and e['model'] not in ROADSTERS:
            drop(t, 'open'); continue
        my = model_year_in_title(t)
        if (my is not None or (strict and not e['commons'])) and not (e['from'] <= (my or 0) <= e['to']):
            drop(t, 'model year'); continue
        if my is None and any(y < e['from'] - 2 for y in other_years(name)):
            drop(t, 'year before'); continue
        wanted.append(t)
    # look at no more than 240 files per entry, the seed and "front" names first
    info = file_info(wanted)
    out = []
    for t in wanted:
        ii = info.get(t)
        if not ii or 'extmetadata' not in ii:
            drop(t, 'no info'); continue
        meta = ii['extmetadata']
        g = lambda k: strip_html(str((meta.get(k) or {}).get('value', '')))
        lic = licence_of(meta)
        if not lic:
            drop(t, 'licence'); continue
        author, credit = g('Artist'), g('Credit')
        if not author or not credit or len(author) > 160 or author.lower() in ('unknown', 'unknown author', 'anonymous'):
            drop(t, 'author/source'); continue
        if ii.get('mime') not in ('image/jpeg', 'image/png', 'image/webp'):
            drop(t, 'type'); continue
        w, h = ii.get('width', 0), ii.get('height', 0)
        if w < 1100 or h < 500 or not (1.15 <= w / h <= 2.7):
            drop(t, 'size/shape'); continue
        cats_txt = g('Categories').replace('|', ' | ')
        desc = g('ImageDescription')[:400]
        text = f'{t[5:]} | {cats_txt}'
        seed = t in seed_titles
        heavy = re.search(r'2500|3500|F-[23]50', e['model'])
        if not name_ok(e, (t[5:] if t in searched or heavy else text + ' | ' + desc), siblings) and not (e['commons'] and t not in searched and not heavy):
            drop(t, 'other model'); continue
        if BAD.search(cats_txt) and re.search(r'\b(police|taxi|racing|rally|nascar|concept|crash|modified|tuning|tuned|custom)', cats_txt, re.I):
            drop(t, 'category'); continue
        if multi:
            own = BODY_WORDS[e['body']].search(text)
            others = any(r.search(text) for b, r in BODY_WORDS.items() if b != e['body'])
            if not own or others:
                drop(t, 'body'); continue
        if e['bodyShown'] in ('Sedan', 'Coupe') and WAGON.search(cats_txt) and e['model'] not in ('V60', 'V90', 'Outback'):
            drop(t, 'wagon'); continue
        if e['bodyShown'] in ('Sedan', 'Hatch', 'Coupe') and OPEN.search(cats_txt) and e['model'] not in ROADSTERS:
            drop(t, 'open'); continue
        score, flags = 0.0, []
        where = f'{text} | {desc}'
        if strict and model_year_in_title(t) is None:
            flags.append('needs-pick')   # which look it shows is not in its name: only used when picked by hand
        if seed:
            score += 4; flags.append('infobox')
        if t in searched:
            flags.append('search')
        if re.search(r'\bfront\b|frontansicht|\bvorn', t, re.I):
            score += 1.5; flags.append('front')
        if re.search(r'[ (_]0?1\)?\.\w+$', t):
            score += 0.5
        if 'quality' in g('Assessments').lower() or 'featured' in g('Assessments').lower():
            score += 1.5; flags.append('quality')
        if US.search(where):
            score += 3; flags.append('US')
        elif RHD.search(where):
            score -= 3; flags.append('RHD?')
        elif ABROAD.search(where):
            score -= 1; flags.append('abroad')
        if SHOW.search(where):
            score -= 1.5; flags.append('show')
        if model_year_in_title(t):
            score += 1; flags.append('MY')
        if w >= 2400:
            score += 0.5
        colour = colour_hint(t, g('Categories'))
        out.append(dict(title=t, thumb=ii.get('thumburl') or ii.get('url'), width=w, height=h, licence=lic[0], licenceUrl=lic[1],
                        author=author, credit=credit, source=ii.get('descriptionurl'), cats=cats_txt, desc=desc,
                        colourHint=colour, meta=round(score, 2), flags=flags))
    out.sort(key=lambda c: -c['meta'])
    if verbose:
        print(f"{e['key']}: cats={cats[:6]} files={len(titles)} kept={len(out)} dropped={dropped}", flush=True)
    return dict(key=e['key'], deep=deep, seed=seed, categories=cats[:6], candidates=out, dropped=dropped)


def main():
    """candidates.py [--deep N] [--force] [words...]   (deep 0 = infobox photo only, 1 = its categories, 2 = more)"""
    args = sys.argv[1:]
    deep = int(args[args.index('--deep') + 1]) if '--deep' in args else 1
    only = [a.lower() for i, a in enumerate(args) if not a.startswith('-') and (i == 0 or args[i - 1] != '--deep')]
    force = '--force' in args
    spans = read_json(SCRATCH / 'spans.json', {})
    cat = catalogue()
    gens = [e for e in load_generations() if not only or any(o in f"{e['make']} {e['model']}".lower() or o == e['key'] for o in only)]
    gens = [e for e in gens if spans.get(e['key'], {}).get('status', 'mismatch') != 'mismatch']
    per_model = {}
    for e in load_generations():
        per_model[(e['make'], e['model'])] = per_model.get((e['make'], e['model']), 0) + 1
    CANDS.mkdir(parents=True, exist_ok=True)
    file_info([t for t in (seed_title(spans[e['key']].get('infobox')) for e in gens) if t])  # all infobox photos, batched
    refresh = '--refresh' in args   # redo the entries already found, at the depth they were found at
    for e in gens:
        f = CANDS / (e['key'] + '.json')
        old = read_json(f)
        if refresh:
            if not old:
                continue
            want = max(old.get('deep', 1), deep if only else 0)
        else:
            if old and old.get('deep', 0) >= deep and not force:
                continue
            want = deep
        r = find(e, list(cat['makes'][e['make']]), per_model[(e['make'], e['model'])], spans[e['key']].get('infobox'), want, verbose=True)
        if refresh and old and [c['title'] for c in old['candidates']] == [c['title'] for c in r['candidates']] and old.get('seed') == r.get('seed'):
            continue   # nothing changed: leave the file (and its date) alone
        write_json_atomic(f, r)


if __name__ == '__main__':
    main()

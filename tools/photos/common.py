"""Shared paths, slug rule, polite Wikimedia client and small helpers for the photo pipeline.

Everything that is downloaded or computed on the way lives in SCRATCH (set EARSHOT_PHOTO_SCRATCH
to move it); only finished images, masks and credits.json go to public/vehicles/photos/.
"""
import hashlib
import json
import os
import re
import threading
import time
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parents[2]
PHOTO_DIR = ROOT / 'public' / 'vehicles' / 'photos'
MASK_DIR = PHOTO_DIR / 'masks'
CATALOGUE = ROOT / 'public' / 'data' / 'vehicles.json'
GENERATIONS = Path(__file__).with_name('generations.tsv')
REJECTS = Path(__file__).with_name('rejects.tsv')
OVERRIDES = Path(__file__).with_name('overrides.json')
SCRATCH = Path(os.environ.get('EARSHOT_PHOTO_SCRATCH', '/tmp/claude-1000/s/477125637294/scratchpad/photos'))
CACHE = SCRATCH / 'cache'      # API answers
DL = SCRATCH / 'dl'            # downloaded thumbnails
WORK = SCRATCH / 'work'        # per-entry results before they are published
SHEETS = SCRATCH / 'sheets'    # contact sheets
os.environ.setdefault('HF_HOME', str(SCRATCH / 'hf'))

UA = 'vehicle-photo-indexer/0.1'
YEAR_MIN, YEAR_MAX = 1990, 2027
COMMONS = 'https://commons.wikimedia.org/w/api.php'
ENWIKI = 'https://en.wikipedia.org/w/api.php'


def slug(s):
    """Same rule as server/server.js: lower case, anything not a letter or digit becomes '-'."""
    return re.sub(r'^-+|-+$', '', re.sub(r'[^a-z0-9]+', '-', str(s).lower()))


def catalogue():
    return json.loads(CATALOGUE.read_text())


_lock = threading.Lock()
_session = requests.Session()
_session.headers['User-Agent'] = UA


# Wikimedia allows a client that sends no contact details 10 API requests a minute (2026 rate
# limits), so API calls are spaced 6.5 s apart and everything is batched and cached. Image
# downloads go to a different host and are spaced one second apart.
API_GAP, FILE_GAP = 6.5, 1.0
_last = {}


def _throttle(url):
    """Space out requests, also between several pipeline processes (a lock file holds the last time)."""
    import fcntl
    kind = 'api' if '/w/api.php' in url else 'file'
    gap = API_GAP if kind == 'api' else FILE_GAP
    SCRATCH.mkdir(parents=True, exist_ok=True)
    with _lock, open(SCRATCH / f'.throttle-{kind}', 'a+') as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        f.seek(0)
        try:
            last = float(f.read().strip() or 0)
        except ValueError:
            last = 0.0
        wait = last + gap - time.time()
        if wait > 0:
            time.sleep(wait)
        f.seek(0)
        f.truncate()
        f.write(str(time.time()))


def http_get(url, params=None, stream=False, tries=6):
    """GET at no more than ~2 requests a second, backing off on errors and on 429/5xx."""
    delay = 2.0
    for attempt in range(tries):
        _throttle(url)
        try:
            r = _session.get(url, params=params, timeout=60, stream=stream)
            if r.status_code == 200:
                return r
            if r.status_code in (404, 400):
                return None
            retry = r.headers.get('Retry-After')
            wait = min(180, float(retry) + 2) if retry and retry.isdigit() else delay
        except requests.RequestException:
            wait = delay
        time.sleep(wait)
        delay = min(delay * 2, 90)
    return None


def api(endpoint, **params):
    """One cached API call (JSON). The cache key is the endpoint and the sorted parameters."""
    params = {'format': 'json', 'formatversion': '2', **params}
    key = hashlib.sha1((endpoint + json.dumps(params, sort_keys=True)).encode()).hexdigest()
    f = CACHE / key[:2] / (key + '.json')
    if f.exists():
        return json.loads(f.read_text())
    if os.environ.get('EARSHOT_PHOTO_OFFLINE'):
        return {}
    r = http_get(endpoint, params)
    if r is None:
        return {}
    try:
        data = r.json()
    except ValueError:
        return {}
    f.parent.mkdir(parents=True, exist_ok=True)
    tmp = f.with_suffix('.tmp')
    tmp.write_text(json.dumps(data))
    tmp.replace(f)
    return data


def cache_get(kind, name):
    key = hashlib.sha1(name.encode()).hexdigest()
    return read_json(CACHE / kind / key[:2] / (key + '.json'))


def cache_put(kind, name, obj):
    key = hashlib.sha1(name.encode()).hexdigest()
    f = CACHE / kind / key[:2] / (key + '.json')
    f.parent.mkdir(parents=True, exist_ok=True)
    tmp = f.with_suffix('.tmp')
    tmp.write_text(json.dumps(obj))
    tmp.replace(f)


def write_json_atomic(path, obj):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name('.' + path.name + '.tmp')
    tmp.write_text(json.dumps(obj, indent=1, ensure_ascii=False, sort_keys=True) + '\n')
    json.loads(tmp.read_text())  # never publish a file that does not parse
    tmp.replace(path)


def read_json(path, default=None):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return default


def download(url, dest):
    """Download to dest (skipped when already there). Returns True when the file exists."""
    dest = Path(dest)
    if dest.exists() and dest.stat().st_size > 2000:
        return True
    r = http_get(url)
    if r is None or not r.content or len(r.content) < 2000:
        return False
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + '.part')
    tmp.write_bytes(r.content)
    tmp.replace(dest)
    return True

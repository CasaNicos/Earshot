/*
 * Vehicles: the make / model / body / colour catalogue and the picture shown for a choice.
 *
 * The picture is a real photo when the server has one for that exact choice
 * (see public/vehicles/photos/README.md). Otherwise it is a drawing of the body
 * type in the chosen colour, on the same white background the photos use.
 */
import { esc } from './util.js';

let catalogue = null;
let loading = null;

/* Who took each library photo, under which licence, and what colour the photographed vehicle is.
   Keyed by file name. Loaded with the catalogue; an empty library gives {}. */
let credits = {};
function loadCredits() {
  return fetch('/vehicles/photos/credits.json')
    .then((r) => (r.ok ? r.json() : {}))
    .then((c) => {
      credits = c && typeof c === 'object' ? c : {};
    })
    .catch(() => {});
}
const creditFor = (photoUrl) => {
  try {
    return credits[decodeURIComponent(String(photoUrl).split('/').pop())] || null;
  } catch {
    return null;
  }
};

export function loadCatalogue() {
  if (catalogue) return Promise.resolve(catalogue);
  loading ||= Promise.all([fetch('/data/vehicles.json').then((r) => r.json()), loadCredits()])
    .then(([c]) => (catalogue = c))
    .catch(() => {
      loading = null;
      return null;
    });
  return loading;
}
export const getCatalogue = () => catalogue;

/* Same wording as the server: "Silver 2021 Toyota Tacoma", "Blue Honda Hatch", "Red Truck". */
export function vehicleLabel(v) {
  const parts = [v.paint, v.year || '', v.make, v.model || v.body].filter(Boolean);
  if (parts.length && !v.make && !v.body) parts.push('vehicle');
  return parts.join(' ');
}

/* Model years offered, newest first. Next year's models are already on sale. */
export function yearList() {
  const out = [];
  for (let y = new Date().getFullYear() + 1; y >= (catalogue?.yearMin || 1990); y--) out.push(String(y));
  return out;
}

export const paintHex = (name) => catalogue?.colors.find((c) => c.name === name)?.hex || '#aab2b8';

/* Body types offered for a model, the first one being the usual one. */
export function modelBodies(make, model) {
  const m = catalogue?.makes[make];
  return (m && Object.hasOwn(m, model) && m[model]) || [];
}

/* Which drawing fits: the chosen body, else the model's usual body, else none. */
export function artKind(v) {
  const body = v.body || modelBodies(v.make, v.model)[0] || '';
  if (!body) return '';
  if (body === 'Truck' && catalogue?.semiMakes.includes(v.make)) return 'semi';
  return body.toLowerCase();
}

/* Side views, front of the vehicle to the right, in a 240 x 100 box with the road at y = 84. */
const SHAPES = {
  sedan: {
    body: 'M12,72 L12,59 Q12,51 22,49 L56,47 Q73,28 93,26 L140,26 Q152,27 172,47 L212,52 Q228,55 228,63 L228,72 Z',
    glass: 'M66,46 Q79,31 94,30 L138,30 Q148,31 163,46 Z',
    pillars: [115],
    doors: [80, 150],
    wheels: [58, 182],
  },
  coupe: {
    body: 'M12,72 L12,60 Q13,53 24,51 L48,49 Q84,31 110,30 L136,31 Q150,33 168,49 L212,54 Q228,57 228,64 L228,72 Z',
    glass: 'M64,48 Q90,35 110,34 L134,35 Q146,36 159,48 Z',
    pillars: [120],
    doors: [100, 156],
    wheels: [56, 184],
  },
  hatch: {
    body: 'M36,72 L36,52 Q37,42 48,32 Q54,26 66,26 L134,26 Q148,27 168,47 L204,52 Q220,55 220,63 L220,72 Z',
    glass: 'M54,46 Q56,35 68,30 L132,30 Q143,31 158,46 Z',
    pillars: [104],
    doors: [104, 152],
    wheels: [68, 180],
    nose: 220,
    tail: 36,
  },
  suv: {
    body: 'M14,72 L14,44 Q14,21 30,20 L140,20 Q152,21 170,42 L210,47 Q228,50 228,60 L228,72 Z',
    glass: 'M26,42 L28,28 Q29,25 34,25 L138,25 Q146,26 160,42 Z',
    pillars: [72, 117],
    doors: [74, 150],
    wheels: [58, 184],
    r: 15,
    tail: 14,
  },
  truck: {
    body: 'M10,72 L10,45 L94,45 L94,26 Q95,22 102,22 L146,22 Q157,23 171,45 L214,49 Q230,52 230,61 L230,72 Z',
    glass: 'M100,44 L100,28 Q100,27 102,27 L144,27 Q151,28 162,44 Z',
    pillars: [130],
    doors: [94, 160],
    wheels: [52, 186],
    r: 15,
    nose: 230,
    tail: 10,
  },
  van: {
    body: 'M14,72 L14,34 Q14,18 30,17 L150,17 Q164,18 186,42 L212,48 Q226,51 226,60 L226,72 Z',
    glass: 'M96,42 L96,23 L150,23 Q158,24 174,42 Z',
    pillars: [128],
    doors: [94, 130, 180],
    wheels: [56, 184],
    r: 14,
    nose: 226,
    tail: 14,
  },
  semi: {
    body: 'M66,72 L66,14 Q66,9 72,9 L128,9 Q136,9 140,18 L150,40 L196,44 Q212,46 212,56 L212,72 Z',
    glass: 'M120,39 L120,20 L134,20 L144,39 Z',
    pillars: [],
    doors: [112, 150],
    wheels: [26, 52, 186],
    frame: true,
    nose: 212,
    tail: 66,
    lampY: 50,
  },
};

export function carArt(kind, hex) {
  const s = SHAPES[kind];
  if (!s) return '';
  const r = s.r || 13;
  const cy = 84 - r;
  const line = '#2a3138';
  const wheels = s.wheels
    .map((x) => `<circle cx="${x}" cy="${cy}" r="${r + 3}" fill="#20262b"/><circle cx="${x}" cy="${cy}" r="${r}" fill="#15191c"/><circle cx="${x}" cy="${cy}" r="${r * 0.48}" fill="#c6ccd1"/><circle cx="${x}" cy="${cy}" r="${r * 0.16}" fill="#6b747b"/>`)
    .join('');
  const pillars = s.pillars.map((x) => `<rect x="${x - 2}" y="18" width="4" height="34" fill="${hex}"/>`).join('');
  const doors = s.doors.map((x) => `<path d="M${x},50 L${x},70" stroke="${line}" stroke-opacity="0.35" stroke-width="1"/>`).join('');
  const frame = s.frame
    ? `<rect x="8" y="58" width="62" height="9" rx="2" fill="#3a434a"/><rect x="24" y="52" width="32" height="6" rx="2" fill="#566068"/><rect x="58" y="6" width="5" height="60" rx="2" fill="#aeb6bc" stroke="${line}" stroke-width="1"/>`
    : '';
  const nose = s.nose || 228;
  const tail = s.tail || 12;
  const lampY = s.lampY || 57;
  return `<svg viewBox="0 0 240 100" role="img" aria-label="${esc(kind)} drawing" xmlns="http://www.w3.org/2000/svg">
    <ellipse cx="120" cy="86" rx="108" ry="5" fill="#000" opacity="0.1"/>
    ${frame}
    <path d="${s.body}" fill="${hex}" stroke="${line}" stroke-width="1.6" stroke-linejoin="round"/>
    <clipPath id="g-${kind}"><path d="${s.glass}"/></clipPath>
    <path d="${s.glass}" fill="#26313a"/>
    <g clip-path="url(#g-${kind})">${pillars}<path d="M0,0 L240,0 L240,34 L0,40 Z" fill="#fff" opacity="0.08"/></g>
    ${doors}
    <path d="M${nose - 13},${lampY} l11,2 l0,5 l-11,-1 Z" fill="#fff3c4" stroke="${line}" stroke-width="0.8"/>
    <path d="M${tail},${lampY + (s.frame ? 8 : -1)} l5,0 l0,6 l-5,0 Z" fill="#d8323a"/>
    ${wheels}
  </svg>`;
}

/* The white card: photo if the server found one, else the drawing, else nothing. */
export function vehicleCard(v, cls = '') {
  const label = v.vehicle || vehicleLabel(v);
  if (v.photo) {
    const c = creditFor(v.photo);
    // The library holds one photo per model and run of years, in whatever colour that vehicle was.
    // Where the driver chose another colour: tint the paint if the photo came with a paint mask,
    // otherwise say plainly what the photo shows.
    // Silver and gray are told apart from the photo by a rule that often confuses the two, so a
    // "shows a gray one" note on a silver car would be wrong as often as right: treat them as one.
    const tone = (x) => (x === 'Gray' ? 'Silver' : x);
    const differs = Boolean(c && c.colour && v.paint && tone(c.colour) !== tone(v.paint));
    const tint = differs && c.mask;
    // ...and one per body type for models sold in several. With no body chosen, say which this is.
    let shownBody = '';
    if (!v.body) {
      let stem = '';
      try {
        stem = decodeURIComponent(String(v.photo).split('/').pop()).replace(/\.[a-z]+$/i, '').toLowerCase();
      } catch {}
      shownBody = (catalogue?.bodies || []).find((b) => stem.endsWith('_' + b.toLowerCase())) || '';
      if (shownBody && modelBodies(v.make, v.model).length < 2) shownBody = '';
    }
    const kind = shownBody ? (shownBody === 'SUV' ? 'SUV' : shownBody.toLowerCase()) : '';
    const note = tint
      ? `Photo tinted ${v.paint.toLowerCase()}${kind ? `, shows the ${kind}` : ''}`
      : differs
        ? `Photo shows a ${c.colour.toLowerCase()} ${kind || 'one'}`
        : kind
          ? `Photo shows the ${kind}`
          : '';
    const author = c && c.author ? (c.author.length > 34 ? c.author.slice(0, 33) + '…' : c.author) : '';
    const by = c && c.source ? `<a href="${esc(c.source)}" target="_blank" rel="noopener">Photo: ${esc(author || 'Wikimedia Commons')}</a>${c.licence ? ', ' + esc(c.licence) : ''}` : '';
    const cap = [note, by].filter(Boolean).join('<br>');
    const pic = tint
      ? `<canvas class="car-tint" role="img" aria-label="${esc(label)}" data-photo="${esc(v.photo)}" data-mask="${esc(v.photo.replace(/\/([^/]+)\.[a-z]+$/i, '/masks/$1.png'))}" data-hex="${esc(paintHex(v.paint))}"></canvas>`
      : `<img src="${esc(v.photo)}" alt="${esc(label)}">`;
    return `<figure class="car-card ${cls}">${pic}${cap ? `<figcaption>${cap}</figcaption>` : ''}</figure>`;
  }
  const kind = artKind(v);
  if (!kind) return '';
  return `<figure class="car-card is-drawn ${cls}">${carArt(kind, paintHex(v.paint))}<figcaption>Drawing, not a photo of this vehicle</figcaption></figure>`;
}

/* Tinting. A masked photo is of a white vehicle; multiplying a colour over the paint (and only
   the paint: the mask is white there, black on glass, tyres, lights and trim) keeps the photo's
   own shading and reflections, so it reads as that colour of paint rather than a flat fill. */
const pictures = new Map();
function picture(url) {
  if (!pictures.has(url)) {
    pictures.set(
      url,
      new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = url;
      }),
    );
  }
  return pictures.get(url);
}
async function paintTint(cv) {
  cv.dataset.done = 'wait';
  try {
    const [img, mask] = await Promise.all([picture(cv.dataset.photo), picture(cv.dataset.mask)]);
    const w = (cv.width = img.naturalWidth);
    const h = (cv.height = img.naturalHeight);
    // the mask is a grey picture; the canvas wants it as see-through-ness
    const m = document.createElement('canvas');
    m.width = w;
    m.height = h;
    const mx = m.getContext('2d');
    mx.drawImage(mask, 0, 0, w, h);
    const d = mx.getImageData(0, 0, w, h);
    for (let i = 0; i < d.data.length; i += 4) {
      d.data[i + 3] = d.data[i];
      d.data[i] = d.data[i + 1] = d.data[i + 2] = 0;
    }
    mx.putImageData(d, 0, 0);
    const layer = document.createElement('canvas');
    layer.width = w;
    layer.height = h;
    const lx = layer.getContext('2d');
    lx.drawImage(img, 0, 0);
    lx.globalCompositeOperation = 'multiply';
    lx.fillStyle = cv.dataset.hex;
    lx.fillRect(0, 0, w, h);
    // dark paint still shines: put some of the photo's own highlights back, more the darker it is
    const n = parseInt(cv.dataset.hex.slice(1), 16);
    const light = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
    if (light < 0.3) {
      lx.globalCompositeOperation = 'screen';
      lx.globalAlpha = 0.17 * (1 - light / 0.3);
      lx.filter = 'contrast(1.6) brightness(0.8)';
      lx.drawImage(img, 0, 0);
      lx.filter = 'none';
      lx.globalAlpha = 1;
    }
    lx.globalCompositeOperation = 'destination-in';
    lx.drawImage(m, 0, 0);
    const ctx = cv.getContext('2d');
    ctx.drawImage(img, 0, 0);
    ctx.drawImage(layer, 0, 0);
    cv.dataset.done = 'yes';
  } catch {
    // no mask after all: show the photo as it is
    const img = document.createElement('img');
    img.src = cv.dataset.photo;
    img.alt = cv.getAttribute('aria-label') || '';
    cv.replaceWith(img);
  }
}
if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
  const sweep = () => {
    for (const cv of document.querySelectorAll('canvas.car-tint:not([data-done])')) paintTint(cv);
  };
  new MutationObserver(sweep).observe(document.documentElement, { childList: true, subtree: true });
  sweep();
}

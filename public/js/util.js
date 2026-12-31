/* Small shared helpers: units, wording, icons, storage. */

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export function fmtDist(m, units) {
  if (units === 'imperial') {
    const ft = m * 3.28084;
    if (ft < 1000) return `${Math.max(10, Math.round(ft / 10) * 10)} ft`;
    const mi = m / 1609.34;
    return `${mi < 10 ? mi.toFixed(1) : Math.round(mi)} mi`;
  }
  if (m < 1000) return `${Math.max(5, Math.round(m / 5) * 5)} m`;
  return `${(m / 1000).toFixed(1)} km`;
}

export function fmtSpeed(mps, units) {
  return units === 'imperial' ? `${Math.round(mps * 2.23694)} mph` : `${Math.round(mps * 3.6)} km/h`;
}

/* "ahead", "behind left"... from an angle where 0 = straight ahead and + = right. */
export function whereWords(az) {
  const d = ((az * 180) / Math.PI + 360) % 360;
  const names = ['ahead', 'ahead right', 'on your right', 'behind right', 'behind', 'behind left', 'on your left', 'ahead left'];
  return names[Math.round(d / 45) % 8];
}

export function compassWord(hd) {
  return ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round((((hd % 360) + 360) % 360) / 45) % 8];
}

export function initials(name) {
  const parts = String(name || '?').trim().split(/\s+/);
  return ((parts[0] || '?')[0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}

export function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/* Everything this device remembers. */
const KEY = 'earshot.v1';
const defaults = () => ({
  id: uuid(),
  token: uuid() + uuid(),
  agreed: false,
  profile: null, // { name, make, model, body, paint, vehicle (label), photo, bio, color, avatar }
  log: { drives: 0, seconds: 0, metres: 0, met: [], signals: 0, reports: 0 }, // the road log: totals over every drive
  settings: {
    tab: 'everyone', // 'everyone' | 'channel' | 'convoy'
    channel: 'cb19',
    convoy: '',
    range: 200,
    micMode: 'open', // 'open' | 'ptt'
    sensitivity: 0.5,
    output: '3d', // '3d' | 'stereo'
    source: 'sim', // 'sim' (Test Track) | 'gps'
    demo: true,
    chime: true, // soft cue when a driver enters or leaves earshot
    speak: true, // spoken alerts: road reports ahead, convoy members dropping out
    announce: false, // say the name of each driver who comes into earshot
    voiceStyle: 'natural', // 'natural' | 'cb' (narrow radio sound with a roger beep)
    signalVoice: 'a', // which voice speaks your quick signals: 'a' | 'b'
    view: 'radar', // 'radar' | 'map'
    units: /-(US|GB|LR|MM)$/i.test(navigator.language || '') ? 'imperial' : 'metric',
  },
});

export function loadStore() {
  const d = defaults();
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (saved && saved.id && saved.token) return { ...d, ...saved, settings: { ...d.settings, ...(saved.settings || {}) }, log: { ...d.log, ...(saved.log || {}) } };
  } catch {
    /* fall through to a fresh store */
  }
  return d;
}

export function saveStore(store) {
  try {
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    /* private mode: keep going without persistence */
  }
}

export function wipeStore() {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

/* Icons: 24x24, stroke follows the text colour. */
const svg = (body, extra = '') => `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${body}</svg>`;
export const icon = {
  mic: svg('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>'),
  micOff: svg('<path d="M9 9v2a3 3 0 0 0 5.1 2.1M15 10.5V6a3 3 0 0 0-5.7-1.3"/><path d="M5 11a7 7 0 0 0 11.2 5.6M19 11a7 7 0 0 1-.6 2.8M12 18v3M4 4l16 16"/>'),
  people: svg('<circle cx="9" cy="8" r="3"/><path d="M3 20a6 6 0 0 1 12 0"/><circle cx="17" cy="9" r="2.5"/><path d="M16 14.2a5 5 0 0 1 5 5"/>'),
  gear: svg('<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.9 4.9 7 7M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1 7 17M17 7l2.1-2.1"/>'),
  close: svg('<path d="M6 6l12 12M18 6 6 18"/>'),
  back: svg('<path d="M15 5l-7 7 7 7"/>'),
  camera: svg('<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>'),
  lock: svg('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'),
  volume: svg('<path d="M4 10v4h4l5 4V6l-5 4z"/><path d="M16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/>'),
  volumeOff: svg('<path d="M4 10v4h4l5 4V6l-5 4z"/><path d="M17 9l5 6M22 9l-5 6"/>'),
  block: svg('<circle cx="12" cy="12" r="9"/><path d="M5.6 5.6l12.8 12.8"/>'),
  flag: svg('<path d="M5 21V4M5 4h11l-2 4 2 4H5"/>'),
  car: svg('<path d="M4 16v-3l2-6h12l2 6v3M4 16h16M4 16v3h3v-3M17 16v3h3v-3M6.5 13h11"/>'),
  ear: svg('<path d="M7 9a5 5 0 1 1 10 0c0 3-3 3.5-3 6.5a3 3 0 0 1-5.5 1.7"/><path d="M10 9a2 2 0 1 1 4 0"/>'),
  arrow: svg('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  steer: svg('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2"/><path d="M3.5 10.5h6M14.5 10.5h6M12 14v7"/>'),
  check: svg('<path d="M5 12.5l4.5 4.5L19 7"/>'),
  alert: svg('<path d="M12 4 2.5 20h19z"/><path d="M12 10v4.5M12 17.4v.1"/>'),
  map: svg('<path d="M9 4 3 6.5v13.5l6-2.5 6 2.5 6-2.5V4l-6 2.5z"/><path d="M9 4v13.5M15 6.5V20"/>'),
  radar: svg('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5"/><path d="M12 12 18 6"/>'),
  speak: svg('<path d="M4 10v4h3l5 4V6l-5 4z"/><path d="M16 8.5a5 5 0 0 1 0 7M19 6a9 9 0 0 1 0 12"/>'),
  share: svg('<path d="M12 15V4M8 8l4-4 4 4"/><path d="M5 12v7h14v-7"/>'),
  wave: svg('<path d="M7 11V6.5a1.5 1.5 0 0 1 3 0V11M10 10V5a1.5 1.5 0 0 1 3 0v5M13 10V6.5a1.5 1.5 0 0 1 3 0V12M16 11a1.5 1.5 0 0 1 3 0v3a7 7 0 0 1-7 7c-3 0-4.5-1.5-6-4l-2-3.5a1.4 1.4 0 0 1 2.4-1.4L7 14"/>'),
  replay: svg('<path d="M4 12a8 8 0 1 0 2.6-5.9"/><path d="M4 4v4.5h4.5"/><path d="M10 9.5v5l4-2.5z"/>'),
  heart: svg('<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  // the mark: a voice (amber dot) and the sound leaving it
  brand:
    '<svg viewBox="0 0 28 28" fill="none" stroke-linecap="round" aria-hidden="true"><circle cx="7" cy="14" r="4.5" fill="#ffc533"/><path d="M14.5 7.5a9.5 9.5 0 0 1 0 13" stroke="#f3f0e7" stroke-width="2.8"/><path d="M20 3.5a15 15 0 0 1 0 21" stroke="#f3f0e7" stroke-width="2.8"/></svg>',
};

/*
 * Small helpers for the features around the voice: speaking alerts aloud, wording
 * distances for the ear, the drive recap picture, sharing, and QR codes.
 */

/* Spoken alerts through the phone's own speech voice. Nothing here needs the network. */
export class Speaker {
  constructor() {
    this.log = []; // what was said, newest last (also lets the tests listen in)
    this.enabled = true;
  }

  get available() {
    return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance === 'function';
  }

  /* Phones only allow speech that was first started by a tap. Call this inside one. */
  prime() {
    if (!this.available) return;
    try {
      const u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      speechSynthesis.speak(u);
    } catch {
      /* speech is optional */
    }
  }

  say(text, { interrupt = false } = {}) {
    this.log.push(text);
    if (this.log.length > 40) this.log.shift();
    if (!this.enabled || !this.available) return false;
    try {
      if (interrupt) speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'en-US';
      u.rate = 1.05;
      speechSynthesis.speak(u);
      return true;
    } catch {
      return false;
    }
  }

  stop() {
    try {
      if (this.available) speechSynthesis.cancel();
    } catch {
      /* nothing to stop */
    }
  }
}

/* A distance worded for listening: "600 feet", "half a mile", "1.2 miles", "300 metres". */
export function sayDist(m, units) {
  if (units === 'imperial') {
    const ft = m * 3.28084;
    if (ft < 950) return `${Math.max(50, Math.round(ft / 50) * 50)} feet`;
    const mi = m / 1609.34;
    if (mi < 0.3) return 'a quarter mile';
    if (mi < 0.62) return 'half a mile';
    if (mi < 0.88) return 'three quarters of a mile';
    if (mi < 1.15) return 'one mile';
    return `${mi.toFixed(1)} miles`;
  }
  if (m < 950) return `${Math.max(50, Math.round(m / 50) * 50)} metres`;
  const km = m / 1000;
  return km < 1.15 ? 'one kilometre' : `${km.toFixed(1)} kilometres`;
}

export function fmtDuration(seconds) {
  const m = Math.round(seconds / 60);
  if (m < 1) return '<1 min';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

/* Long distances for the recap: whole miles or kilometres read better than feet. */
export function fmtTrip(metres, units) {
  if (units === 'imperial') {
    const mi = metres / 1609.34;
    return `${mi < 10 ? mi.toFixed(1) : Math.round(mi)} mi`;
  }
  const km = metres / 1000;
  return `${km < 10 ? km.toFixed(1) : Math.round(km)} km`;
}

/* The recap as a picture (1080 x 1350), for sharing where a link alone would be ignored. */
export function recapImage({ title, lines, footer }) {
  const c = document.createElement('canvas');
  c.width = 1080;
  c.height = 1350;
  const x = c.getContext('2d');
  x.fillStyle = '#0d1114';
  x.fillRect(0, 0, c.width, c.height);
  // the mark: a voice and the sound leaving it
  x.fillStyle = '#ffc533';
  x.beginPath();
  x.arc(150, 170, 46, 0, Math.PI * 2);
  x.fill();
  x.strokeStyle = '#f3f0e7';
  x.lineWidth = 26;
  x.lineCap = 'round';
  for (const [r, a] of [[110, 0.72], [200, 0.62]]) {
    x.beginPath();
    x.arc(150, 170, r, -a, a);
    x.stroke();
  }
  x.fillStyle = '#f3f0e7';
  x.font = '800 76px Overpass, system-ui, sans-serif';
  x.textBaseline = 'alphabetic';
  x.fillText(title, 90, 470);
  let y = 620;
  for (const [big, small] of lines) {
    x.fillStyle = '#ffc533';
    x.font = '800 120px Overpass, system-ui, sans-serif';
    x.fillText(big, 90, y);
    const w = x.measureText(big).width;
    x.fillStyle = '#8f9aa1';
    x.font = '600 46px Overpass, system-ui, sans-serif';
    x.fillText(small, 90 + w + 28, y - 8);
    y += 170;
  }
  x.fillStyle = '#8f9aa1';
  x.font = '600 40px Overpass, system-ui, sans-serif';
  x.fillText(footer, 90, 1260);
  return c;
}

/* Share through the phone's share sheet where there is one; otherwise copy to the clipboard.
   Resolves to 'shared', 'copied' or 'failed'. */
export async function shareOut({ title, text, url, canvas }) {
  try {
    if (canvas && navigator.canShare) {
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
      const file = blob && new File([blob], 'earshot-drive.png', { type: 'image/png' });
      if (file && navigator.canShare({ files: [file] })) {
        await navigator.share({ title, text, files: [file] });
        return 'shared';
      }
    }
    if (navigator.share) {
      await navigator.share({ title, text, url });
      return 'shared';
    }
  } catch (err) {
    if (err && err.name === 'AbortError') return 'failed'; // the person closed the share sheet
  }
  try {
    await navigator.clipboard.writeText([text, url].filter(Boolean).join(' '));
    return 'copied';
  } catch {
    return 'failed';
  }
}

/* A QR code as an inline SVG. Uses the small open-source generator in /vendor, loaded on first use. */
let qrLib = null;
export async function qrSvg(text) {
  if (!qrLib) {
    qrLib = new Promise((resolve, reject) => {
      if (window.qrcode) return resolve(window.qrcode);
      const s = document.createElement('script');
      s.src = 'vendor/qrcode.js';
      s.onload = () => resolve(window.qrcode);
      s.onerror = () => reject(new Error('QR code library did not load'));
      document.head.appendChild(s);
    });
  }
  const make = await qrLib;
  const qr = make(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + 2} ${r + 2}h1v1h-1z`;
  return `<svg viewBox="0 0 ${n + 4} ${n + 4}" role="img" aria-label="QR code for the invite link" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#0d1114"/></svg>`;
}

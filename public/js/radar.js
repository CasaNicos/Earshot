/*
 * The radar: you at the centre, nose up; everyone else placed where they are
 * relative to you. The lit disc is earshot. The darker band outside it shows
 * cars that are close but not yet audible.
 */
import { fmtDist, initials } from './util.js';

const C = {
  asphalt: '#0d1114',
  disc: '#141a1f',
  band: '#101519',
  grid: 'rgba(243,240,231,0.045)',
  paint: '#f3f0e7',
  dim: '#8f9aa1',
  signal: '#ffc533',
  sign: '#1fb37f',
  stop: '#ef5a5f',
};
const FONT = 'Overpass, system-ui, sans-serif';
const MONO = '"Overpass Mono", ui-monospace, monospace';

export class Radar {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.images = new Map();
    this.hits = [];
    this.hazardHits = [];
    this.w = 0;
    this.h = 0;
  }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    if (!r.width || !r.height) return;
    if (this.w === r.width && this.h === r.height && this.dpr === dpr) return;
    this.w = r.width;
    this.h = r.height;
    this.dpr = dpr;
    this.canvas.width = Math.round(r.width * dpr);
    this.canvas.height = Math.round(r.height * dpr);
  }

  _avatar(peer) {
    if (!peer.avatar) return null;
    let img = this.images.get(peer.sid);
    if (!img || img._src !== peer.avatar) {
      img = new Image();
      img._src = peer.avatar;
      img.src = peer.avatar;
      this.images.set(peer.sid, img);
    }
    return img.complete && img.naturalWidth ? img : null;
  }

  /* Which driver is under this point? (CSS pixels relative to the canvas) */
  hit(x, y) {
    let best = null;
    let bestD = 30;
    for (const h of this.hits) {
      const d = Math.hypot(h.x - x, h.y - y);
      if (d < bestD) {
        bestD = d;
        best = h.sid;
      }
    }
    return best;
  }

  /* Which road report is under this point? */
  hitHazard(x, y) {
    let best = null;
    let bestD = 26;
    for (const h of this.hazardHits) {
      const d = Math.hypot(h.x - x, h.y - y);
      if (d < bestD) {
        bestD = d;
        best = h.id;
      }
    }
    return best;
  }

  draw({ me, peers, hazards = [], range, units, now }) {
    this.resize();
    const { ctx, w, h, dpr } = this;
    if (!w) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const cx = w / 2;
    const cy = h / 2;
    const R = Math.max(60, Math.min(w / 2 - 10, h / 2 - 10)); // disc radius in px
    const view = range * 1.25; // metres at the rim; cars farther out sit on the rim until they close in
    const s = R / view; // px per metre
    const earPx = range * s;
    const hRad = (me.hd * Math.PI) / 180;

    // outer band (visible, not audible) and the earshot disc
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.fillStyle = C.band;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx, cy, earPx, 0, Math.PI * 2);
    ctx.fillStyle = C.disc;
    ctx.fill();

    // ground grid, fixed to the world so you can see yourself move and turn
    const step = range > 700 ? 250 : range > 320 ? 100 : 50;
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.clip();
    ctx.translate(cx, cy);
    ctx.rotate(-hRad);
    ctx.strokeStyle = C.grid;
    ctx.lineWidth = 1;
    const ox = ((me.x % step) + step) % step;
    const oy = ((me.y % step) + step) % step;
    ctx.beginPath();
    for (let e = -ox - Math.ceil(view / step) * step; e <= view; e += step) {
      ctx.moveTo(e * s, -R * 1.5);
      ctx.lineTo(e * s, R * 1.5);
    }
    for (let n = -oy - Math.ceil(view / step) * step; n <= view; n += step) {
      ctx.moveTo(-R * 1.5, -n * s);
      ctx.lineTo(R * 1.5, -n * s);
    }
    ctx.stroke();
    ctx.restore();

    // half-range ring, earshot ring (dashed like lane paint), rim
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(243,240,231,0.10)';
    ctx.beginPath();
    ctx.arc(cx, cy, earPx / 2, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.stroke();
    ctx.save();
    ctx.setLineDash([12, 10]);
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(243,240,231,0.55)';
    ctx.beginPath();
    ctx.arc(cx, cy, earPx, -Math.PI / 2, Math.PI * 1.5);
    ctx.stroke();
    ctx.restore();

    // ring labels
    ctx.font = `600 10px ${MONO}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const label = (text, radius, color) => {
      const y = cy + radius;
      const tw = ctx.measureText(text).width + 10;
      ctx.fillStyle = radius === earPx ? C.disc : C.disc;
      ctx.fillRect(cx - tw / 2, y - 7, tw, 14);
      ctx.fillStyle = color;
      ctx.fillText(text, cx, y + 1);
    };
    label(fmtDist(range / 2, units), earPx / 2, 'rgba(143,154,161,0.8)');
    label(`EARSHOT ${fmtDist(range, units).toUpperCase()}`, earPx, C.paint);

    // north marker on the rim
    const nx = cx + Math.sin(-hRad) * (R - 2);
    const ny = cy - Math.cos(-hRad) * (R - 2);
    ctx.fillStyle = C.asphalt;
    ctx.beginPath();
    ctx.arc(nx, ny, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = C.dim;
    ctx.font = `700 11px ${FONT}`;
    ctx.fillText('N', nx, ny + 1);

    // me
    if (me.talking) {
      for (let k = 0; k < 2; k++) {
        const ph = ((now / 900 + k * 0.5) % 1 + 1) % 1;
        ctx.strokeStyle = `rgba(255,197,51,${0.55 * (1 - ph)})`;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(cx, cy, 16 + ph * 34, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    ctx.fillStyle = me.talking ? C.signal : C.paint;
    ctx.beginPath();
    ctx.moveTo(cx, cy - 13);
    ctx.lineTo(cx + 9, cy + 10);
    ctx.lineTo(cx, cy + 5);
    ctx.lineTo(cx - 9, cy + 10);
    ctx.closePath();
    ctx.fill();

    // road reports: a warning triangle where the report is, held at the rim while it is farther out
    this.hazardHits = [];
    for (const hz of hazards) {
      let px = cx + hz.right * s;
      let py = cy - hz.fwd * s;
      const dpx = Math.hypot(px - cx, py - cy);
      if (dpx > R - 14) {
        px = cx + ((px - cx) / dpx) * (R - 14);
        py = cy + ((py - cy) / dpx) * (R - 14);
      }
      this.hazardHits.push({ id: hz.id, x: px, y: py });
      const col = hz.kind === 'crash' ? C.stop : hz.kind === 'police' ? '#5b9cf5' : C.signal;
      ctx.beginPath();
      ctx.moveTo(px, py - 13);
      ctx.lineTo(px + 13, py + 10);
      ctx.lineTo(px - 13, py + 10);
      ctx.closePath();
      ctx.fillStyle = col;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = C.asphalt;
      ctx.stroke();
      ctx.fillStyle = C.asphalt;
      ctx.font = `800 13px ${FONT}`;
      ctx.fillText('!', px, py + 3);
      ctx.font = `600 10px ${MONO}`;
      ctx.fillStyle = col;
      ctx.fillText(fmtDist(hz.dist, units), px, py + 21);
    }

    // everyone else, far ones first so near ones draw on top
    this.hits = [];
    const r = 15;
    const sorted = [...peers].sort((a, b) => b.dist - a.dist);
    const spots = sorted.map((p) => {
      let px = cx + p.right * s;
      let py = cy - p.fwd * s;
      const dpx = Math.hypot(px - cx, py - cy);
      if (dpx > R - 4) {
        px = cx + ((px - cx) / dpx) * (R - 4);
        py = cy + ((py - cy) / dpx) * (R - 4);
      }
      return { p, px, py };
    });

    // Name tags: nearest drivers choose first; each takes the first free side of its dot.
    const taken = [{ x: cx - 16, y: cy - 16, w: 32, h: 32 }, ...spots.map((sp) => ({ x: sp.px - r, y: sp.py - r, w: r * 2, h: r * 2, of: sp }))];
    const overlaps = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
    ctx.font = `700 12px ${FONT}`;
    for (const sp of [...spots].reverse()) {
      const name = sp.p.name.length > 14 ? sp.p.name.slice(0, 13) + '…' : sp.p.name;
      const tw = Math.max(ctx.measureText(name).width, 34) + 12;
      const th = 30;
      const options = [
        { x: sp.px - tw / 2, y: sp.py + r + 3 },
        { x: sp.px - tw / 2, y: sp.py - r - 3 - th },
        { x: sp.px + r + 4, y: sp.py - th / 2 },
        { x: sp.px - r - 4 - tw, y: sp.py - th / 2 },
      ];
      sp.name = name;
      sp.tag = null;
      for (const o of options) {
        const box = { x: o.x, y: o.y, w: tw, h: th };
        if (box.x < 2 || box.x + tw > w - 2 || box.y < 2 || box.y + th > h - 2) continue;
        if (taken.some((t) => t.of !== sp && overlaps(box, t))) continue;
        sp.tag = box;
        taken.push(box);
        break;
      }
    }

    for (const sp of spots) {
      const { p, px, py } = sp;
      this.hits.push({ sid: p.sid, x: px, y: py });
      const alpha = p.audible || p.sos ? 1 : 0.42;
      ctx.globalAlpha = alpha;

      if (p.sos) {
        // a driver who raised an SOS: red rings that keep pulsing, in or out of earshot
        for (let k = 0; k < 2; k++) {
          const ph = ((now / 1100 + k * 0.5) % 1 + 1) % 1;
          ctx.strokeStyle = `rgba(239,90,95,${0.9 * (1 - ph)})`;
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.arc(px, py, r + 4 + ph * 26, 0, Math.PI * 2);
          ctx.stroke();
        }
      }

      if (p.talking && p.audible && !p.muted) {
        for (let k = 0; k < 2; k++) {
          const ph = ((now / 800 + k * 0.5 + p.sid * 0.13) % 1 + 1) % 1;
          ctx.strokeStyle = `rgba(255,197,51,${0.7 * (1 - ph)})`;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(px, py, r + 3 + ph * 20, 0, Math.PI * 2);
          ctx.stroke();
        }
      }

      // direction-of-travel tick
      if (p.sp > 1) {
        const a = ((p.hd - me.hd) * Math.PI) / 180;
        ctx.save();
        ctx.translate(px, py);
        ctx.rotate(a);
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.moveTo(0, -r - 8);
        ctx.lineTo(5, -r - 1);
        ctx.lineTo(-5, -r - 1);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }

      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fillStyle = p.color;
      ctx.fill();
      const img = this._avatar(p);
      if (img) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(px, py, r - 1.5, 0, Math.PI * 2);
        ctx.clip();
        ctx.drawImage(img, px - r, py - r, r * 2, r * 2);
        ctx.restore();
      } else {
        ctx.fillStyle = C.asphalt;
        ctx.font = `800 12px ${FONT}`;
        ctx.fillText(initials(p.name), px, py + 1);
      }
      ctx.lineWidth = 2;
      ctx.strokeStyle = p.talking && p.audible && !p.muted ? C.signal : C.asphalt;
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.stroke();

      if (p.muted) {
        ctx.fillStyle = C.stop;
        ctx.beginPath();
        ctx.arc(px + 11, py - 11, 7, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = C.paint;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(px + 8, py - 14);
        ctx.lineTo(px + 14, py - 8);
        ctx.stroke();
      }

      // name and distance, where there was room (a crowded dot keeps just its initials)
      if (sp.tag) {
        const t = sp.tag;
        const mx = t.x + t.w / 2;
        ctx.fillStyle = 'rgba(13,17,20,0.8)';
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(t.x, t.y, t.w, t.h, 6);
        else ctx.rect(t.x, t.y, t.w, t.h);
        ctx.fill();
        ctx.font = `700 12px ${FONT}`;
        ctx.fillStyle = p.talking && p.audible && !p.muted ? C.signal : C.paint;
        ctx.fillText(sp.name, mx, t.y + 10);
        ctx.font = `500 10px ${MONO}`;
        ctx.fillStyle = C.dim;
        ctx.fillText(fmtDist(p.dist, units), mx, t.y + 22);
      }
      ctx.globalAlpha = 1;
    }
  }
}

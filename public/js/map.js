/*
 * The street map: the same drivers as the radar, drawn on real streets, nose up,
 * the way a navigation app shows the road ahead.
 *
 * The map engine is MapLibre GL (open source, in /vendor). Street data comes from
 * OpenFreeMap, a free public tile service: it sees which area is being looked at,
 * nothing else. If the streets cannot be fetched the drivers are still drawn, on a
 * plain background.
 */
import { esc, initials, fmtDist } from './util.js';

const STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';
const M_PER_DEG_LAT = 110540;
const mPerDegLon = (lat) => 111320 * Math.cos((lat * Math.PI) / 180);

/* The Test Track is a made-up road, so its map needs a backdrop: the Las Vegas Strip. */
export const SHOWCASE = { lat: 36.1147, lon: -115.1728, name: 'Las Vegas' };

let libPromise = null;
function loadLib() {
  if (!libPromise) {
    libPromise = new Promise((resolve, reject) => {
      if (window.maplibregl) return resolve(window.maplibregl);
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = 'vendor/maplibre-gl.css';
      document.head.appendChild(css);
      const s = document.createElement('script');
      s.src = 'vendor/maplibre-gl.js';
      s.onload = () => (window.maplibregl ? resolve(window.maplibregl) : reject(new Error('map library did not start')));
      s.onerror = () => reject(new Error('map library did not load'));
      document.head.appendChild(s);
    });
  }
  return libPromise;
}

function ring(lat, lon, radius) {
  const pts = [];
  for (let i = 0; i <= 72; i++) {
    const a = (i / 72) * Math.PI * 2;
    pts.push([lon + (Math.sin(a) * radius) / mPerDegLon(lat), lat + (Math.cos(a) * radius) / M_PER_DEG_LAT]);
  }
  return { type: 'Feature', geometry: { type: 'Polygon', coordinates: [pts] }, properties: {} };
}

export class MapView {
  constructor(el) {
    this.el = el;
    this.map = null;
    this.gl = null;
    this.peers = new Map(); // sid -> { marker, el }
    this.hazards = new Map(); // id -> { marker, el }
    this.me = null;
    this.streets = 'loading'; // 'loading' | 'ok' | 'none'
    this.onPeer = null;
    this.onHazard = null;
    this.lastRing = '';
  }

  /* Start the map. Rejects if this device cannot draw one (no WebGL, library missing). */
  async open() {
    if (this.map) return;
    const gl = await loadLib();
    this.gl = gl;
    const map = new gl.Map({
      container: this.el,
      style: { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#11161a' } }] },
      center: [SHOWCASE.lon, SHOWCASE.lat],
      zoom: 16,
      pitch: 48,
      interactive: false, // the map follows the driver; nothing to drag while driving
      attributionControl: false,
      fadeDuration: 0,
    });
    map.addControl(new gl.AttributionControl({ compact: true }), 'top-left');
    // start folded to its (i) button: the credit is one tap away and the road stays clear
    const credit = this.el.querySelector('.maplibregl-ctrl-attrib');
    if (credit) {
      credit.classList.remove('maplibregl-compact-show');
      credit.removeAttribute('open');
    }
    this.map = map;
    const meEl = document.createElement('div');
    meEl.className = 'mk-me';
    meEl.innerHTML = '<svg viewBox="0 0 24 28" width="30" height="35" aria-label="You"><path d="M12 1l10 25-10-6-10 6z" fill="#ffc533" stroke="#0d1114" stroke-width="1.5"/></svg>';
    this.me = new gl.Marker({ element: meEl }).setLngLat([SHOWCASE.lon, SHOWCASE.lat]).addTo(map);
    fetch(STYLE_URL)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('style ' + r.status))))
      .then((style) => {
        if (this.map !== map) return;
        map.setStyle(style);
        this.streets = 'ok';
        this.lastRing = '';
      })
      .catch(() => {
        this.streets = 'none';
      });
  }

  close() {
    if (!this.map) return;
    this.map.remove();
    this.map = null;
    this.peers.clear();
    this.hazards.clear();
    this.me = null;
    this.lastRing = '';
    this.streets = 'loading';
    this.span = 0;
  }

  resize() {
    if (this.map) this.map.resize();
  }

  _ring(lat, lon, range) {
    const map = this.map;
    if (!map.isStyleLoaded()) return;
    const key = `${lat.toFixed(5)},${lon.toFixed(5)},${range}`;
    const data = ring(lat, lon, range);
    const src = map.getSource('earshot');
    if (!src) {
      map.addSource('earshot', { type: 'geojson', data });
      map.addLayer({ id: 'earshot-fill', type: 'fill', source: 'earshot', paint: { 'fill-color': '#ffc533', 'fill-opacity': 0.06 } });
      map.addLayer({ id: 'earshot-line', type: 'line', source: 'earshot', paint: { 'line-color': '#f3f0e7', 'line-width': 2, 'line-opacity': 0.7, 'line-dasharray': [3, 2] } });
    } else if (key !== this.lastRing) src.setData(data);
    this.lastRing = key;
  }

  /* me: { lat, lon, hd }; peers and hazards carry east/north metres from me. */
  update({ me, peers, hazards, range, units }) {
    const map = this.map;
    if (!map) return;
    const kx = mPerDegLon(me.lat);
    const h = this.el.clientHeight || 400;
    const w = this.el.clientWidth || 360;
    // Show as much road as the drivers in view need: close in when they are near (a convoy
    // bunched at a light), out to a little past earshot when someone is far off.
    let reach = 0;
    for (const p of peers) reach = Math.max(reach, p.dist);
    const want = Math.max(140, Math.min(range * 1.35, peers.length ? reach * 1.45 : range * 1.35));
    this.span = this.span ? this.span + (want - this.span) * 0.04 : want; // ease, so the map does not pump
    const mpp = this.span / (Math.min(w, h) * 0.5);
    const zoom = Math.max(11, Math.min(19, Math.log2((78271.517 * Math.cos((me.lat * Math.PI) / 180)) / mpp)));
    map.jumpTo({ center: [me.lon, me.lat], bearing: me.hd, zoom, padding: { top: Math.round(h * 0.1), bottom: 0, left: 0, right: 0 } });
    this.me.setLngLat([me.lon, me.lat]);
    this._ring(me.lat, me.lon, range);

    const seen = new Set();
    for (const p of peers) {
      seen.add(p.sid);
      let m = this.peers.get(p.sid);
      if (!m) {
        const el = document.createElement('button');
        el.className = 'mk';
        el.onclick = () => this.onPeer && this.onPeer(p.sid);
        // anchored so the round face, not the name under it, sits on the driver's position
        m = { el, marker: new this.gl.Marker({ element: el, anchor: 'top', offset: [0, -17] }).setLngLat([me.lon, me.lat]).addTo(map), key: '' };
        this.peers.set(p.sid, m);
      }
      const key = `${p.name}|${p.color}|${p.avatar ? 1 : 0}|${p.audible}|${p.talking && p.audible && !p.muted}|${p.muted}|${Boolean(p.sos)}|${fmtDist(p.dist, units)}`;
      if (key !== m.key) {
        m.key = key;
        m.el.className = `mk${p.audible ? '' : ' is-far'}${p.talking && p.audible && !p.muted ? ' is-talking' : ''}${p.muted ? ' is-muted' : ''}${p.sos ? ' is-sos' : ''}`;
        const face = p.avatar ? `background-image:url('${p.avatar}')` : `background:${esc(p.color || '#ffc533')}`;
        m.el.innerHTML = `<span class="mk-dot" style="${face}">${p.avatar ? '' : esc(initials(p.name))}</span><span class="mk-tag"><b>${esc(p.name.length > 14 ? p.name.slice(0, 13) + '…' : p.name)}</b><i>${fmtDist(p.dist, units)}</i></span>`;
        m.el.setAttribute('aria-label', `${p.name}, ${fmtDist(p.dist, units)}`);
      }
      m.marker.setLngLat([me.lon + p.de / kx, me.lat + p.dn / M_PER_DEG_LAT]);
    }
    for (const [sid, m] of this.peers) {
      if (!seen.has(sid)) {
        m.marker.remove();
        this.peers.delete(sid);
      }
    }

    const seenHz = new Set();
    for (const hz of hazards) {
      seenHz.add(hz.id);
      let m = this.hazards.get(hz.id);
      if (!m) {
        const el = document.createElement('button');
        el.className = `mk-hz is-${hz.kind}`;
        el.innerHTML = '<svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true"><path d="M12 3 1.5 21h21z" fill="currentColor" stroke="#0d1114" stroke-width="1.6" stroke-linejoin="round"/><path d="M12 9.5v5M12 17.3v.2" stroke="#0d1114" stroke-width="2.2" stroke-linecap="round"/></svg>';
        el.setAttribute('aria-label', 'Road report');
        el.onclick = () => this.onHazard && this.onHazard(hz.id);
        m = { el, marker: new this.gl.Marker({ element: el }).setLngLat([me.lon, me.lat]).addTo(map) };
        this.hazards.set(hz.id, m);
      }
      m.marker.setLngLat([me.lon + hz.e / kx, me.lat + hz.n / M_PER_DEG_LAT]);
    }
    for (const [id, m] of this.hazards) {
      if (!seenHz.has(id)) {
        m.marker.remove();
        this.hazards.delete(id);
      }
    }
  }
}

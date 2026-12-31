/*
 * Where am I, and which way am I pointing?
 *
 *  SimSource - the Test Track: a virtual car you steer with the on-screen stick
 *              (or the arrow keys). Lets several phones in one room "drive apart".
 *  GpsSource - the real thing. Direction comes from GPS course while moving,
 *              because a phone in a cup holder can point anywhere; the compass
 *              is only used when stopped.
 *
 * Both expose: x, y (metres east/north of where you started, for drawing),
 * hd (degrees clockwise from north), sp (m/s) and payload() for the server.
 */
const rad = (d) => (d * Math.PI) / 180;

export class SimSource {
  constructor() {
    this.kind = 'sim';
    const a = Math.random() * Math.PI * 2;
    const r = 30 + Math.random() * 60;
    this.x = Math.sin(a) * r;
    this.y = Math.cos(a) * r;
    this.hd = Math.round(Math.random() * 360);
    this.sp = 0;
    this.steer = 0; // -1..1
    this.throttle = 0; // -1..1
    this.auto = false;
    this.ready = true;
    this.accuracy = 0;
    this.note = '';
  }

  async start() {}

  stop() {}

  update(dt) {
    let steer = this.steer;
    let throttle = this.throttle;
    if (this.auto && Math.abs(steer) < 0.05 && Math.abs(throttle) < 0.05) {
      // auto-drive: a steady lap, about 240 m across
      throttle = 0.42;
      steer = 0.085;
    }
    const target = throttle >= 0 ? throttle * 30 : throttle * 8;
    const accel = Math.abs(target) < Math.abs(this.sp) ? 9 : 5;
    const dv = target - this.sp;
    this.sp += Math.sign(dv) * Math.min(Math.abs(dv), accel * dt);
    this.hd = (this.hd + steer * 65 * dt + 360) % 360;
    this.x += Math.sin(rad(this.hd)) * this.sp * dt;
    this.y += Math.cos(rad(this.hd)) * this.sp * dt;
  }

  payload() {
    return { t: 'pos', x: Math.round(this.x * 10) / 10, y: Math.round(this.y * 10) / 10, hd: Math.round(this.hd), sp: Math.round(Math.abs(this.sp) * 10) / 10 };
  }
}

export class GpsSource {
  constructor() {
    this.kind = 'gps';
    this.x = 0;
    this.y = 0;
    this.hd = 0;
    this.sp = 0;
    this.ready = false;
    this.accuracy = null;
    this.note = 'Waiting for GPS…';
    this.lat = null;
    this.lon = null;
    this._origin = null;
    this._compass = null;
    this._fixAt = 0;
    this.fixSeq = 0; // goes up with every new GPS fix
  }

  async start() {
    if (!navigator.geolocation) {
      this.note = 'This browser has no location access.';
      throw new Error(this.note);
    }
    // Compass (only used when stopped). iOS needs a tap-time permission request.
    try {
      const DOE = window.DeviceOrientationEvent;
      if (DOE && typeof DOE.requestPermission === 'function') await DOE.requestPermission();
    } catch {
      /* compass is optional */
    }
    this._onOrient = (e) => {
      let h = null;
      if (typeof e.webkitCompassHeading === 'number') h = e.webkitCompassHeading;
      else if (e.absolute && typeof e.alpha === 'number') h = 360 - e.alpha;
      if (h == null || Number.isNaN(h)) return;
      const tilt = (screen.orientation && screen.orientation.angle) || 0;
      this._compass = (h + tilt + 360) % 360;
    };
    window.addEventListener('deviceorientationabsolute', this._onOrient);
    window.addEventListener('deviceorientation', this._onOrient);

    this._watch = navigator.geolocation.watchPosition(
      (pos) => {
        const c = pos.coords;
        this.lat = c.latitude;
        this.lon = c.longitude;
        this.accuracy = c.accuracy;
        this.sp = Number.isFinite(c.speed) && c.speed != null ? Math.max(0, c.speed) : 0;
        if (this.sp > 1.5 && Number.isFinite(c.heading) && c.heading != null) this._course = c.heading;
        if (!this._origin) this._origin = { lat: c.latitude, lon: c.longitude };
        this._gx = (c.longitude - this._origin.lon) * 111320 * Math.cos(rad(this._origin.lat));
        this._gy = (c.latitude - this._origin.lat) * 110540;
        this._fixAt = performance.now();
        this.fixSeq++;
        this.ready = true;
        this.note = c.accuracy > 40 ? `GPS is rough (±${Math.round(c.accuracy)} m)` : '';
      },
      (err) => {
        this.note = err.code === 1 ? 'Location permission was denied.' : 'No GPS signal yet…';
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 },
    );
  }

  stop() {
    if (this._watch != null) navigator.geolocation.clearWatch(this._watch);
    window.removeEventListener('deviceorientationabsolute', this._onOrient);
    window.removeEventListener('deviceorientation', this._onOrient);
  }

  update(dt) {
    if (!this.ready) return;
    // Heading: GPS course while moving, compass when stopped, otherwise keep the last one.
    let target = this.hd;
    if (this.sp > 1.5 && this._course != null) target = this._course;
    else if (this._compass != null) target = this._compass;
    const diff = ((target - this.hd + 540) % 360) - 180;
    this.hd = (this.hd + diff * Math.min(1, dt * 4) + 360) % 360;
    // Position for drawing: glide between one-per-second fixes.
    const ahead = Math.min(1.2, (performance.now() - this._fixAt) / 1000) * this.sp;
    const tx = this._gx + Math.sin(rad(this.hd)) * ahead;
    const ty = this._gy + Math.cos(rad(this.hd)) * ahead;
    const k = Math.min(1, dt * 5);
    this.x += (tx - this.x) * k;
    this.y += (ty - this.y) * k;
  }

  /* Where the map should draw us: the smoothed position, as latitude and longitude. */
  get place() {
    if (!this._origin) return null;
    return { lat: this._origin.lat + this.y / 110540, lon: this._origin.lon + this.x / (111320 * Math.cos(rad(this._origin.lat))) };
  }

  payload() {
    if (!this.ready) return null;
    return { t: 'pos', lat: this.lat, lon: this.lon, hd: Math.round(this.hd), sp: Math.round(this.sp * 10) / 10, acc: Math.round(this.accuracy || 0) };
  }
}

// Geolocation, compass heading, screen wake lock and track recording.
import { db, uid } from './db.js';
import { haversine } from './georef.js';

class Emitter {
  constructor() { this.handlers = new Set(); }
  on(fn) { this.handlers.add(fn); return () => this.handlers.delete(fn); }
  emit(v) { for (const fn of this.handlers) { try { fn(v); } catch (e) { console.error(e); } } }
}

// ---------- location ----------
export const location = {
  current: null,
  error: null,
  watching: false,
  changes: new Emitter(),
  _id: null,

  start() {
    if (this.watching || !('geolocation' in navigator)) return;
    this.watching = true;
    this._id = navigator.geolocation.watchPosition(
      pos => {
        const c = pos.coords;
        this.error = null;
        this.current = {
          lat: c.latitude, lon: c.longitude, accuracy: c.accuracy,
          alt: c.altitude, altAccuracy: c.altitudeAccuracy,
          speed: c.speed, course: c.heading, time: pos.timestamp, stale: false,
        };
        this.changes.emit(this.current);
      },
      err => {
        this.error = err;
        if (this.current) this.current.stale = true;
        this.changes.emit(this.current);
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 30000 },
    );
    // Mark the fix stale if it stops updating.
    this._staleTimer = setInterval(() => {
      if (this.current && !this.current.stale && Date.now() - this.current.time > 60000) {
        this.current.stale = true;
        this.changes.emit(this.current);
      }
    }, 10000);
  },

  stop() {
    if (this._id != null) navigator.geolocation.clearWatch(this._id);
    clearInterval(this._staleTimer);
    this._id = null;
    this.watching = false;
  },
};

// ---------- compass ----------
export const compass = {
  heading: null,
  changes: new Emitter(),
  enabled: false,

  // Must be called from a user gesture on iOS.
  async enable() {
    if (this.enabled) return true;
    const DOE = globalThis.DeviceOrientationEvent;
    if (!DOE) return false;
    if (typeof DOE.requestPermission === 'function') {
      try { if ((await DOE.requestPermission()) !== 'granted') return false; } catch { return false; }
    }
    const handler = e => {
      let h = null;
      if (typeof e.webkitCompassHeading === 'number') h = e.webkitCompassHeading; // iOS, true north
      else if (e.absolute && e.alpha != null) h = (360 - e.alpha) % 360;          // Android
      if (h == null) return;
      const screenAngle = screen.orientation?.angle ?? globalThis.orientation ?? 0;
      h = (h + screenAngle + 360) % 360;
      // light smoothing across the 0/360 seam
      if (this.heading != null) {
        let d = h - this.heading;
        if (d > 180) d -= 360; else if (d < -180) d += 360;
        h = (this.heading + d * 0.3 + 360) % 360;
      }
      this.heading = h;
      this.changes.emit(h);
    };
    if ('ondeviceorientationabsolute' in globalThis) addEventListener('deviceorientationabsolute', handler);
    else addEventListener('deviceorientation', handler);
    this.enabled = true;
    return true;
  },
};

// ---------- wake lock (keeps GPS alive while recording; browsers pause background pages) ----------
const wake = {
  lock: null, want: false,
  async acquire() {
    this.want = true;
    try { this.lock = await navigator.wakeLock?.request('screen'); } catch { this.lock = null; }
  },
  async release() {
    this.want = false;
    try { await this.lock?.release(); } catch { /* ignore */ }
    this.lock = null;
  },
};
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && wake.want && (!wake.lock || wake.lock.released)) wake.acquire();
});

// ---------- track recorder ----------
const TRACK_COLORS = ['#e0262b', '#7b2ff7', '#f08c00', '#0a8f3c', '#d6336c', '#1971c2'];
const ACTIVE_KEY = 'openmap.activeTrack';

export const recorder = {
  track: null,
  state: 'idle',            // idle | recording | paused
  changes: new Emitter(),
  settings: { maxAccuracy: 50, minDistance: 5 },
  _unsub: null,
  _saveTimer: null,

  async start(name) {
    if (this.track) await this.stop();
    const n = (await db.all('tracks')).length;
    this.track = {
      id: uid(), name: name || `Track ${new Date().toLocaleString()}`,
      created: Date.now(), color: TRACK_COLORS[n % TRACK_COLORS.length],
      points: [], breaks: [], distance: 0,
    };
    await db.put('tracks', this.track);
    localStorage.setItem(ACTIVE_KEY, this.track.id);
    this._resume();
  },

  _resume() {
    this.state = 'recording';
    location.start();
    wake.acquire();
    this._unsub?.();
    this._unsub = location.changes.on(loc => this._add(loc));
    if (location.current && !location.current.stale) this._add(location.current);
    this.changes.emit(this);
  },

  pause() {
    if (this.state !== 'recording') return;
    this.state = 'paused';
    this._unsub?.(); this._unsub = null;
    wake.release();
    if (this.track.points.length) this.track.breaks.push(this.track.points.length);
    this._save(true);
    this.changes.emit(this);
  },

  resume() { if (this.state === 'paused') this._resume(); },

  async stop() {
    if (!this.track) return null;
    this._unsub?.(); this._unsub = null;
    wake.release();
    const t = this.track;
    t.breaks = t.breaks.filter(i => i > 0 && i < t.points.length);
    await this._save(true);
    localStorage.removeItem(ACTIVE_KEY);
    this.track = null;
    this.state = 'idle';
    this.changes.emit(this);
    return t;
  },

  // Re-attach to a track that was being recorded when the page was closed or reloaded.
  async restore() {
    const id = localStorage.getItem(ACTIVE_KEY);
    if (!id) return;
    const t = await db.get('tracks', id);
    if (!t) { localStorage.removeItem(ACTIVE_KEY); return; }
    this.track = t;
    this.state = 'paused';
    if (t.points.length) t.breaks.push(t.points.length);
    this.changes.emit(this);
  },

  _add(loc) {
    if (!loc || loc.stale || this.state !== 'recording') return;
    if (loc.accuracy > this.settings.maxAccuracy) return;
    const pts = this.track.points;
    const last = pts[pts.length - 1];
    if (last) {
      if (loc.time <= last[3]) return;
      const d = haversine(last[0], last[1], loc.lat, loc.lon);
      if (d < Math.max(this.settings.minDistance, loc.accuracy * 0.5)) return;
      const segStart = this.track.breaks.includes(pts.length);
      if (!segStart) this.track.distance += d;
    }
    pts.push([loc.lat, loc.lon, loc.alt ?? null, loc.time, Math.round(loc.accuracy)]);
    this._save();
    this.changes.emit(this);
  },

  _save(now = false) {
    clearTimeout(this._saveTimer);
    const run = () => this.track && db.put('tracks', this.track);
    if (now) return run();
    this._saveTimer = setTimeout(run, 3000);
  },
};

// Persist promptly if the page is being hidden (app switch / lock screen).
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && recorder.track) recorder._save(true);
});

export function newWaypoint({ lat, lon, ele = null, name, note = '' }) {
  return { id: uid(), name: name || 'Waypoint', note, lat, lon, ele, time: Date.now(), color: '#1f6feb' };
}

export function trackStats(t) {
  const pts = t.points;
  if (!pts.length) return { distance: 0, duration: 0, gain: 0 };
  // Elevation gain with a 3 m hysteresis to ignore GPS altitude noise.
  let gain = 0, ref = null;
  for (const p of pts) {
    const e = p[2];
    if (e == null) continue;
    if (ref == null || e < ref) ref = e;
    else if (e - ref > 3) { gain += e - ref; ref = e; }
  }
  return { distance: t.distance || 0, duration: pts[pts.length - 1][3] - pts[0][3], gain };
}

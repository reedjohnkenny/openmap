// Canvas map viewer: pan / pinch-zoom over a pre-rendered base bitmap, with sharp
// on-demand pdf.js rendering of the visible area once the view settles, plus overlays
// (tracks, waypoints, GPS position).
//
// Coordinate spaces
//   display (D): pdf.js viewport at scale 1 (page rotation applied), units = PDF points
//   screen  (S): CSS pixels in the canvas.   S = D * scale + offset

const TAU = Math.PI * 2;

export class MapViewer {
  constructor(canvas, { onLongPress, onTap, onViewChange, onUserPan } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.cb = { onLongPress, onTap, onViewChange, onUserPan };
    this.scale = 1; this.ox = 0; this.oy = 0;
    this.map = null;
    this.overlay = { tracks: [], waypoints: [], location: null, heading: null, selected: null };
    this.detail = null;      // { canvas, scale, ox, oy }
    this.renderTask = null;
    this.projCache = new Map();
    this.pointers = new Map();
    this.dirty = true;
    this._bind();
    this._resize();
    this._loop = this._loop.bind(this);
    this._raf = requestAnimationFrame(this._loop);
  }

  // map: { W, H, image (ImageBitmap|HTMLImageElement), getPage: async () => pdf.js page|null,
  //        project(lat,lon)->[Dx,Dy]|null, unproject(Dx,Dy)->[lat,lon]|null, neatline: [[Dx,Dy]] }
  setMap(map) {
    this._cancelRender();
    this.map = map;
    this.detail = null;
    this.projCache.clear();
    this.fit();
  }

  setOverlay(patch) {
    Object.assign(this.overlay, patch);
    this.invalidate();
  }

  invalidate() { this.dirty = true; }

  destroy() {
    cancelAnimationFrame(this._raf);
    this._cancelRender();
    this._ro?.disconnect();
    for (const [el, ev, fn, opt] of this._listeners) el.removeEventListener(ev, fn, opt);
  }

  // ----- camera -----
  get width() { return this.canvas.clientWidth; }
  get height() { return this.canvas.clientHeight; }

  fitScale() {
    if (!this.map) return 1;
    return Math.min(this.width / this.map.W, this.height / this.map.H);
  }

  fit() {
    if (!this.map) return;
    this.scale = this.fitScale();
    this.ox = (this.width - this.map.W * this.scale) / 2;
    this.oy = (this.height - this.map.H * this.scale) / 2;
    this._changed();
  }

  centerOn(dx, dy, scale = this.scale) {
    this.scale = this._clampScale(scale);
    this.ox = this.width / 2 - dx * this.scale;
    this.oy = this.height / 2 - dy * this.scale;
    this._changed();
  }

  centerLatLon(lat, lon, scale) {
    const d = this.map?.project(lat, lon);
    if (d) this.centerOn(d[0], d[1], scale ?? this.scale);
    return !!d;
  }

  zoomBy(factor, sx = this.width / 2, sy = this.height / 2) {
    const ns = this._clampScale(this.scale * factor);
    const k = ns / this.scale;
    this.ox = sx - (sx - this.ox) * k;
    this.oy = sy - (sy - this.oy) * k;
    this.scale = ns;
    this._changed();
  }

  _clampScale(s) {
    const f = this.fitScale();
    return Math.max(f * 0.5, Math.min(f * 64, s));
  }

  toScreen(dx, dy) { return [dx * this.scale + this.ox, dy * this.scale + this.oy]; }
  toDisplay(sx, sy) { return [(sx - this.ox) / this.scale, (sy - this.oy) / this.scale]; }
  screenToLatLon(sx, sy) { return this.map?.unproject(...this.toDisplay(sx, sy)) ?? null; }
  latLonToScreen(lat, lon) { const d = this.map?.project(lat, lon); return d ? this.toScreen(d[0], d[1]) : null; }
  centerLatLonNow() { return this.screenToLatLon(this.width / 2, this.height / 2); }

  _changed() {
    this.dirty = true;
    this._scheduleDetail();
    this.cb.onViewChange?.();
  }

  // ----- input -----
  _bind() {
    const c = this.canvas;
    this._listeners = [];
    const on = (el, ev, fn, opt) => { el.addEventListener(ev, fn, opt); this._listeners.push([el, ev, fn, opt]); };
    on(c, 'pointerdown', e => this._down(e));
    on(c, 'pointermove', e => this._move(e));
    on(c, 'pointerup', e => this._up(e));
    on(c, 'pointercancel', e => this._up(e, true));
    on(c, 'wheel', e => {
      e.preventDefault();
      const r = c.getBoundingClientRect();
      this.zoomBy(Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0015)), e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });
    on(c, 'contextmenu', e => e.preventDefault());
    this._ro = new ResizeObserver(() => this._resize());
    this._ro.observe(c);
  }

  _pt(e) { const r = this.canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }

  _down(e) {
    this.canvas.setPointerCapture?.(e.pointerId);
    const p = this._pt(e);
    this.pointers.set(e.pointerId, p);
    if (this.pointers.size === 1) {
      this.gesture = { start: p, moved: false, t: performance.now() };
      clearTimeout(this.longTimer);
      this.longTimer = setTimeout(() => {
        if (this.gesture && !this.gesture.moved && this.pointers.size === 1) {
          this.gesture.long = true;
          navigator.vibrate?.(30);
          this.cb.onLongPress?.(...p);
        }
      }, 600);
    } else {
      clearTimeout(this.longTimer);
      if (this.gesture) this.gesture.moved = true;
      this.pinch = this._pinchState();
    }
  }

  _pinchState() {
    const [a, b] = [...this.pointers.values()];
    return { dist: Math.hypot(a[0] - b[0], a[1] - b[1]), mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] };
  }

  _move(e) {
    if (!this.pointers.has(e.pointerId)) return;
    const prev = this.pointers.get(e.pointerId);
    const p = this._pt(e);
    this.pointers.set(e.pointerId, p);
    if (this.pointers.size === 1) {
      if (this.gesture && !this.gesture.moved && Math.hypot(p[0] - this.gesture.start[0], p[1] - this.gesture.start[1]) > 8) {
        this.gesture.moved = true;
        clearTimeout(this.longTimer);
      }
      if (this.gesture?.moved) {
        this.ox += p[0] - prev[0];
        this.oy += p[1] - prev[1];
        this.cb.onUserPan?.();
        this._changed();
      }
    } else if (this.pointers.size === 2 && this.pinch) {
      const now = this._pinchState();
      this.ox += now.mid[0] - this.pinch.mid[0];
      this.oy += now.mid[1] - this.pinch.mid[1];
      this.zoomBy(now.dist / (this.pinch.dist || 1), now.mid[0], now.mid[1]);
      this.pinch = now;
      this.cb.onUserPan?.();
    }
  }

  _up(e, cancelled) {
    const p = this.pointers.get(e.pointerId);
    this.pointers.delete(e.pointerId);
    clearTimeout(this.longTimer);
    if (this.pointers.size < 2) this.pinch = null;
    if (this.pointers.size === 1) {
      // Continue panning with the remaining finger without a jump.
      this.gesture = { start: [...this.pointers.values()][0], moved: true };
      return;
    }
    if (this.pointers.size === 0 && this.gesture && p && !cancelled) {
      const g = this.gesture;
      if (!g.moved && !g.long) {
        const now = performance.now();
        if (this.lastTap && now - this.lastTap.t < 300 && Math.hypot(p[0] - this.lastTap.p[0], p[1] - this.lastTap.p[1]) < 30) {
          clearTimeout(this.tapTimer);
          this.lastTap = null;
          this.zoomBy(2, p[0], p[1]);
        } else {
          this.lastTap = { t: now, p };
          this.tapTimer = setTimeout(() => this.cb.onTap?.(...p), 260);
        }
      }
      this.gesture = null;
    }
  }

  _resize() {
    const dpr = window.devicePixelRatio || 1;
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    const oldW = this._w, oldH = this._h;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.dpr = dpr; this._w = w; this._h = h;
    if (this.map && oldW) { this.ox += (w - oldW) / 2; this.oy += (h - oldH) / 2; }
    this._changed();
  }

  // ----- sharp detail rendering -----
  _scheduleDetail() {
    clearTimeout(this.detailTimer);
    this._cancelRender();
    this.detailTimer = setTimeout(() => this._renderDetail(), 220);
  }

  _cancelRender() {
    if (this.renderTask) { try { this.renderTask.cancel(); } catch { /* ignore */ } this.renderTask = null; }
  }

  async _renderDetail() {
    const map = this.map;
    if (!map?.getPage) return;
    const baseScale = map.image.width / map.W;           // base bitmap pixels per display unit
    const dpr = Math.min(this.dpr, 2);                     // >2x is invisible on a map but costs a lot
    const want = this.scale * dpr;                         // device pixels per display unit
    if (want <= baseScale * 1.15) { this.detail = null; this.dirty = true; return; }
    const page = await map.getPage();
    if (!page || map !== this.map) return;
    const cam = { scale: this.scale, ox: this.ox, oy: this.oy, dpr };
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(this.width * dpr);
    canvas.height = Math.round(this.height * dpr);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const viewport = page.getViewport({ scale: want, offsetX: cam.ox * dpr, offsetY: cam.oy * dpr });
    this._cancelRender();
    const task = page.render({ canvasContext: ctx, viewport });
    this.renderTask = task;
    try {
      await task.promise;
    } catch {
      return; // cancelled
    }
    if (this.renderTask !== task) return;
    this.renderTask = null;
    if (this.detail?.canvas) { this.detail.canvas.width = this.detail.canvas.height = 0; }
    this.detail = { canvas, ...cam };
    this.dirty = true;
  }

  // ----- drawing -----
  _loop() {
    this._raf = requestAnimationFrame(this._loop);
    if (!this.dirty) return;
    this.dirty = false;
    this._draw();
  }

  _projected(track) {
    // Cache display-space coordinates per track; extend incrementally while recording.
    let c = this.projCache.get(track.id);
    if (!c || c.n > track.points.length) c = { n: 0, pts: [] };
    for (let i = c.n; i < track.points.length; i++) {
      const [lat, lon] = track.points[i];
      if (i > 0 && track.breaks?.includes(i)) c.pts.push(null); // pen up between segments
      c.pts.push(this.map.project(lat, lon));
    }
    c.n = track.points.length;
    this.projCache.set(track.id, c);
    return c.pts;
  }

  _draw() {
    const { ctx, dpr } = this;
    const W = this.canvas.width, H = this.canvas.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#d6d3cc';
    ctx.fillRect(0, 0, W, H);
    if (!this.map) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    // base bitmap
    const { W: mw, H: mh, image } = this.map;
    ctx.drawImage(image, this.ox, this.oy, mw * this.scale, mh * this.scale);

    // sharp detail layer (possibly from a slightly different camera while moving)
    const d = this.detail;
    if (d) {
      const k = this.scale / d.scale;
      ctx.drawImage(d.canvas, (0 - d.ox) * k + this.ox, (0 - d.oy) * k + this.oy,
        (d.canvas.width / d.dpr) * k, (d.canvas.height / d.dpr) * k);
    }

    // tracks
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    for (const t of this.overlay.tracks) {
      if (t.hidden || !t.points?.length) continue;
      const pts = this._projected(t);
      const path = new Path2D();
      let pen = false;
      for (const p of pts) {
        if (!p) { pen = false; continue; }
        const x = p[0] * this.scale + this.ox, y = p[1] * this.scale + this.oy;
        if (pen) path.lineTo(x, y); else { path.moveTo(x, y); pen = true; }
      }
      ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineWidth = 7; ctx.stroke(path);
      ctx.strokeStyle = t.color || '#e0262b'; ctx.lineWidth = 4; ctx.stroke(path);
    }

    // waypoints
    for (const w of this.overlay.waypoints) {
      if (w.hidden) continue;
      const s = this.latLonToScreen(w.lat, w.lon);
      if (!s) continue;
      this._pin(s[0], s[1], w.color || '#1f6feb', this.overlay.selected === w.id);
      if (this.scale > this.fitScale() * 1.5 || this.overlay.selected === w.id) {
        ctx.font = '600 12px system-ui, sans-serif';
        ctx.lineWidth = 3; ctx.strokeStyle = '#fff'; ctx.fillStyle = '#111';
        ctx.strokeText(w.name, s[0] + 10, s[1] - 18); ctx.fillText(w.name, s[0] + 10, s[1] - 18);
      }
    }

    // GPS location
    const loc = this.overlay.location;
    if (loc) {
      const s = this.latLonToScreen(loc.lat, loc.lon);
      const s2 = this.latLonToScreen(loc.lat + loc.accuracy / 111320, loc.lon);
      if (s) {
        if (s2) {
          const r = Math.hypot(s2[0] - s[0], s2[1] - s[1]);
          if (r > 12) {
            ctx.beginPath(); ctx.arc(s[0], s[1], r, 0, TAU);
            ctx.fillStyle = 'rgba(26,115,232,0.12)'; ctx.fill();
            ctx.strokeStyle = 'rgba(26,115,232,0.4)'; ctx.lineWidth = 1; ctx.stroke();
          }
        }
        const hdg = this.overlay.heading;
        if (hdg != null) {
          // Map is drawn page-up, so measure where true north points on screen here.
          const n = this.latLonToScreen(loc.lat + 0.001, loc.lon);
          const north = n ? Math.atan2(n[1] - s[1], n[0] - s[0]) : -Math.PI / 2;
          const a = north + hdg * Math.PI / 180;
          ctx.beginPath();
          ctx.moveTo(s[0], s[1]);
          ctx.arc(s[0], s[1], 38, a - 0.45, a + 0.45);
          ctx.closePath();
          const g = ctx.createRadialGradient(s[0], s[1], 4, s[0], s[1], 38);
          g.addColorStop(0, 'rgba(26,115,232,0.55)'); g.addColorStop(1, 'rgba(26,115,232,0)');
          ctx.fillStyle = g; ctx.fill();
        }
        ctx.beginPath(); ctx.arc(s[0], s[1], 9, 0, TAU); ctx.fillStyle = '#fff'; ctx.fill();
        ctx.beginPath(); ctx.arc(s[0], s[1], 6.5, 0, TAU);
        ctx.fillStyle = loc.stale ? '#8a8f98' : '#1a73e8'; ctx.fill();
      }
    }
  }

  _pin(x, y, color, selected) {
    const ctx = this.ctx;
    const r = selected ? 10 : 8;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.bezierCurveTo(x - r * 0.3, y - r * 1.2, x - r, y - r * 1.6, x - r, y - r * 2.4);
    ctx.arc(x, y - r * 2.4, r, Math.PI, 0);
    ctx.bezierCurveTo(x + r, y - r * 1.6, x + r * 0.3, y - r * 1.2, x, y);
    ctx.fillStyle = color; ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
    ctx.beginPath(); ctx.arc(x, y - r * 2.4, r * 0.38, 0, TAU); ctx.fillStyle = '#fff'; ctx.fill();
  }

  // Hit-test waypoints at a screen point; returns waypoint or null.
  hitWaypoint(sx, sy) {
    let best = null, bd = 28;
    for (const w of this.overlay.waypoints) {
      const s = this.latLonToScreen(w.lat, w.lon);
      if (!s) continue;
      const d = Math.hypot(s[0] - sx, s[1] - 18 - sy);
      if (d < bd) { bd = d; best = w; }
    }
    return best;
  }
}

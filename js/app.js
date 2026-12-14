// OpenMap — offline georeferenced PDF maps.
import { db, uid, requestPersistence, storageEstimate } from './db.js';
import { extractGeo } from './geopdf.js';
import { buildTransform, pointInPolygon, haversine, bearing, compassPoint, formatDistance, formatCoord } from './georef.js';
import { MapViewer } from './viewer.js';
import { location, compass, recorder, newWaypoint, trackStats } from './gps.js';
import { toGPX, fromGPX, saveFile } from './gpx.js';

// ---------- small helpers ----------
const $ = sel => document.querySelector(sel);
const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
const esc = s => String(s ?? '').replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]));

const ICONS = {
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>',
  more: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 0 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 0 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 0 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 0 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  locate: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.5" fill="currentColor"/><path d="M12 1v4M12 19v4M1 12h4M19 12h4"/></svg>',
  heading: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l7 19-7-4-7 4z"/></svg>',
  track: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19c3 0 3-5 6-5s2 4 5 4 3-9 5-13"/><circle cx="4" cy="19" r="1.5" fill="currentColor"/></svg>',
  stop: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
  pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 22s7-6.5 7-12a7 7 0 1 0-14 0c0 5.5 7 12 7 12z"/><circle cx="12" cy="10" r="2.5"/></svg>',
  layers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/></svg>',
};

// ---------- settings ----------
const SETTINGS_KEY = 'openmap.settings';
const settings = Object.assign(
  { coordFormat: 'dd', units: 'metric', crosshair: true, maxAccuracy: 50, minDistance: 5 },
  JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'),
);
function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  recorder.settings.maxAccuracy = settings.maxAccuracy;
  recorder.settings.minDistance = settings.minDistance;
  document.body.classList.toggle('no-crosshair', !settings.crosshair);
}
saveSettings();
const fmtDist = m => formatDistance(m, settings.units);
const fmtCoord = (lat, lon) => formatCoord(lat, lon, settings.coordFormat);
const fmtDur = ms => {
  const s = Math.floor(ms / 1000), hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  return `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
};
const fmtEle = m => (m == null ? '—' : settings.units === 'imperial' ? `${Math.round(m * 3.28084)} ft` : `${Math.round(m)} m`);

// ---------- UI primitives ----------
let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}
function busy(text) {
  $('#busy').hidden = !text;
  if (text) $('#busyText').textContent = text;
}
let sheetOnClose = null;
function openSheet(content, onClose) {
  const body = $('#sheetBody');
  body.replaceChildren(typeof content === 'string' ? h(`<div>${content}</div>`) : content);
  $('#sheetWrap').hidden = false;
  sheetOnClose = onClose || null;
  return body;
}
function closeSheet() {
  $('#sheetWrap').hidden = true;
  $('#sheetBody').replaceChildren();
  const cb = sheetOnClose; sheetOnClose = null; cb?.();
}
$('.sheet-backdrop').addEventListener('click', closeSheet);

// Map-scoped data cache (transforms are cheap to rebuild but not free).
const transforms = new Map();
function transformFor(map) {
  if (!map.geo) return null;
  if (!transforms.has(map.id)) {
    let t = null;
    try { t = buildTransform(map.geo); } catch (e) { console.warn('Georeference error', e); }
    transforms.set(map.id, t);
  }
  return transforms.get(map.id);
}
// Is the WGS84 point inside the map's neatline?  Returns {inside, distance, bearing} relative to map centre.
function relation(map, lat, lon) {
  const t = transformFor(map);
  if (!t) return null;
  const [px, py] = t.toPage(lat, lon);
  const inside = pointInPolygon([px, py], map.geo.neatline);
  const c = map.center;
  return { inside, distance: c ? haversine(lat, lon, c[0], c[1]) : null, bearing: c ? bearing(c[0], c[1], lat, lon) : null };
}

// ---------- import ----------
async function importPdf(file) {
  busy(`Reading ${file.name}…`);
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    busy('Looking for georeference…');
    const { pageIndex, geo, pageCount } = await extractGeo(bytes);
    busy('Rendering map (this can take a moment for large maps)…');
    const { openPdf, renderBase, RENDER_VERSION } = await import('./pdfrender.js');
    const pdf = await openPdf(bytes);
    const page = await pdf.getPage(pageIndex + 1);
    const r = await renderBase(page);
    const vp = r.viewport;
    pdf.loadingTask.destroy();

    const id = uid();
    const map = {
      id, name: file.name.replace(/\.pdf$/i, ''), created: Date.now(), size: file.size,
      pageIndex, pageCount, W: vp.width, H: vp.height, viewTransform: vp.transform,
      geo, thumb: r.thumb, center: null, georefMethod: null, renderVersion: RENDER_VERSION,
    };
    const t = geo ? (() => { try { return buildTransform(geo); } catch { return null; } })() : null;
    if (t) {
      const nl = geo.neatline;
      const cx = nl.reduce((s, p) => s + p[0], 0) / nl.length, cy = nl.reduce((s, p) => s + p[1], 0) / nl.length;
      map.center = t.toLatLon(cx, cy);
      map.georefMethod = t.method;
    }
    await db.put('files', { id, pdf: new Blob([bytes], { type: 'application/pdf' }), base: r.base, baseWidth: r.baseWidth, baseHeight: r.baseHeight });
    await db.put('maps', map);
    toast(t ? `Imported “${map.name}”` : `Imported “${map.name}” — no georeference found, GPS position unavailable`, 4000);
    return map;
  } catch (e) {
    console.error(e);
    toast(`Could not import ${file.name}: ${e.message || e}`, 5000);
    return null;
  } finally {
    busy(null);
  }
}

$('#importBtn').addEventListener('click', () => $('#fileInput').click());
$('#fileInput').addEventListener('change', async e => {
  const files = [...e.target.files];
  e.target.value = '';
  requestPersistence();
  let last = null;
  for (const f of files) last = (await importPdf(f)) || last;
  await renderLibrary();
  if (files.length === 1 && last) go(`#/map/${last.id}`);
});

// ---------- library ----------
const thumbURLs = new Map();
function thumbURL(map) {
  if (!map.thumb) return '';
  if (!thumbURLs.has(map.id)) thumbURLs.set(map.id, URL.createObjectURL(map.thumb));
  return thumbURLs.get(map.id);
}

async function renderLibrary() {
  const maps = (await db.all('maps')).sort((a, b) => b.created - a.created);
  const list = $('#mapList');
  list.replaceChildren();
  $('#mapsEmpty').hidden = maps.length > 0;
  const loc = location.current;
  for (const m of maps) {
    let badge = '<span class="badge nogeo">Not georeferenced</span>';
    if (m.geo && transformFor(m)) {
      badge = '<span class="badge away">Georeferenced</span>';
      if (loc) {
        const rel = relation(m, loc.lat, loc.lon);
        if (rel?.inside) badge = '<span class="badge here">● You are on this map</span>';
        else if (rel?.distance != null) badge = `<span class="badge away">${fmtDist(rel.distance)} away</span>`;
      }
    }
    const card = h(`<div class="map-card" role="button" tabindex="0">
      <img alt="" src="${thumbURL(m)}">
      <div class="meta"><div class="name">${esc(m.name)}</div>
        <div class="sub">${(m.size / 1048576).toFixed(1)} MB · ${new Date(m.created).toLocaleDateString()}</div>${badge}</div>
      <button class="card-more" aria-label="Map options">${ICONS.more}</button></div>`);
    card.querySelector('.card-more svg').setAttribute('width', 20);
    card.addEventListener('click', e => {
      if (e.target.closest('.card-more')) mapOptions(m);
      else go(`#/map/${m.id}`);
    });
    list.append(card);
  }
}

function mapOptions(m) {
  const el = h(`<div><h3>${esc(m.name)}</h3><div class="menu">
    <button data-a="open">Open map</button>
    <button data-a="rename">Rename</button>
    <button data-a="info">Georeference details</button>
    <button data-a="delete" class="danger">Delete from device</button></div></div>`);
  el.addEventListener('click', async e => {
    const a = e.target.closest('button')?.dataset.a;
    if (!a) return;
    if (a === 'open') { closeSheet(); go(`#/map/${m.id}`); }
    if (a === 'rename') {
      const name = prompt('Map name', m.name);
      if (name?.trim()) { m.name = name.trim(); await db.put('maps', m); closeSheet(); renderLibrary(); if (current?.map.id === m.id) $('#mapTitle').textContent = m.name; }
    }
    if (a === 'info') geoInfo(m);
    if (a === 'delete' && confirm(`Delete “${m.name}” from this device?`)) {
      await db.del('maps', m.id); await db.del('files', m.id);
      transforms.delete(m.id);
      closeSheet(); renderLibrary();
    }
  });
  openSheet(el);
}

function geoInfo(m) {
  const t = transformFor(m);
  const g = m.geo;
  const crs = g?.crs ? (g.crs.epsg ? `EPSG:${g.crs.epsg}` : g.crs.proj4 || (g.crs.wkt ? g.crs.wkt.slice(0, 80) + '…' : '—')) : '—';
  openSheet(h(`<div><h3>Georeference</h3><dl class="kv">
    <dt>Status</dt><dd>${t ? 'Georeferenced' : g ? 'Found but unusable' : 'None found'}</dd>
    <dt>Encoding</dt><dd>${g ? (g.kind === 'ogc' ? 'OGC GeoPDF (LGIDict)' : 'ISO 32000 geospatial (VP/Measure)') : '—'}</dd>
    <dt>CRS</dt><dd>${esc(crs)}</dd>
    <dt>Method</dt><dd>${t ? t.method + (t.method === 'projected' ? ' (rigorous)' : ' (approximate)') : '—'}</dd>
    <dt>Fit error</dt><dd>${t ? t.residual.toFixed(2) + ' pt' : '—'}</dd>
    <dt>Control pts</dt><dd>${g?.points.length ?? 0}</dd>
    <dt>Centre</dt><dd>${m.center ? fmtCoord(...m.center) : '—'}</dd>
    <dt>Page</dt><dd>${m.pageIndex + 1} of ${m.pageCount ?? '?'}</dd></dl>
    ${!g ? '<p class="note">This PDF has no embedded georeference. Export it from your GIS as a “GeoPDF” (ArcGIS: Export Map → PDF with “Export georeference information”; QGIS: Export as PDF with “Append georeference information”).</p>' : ''}</div>`));
}

// ---------- tracks & waypoints tab ----------
async function renderData() {
  const tracks = (await db.all('tracks')).sort((a, b) => b.created - a.created);
  const wpts = (await db.all('waypoints')).sort((a, b) => b.time - a.time);
  const tl = $('#trackList'); tl.replaceChildren();
  for (const t of tracks) {
    const st = trackStats(t);
    const active = recorder.track?.id === t.id;
    const row = h(`<div class="item"><span class="swatch" style="background:${t.color}"></span>
      <div class="meta"><div class="name">${esc(t.name)}${active ? ' · <span style="color:var(--rec)">recording</span>' : ''}</div>
      <div class="sub">${fmtDist(st.distance)} · ${fmtDur(st.duration)} · ${t.points.length} pts · ${new Date(t.created).toLocaleDateString()}</div></div>
      <button class="card-more">${ICONS.more}</button></div>`);
    row.querySelector('svg').setAttribute('width', 20);
    row.addEventListener('click', () => trackOptions(t));
    tl.append(row);
  }
  const wl = $('#wptList'); wl.replaceChildren();
  for (const w of wpts) {
    const row = h(`<div class="item"><span class="swatch" style="background:${w.color};border-radius:50%"></span>
      <div class="meta"><div class="name">${esc(w.name)}</div><div class="sub">${fmtCoord(w.lat, w.lon)}</div></div>
      <button class="card-more">${ICONS.more}</button></div>`);
    row.querySelector('svg').setAttribute('width', 20);
    row.addEventListener('click', () => waypointSheet(w));
    wl.append(row);
  }
}

function trackOptions(t) {
  const st = trackStats(t);
  const el = h(`<div><h3>${esc(t.name)}</h3><dl class="kv">
    <dt>Distance</dt><dd>${fmtDist(st.distance)}</dd><dt>Duration</dt><dd>${fmtDur(st.duration)}</dd>
    <dt>Elev. gain</dt><dd>${fmtEle(st.gain)}</dd><dt>Points</dt><dd>${t.points.length}</dd></dl>
    <div class="menu" style="margin-top:12px">
      <button data-a="show">${t.hidden ? 'Show on maps' : 'Hide on maps'}</button>
      <button data-a="rename">Rename</button>
      <button data-a="export">Export GPX</button>
      <button data-a="delete" class="danger">Delete track</button></div></div>`);
  el.addEventListener('click', async e => {
    const a = e.target.closest('button')?.dataset.a;
    if (!a) return;
    if (a === 'show') { t.hidden = !t.hidden; await db.put('tracks', t); }
    if (a === 'rename') { const n = prompt('Track name', t.name); if (n?.trim()) { t.name = n.trim(); await db.put('tracks', t); } }
    if (a === 'export') { await saveFile(`${safeName(t.name)}.gpx`, toGPX({ tracks: [t], name: t.name })); return; }
    if (a === 'delete') {
      if (!confirm(`Delete track “${t.name}”?`)) return;
      if (recorder.track?.id === t.id) await recorder.stop();
      await db.del('tracks', t.id);
    }
    if (recorder.track?.id === t.id) Object.assign(recorder.track, { name: t.name, hidden: t.hidden });
    closeSheet(); refreshAll();
  });
  openSheet(el);
}

const safeName = s => s.replace(/[^\w\- ]+/g, '_').trim() || 'export';

$('#importGpxBtn').addEventListener('click', () => $('#gpxInput').click());
$('#gpxInput').addEventListener('change', async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const { tracks, waypoints } = fromGPX(await f.text());
    for (const t of tracks) await db.put('tracks', t);
    for (const w of waypoints) await db.put('waypoints', w);
    toast(`Imported ${tracks.length} track(s), ${waypoints.length} waypoint(s)`);
    refreshAll();
  } catch (err) { toast(`GPX import failed: ${err.message}`); }
});
$('#exportAllBtn').addEventListener('click', async () => {
  const tracks = await db.all('tracks'), waypoints = await db.all('waypoints');
  if (!tracks.length && !waypoints.length) return toast('Nothing to export yet');
  await saveFile(`openmap-${new Date().toISOString().slice(0, 10)}.gpx`, toGPX({ tracks, waypoints }));
});

for (const b of document.querySelectorAll('.tabs button')) {
  b.addEventListener('click', () => {
    document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('active', x === b));
    $('#mapsTab').hidden = b.dataset.tab !== 'maps';
    $('#dataTab').hidden = b.dataset.tab !== 'data';
    $('#importBtn').hidden = b.dataset.tab !== 'maps';
    if (b.dataset.tab === 'data') renderData();
  });
}

// ---------- settings ----------
async function settingsSheet() {
  const est = await storageEstimate();
  const persisted = await navigator.storage?.persisted?.();
  const seg = (key, opts) => `<div class="seg" data-key="${key}">${opts.map(([v, l]) =>
    `<button data-v="${v}" class="${String(settings[key]) === String(v) ? 'active' : ''}">${l}</button>`).join('')}</div>`;
  const el = h(`<div><h3>Settings</h3>
    <label>Coordinate format</label>${seg('coordFormat', [['dd', 'Decimal'], ['dms', 'DMS'], ['utm', 'UTM']])}
    <label>Units</label>${seg('units', [['metric', 'Metric'], ['imperial', 'Imperial']])}
    <label>Track recording: ignore fixes worse than</label>${seg('maxAccuracy', [[20, '20 m'], [50, '50 m'], [100, '100 m']])}
    <label>Track recording: minimum spacing</label>${seg('minDistance', [[2, '2 m'], [5, '5 m'], [10, '10 m'], [25, '25 m']])}
    <div class="toggle"><span>Show centre crosshair</span><input type="checkbox" id="chToggle" ${settings.crosshair ? 'checked' : ''}></div>
    <p class="note">Storage: ${est ? `${(est.usage / 1048576).toFixed(0)} MB used of ~${(est.quota / 1048576 / 1024).toFixed(1)} GB available` : 'unknown'}.
      ${persisted ? 'Storage is persistent (protected from automatic clean-up).' : 'Storage is not yet marked persistent; installing the app to your home screen helps keep maps from being evicted.'}</p>
    <p class="note">Install: on iPhone use Share → “Add to Home Screen”; on Android use the browser menu → “Install app”. After the first load everything works offline.</p>
    <p class="note">OpenMap is open source. Maps, tracks and waypoints never leave this device unless you export them.</p></div>`);
  el.addEventListener('click', e => {
    const b = e.target.closest('.seg button');
    if (!b) return;
    const key = b.parentElement.dataset.key;
    settings[key] = typeof settings[key] === 'number' ? Number(b.dataset.v) : b.dataset.v;
    b.parentElement.querySelectorAll('button').forEach(x => x.classList.toggle('active', x === b));
    saveSettings(); refreshAll();
  });
  el.querySelector('#chToggle').addEventListener('change', e => { settings.crosshair = e.target.checked; saveSettings(); });
  openSheet(el);
}
$('#settingsBtn').addEventListener('click', settingsSheet);

// ---------- map screen ----------
let current = null;   // { map, files, viewer, pdf, follow, heading, navTarget }

async function openMap(id) {
  const map = await db.get('maps', id);
  if (!map) { go('#/'); return; }
  const files = await db.get('files', id);
  closeMap();
  showScreen('map');
  $('#mapTitle').textContent = map.name;

  await ensureCurrentRender(map, files);
  const image = await loadImage(files.base);
  const t = transformFor(map);
  const [a, b, c, d, e, f] = map.viewTransform;
  const det = a * d - b * c;
  const project = t ? (lat, lon) => {
    const [x, y] = t.toPage(lat, lon);
    return isFinite(x) && isFinite(y) ? [a * x + c * y + e, b * x + d * y + f] : null;
  } : () => null;
  const unproject = t ? (X, Y) => {
    const x = (d * (X - e) - c * (Y - f)) / det, y = (-b * (X - e) + a * (Y - f)) / det;
    return t.toLatLon(x, y);
  } : () => null;

  let pdfPromise = null;
  const state = current = { map, files, follow: false, heading: false, navTarget: null, unsub: [] };
  const getPage = () => {
    pdfPromise ||= (async () => {
      const { openPdf } = await import('./pdfrender.js');
      state.pdf = await openPdf(new Uint8Array(await files.pdf.arrayBuffer()));
      return state.pdf.getPage(map.pageIndex + 1);
    })().catch(err => { console.error(err); return null; });
    return pdfPromise;
  };

  const viewer = state.viewer = new MapViewer($('#mapCanvas'), {
    onLongPress: (x, y) => { const ll = viewer.screenToLatLon(x, y); if (ll) addWaypointAt(ll[0], ll[1]); },
    onTap: (x, y) => { const w = viewer.hitWaypoint(x, y); if (w) waypointSheet(w); },
    onViewChange: () => updateCenterReadout(),
    onUserPan: () => { if (state.follow) setFollow(false); },
  });
  viewer.setMap({ W: map.W, H: map.H, image, getPage, project, unproject });

  // restore last view for this map
  const saved = JSON.parse(localStorage.getItem('openmap.view.' + id) || 'null');
  if (saved) { viewer.scale = saved.s; viewer.ox = saved.x; viewer.oy = saved.y; viewer._changed(); }

  await refreshOverlay();
  state.unsub.push(location.changes.on(onLocation));
  state.unsub.push(compass.changes.on(hd => { if (state.heading) viewer.setOverlay({ heading: hd }); }));
  state.unsub.push(recorder.changes.on(() => { updateRecUI(); viewer.invalidate(); }));
  state.recTimer = setInterval(updateRecUI, 1000);
  if (t) location.start();
  else toast('This PDF has no georeference — your position cannot be shown on it.', 4500);
  onLocation(location.current);
  updateRecUI();
  updateCenterReadout();
  getPage(); // warm up pdf.js for sharp rendering
}

// Maps imported by an older version may have a bad or oversized base image: re-render them once.
async function ensureCurrentRender(map, files) {
  const { openPdf, renderBase, RENDER_VERSION } = await import('./pdfrender.js');
  if ((map.renderVersion || 1) >= RENDER_VERSION) return;
  busy('Updating this map for the new version (one time)…');
  try {
    const pdf = await openPdf(new Uint8Array(await files.pdf.arrayBuffer()));
    const r = await renderBase(await pdf.getPage(map.pageIndex + 1));
    pdf.loadingTask.destroy();
    Object.assign(files, { base: r.base, baseWidth: r.baseWidth, baseHeight: r.baseHeight });
    Object.assign(map, { thumb: r.thumb, renderVersion: RENDER_VERSION });
    await db.put('files', files);
    await db.put('maps', map);
    const old = thumbURLs.get(map.id);
    if (old) { URL.revokeObjectURL(old); thumbURLs.delete(map.id); }
  } catch (e) {
    console.error('Re-render failed', e);
  } finally {
    busy(null);
  }
}

async function loadImage(blob) {
  if ('createImageBitmap' in window) {
    try { return await createImageBitmap(blob); } catch { /* fall back */ }
  }
  const img = new Image();
  img.src = URL.createObjectURL(blob);
  await img.decode();
  return img;
}

function closeMap() {
  if (!current) return;
  const v = current.viewer;
  localStorage.setItem('openmap.view.' + current.map.id, JSON.stringify({ s: v.scale, x: v.ox, y: v.oy }));
  v.destroy();
  current.unsub.forEach(u => u());
  clearInterval(current.recTimer);
  current.pdf?.loadingTask.destroy();
  document.body.classList.remove('following');
  current = null;
}

async function refreshOverlay() {
  if (!current) return;
  const tracks = await db.all('tracks');
  if (recorder.track) {
    const i = tracks.findIndex(t => t.id === recorder.track.id);
    if (i >= 0) tracks[i] = recorder.track; else tracks.push(recorder.track);
  }
  const waypoints = await db.all('waypoints');
  current.viewer.projCache.clear();
  current.viewer.setOverlay({ tracks, waypoints });
}

function onLocation(loc) {
  if (!current) return;
  const { viewer, map } = current;
  viewer.setOverlay({ location: loc });
  const ro = $('#posReadout');
  if (!loc) {
    ro.textContent = location.error ? `GPS: ${location.error.message || 'unavailable'}` : (transformFor(map) ? 'Waiting for GPS…' : 'No georeference');
    $('#offMap').hidden = true;
    return;
  }
  ro.textContent = `${fmtCoord(loc.lat, loc.lon)} ±${Math.round(loc.accuracy)} m` +
    (loc.alt != null ? ` · ${fmtEle(loc.alt)}` : '') + (loc.stale ? ' · (old fix)' : '');
  const rel = relation(map, loc.lat, loc.lon);
  const off = $('#offMap');
  if (rel && !rel.inside && rel.distance != null) {
    off.hidden = false;
    off.textContent = `You are ${fmtDist(rel.distance)} ${compassPoint(rel.bearing)} of this map's centre — off map`;
  } else off.hidden = true;
  if (current.follow) viewer.centerLatLon(loc.lat, loc.lon);
  updateNav();
}

function updateCenterReadout() {
  if (!current?.viewer) return;
  const ll = current.viewer.centerLatLonNow();
  const el = $('#centerReadout');
  el.hidden = !ll;
  if (!ll) return;
  let txt = fmtCoord(ll[0], ll[1]);
  const loc = location.current;
  if (loc) txt += ` · ${fmtDist(haversine(loc.lat, loc.lon, ll[0], ll[1]))} ${compassPoint(bearing(loc.lat, loc.lon, ll[0], ll[1]))}`;
  el.textContent = txt;
}

function setFollow(on) {
  if (!current) return;
  current.follow = on;
  document.body.classList.toggle('following', on);
  if (!on) { current.heading = false; current.viewer.setOverlay({ heading: null }); }
  const b = $('#locateBtn');
  b.classList.toggle('on', on && !current.heading);
  b.classList.toggle('heading', on && current.heading);
  b.querySelector('.ic').innerHTML = current.heading ? ICONS.heading : ICONS.locate;
}

$('#locateBtn').addEventListener('click', async () => {
  if (!current) return;
  if (!transformFor(current.map)) return toast('This map is not georeferenced');
  location.start();
  const loc = location.current;
  if (!current.follow) {
    if (!loc) { toast('Waiting for GPS fix…'); current.follow = true; setFollow(true); return; }
    if (!relation(current.map, loc.lat, loc.lon)?.inside) toast('You are outside this map');
    const z = Math.max(current.viewer.scale, current.viewer.fitScale() * 3);
    current.viewer.centerLatLon(loc.lat, loc.lon, z);
    setFollow(true);
  } else if (!current.heading) {
    // second tap: show compass heading cone
    if (await compass.enable()) {
      current.heading = true;
      current.viewer.setOverlay({ heading: compass.heading });
      setFollow(true);
    } else { toast('Compass not available on this device'); setFollow(false); }
  } else setFollow(false);
});

$('#zoomIn').addEventListener('click', () => current?.viewer.zoomBy(1.6));
$('#zoomOut').addEventListener('click', () => current?.viewer.zoomBy(1 / 1.6));
$('#backBtn').addEventListener('click', () => go('#/'));

// ----- recording -----
function updateRecUI() {
  const bar = $('#recBar'), btn = $('#trackBtn');
  const t = recorder.track;
  bar.hidden = !t;
  btn.classList.toggle('rec', !!t);
  btn.querySelector('.ic').innerHTML = t ? ICONS.stop : ICONS.track;
  btn.lastElementChild.textContent = t ? 'Stop' : 'Record';
  if (!t) return;
  const st = trackStats(t);
  const elapsed = t.points.length ? Date.now() - t.points[0][3] : 0;
  bar.classList.toggle('paused', recorder.state === 'paused');
  $('#recText').textContent = `${recorder.state === 'paused' ? 'Paused' : 'REC'} ${fmtDist(st.distance)} · ${fmtDur(elapsed)}`;
  $('#recPause').textContent = recorder.state === 'paused' ? 'Resume' : 'Pause';
}

$('#trackBtn').addEventListener('click', async () => {
  if (recorder.track) return stopRecording();
  if (current && !transformFor(current.map)) toast('Recording, but this map cannot display your position');
  await compass.enable().catch(() => {}); // harmless; needs a gesture on iOS
  await recorder.start();
  await refreshOverlay();
  toast('Recording track. Keep the screen on — phones pause web apps in the background.', 4500);
});
$('#recPause').addEventListener('click', () => (recorder.state === 'paused' ? recorder.resume() : recorder.pause()));
$('#recStop').addEventListener('click', () => stopRecording());

async function stopRecording() {
  const t = recorder.track;
  if (!t) return;
  if (!confirm('Stop recording this track?')) return;
  const done = await recorder.stop();
  if (done && done.points.length < 2) {
    await db.del('tracks', done.id);
    toast('Track discarded (no movement recorded)');
  } else if (done) {
    const name = prompt('Save track as', done.name);
    if (name?.trim()) { done.name = name.trim(); await db.put('tracks', done); }
    toast(`Saved “${done.name}” — ${fmtDist(done.distance)}`);
  }
  await refreshOverlay();
}

// ----- waypoints -----
$('#wptBtn').addEventListener('click', () => {
  if (!current) return;
  const loc = location.current;
  const el = h(`<div><h3>Add waypoint</h3><div class="menu">
    <button data-a="gps" ${loc ? '' : 'disabled'}>${ICONS.locate.replace('<svg', '<svg width="20"')} At my GPS position${loc ? ` (±${Math.round(loc.accuracy)} m)` : ' — no fix yet'}</button>
    <button data-a="center">${ICONS.pin.replace('<svg', '<svg width="20"')} At the crosshair (map centre)</button></div>
    <p class="note">Tip: press and hold anywhere on the map to drop a waypoint there.</p></div>`);
  el.addEventListener('click', e => {
    const a = e.target.closest('button')?.dataset.a;
    if (a === 'gps' && loc) addWaypointAt(loc.lat, loc.lon, loc.alt);
    if (a === 'center') {
      const ll = current.viewer.centerLatLonNow();
      if (ll) addWaypointAt(ll[0], ll[1]); else toast('This map is not georeferenced');
    }
  });
  openSheet(el);
});

async function addWaypointAt(lat, lon, ele = null) {
  const n = (await db.all('waypoints')).length + 1;
  const w = newWaypoint({ lat, lon, ele, name: `WP ${String(n).padStart(3, '0')}` });
  editWaypoint(w, true);
}

function editWaypoint(w, isNew = false) {
  const el = h(`<form><h3>${isNew ? 'New waypoint' : 'Edit waypoint'}</h3>
    <label>Name</label><input type="text" name="name" value="${esc(w.name)}" autocomplete="off">
    <label>Note</label><textarea name="note">${esc(w.note)}</textarea>
    <label>Colour</label><div class="seg" data-key="color">${['#1f6feb', '#e0262b', '#0a8f3c', '#f08c00', '#7b2ff7', '#222'].map(c =>
      `<button type="button" data-v="${c}" class="${w.color === c ? 'active' : ''}"><span class="swatch" style="display:inline-block;width:16px;height:16px;border-radius:50%;background:${c}"></span></button>`).join('')}</div>
    <p class="note">${fmtCoord(w.lat, w.lon)}${w.ele != null ? ' · ' + fmtEle(w.ele) : ''}</p>
    <button class="btn primary block" type="submit">Save</button></form>`);
  el.addEventListener('click', e => {
    const b = e.target.closest('.seg button');
    if (!b) return;
    w.color = b.dataset.v;
    el.querySelectorAll('.seg button').forEach(x => x.classList.toggle('active', x === b));
  });
  el.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(el);
    w.name = fd.get('name').trim() || w.name;
    w.note = fd.get('note').trim();
    await db.put('waypoints', w);
    closeSheet();
    toast(isNew ? `Saved ${w.name}` : 'Waypoint updated');
    refreshAll();
  });
  openSheet(el);
  if (isNew) setTimeout(() => el.querySelector('input').select(), 50);
}

function waypointSheet(w) {
  const loc = location.current;
  const rel = loc ? `${fmtDist(haversine(loc.lat, loc.lon, w.lat, w.lon))} · ${Math.round(bearing(loc.lat, loc.lon, w.lat, w.lon))}° ${compassPoint(bearing(loc.lat, loc.lon, w.lat, w.lon))}` : 'no GPS fix';
  current?.viewer.setOverlay({ selected: w.id });
  const el = h(`<div><h3>${esc(w.name)}</h3><dl class="kv">
    <dt>Position</dt><dd>${fmtCoord(w.lat, w.lon)}</dd>
    ${w.ele != null ? `<dt>Elevation</dt><dd>${fmtEle(w.ele)}</dd>` : ''}
    <dt>From you</dt><dd>${rel}</dd>
    <dt>Created</dt><dd>${new Date(w.time).toLocaleString()}</dd>
    ${w.note ? `<dt>Note</dt><dd>${esc(w.note)}</dd>` : ''}</dl>
    <div class="menu" style="margin-top:12px">
      ${current ? `<button data-a="nav">${current.navTarget?.id === w.id ? 'Stop navigating' : 'Navigate to (distance & bearing)'}</button><button data-a="center">Centre map here</button>` : ''}
      <button data-a="edit">Edit</button>
      <button data-a="export">Export GPX</button>
      <button data-a="delete" class="danger">Delete waypoint</button></div></div>`);
  el.addEventListener('click', async e => {
    const a = e.target.closest('button')?.dataset.a;
    if (!a) return;
    if (a === 'nav') { current.navTarget = current.navTarget?.id === w.id ? null : w; closeSheet(); updateNav(); return; }
    if (a === 'center') { closeSheet(); current.viewer.centerLatLon(w.lat, w.lon); setFollow(false); return; }
    if (a === 'edit') return editWaypoint(w);
    if (a === 'export') return saveFile(`${safeName(w.name)}.gpx`, toGPX({ waypoints: [w], name: w.name }));
    if (a === 'delete' && confirm(`Delete ${w.name}?`)) {
      await db.del('waypoints', w.id);
      if (current?.navTarget?.id === w.id) { current.navTarget = null; updateNav(); }
      closeSheet(); refreshAll();
    }
  });
  openSheet(el, () => current?.viewer.setOverlay({ selected: null }));
}

function updateNav() {
  const pill = $('#navPill');
  const w = current?.navTarget, loc = location.current;
  pill.hidden = !w;
  if (!w) return;
  if (!loc) { pill.textContent = `→ ${w.name}: waiting for GPS`; return; }
  const b = bearing(loc.lat, loc.lon, w.lat, w.lon);
  pill.textContent = `→ ${w.name}: ${fmtDist(haversine(loc.lat, loc.lon, w.lat, w.lon))} at ${Math.round(b)}° ${compassPoint(b)}`;
}

// ----- layers -----
$('#layersBtn').addEventListener('click', async () => {
  const tracks = (await db.all('tracks')).sort((a, b) => b.created - a.created);
  const wpts = await db.all('waypoints');
  const allWHidden = wpts.length && wpts.every(w => w.hidden);
  const el = h(`<div><h3>Layers</h3>
    <div class="toggle"><span>Waypoints (${wpts.length})</span><input type="checkbox" data-w="all" ${allWHidden ? '' : 'checked'}></div>
    <label>Tracks</label><div class="list">${tracks.map(t => `<div class="item"><span class="swatch" style="background:${t.color}"></span>
      <div class="meta"><div class="name">${esc(t.name)}</div><div class="sub">${fmtDist(t.distance || 0)}</div></div>
      <input type="checkbox" data-t="${t.id}" ${t.hidden ? '' : 'checked'}></div>`).join('')}</div>
    <div class="menu" style="margin-top:14px"><button data-a="fit">Zoom to whole map</button><button data-a="info">Georeference details</button><button data-a="settings">Settings</button></div></div>`);
  el.addEventListener('change', async e => {
    const cb = e.target;
    if (cb.dataset.t) {
      const t = tracks.find(x => x.id === cb.dataset.t);
      t.hidden = !cb.checked; await db.put('tracks', t);
      if (recorder.track?.id === t.id) recorder.track.hidden = t.hidden;
    }
    if (cb.dataset.w) { for (const w of wpts) { w.hidden = !cb.checked; await db.put('waypoints', w); } }
    refreshOverlay();
  });
  el.addEventListener('click', e => {
    const a = e.target.closest('button')?.dataset.a;
    if (a === 'fit') { closeSheet(); setFollow(false); current.viewer.fit(); }
    if (a === 'info') geoInfo(current.map);
    if (a === 'settings') settingsSheet();
  });
  openSheet(el);
});
$('#mapMenuBtn').addEventListener('click', () => current && mapOptions(current.map));

// ---------- routing ----------
function showScreen(name) {
  $('#library').hidden = name !== 'library';
  $('#mapScreen').hidden = name !== 'map';
}
function go(hash) { if (window.location.hash !== hash) window.location.hash = hash; else route(); }
async function route() {
  closeSheet();
  const m = window.location.hash.match(/^#\/map\/(.+)$/);
  if (m) return openMap(decodeURIComponent(m[1]));
  closeMap();
  showScreen('library');
  await renderLibrary();
  if (!$('#dataTab').hidden) renderData();
}
window.addEventListener('hashchange', route);

function refreshAll() {
  if (current) { refreshOverlay(); onLocation(location.current); updateCenterReadout(); updateRecUI(); }
  if (!$('#library').hidden) { renderLibrary(); if (!$('#dataTab').hidden) renderData(); }
}

// Library badges update as GPS arrives (only when the library is showing).
let libTimer;
location.changes.on(() => {
  if ($('#library').hidden) return;
  clearTimeout(libTimer);
  libTimer = setTimeout(renderLibrary, 1500);
});

// ---------- boot ----------
$('#settingsBtn').innerHTML = ICONS.gear;
$('#backBtn').innerHTML = ICONS.back;
$('#mapMenuBtn').innerHTML = ICONS.more;
$('#locateBtn .ic').innerHTML = ICONS.locate;
$('#trackBtn .ic').innerHTML = ICONS.track;
$('#wptBtn .ic').innerHTML = ICONS.pin;
$('#layersBtn .ic').innerHTML = ICONS.layers;

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').then(reg => {
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      nw?.addEventListener('statechange', () => {
        if (nw.state === 'installed' && navigator.serviceWorker.controller) toast('App updated — reopen to use the new version', 5000);
      });
    });
  }).catch(e => console.warn('Service worker registration failed', e));
}

window.addEventListener('pagehide', () => {
  if (current) {
    const v = current.viewer;
    localStorage.setItem('openmap.view.' + current.map.id, JSON.stringify({ s: v.scale, x: v.ox, y: v.oy }));
  }
});

await recorder.restore();
if (recorder.track) {
  toast(`Unfinished track “${recorder.track.name}” is paused — tap Resume to continue`, 5000);
  location.start();
}
// Start GPS in the library too if permission was already granted (for "you are on this map" badges).
navigator.permissions?.query({ name: 'geolocation' }).then(p => { if (p.state === 'granted') location.start(); }).catch(() => {});
route();

// Exposed for debugging in the console.
window.openmap = { db, settings, location, recorder };

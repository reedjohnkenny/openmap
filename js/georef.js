// Coordinate math: fitting page <-> geographic transforms from GeoPDF control points,
// CRS resolution through proj4, distances and coordinate formatting.
//
// A map's `geo` record (produced by geopdf.js, stored in IndexedDB) looks like:
//   {
//     kind: 'iso32000' | 'ogc' | 'manual',
//     crs:  { epsg, wkt, proj4 } | null,      // the map's projected/geographic CRS, if known
//     points: [{ px, py, lat, lon }]  (ISO: lat/lon in the map datum)
//          or [{ px, py, X, Y }]      (OGC: projected coordinates in crs)
//     neatline: [[px, py], ...]       // PDF user-space polygon of the mapped area
//   }
// buildTransform(geo) returns functions mapping WGS84 lat/lon (what GPS gives) <-> PDF user space.

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;
const proj4 = globalThis.proj4;

// ---------- linear algebra ----------

// Solve the least-squares problem A x = b via normal equations + Gaussian elimination.
function lstsq(A, b) {
  const n = A[0].length;
  const M = Array.from({ length: n }, () => new Float64Array(n + 1));
  for (let r = 0; r < A.length; r++) {
    const row = A[r];
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) M[i][j] += row[i] * row[j];
      M[i][n] += row[i] * b[r];
    }
  }
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) throw new Error('Singular system (control points are degenerate)');
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return Array.from({ length: n }, (_, i) => M[i][n] / M[i][i]);
}

// Normalize a point set (centre, unit RMS scale) to keep the systems well conditioned.
function normalizer(pts) {
  const n = pts.length;
  let mx = 0, my = 0;
  for (const [x, y] of pts) { mx += x; my += y; }
  mx /= n; my /= n;
  let s = 0;
  for (const [x, y] of pts) s += (x - mx) ** 2 + (y - my) ** 2;
  s = Math.sqrt(s / n) || 1;
  return { fwd: ([x, y]) => [(x - mx) / s, (y - my) / s], inv: ([x, y]) => [x * s + mx, y * s + my] };
}

// 3x3 matrices as flat arrays [a b c d e f g h i] (row major).
function mat3Inv(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-18) throw new Error('Non-invertible transform');
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det,
          B / det, (a * i - c * g) / det, -(a * f - c * d) / det,
          C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}
function mat3Apply(m, x, y) {
  const w = m[6] * x + m[7] * y + m[8];
  return [(m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w];
}

// Fit a transform src -> dst. Affine for 3 points, projective (homography) for >= 4 when
// `projective` is set, affine least-squares otherwise. Returns {fwd, inv, maxResidual}.
export function fitTransform(src, dst, projective = false) {
  if (src.length < 3) throw new Error('Need at least 3 control points');
  const ns = normalizer(src), nd = normalizer(dst);
  const S = src.map(ns.fwd), T = dst.map(nd.fwd);
  let m;
  if (projective && src.length >= 4) {
    const A = [], b = [];
    for (let k = 0; k < S.length; k++) {
      const [x, y] = S[k], [u, v] = T[k];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    const h = lstsq(A, b);
    m = [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
  } else {
    const A = S.map(([x, y]) => [x, y, 1]);
    const pu = lstsq(A, T.map(t => t[0]));
    const pv = lstsq(A, T.map(t => t[1]));
    m = [...pu, ...pv, 0, 0, 1];
  }
  const mi = mat3Inv(m);
  const fwd = (x, y) => nd.inv(mat3Apply(m, ...ns.fwd([x, y])));
  const inv = (u, v) => ns.inv(mat3Apply(mi, ...nd.fwd([u, v])));
  let maxResidual = 0;
  src.forEach((p, k) => {
    const [u, v] = fwd(p[0], p[1]);
    maxResidual = Math.max(maxResidual, Math.hypot(u - dst[k][0], v - dst[k][1]));
  });
  return { fwd, inv, maxResidual };
}

// ---------- CRS resolution ----------

const NAD27_TOWGS84 = '+towgs84=-8,160,176,0,0,0,0'; // CONUS mean shift; grids are unavailable offline

export function epsgToProj4(code) {
  code = Number(code);
  if (!code) return null;
  if (code === 4326) return '+proj=longlat +datum=WGS84 +no_defs';
  if (code === 4269) return '+proj=longlat +ellps=GRS80 +towgs84=0,0,0 +no_defs';
  if (code === 4267) return `+proj=longlat +ellps=clrk66 ${NAD27_TOWGS84} +no_defs`;
  if (code === 3857 || code === 900913) return '+proj=merc +a=6378137 +b=6378137 +lat_ts=0 +lon_0=0 +x_0=0 +y_0=0 +k=1 +units=m +nadgrids=@null +no_defs';
  if (code > 32600 && code <= 32660) return `+proj=utm +zone=${code - 32600} +datum=WGS84 +units=m +no_defs`;
  if (code > 32700 && code <= 32760) return `+proj=utm +zone=${code - 32700} +south +datum=WGS84 +units=m +no_defs`;
  if (code >= 26901 && code <= 26923) return `+proj=utm +zone=${code - 26900} +ellps=GRS80 +towgs84=0,0,0 +units=m +no_defs`;
  if (code >= 26703 && code <= 26722) return `+proj=utm +zone=${code - 26700} +ellps=clrk66 ${NAD27_TOWGS84} +units=m +no_defs`;
  if (code >= 6330 && code <= 6348) return `+proj=utm +zone=${code - 6329} +ellps=GRS80 +towgs84=0,0,0 +units=m +no_defs`; // NAD83(2011)
  return null;
}

// Returns a proj4 definition string usable for this CRS, or null.
export function resolveCrs(crs) {
  if (!crs || !proj4) return null;
  if (crs.proj4) return crs.proj4;
  const fromEpsg = epsgToProj4(crs.epsg);
  if (fromEpsg) return fromEpsg;
  if (crs.wkt) {
    let wkt = crs.wkt;
    // proj4js cannot fetch NAD27 grid shift files; substitute a mean 3-parameter shift.
    if (/1927/.test(wkt) && !/TOWGS84/i.test(wkt)) {
      wkt = wkt.replace(/(DATUM\[\s*"[^"]*"\s*,\s*SPHEROID\[[^\]]*\])/i, '$1,TOWGS84[-8,160,176,0,0,0,0]');
    }
    try { proj4(wkt, 'WGS84'); return wkt; } catch { /* unsupported */ }
  }
  return null;
}

function isGeographic(def) {
  try { return new proj4.Proj(def).projName === 'longlat'; } catch { return false; }
}

// ---------- the map transform ----------

// Build lat/lon <-> PDF page transforms. GPS input/output is WGS84 degrees.
export function buildTransform(geo) {
  if (!geo?.points?.length) return null;
  const def = resolveCrs(geo.crs);
  const page = geo.points.map(p => [p.px, p.py]);
  const neatDiag = diag(geo.neatline?.length ? geo.neatline : page);
  const tol = neatDiag * 0.002 + 0.5; // ~0.2% of the map, in PDF points

  // 1) Rigorous path: projected CRS known -> affine between projected metres and page.
  if (def && !isGeographic(def)) {
    try {
      const P = new proj4.Proj(def);
      const toMeter = P.to_meter || 1;
      const wgsToMap = proj4('WGS84', def);
      // Raw projection (no datum shift): control points are already in the map's datum.
      const rawFwd = (lat, lon) => { const r = P.forward({ x: lon * D2R, y: lat * D2R }); return [r.x, r.y]; };
      const proj = geo.points.map(p => (p.X != null ? [p.X * toMeter, p.Y * toMeter] : rawFwd(p.lat, p.lon)));
      if (proj.every(([x, y]) => isFinite(x) && isFinite(y))) {
        const t = fitTransform(proj, page, false);
        if (t.maxResidual <= tol) {
          return {
            method: 'projected',
            residual: t.maxResidual,
            toPage(lat, lon) {
              const [x, y] = wgsToMap.forward([lon, lat]);
              return t.fwd(x * toMeter, y * toMeter);
            },
            toLatLon(px, py) {
              const [x, y] = t.inv(px, py);
              const [lon, lat] = wgsToMap.inverse([x / toMeter, y / toMeter]);
              return [lat, lon];
            },
          };
        }
      }
    } catch (e) { console.warn('Projected georeference failed, falling back', e); }
  }

  // 2) Fallback: fit a projective transform directly between lon/lat and page.
  //    Exact for geographic maps, very close (metres) for small projected maps.
  let datum = null;
  if (def) { try { datum = proj4('WGS84', def); } catch { datum = null; } }
  let ll = geo.points.map(p => [p.lon, p.lat]);
  if (geo.points[0].X != null) {
    // OGC points without a usable projection: only possible if they are already lon/lat.
    if (!def) return null;
    ll = geo.points.map(p => proj4(def, 'WGS84', [p.X, p.Y]));
    datum = null; // already converted to WGS84
  }
  const geographicDatum = datum && isGeographic(def) ? datum : null;
  const t = fitTransform(ll, page, ll.length >= 4);
  return {
    method: 'lonlat-' + (ll.length >= 4 ? 'projective' : 'affine'),
    residual: t.maxResidual,
    toPage(lat, lon) {
      if (geographicDatum) [lon, lat] = geographicDatum.forward([lon, lat]);
      return t.fwd(lon, lat);
    },
    toLatLon(px, py) {
      let [lon, lat] = t.inv(px, py);
      if (geographicDatum) [lon, lat] = geographicDatum.inverse([lon, lat]);
      return [lat, lon];
    },
  };
}

function diag(pts) {
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  return Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
}

// Ray-casting point-in-polygon.
export function pointInPolygon([x, y], poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// ---------- geodesy & formatting ----------

export function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371008.8;
  const dLat = (lat2 - lat1) * D2R, dLon = (lon2 - lon1) * D2R;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * D2R) * Math.cos(lat2 * D2R) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function bearing(lat1, lon1, lat2, lon2) {
  const y = Math.sin((lon2 - lon1) * D2R) * Math.cos(lat2 * D2R);
  const x = Math.cos(lat1 * D2R) * Math.sin(lat2 * D2R) - Math.sin(lat1 * D2R) * Math.cos(lat2 * D2R) * Math.cos((lon2 - lon1) * D2R);
  return (Math.atan2(y, x) * R2D + 360) % 360;
}

export function formatDistance(m, units = 'metric') {
  if (units === 'imperial') {
    const ft = m * 3.28084;
    return ft < 1000 ? `${Math.round(ft)} ft` : `${(m / 1609.344).toFixed(m < 16093 ? 2 : 1)} mi`;
  }
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 2 : 1)} km`;
}

export function compassPoint(deg) {
  return ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(deg / 45) % 8];
}

function dms(v, pos, neg) {
  const h = v >= 0 ? pos : neg;
  v = Math.abs(v);
  const d = Math.floor(v), mf = (v - d) * 60, m = Math.floor(mf), s = (mf - m) * 60;
  return `${d}°${String(m).padStart(2, '0')}′${s.toFixed(1).padStart(4, '0')}″${h}`;
}

export function toUTM(lat, lon) {
  if (!proj4 || lat > 84 || lat < -80) return null;
  const zone = Math.min(60, Math.floor((lon + 180) / 6) + 1);
  const south = lat < 0;
  const [e, n] = proj4('WGS84', `+proj=utm +zone=${zone}${south ? ' +south' : ''} +datum=WGS84 +units=m`, [lon, lat]);
  const band = 'CDEFGHJKLMNPQRSTUVWXX'[Math.floor((lat + 80) / 8)];
  return { zone, band, e, n };
}

export function formatCoord(lat, lon, fmt = 'dd') {
  if (fmt === 'dms') return `${dms(lat, 'N', 'S')} ${dms(lon, 'E', 'W')}`;
  if (fmt === 'utm') {
    const u = toUTM(lat, lon);
    if (u) return `${u.zone}${u.band} ${Math.round(u.e)}E ${Math.round(u.n)}N`;
  }
  return `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
}

// Extract georeferencing from a PDF.
// Supports the two encodings in common use:
//   * ISO 32000 / Adobe geospatial extension  (page /VP -> /Measure /Subtype /GEO)  — Avenza, ArcGIS, QGIS/GDAL, USGS US Topo
//   * OGC "best practice" GeoPDF               (page /LGIDict)                     — TerraGo / older USGS & NGA maps
// Uses pdf-lib for low-level object access (pdf.js does not expose raw dictionaries).

import {
  PDFDocument, PDFDict, PDFArray, PDFName, PDFNumber, PDFString, PDFHexString,
  PDFBool, PDFRef, PDFStream,
} from '../vendor/pdf-lib.esm.min.js';

// Convert pdf-lib objects to plain JS values, resolving references (depth-limited).
function toJS(ctx, obj, depth = 0) {
  if (depth > 12 || obj == null) return null;
  if (obj instanceof PDFRef) return toJS(ctx, ctx.lookup(obj), depth + 1);
  if (obj instanceof PDFNumber) return obj.asNumber();
  if (obj instanceof PDFName) return obj.decodeText();
  if (obj instanceof PDFString || obj instanceof PDFHexString) return obj.decodeText();
  if (obj instanceof PDFBool) return obj.asBoolean();
  if (obj instanceof PDFArray) return obj.asArray().map(o => toJS(ctx, o, depth + 1));
  if (obj instanceof PDFStream) return null; // never needed here
  if (obj instanceof PDFDict) {
    const out = {};
    for (const [k, v] of obj.entries()) {
      const key = k.decodeText();
      if (key === 'Parent' || key === 'Resources' || key === 'Contents' || key === 'Annots') continue;
      out[key] = toJS(ctx, v, depth + 1);
    }
    return out;
  }
  return null;
}

const nums = a => (Array.isArray(a) ? a.map(Number) : typeof a === 'string' ? a.trim().split(/[\s,]+/).map(Number) : []);

function parseIso(vpList) {
  const candidates = [];
  for (const vp of [].concat(vpList || [])) {
    const m = vp?.Measure;
    if (!m || m.Subtype !== 'GEO') continue;
    const bbox = nums(vp.BBox);
    if (bbox.length !== 4) continue;
    const gpts = nums(m.GPTS);
    const bounds = m.Bounds ? nums(m.Bounds) : [0, 0, 0, 1, 1, 1, 1, 0];
    const lpts = m.LPTS ? nums(m.LPTS) : bounds;
    const n = Math.min(gpts.length, lpts.length) >> 1;
    if (n < 3) continue;
    const [x1, y1, x2, y2] = bbox;
    const toPage = (u, v) => [x1 + u * (x2 - x1), y1 + v * (y2 - y1)];
    const points = [];
    for (let i = 0; i < n; i++) {
      const [px, py] = toPage(lpts[2 * i], lpts[2 * i + 1]);
      points.push({ px, py, lat: gpts[2 * i], lon: gpts[2 * i + 1] });
    }
    const neatline = [];
    for (let i = 0; i + 1 < bounds.length; i += 2) neatline.push(toPage(bounds[i], bounds[i + 1]));
    const gcs = m.GCS || {};
    candidates.push({
      kind: 'iso32000',
      name: vp.Name || null,
      area: Math.abs((x2 - x1) * (y2 - y1)),
      crs: { epsg: gcs.EPSG || null, wkt: gcs.WKT || null, type: gcs.Type || null },
      points, neatline,
    });
  }
  // The largest viewport is the main map frame (smaller ones are usually insets / locator maps).
  candidates.sort((a, b) => b.area - a.area);
  return candidates[0] || null;
}

// ---- OGC LGIDict ----

const OGC_DATUMS = {
  WGE: '+datum=WGS84', WGS84: '+datum=WGS84',
  NAR: '+ellps=GRS80 +towgs84=0,0,0', 'NAR-C': '+ellps=GRS80 +towgs84=0,0,0', NAD83: '+ellps=GRS80 +towgs84=0,0,0',
  NAS: '+ellps=clrk66 +towgs84=-8,160,176,0,0,0,0', 'NAS-C': '+ellps=clrk66 +towgs84=-8,160,176,0,0,0,0', NAD27: '+ellps=clrk66 +towgs84=-8,160,176,0,0,0,0',
};

function ogcProj4(p) {
  if (!p) return null;
  const datumCode = typeof p.Datum === 'string' ? p.Datum : p.Datum?.Key || 'WGE';
  const datum = OGC_DATUMS[datumCode] || OGC_DATUMS[String(datumCode).split('-')[0]] || '+datum=WGS84';
  const units = /^F/i.test(p.Units || '') ? '+units=us-ft' : '+units=m';
  const n = k => Number(p[k] ?? 0);
  switch (p.ProjectionType) {
    case 'GEOGRAPHIC': case 'GEODETIC': case 'GD':
      return `+proj=longlat ${datum} +no_defs`;
    case 'UT':
      return `+proj=utm +zone=${n('Zone')}${/^S/i.test(p.Hemisphere || '') ? ' +south' : ''} ${datum} ${units} +no_defs`;
    case 'TC':
      return `+proj=tmerc +lat_0=${n('OriginLatitude')} +lon_0=${n('CentralMeridian')} +k=${p.ScaleFactor ?? 1} +x_0=${n('FalseEasting')} +y_0=${n('FalseNorthing')} ${datum} ${units} +no_defs`;
    case 'LE':
      return `+proj=lcc +lat_1=${n('StandardParallelOne')} +lat_2=${n('StandardParallelTwo')} +lat_0=${n('OriginLatitude')} +lon_0=${n('CentralMeridian')} +x_0=${n('FalseEasting')} +y_0=${n('FalseNorthing')} ${datum} ${units} +no_defs`;
    case 'MC':
      return `+proj=merc +lon_0=${n('CentralMeridian')} +k=${p.ScaleFactor ?? 1} +x_0=${n('FalseEasting')} +y_0=${n('FalseNorthing')} ${datum} ${units} +no_defs`;
    default:
      return null;
  }
}

function parseOgc(lgi, pageBox) {
  const dicts = [].concat(lgi || []).filter(d => d && typeof d === 'object');
  for (const d of dicts) {
    const def = ogcProj4(d.Projection);
    if (!def) continue;
    const neat = nums(d.Neatline);
    const neatline = [];
    for (let i = 0; i + 1 < neat.length; i += 2) neatline.push([neat[i], neat[i + 1]]);
    let points = [];
    if (Array.isArray(d.Registration) && d.Registration.length >= 3) {
      points = d.Registration.map(r => nums(r)).filter(r => r.length >= 4)
        .map(([px, py, X, Y]) => ({ px, py, X, Y }));
    } else if (d.CTM) {
      // CTM maps page user space to map coordinates.
      const [a, b, c, dd, e, f] = nums(d.CTM);
      const corners = neatline.length >= 3 ? neatline : [[pageBox[0], pageBox[1]], [pageBox[2], pageBox[1]], [pageBox[2], pageBox[3]], [pageBox[0], pageBox[3]]];
      points = corners.map(([px, py]) => ({ px, py, X: a * px + c * py + e, Y: b * px + dd * py + f }));
    }
    if (points.length < 3) continue;
    const geographic = def.startsWith('+proj=longlat');
    if (geographic) points = points.map(p => ({ px: p.px, py: p.py, lat: p.Y, lon: p.X }));
    return { kind: 'ogc', crs: { proj4: def }, points, neatline };
  }
  return null;
}

// Returns { pageIndex, geo } for the first georeferenced page, or { pageIndex: 0, geo: null }.
export async function extractGeo(bytes) {
  let doc;
  try {
    doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
  } catch (e) {
    console.warn('pdf-lib could not parse PDF for georeferencing', e);
    return { pageIndex: 0, geo: null, error: String(e.message || e) };
  }
  const ctx = doc.context;
  const pages = doc.getPages();
  for (let i = 0; i < pages.length; i++) {
    const node = pages[i].node;
    const vp = toJS(ctx, node.get(PDFName.of('VP')));
    let geo = vp ? parseIso(vp) : null;
    if (!geo) {
      const lgi = toJS(ctx, node.get(PDFName.of('LGIDict')));
      if (lgi) {
        const mb = pages[i].getMediaBox();
        geo = parseOgc(lgi, [mb.x, mb.y, mb.x + mb.width, mb.y + mb.height]);
      }
    }
    if (geo) {
      if (!geo.neatline?.length) geo.neatline = geo.points.map(p => [p.px, p.py]);
      return { pageIndex: i, pageCount: pages.length, geo };
    }
  }
  return { pageIndex: 0, pageCount: pages.length, geo: null };
}

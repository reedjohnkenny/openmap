// GPX 1.1 export / import for tracks and waypoints.
import { uid } from './db.js';
import { haversine } from './georef.js';

const esc = s => String(s ?? '').replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
const iso = t => new Date(t).toISOString();

export function toGPX({ tracks = [], waypoints = [], name = 'OpenMap export' }) {
  const out = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="OpenMap" xmlns="http://www.topografix.com/GPX/1/1">',
    `<metadata><name>${esc(name)}</name><time>${iso(Date.now())}</time></metadata>`,
  ];
  for (const w of waypoints) {
    out.push(`<wpt lat="${w.lat.toFixed(7)}" lon="${w.lon.toFixed(7)}">` +
      (w.ele != null ? `<ele>${w.ele.toFixed(1)}</ele>` : '') +
      `<time>${iso(w.time)}</time><name>${esc(w.name)}</name>` +
      (w.note ? `<desc>${esc(w.note)}</desc>` : '') + '</wpt>');
  }
  for (const t of tracks) {
    out.push(`<trk><name>${esc(t.name)}</name><trkseg>`);
    t.points.forEach((p, i) => {
      if (i > 0 && t.breaks?.includes(i)) out.push('</trkseg><trkseg>');
      out.push(`<trkpt lat="${p[0].toFixed(7)}" lon="${p[1].toFixed(7)}">` +
        (p[2] != null ? `<ele>${p[2].toFixed(1)}</ele>` : '') +
        (p[3] ? `<time>${iso(p[3])}</time>` : '') + '</trkpt>');
    });
    out.push('</trkseg></trk>');
  }
  out.push('</gpx>');
  return out.join('\n');
}

export function fromGPX(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('Not a valid GPX file');
  const child = (el, tag) => el.getElementsByTagName(tag)[0]?.textContent ?? null;
  const pt = el => {
    const ele = child(el, 'ele'), time = child(el, 'time');
    return [parseFloat(el.getAttribute('lat')), parseFloat(el.getAttribute('lon')),
      ele != null ? parseFloat(ele) : null, time ? Date.parse(time) : null, null];
  };
  const waypoints = [...doc.getElementsByTagName('wpt')].map(el => {
    const [lat, lon, ele, time] = pt(el);
    return { id: uid(), name: child(el, 'name') || 'Waypoint', note: child(el, 'desc') || child(el, 'cmt') || '', lat, lon, ele, time: time || Date.now(), color: '#1f6feb' };
  });
  const tracks = [];
  const addTrack = (name, segs) => {
    const points = [], breaks = [];
    for (const seg of segs) {
      if (points.length) breaks.push(points.length);
      points.push(...seg);
    }
    if (!points.length) return;
    let distance = 0;
    for (let i = 1; i < points.length; i++) {
      if (!breaks.includes(i)) distance += haversine(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1]);
    }
    tracks.push({ id: uid(), name, created: points[0][3] || Date.now(), color: '#7b2ff7', points, breaks, distance, imported: true });
  };
  for (const trk of doc.getElementsByTagName('trk')) {
    addTrack(child(trk, 'name') || 'Imported track',
      [...trk.getElementsByTagName('trkseg')].map(s => [...s.getElementsByTagName('trkpt')].map(pt)));
  }
  for (const rte of doc.getElementsByTagName('rte')) {
    addTrack(child(rte, 'name') || 'Imported route', [[...rte.getElementsByTagName('rtept')].map(pt)]);
  }
  return { tracks, waypoints };
}

// Share (mobile share sheet) or download a text file.
export async function saveFile(filename, text, type = 'application/gpx+xml') {
  const file = new File([text], filename, { type });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: filename }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

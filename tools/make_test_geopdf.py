#!/usr/bin/env python3
"""Generate synthetic GeoPDFs for testing OpenMap's georeferencing.

Requires PyMuPDF (fitz) and pyproj.  Usage:  python3 tools/make_test_geopdf.py [outdir]
Creates:
  test_iso_utm.pdf   ISO 32000 /VP /Measure, UTM 13N NAD83 (EPSG:26913) with WKT  (Avenza/ArcGIS style)
  test_iso_geo.pdf   ISO 32000, geographic WGS84 (EPSG:4326)
  test_ogc_utm.pdf   OGC best-practice /LGIDict with registration points, UTM 13N NAD83
  test_rotated.pdf   same as test_iso_utm but the page has /Rotate 90
and prints known checkpoints (lat/lon -> expected PDF user-space x/y) as JSON.
"""
import json, os, sys
import fitz
from pyproj import Transformer, CRS

out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), '..', 'samples')
os.makedirs(out, exist_ok=True)

PW, PH = 792, 1224               # 11x17in portrait
FX0, FY0, FX1, FY1 = 54, 90, 738, 1116   # map frame in PDF user space (origin bottom-left)
E0, E1, N0, N1 = 470000, 474000, 4425000, 4431000   # UTM extent (4 x 6 km)
utm = CRS.from_epsg(26913)
to_ll = Transformer.from_crs(utm, CRS.from_epsg(4269), always_xy=True)

def utm_to_page(e, n):
    return FX0 + (e - E0) / (E1 - E0) * (FX1 - FX0), FY0 + (n - N0) / (N1 - N0) * (FY1 - FY0)

def draw_map(page, title):
    fy = lambda y: PH - y           # fitz uses top-left origin
    shape = page.new_shape()
    shape.draw_rect(fitz.Rect(FX0, fy(FY1), FX1, fy(FY0)))
    shape.finish(color=(0, 0, 0), fill=(0.93, 0.96, 0.9), width=1.5)
    for e in range(E0, E1 + 1, 500):
        x, _ = utm_to_page(e, N0)
        shape.draw_line((x, fy(FY0)), (x, fy(FY1)))
    for n in range(N0, N1 + 1, 500):
        _, y = utm_to_page(E0, n)
        shape.draw_line((FX0, fy(y)), (FX1, fy(y)))
    shape.finish(color=(0.4, 0.55, 0.75), width=0.4)
    # a "trail" and a "lake"
    pts = [utm_to_page(E0 + 300 + i * 170, N0 + 800 + (i % 5) * 260 + i * 160) for i in range(21)]
    shape.draw_polyline([(x, fy(y)) for x, y in pts]); shape.finish(color=(0.7, 0.1, 0.1), width=2, dashes='[6 3] 0')
    cx, cy = utm_to_page(472600, 4428200)
    shape.draw_oval(fitz.Rect(cx - 50, fy(cy) - 30, cx + 50, fy(cy) + 30)); shape.finish(color=(0.2, 0.4, 0.8), fill=(0.7, 0.82, 0.95))
    shape.commit()
    for e in range(E0, E1 + 1, 1000):
        x, _ = utm_to_page(e, N0)
        page.insert_text((x - 14, fy(FY0) + 14), f'{e // 1000}k', fontsize=8)
    for n in range(N0, N1 + 1, 1000):
        _, y = utm_to_page(E0, n)
        page.insert_text((FX0 - 46, fy(y) + 3), f'{n // 1000}k', fontsize=8)
    page.insert_text((FX0, 50), title, fontsize=18)
    page.insert_text((FX0, 70), 'Synthetic test map - UTM 13N NAD83 - 500 m grid', fontsize=10)

corners_utm = [(E0, N0), (E0, N1), (E1, N1), (E1, N0)]   # matches Bounds/LPTS order below
lpts = [0, 0, 0, 1, 1, 1, 1, 0]

def iso_vp(gpts, gcs):
    g = ' '.join(f'{v:.10f}' for v in gpts)
    return (f'[<< /Type /Viewport /Name (Map frame) /BBox [{FX0} {FY0} {FX1} {FY1}] '
            f'/Measure << /Type /Measure /Subtype /GEO /Bounds [0 0 0 1 1 1 1 0] /LPTS [{" ".join(map(str, lpts))}] '
            f'/GPTS [{g}] /GCS {gcs} >> >>]')

def save(name, title, key, value, rotate=0):
    doc = fitz.open()
    page = doc.new_page(width=PW, height=PH)
    draw_map(page, title)
    doc.xref_set_key(page.xref, key, value)
    if rotate:
        page.set_rotation(rotate)
    doc.save(os.path.join(out, name), deflate=True, garbage=3, use_objstms=1)

# ISO / UTM with WKT + EPSG
gpts = []
for e, n in corners_utm:
    lon, lat = to_ll.transform(e, n)
    gpts += [lat, lon]
wkt = utm.to_wkt('WKT1_ESRI').replace('(', '\\(').replace(')', '\\)')
gcs_utm = f'<< /Type /PROJCS /EPSG 26913 /WKT ({wkt}) >>'
save('test_iso_utm.pdf', 'ISO 32000 GeoPDF (UTM)', 'VP', iso_vp(gpts, gcs_utm))
save('test_rotated.pdf', 'ISO 32000 GeoPDF (UTM, page rotated 90)', 'VP', iso_vp(gpts, gcs_utm), rotate=90)

# ISO / geographic: the frame is a lat/lon rectangle
la0, la1, lo0, lo1 = 39.97, 40.03, -105.35, -105.30
gpts_geo = [la0, lo0, la1, lo0, la1, lo1, la0, lo1]
save('test_iso_geo.pdf', 'ISO 32000 GeoPDF (geographic WGS84)', 'VP',
     iso_vp(gpts_geo, '<< /Type /GEOGCS /EPSG 4326 >>'))

# OGC LGIDict with registration points (page coords -> UTM)
reg = ' '.join(f'[({x:.4f}) ({y:.4f}) ({e}) ({n})]' for (e, n) in corners_utm for (x, y) in [utm_to_page(e, n)])
neat = ' '.join(f'({v:.4f})' for (e, n) in corners_utm for v in utm_to_page(e, n))
lgi = (f'<< /Type /LGIDict /Version (2.1) /Registration [{reg}] /Neatline [{neat}] '
       f'/Projection << /Type /Projection /ProjectionType (UT) /Zone 13 /Hemisphere (N) /Datum (NAR) >> >>')
save('test_ogc_utm.pdf', 'OGC GeoPDF (LGIDict, UTM)', 'LGIDict', lgi)

# Checkpoints: WGS84 lat/lon of a few UTM points, with expected user-space coordinates.
from_wgs = Transformer.from_crs(CRS.from_epsg(4326), utm, always_xy=True)
to_wgs = Transformer.from_crs(utm, CRS.from_epsg(4326), always_xy=True)
checks = []
for e, n in [(471000, 4426000), (473500, 4430500), (472600, 4428200)]:
    lon, lat = to_wgs.transform(e, n)
    x, y = utm_to_page(e, n)
    checks.append({'lat': lat, 'lon': lon, 'x': x, 'y': y})
geo_checks = []
for lat, lon in [(40.0, -105.32), (39.98, -105.34)]:
    x = FX0 + (lon - lo0) / (lo1 - lo0) * (FX1 - FX0)
    y = FY0 + (lat - la0) / (la1 - la0) * (FY1 - FY0)
    geo_checks.append({'lat': lat, 'lon': lon, 'x': x, 'y': y})
json.dump({'utm': checks, 'geo': geo_checks}, open(os.path.join(out, 'checkpoints.json'), 'w'), indent=1)
print(json.dumps({'utm': checks, 'geo': geo_checks}, indent=1))

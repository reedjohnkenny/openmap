#!/usr/bin/env python3
"""Regenerate the service worker precache list and version.

Run after changing any app file:  python3 tools/build_manifest.py
The version is a hash of every precached file, so any change makes phones pick up the update.
"""
import hashlib, json, os, re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
INCLUDE_DIRS = ['css', 'js', 'icons', 'vendor']
INCLUDE_FILES = ['index.html', 'manifest.webmanifest']
SKIP_EXT = {'.map', '.md', '.ts'}
SKIP_NAMES = {'LICENSE', '.DS_Store'}

files = list(INCLUDE_FILES)
for d in INCLUDE_DIRS:
    for base, _, names in os.walk(os.path.join(ROOT, d)):
        for n in sorted(names):
            if n in SKIP_NAMES or os.path.splitext(n)[1] in SKIP_EXT or n.startswith('LICENSE'):
                continue
            files.append(os.path.relpath(os.path.join(base, n), ROOT).replace(os.sep, '/'))
files.sort()

h = hashlib.sha256()
for f in files:
    h.update(f.encode())
    with open(os.path.join(ROOT, f), 'rb') as fh:
        h.update(fh.read())
version = h.hexdigest()[:12]

block = ('// <PRECACHE>\n'
         f"const VERSION = '{version}';\n"
         f"const PRECACHE = {json.dumps(['./'] + files, indent=1)};\n"
         '// </PRECACHE>')
sw_path = os.path.join(ROOT, 'sw.js')
sw = open(sw_path).read()
sw = re.sub(r'// <PRECACHE>.*?// </PRECACHE>', lambda _: block, sw, flags=re.S)
open(sw_path, 'w').write(sw)
total = sum(os.path.getsize(os.path.join(ROOT, f)) for f in files)
print(f'sw.js: version {version}, {len(files)} files, {total / 1048576:.1f} MB precached')

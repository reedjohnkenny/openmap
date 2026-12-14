// pdf.js setup and rendering helpers. All assets are vendored so they work offline.
import * as pdfjsLib from '../vendor/pdfjs/pdf.min.mjs';

const base = new URL('../vendor/pdfjs/', import.meta.url).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = base + 'pdf.worker.min.mjs';

export function openPdf(bytes) {
  // pdf.js transfers the buffer to its worker, so hand it a private copy.
  const data = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes);
  return pdfjsLib.getDocument({
    data,
    cMapUrl: base + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: base + 'standard_fonts/',
    wasmUrl: base + 'wasm/',
    iccUrl: base + 'iccs/',
    isEvalSupported: false,
    enableXfa: false,
    // Safari (macOS and iOS) intermittently mis-composites transparency groups when pdf.js
    // uses OffscreenCanvas / ImageDecoder: maps come out black, half-size and mirrored.
    // The plain-canvas path is reliable everywhere and was also faster in testing.
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
  }).promise;
}

// Base image size. iOS Safari caps canvases at ~16.7 MP and total canvas memory much lower,
// and pdf.js allocates extra canvases for transparency groups, so stay well below that.
// Zoomed-in views are re-rendered sharply from the PDF, so the base only needs to cover low zoom.
const MAX_AREA = 6_000_000;
const MAX_DIM = 3072;
// Bump when base rendering changes, so maps imported earlier are re-rendered on open.
export const RENDER_VERSION = 2;

function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.9) {
  return new Promise((resolve, reject) =>
    canvas.toBlob(b => (b ? resolve(b) : reject(new Error('Canvas export failed'))), type, quality));
}

// Render the full page once at the largest safe resolution. This bitmap is stored and shown
// instantly (and at low zoom); sharper detail is rendered on demand by the viewer.
export async function renderBase(page) {
  const vp1 = page.getViewport({ scale: 1 });
  const scale = Math.min(MAX_DIM / Math.max(vp1.width, vp1.height), Math.sqrt(MAX_AREA / (vp1.width * vp1.height)));
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp, annotationMode: pdfjsLib.AnnotationMode.ENABLE }).promise;

  const base = await canvasToBlob(canvas);
  const t = 320 / Math.max(canvas.width, canvas.height);
  const tc = document.createElement('canvas');
  tc.width = Math.round(canvas.width * t);
  tc.height = Math.round(canvas.height * t);
  tc.getContext('2d').drawImage(canvas, 0, 0, tc.width, tc.height);
  const thumb = await canvasToBlob(tc, 'image/jpeg', 0.8);
  canvas.width = canvas.height = 0; // release memory early (iOS)
  return { base, baseWidth: Math.floor(vp.width), baseHeight: Math.floor(vp.height), thumb, viewport: vp1 };
}

export { pdfjsLib };

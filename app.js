// 16-Bit Sprite Maker
//
// Pipeline: reference image -> crop (drag-select or auto-detect) ->
// background removal -> trim -> box-downsample to target height ->
// hard alpha threshold -> median-cut palette quantization (optionally
// shared across all frames) -> optional 1px outline -> packed sheet.
//
// Output matches the Hera Runner convention: a transparent PNG strip with
// bottom-aligned frames plus a JS object of { x, y, w, h, ax } rects, where
// ax is the horizontal anchor the game pins to the character position.

'use strict';

// ─── DOM ──────────────────────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id);

const dropzone     = $('dropzone');
const fileInput    = $('fileInput');
const refThumbs    = $('refThumbs');
const refCanvas    = $('refCanvas');
const refCtx       = refCanvas.getContext('2d');
const refHint      = $('refHint');
const extractBtn   = $('extractBtn');
const autoBtn      = $('autoBtn');
const pickBtn      = $('pickBtn');
const pickSwatch   = $('pickSwatch');

const targetHInput = $('targetH');
const targetHOut   = $('targetHOut');
const colorCount   = $('colorCount');
const bgModeSel    = $('bgMode');
const tolInput     = $('tolerance');
const tolOut       = $('toleranceOut');
const sharedPalCb  = $('sharedPalette');
const outlineCb    = $('outline');
const despeckleCb  = $('despeckle');

const frameList    = $('frameList');
const framesEmpty  = $('framesEmpty');

const animCanvas   = $('animCanvas');
const animCtx      = animCanvas.getContext('2d');
const playBtn      = $('playBtn');
const fpsInput     = $('fps');
const fpsOut       = $('fpsOut');

const sheetNameIn  = $('sheetName');
const exportScale  = $('exportScale');
const sheetCanvas  = $('sheetCanvas');
const sheetCtx     = sheetCanvas.getContext('2d');
const downloadPngBtn  = $('downloadPngBtn');
const downloadJsonBtn = $('downloadJsonBtn');
const copyJsBtn    = $('copyJsBtn');
const jsOut        = $('jsOut');
const toastEl      = $('toast');

// ─── State ────────────────────────────────────────────────────────────────────

const OUTLINE_COLOR = [26, 16, 36];  // near-black plum, matches the theme
const PAD = 2;                       // gutter between packed frames
const MAX_AUTO_FRAMES = 32;

const refs = [];        // { name, canvas (full-res source) }
let activeRef = -1;

// Selection on the reference canvas, in *image* coordinates.
let sel = null;         // { x0, y0, x1, y1 }
let dragging = false;
let picking = false;    // waiting for a bg-color pick click
let keyColor = null;    // [r, g, b] picked background color

let frames = [];        // { id, name, srcData: ImageData, small: {w,h,data}|null,
                        //   processed: canvas|null, axFrac }
let nextFrameId = 0;
let nextFrameNum = 0;

let playing = true;
let animFrame = 0;
let animAccum = 0;
let lastT = 0;

let packed = null;      // { canvas, rects: [{name,x,y,w,h,ax}], scale }

// ─── Reference loading ───────────────────────────────────────────────────────

function addReferenceFile(file) {
  if (!file.type.startsWith('image/')) return;
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(url);
    addReferenceImage(img, file.name.replace(/\.[^.]+$/, ''));
  };
  img.onerror = () => { URL.revokeObjectURL(url); toast('Could not load ' + file.name); };
  img.src = url;
}

function addReferenceImage(img, name) {
  const c = document.createElement('canvas');
  c.width = img.naturalWidth || img.width;
  c.height = img.naturalHeight || img.height;
  c.getContext('2d', { willReadFrequently: true }).drawImage(img, 0, 0);
  refs.push({ name: name || 'ref' + refs.length, canvas: c });
  setActiveRef(refs.length - 1);
  renderThumbs();
}

function renderThumbs() {
  refThumbs.innerHTML = '';
  refs.forEach((r, i) => {
    const t = document.createElement('img');
    t.src = r.canvas.toDataURL();
    t.title = r.name;
    t.className = i === activeRef ? 'active' : '';
    t.onclick = () => setActiveRef(i);
    refThumbs.appendChild(t);
  });
}

function setActiveRef(i) {
  activeRef = i;
  sel = null;
  drawRef();
  renderThumbs();
  updateRefButtons();
  refHint.textContent = 'Drag a box around a pose, then “Extract selection” — or try “Auto-detect sprites”.';
}

dropzone.addEventListener('click', () => fileInput.click());
dropzone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
});
fileInput.addEventListener('change', () => {
  [...fileInput.files].forEach(addReferenceFile);
  fileInput.value = '';
});
['dragover', 'dragenter'].forEach((ev) =>
  dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) =>
  dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.remove('over'); }));
dropzone.addEventListener('drop', (e) => [...e.dataTransfer.files].forEach(addReferenceFile));
window.addEventListener('paste', (e) => {
  [...(e.clipboardData?.items || [])].forEach((item) => {
    if (item.type.startsWith('image/')) addReferenceFile(item.getAsFile());
  });
});

// ─── Reference canvas: draw + selection + color pick ────────────────────────

// The reference is drawn scaled to fit the canvas; view <-> image mapping
// uses this scale.
function refScale() {
  const r = refs[activeRef];
  if (!r) return 1;
  return Math.min(refCanvas.width / r.canvas.width, refCanvas.height / r.canvas.height, 1);
}

function drawRef() {
  const wrap = refCanvas.parentElement;
  const maxW = Math.max(200, wrap.clientWidth - 4);
  const r = refs[activeRef];
  if (!r) {
    refCanvas.width = maxW; refCanvas.height = 240;
    refCtx.clearRect(0, 0, refCanvas.width, refCanvas.height);
    return;
  }
  const s0 = Math.min(maxW / r.canvas.width, 420 / r.canvas.height, 1);
  refCanvas.width = Math.max(1, Math.round(r.canvas.width * s0));
  refCanvas.height = Math.max(1, Math.round(r.canvas.height * s0));
  const s = refScale();
  refCtx.imageSmoothingEnabled = s < 1;
  refCtx.clearRect(0, 0, refCanvas.width, refCanvas.height);
  refCtx.drawImage(r.canvas, 0, 0, r.canvas.width * s, r.canvas.height * s);

  if (sel) {
    const { x, y, w, h } = selRect();
    refCtx.save();
    refCtx.strokeStyle = '#f5c542';
    refCtx.lineWidth = 2;
    refCtx.setLineDash([6, 4]);
    refCtx.strokeRect(x * s + 0.5, y * s + 0.5, w * s, h * s);
    refCtx.restore();
  }
}

function selRect() {
  const x = Math.min(sel.x0, sel.x1), y = Math.min(sel.y0, sel.y1);
  return { x, y, w: Math.abs(sel.x1 - sel.x0), h: Math.abs(sel.y1 - sel.y0) };
}

function eventToImage(e) {
  // CSS may shrink the canvas further, so go client px -> canvas px -> image px.
  const rect = refCanvas.getBoundingClientRect();
  const r = refs[activeRef];
  const x = clamp(Math.round((e.clientX - rect.left) * (refCanvas.width / rect.width) / refScale()), 0, r.canvas.width - 1);
  const y = clamp(Math.round((e.clientY - rect.top) * (refCanvas.height / rect.height) / refScale()), 0, r.canvas.height - 1);
  return { x, y };
}

refCanvas.addEventListener('pointerdown', (e) => {
  if (activeRef < 0) return;
  const p = eventToImage(e);
  if (picking) {
    const d = refs[activeRef].canvas.getContext('2d').getImageData(p.x, p.y, 1, 1).data;
    keyColor = [d[0], d[1], d[2]];
    pickSwatch.style.background = `rgb(${d[0]},${d[1]},${d[2]})`;
    setPicking(false);
    bgModeSel.value = 'color';
    toast('Background color picked');
    reprocessAll();
    return;
  }
  dragging = true;
  sel = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
  refCanvas.setPointerCapture(e.pointerId);
  drawRef();
});
refCanvas.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  const p = eventToImage(e);
  sel.x1 = p.x; sel.y1 = p.y;
  drawRef();
});
refCanvas.addEventListener('pointerup', () => {
  dragging = false;
  if (sel && (selRect().w < 4 || selRect().h < 4)) { sel = null; drawRef(); }
  updateRefButtons();
});

function setPicking(on) {
  picking = on;
  refCanvas.classList.toggle('picking', on);
  pickBtn.classList.toggle('armed', on);
  if (on) refHint.textContent = 'Click the background color in the image…';
}

pickBtn.addEventListener('click', () => setPicking(!picking));

function updateRefButtons() {
  const has = activeRef >= 0;
  extractBtn.disabled = !(has && sel);
  autoBtn.disabled = !has;
  pickBtn.disabled = !has;
}

// ─── Frame extraction ─────────────────────────────────────────────────────────

extractBtn.addEventListener('click', () => {
  if (activeRef < 0 || !sel) return;
  const { x, y, w, h } = selRect();
  const src = refs[activeRef].canvas.getContext('2d').getImageData(x, y, w, h);
  addFrame(src);
  sel = null;
  drawRef();
  updateRefButtons();
});

autoBtn.addEventListener('click', () => {
  if (activeRef < 0) return;
  const r = refs[activeRef];
  const region = sel ? selRect() : { x: 0, y: 0, w: r.canvas.width, h: r.canvas.height };
  const src = r.canvas.getContext('2d').getImageData(region.x, region.y, region.w, region.h);
  const masked = new ImageData(new Uint8ClampedArray(src.data), src.width, src.height);
  applyBgRemoval(masked);
  const boxes = findComponents(masked);
  if (!boxes.length) {
    toast('No sprites found — try adjusting tolerance or picking the bg color');
    return;
  }
  // Cut from the already-masked pixels: re-running edge-flood removal on a
  // tight crop would eat the sprite, since the sprite touches every border.
  boxes.slice(0, MAX_AUTO_FRAMES).forEach((b) => {
    addFrame(cropImageData(masked, b.x, b.y, b.w, b.h), true);
  });
  toast(`Extracted ${Math.min(boxes.length, MAX_AUTO_FRAMES)} sprite${boxes.length === 1 ? '' : 's'}`);
  sel = null;
  drawRef();
  updateRefButtons();
});

function addFrame(srcData, premasked = false) {
  frames.push({
    id: nextFrameId++,
    name: 'frame' + nextFrameNum++,
    srcData,
    premasked,          // background already stripped at extraction time
    small: null,
    processed: null,
    axFrac: 0.5,
  });
  reprocessAll();
}

function cropImageData(img, x, y, w, h) {
  const out = new ImageData(w, h);
  for (let row = 0; row < h; row++) {
    const src = ((y + row) * img.width + x) * 4;
    out.data.set(img.data.subarray(src, src + w * 4), row * w * 4);
  }
  return out;
}

// ─── Background removal ──────────────────────────────────────────────────────

function colorDist2(data, i, r, g, b) {
  const dr = data[i] - r, dg = data[i + 1] - g, db = data[i + 2] - b;
  return dr * dr + dg * dg + db * db;
}

// Mutates img.data: sets alpha 0 on background pixels per current settings.
function applyBgRemoval(img) {
  const mode = bgModeSel.value;
  const tol = Number(tolInput.value);
  const tol2 = tol * tol * 3;
  const { data, width: w, height: h } = img;

  if (mode === 'none') return;

  if (mode === 'color' && keyColor) {
    const [kr, kg, kb] = keyColor;
    for (let i = 0; i < data.length; i += 4) {
      if (colorDist2(data, i, kr, kg, kb) <= tol2) data[i + 3] = 0;
    }
    return;
  }

  // Auto: flood fill inward from every border pixel; each flood removes
  // pixels close to its own seed color. Seeds do NOT drift as the flood
  // advances — drifting seeds walk across anti-aliased sprite edges and
  // eat the subject. Multi-color backdrops still peel away because every
  // border pixel starts a flood with its own local color.
  const visited = new Uint8Array(w * h);
  const stack = [];
  const pushSeed = (x, y) => {
    const p = y * w + x;
    if (!visited[p] && data[p * 4 + 3] > 0) {
      stack.push(p, data[p * 4], data[p * 4 + 1], data[p * 4 + 2]);
    }
  };
  for (let x = 0; x < w; x++) { pushSeed(x, 0); pushSeed(x, h - 1); }
  for (let y = 0; y < h; y++) { pushSeed(0, y); pushSeed(w - 1, y); }

  while (stack.length) {
    const sb = stack.pop(), sg = stack.pop(), sr = stack.pop(), p = stack.pop();
    if (visited[p]) continue;
    if (colorDist2(data, p * 4, sr, sg, sb) > tol2) continue;
    visited[p] = 1;
    data[p * 4 + 3] = 0;
    const x = p % w, y = (p / w) | 0;
    if (x > 0     && !visited[p - 1]) stack.push(p - 1, sr, sg, sb);
    if (x < w - 1 && !visited[p + 1]) stack.push(p + 1, sr, sg, sb);
    if (y > 0     && !visited[p - w]) stack.push(p - w, sr, sg, sb);
    if (y < h - 1 && !visited[p + w]) stack.push(p + w, sr, sg, sb);
  }
}

// ─── Connected components (auto-detect) ──────────────────────────────────────

function findComponents(img) {
  const { data, width: w, height: h } = img;
  const seen = new Uint8Array(w * h);
  let boxes = [];
  const minArea = Math.max(30, (w * h) / 8000);
  const stack = [];

  for (let p0 = 0; p0 < w * h; p0++) {
    if (seen[p0] || data[p0 * 4 + 3] === 0) continue;
    let minX = w, minY = h, maxX = 0, maxY = 0, area = 0;
    stack.length = 0;
    stack.push(p0);
    seen[p0] = 1;
    while (stack.length) {
      const p = stack.pop();
      const x = p % w, y = (p / w) | 0;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      area++;
      // 8-connectivity so anti-aliased diagonals stay in one piece.
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const np = ny * w + nx;
          if (!seen[np] && data[np * 4 + 3] > 0) { seen[np] = 1; stack.push(np); }
        }
      }
    }
    if (area >= minArea) boxes.push({ x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 });
  }

  // Merge boxes that overlap or nearly touch (a sprite can shatter into
  // pieces when thin limbs alias away).
  let merged = true;
  while (merged) {
    merged = false;
    outer:
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i], b = boxes[j], gap = 3;
        if (a.x - gap < b.x + b.w && b.x - gap < a.x + a.w &&
            a.y - gap < b.y + b.h && b.y - gap < a.y + a.h) {
          const nx = Math.min(a.x, b.x), ny = Math.min(a.y, b.y);
          a.w = Math.max(a.x + a.w, b.x + b.w) - nx;
          a.h = Math.max(a.y + a.h, b.y + b.h) - ny;
          a.x = nx; a.y = ny;
          boxes.splice(j, 1);
          merged = true;
          break outer;
        }
      }
    }
  }

  // Drop non-sprite shapes: divider lines and borders (extreme aspect
  // ratios), then text labels and ornaments (much shorter than the real
  // character art on the sheet).
  boxes = boxes.filter((b) => b.w / b.h <= 4 && b.h / b.w <= 8);
  if (boxes.length) {
    const tallest = Math.max(...boxes.map((b) => b.h));
    boxes = boxes.filter((b) => b.h >= tallest * 0.35);
  }

  // Reading order: group into rows by vertical overlap, then left-to-right.
  boxes.sort((a, b) => a.y - b.y);
  const rows = [];
  for (const b of boxes) {
    const row = rows.find((r) => b.y < r.bottom - b.h * 0.3);
    if (row) { row.items.push(b); row.bottom = Math.max(row.bottom, b.y + b.h); }
    else rows.push({ items: [b], bottom: b.y + b.h });
  }
  return rows.flatMap((r) => r.items.sort((a, b) => a.x - b.x));
}

// ─── Pixelation pipeline ──────────────────────────────────────────────────────

function processFrameSmall(frame) {
  // 1. Copy source, strip background.
  const raw = new ImageData(new Uint8ClampedArray(frame.srcData.data),
                            frame.srcData.width, frame.srcData.height);
  if (!frame.premasked) applyBgRemoval(raw);

  // 2. Despeckle + trim at full resolution — stray background-contaminated
  // motes must go BEFORE resampling, or they inflate the trim box and the
  // sprite comes out smaller than the target height.
  const img = despeckleAndTrim({ w: raw.width, h: raw.height, data: raw.data });
  if (!img) { frame.small = null; return; }

  // 3. Resample to the target height.
  const targetH = Number(targetHInput.value);
  const scale = targetH / img.h;
  const t = { x: 0, y: 0, w: img.w, h: img.h };
  const shim = { data: img.data, width: img.w };
  const dw = Math.max(1, Math.round(img.w * scale));
  frame.small = scale < 1
    ? boxDownsample(shim, t, dw, targetH)
    : nearestResample(shim, t, dw, targetH);

  // 4. Hard alpha edge — 16-bit sprites don't do soft feathering.
  const d = frame.small.data;
  for (let i = 3; i < d.length; i += 4) d[i] = d[i] >= 128 ? 255 : 0;

  // 5. Despeckle again at sprite scale: thresholding can shatter thin
  // features into crumbs. Then re-trim the freed margins.
  frame.small = despeckleAndTrim(frame.small);

  // 6. Synthesized-animation frames re-derive their transform from the
  // freshly processed pixels, so they track every settings change.
  if (frame.fx && frame.small) frame.small = applyFx(frame.small, frame.fx);
}

function despeckleAndTrim(small) {
  const { w, h, data } = small;
  let opaque = 0;
  for (let i = 3; i < data.length; i += 4) if (data[i] > 0) opaque++;
  const minIsland = despeckleCb.checked ? Math.max(5, Math.round(opaque * 0.004)) : 1;
  const seen = new Uint8Array(w * h);
  const stack = [];
  for (let p0 = 0; p0 < w * h; p0++) {
    if (seen[p0] || data[p0 * 4 + 3] === 0) continue;
    const pixels = [];
    stack.length = 0;
    stack.push(p0);
    seen[p0] = 1;
    while (stack.length) {
      const p = stack.pop();
      pixels.push(p);
      const x = p % w, y = (p / w) | 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const np = ny * w + nx;
          if (!seen[np] && data[np * 4 + 3] > 0) { seen[np] = 1; stack.push(np); }
        }
      }
    }
    if (pixels.length < minIsland) pixels.forEach((p) => { data[p * 4 + 3] = 0; });
  }

  return trimSmall(small);
}

function trimSmall(small) {
  const { w, h, data } = small;
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] > 0) {
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  const nw = maxX - minX + 1, nh = maxY - minY + 1;
  if (nw === w && nh === h) return small;
  const out = new Uint8ClampedArray(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    const src = ((y + minY) * w + minX) * 4;
    out.set(data.subarray(src, src + nw * 4), y * nw * 4);
  }
  return { w: nw, h: nh, data: out };
}

// ─── Animation synthesis (run cycle / bounce) ────────────────────────────────
//
// From one pose: if the sprite has detectable legs (two or more separated
// opaque columns in the bottom region), synthesize a hera-style run cycle —
// stride contacts (legs scissored) and pass frames (legs tucked, shorter, so
// bottom-aligned rendering lifts the feet). Otherwise fall back to a
// squash-bounce pair, the way the Zeus-disguise enemies animate.

function rowSegments(data, w, y) {
  const segs = [];
  let start = -1;
  for (let x = 0; x <= w; x++) {
    const on = x < w && data[(y * w + x) * 4 + 3] > 0;
    if (on && start < 0) start = x;
    else if (!on && start >= 0) { segs.push({ start, end: x - 1 }); start = -1; }
  }
  // Close 1px holes so dithered edges don't read as separate limbs.
  for (let i = segs.length - 2; i >= 0; i--) {
    if (segs[i + 1].start - segs[i].end <= 2) {
      segs[i].end = segs[i + 1].end;
      segs.splice(i + 1, 1);
    }
  }
  return segs.filter((s) => s.end - s.start + 1 >= 2);
}

function detectLegs(small) {
  const { w, h, data } = small;
  const maxLegH = Math.max(3, Math.floor(h * 0.45));
  let rows = 0, skipped = 0, legTop = -1;
  const splits = [];
  for (let y = h - 1; y >= h - maxLegH; y--) {
    const segs = rowSegments(data, w, y);
    if (segs.length >= 2) {
      let gapW = -1, gapC = 0;
      for (let i = 0; i + 1 < segs.length; i++) {
        const g = segs[i + 1].start - segs[i].end - 1;
        if (g > gapW) { gapW = g; gapC = Math.round((segs[i].end + segs[i + 1].start) / 2); }
      }
      splits.push(gapC);
      legTop = y;
      rows++;
    } else if (rows === 0 && skipped < 2) {
      skipped++;   // tolerate feet-together / ground-shadow rows at the very bottom
    } else {
      break;
    }
  }
  if (rows < Math.max(3, Math.round(h * 0.08))) return null;
  splits.sort((a, b) => a - b);
  return { legTop, split: splits[splits.length >> 1] };
}

function applyFx(small, fx) {
  if (fx.type === 'squash') return resampleSmall(small, 1.08, 0.85);
  const legs = detectLegs(small);
  if (!legs) {
    // Legs may vanish when settings change (e.g. tiny sprite height) —
    // degrade to a mild squash so the cycle still animates.
    return fx.type === 'pass' ? resampleSmall(small, 1.04, 0.9) : small;
  }
  if (fx.type === 'stride') return strideSmall(small, legs, fx.dir);
  // pass: half stride, legs tucked up
  return tuckSmall(strideSmall(small, legs, fx.dir * 0.5), legs.legTop);
}

// Scissor the legs apart: rows below legTop shear away from the gap, ramping
// with depth, so one leg plants forward and one trails back. A negative amt
// mirrors the leg region about the gap, making the other leg lead — the two
// contact poses of a run cycle.
function strideSmall(small, legs, amt) {
  const { w, h, data } = small;
  const legH = h - legs.legTop;
  const maxShift = Math.max(2, Math.round(legH * 0.55 * Math.abs(amt)));
  const mirror = amt < 0;
  const nw = w + 2 * maxShift;
  const splitOut = legs.split + maxShift;
  const out = new Uint8ClampedArray(nw * h * 4);
  for (let y = 0; y < h; y++) {
    const inLegs = y >= legs.legTop;
    const s = inLegs ? Math.round(maxShift * (y - legs.legTop + 1) / legH) : 0;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (data[i + 3] === 0) continue;
      let nx = x + maxShift + (inLegs ? (x <= legs.split ? -s : s) : 0);
      if (mirror && inLegs) nx = 2 * splitOut - nx;
      if (nx < 0 || nx >= nw) continue;
      const o = (y * nw + nx) * 4;
      out[o] = data[i]; out[o + 1] = data[i + 1]; out[o + 2] = data[i + 2]; out[o + 3] = data[i + 3];
    }
  }
  return trimSmall({ w: nw, h, data: out });
}

// Compress the leg region vertically (legs tucked mid-stride). The frame gets
// shorter, and bottom-aligned rendering turns that into lifted feet.
function tuckSmall(small, legTop, factor = 0.45) {
  const { w, h, data } = small;
  const legH = h - legTop;
  if (legH < 2) return small;
  const newLegH = Math.max(2, Math.round(legH * factor));
  const nh = legTop + newLegH;
  const out = new Uint8ClampedArray(w * nh * 4);
  out.set(data.subarray(0, legTop * w * 4));
  for (let ny = 0; ny < newLegH; ny++) {
    const sy = legTop + Math.min(legH - 1, Math.round(ny * legH / newLegH));
    out.set(data.subarray(sy * w * 4, (sy + 1) * w * 4), (legTop + ny) * w * 4);
  }
  return trimSmall({ w, h: nh, data: out });
}

function resampleSmall(small, fw, fh) {
  const { w, h, data } = small;
  const nw = Math.max(1, Math.round(w * fw)), nh = Math.max(1, Math.round(h * fh));
  const out = new Uint8ClampedArray(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    const sy = Math.min(h - 1, Math.floor(y * h / nh));
    for (let x = 0; x < nw; x++) {
      const sx = Math.min(w - 1, Math.floor(x * w / nw));
      const i = (sy * w + sx) * 4, o = (y * nw + x) * 4;
      out[o] = data[i]; out[o + 1] = data[i + 1]; out[o + 2] = data[i + 2]; out[o + 3] = data[i + 3];
    }
  }
  return { w: nw, h: nh, data: out };
}

function generateAnimation(idx) {
  const base = frames[idx];
  if (!base || !base.small) return;
  const mkVariant = (name, fx) => ({
    id: nextFrameId++,
    name,
    srcData: base.srcData,
    premasked: base.premasked,
    small: null,
    processed: null,
    axFrac: base.axFrac,
    fx,
  });
  const legs = detectLegs(base.small);
  if (legs) {
    frames.splice(idx + 1, 0,
      mkVariant('walk0', { type: 'stride', dir: 1 }),
      mkVariant('pass0', { type: 'pass',   dir: 1 }),
      mkVariant('walk1', { type: 'stride', dir: -1 }),
      mkVariant('pass1', { type: 'pass',   dir: -1 }));
    toast('Legs detected — generated a 4-frame run cycle');
  } else {
    const stem = base.name.replace(/\d+$/, '') || base.name;
    base.name = stem + '0';
    frames.splice(idx + 1, 0, mkVariant(stem + '1', { type: 'squash' }));
    toast('No legs found — generated a bounce (squash) frame');
  }
  reprocessAll();
}

// Alpha-weighted box average: transparent source pixels don't bleed the
// backdrop color into sprite edges.
function boxDownsample(img, t, dw, dh) {
  const { data, width: sw } = img;
  const out = new Uint8ClampedArray(dw * dh * 4);
  for (let dy = 0; dy < dh; dy++) {
    const sy0 = t.y + Math.floor(dy * t.h / dh);
    const sy1 = t.y + Math.max(sy0 - t.y + 1, Math.ceil((dy + 1) * t.h / dh));
    for (let dx = 0; dx < dw; dx++) {
      const sx0 = t.x + Math.floor(dx * t.w / dw);
      const sx1 = t.x + Math.max(sx0 - t.x + 1, Math.ceil((dx + 1) * t.w / dw));
      let r = 0, g = 0, b = 0, aSum = 0, n = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        for (let sx = sx0; sx < sx1; sx++) {
          const i = (sy * sw + sx) * 4;
          const a = data[i + 3];
          r += data[i] * a; g += data[i + 1] * a; b += data[i + 2] * a;
          aSum += a; n++;
        }
      }
      const o = (dy * dw + dx) * 4;
      if (aSum > 0) {
        out[o] = r / aSum; out[o + 1] = g / aSum; out[o + 2] = b / aSum;
        out[o + 3] = aSum / n;
      }
    }
  }
  return { w: dw, h: dh, data: out };
}

function nearestResample(img, t, dw, dh) {
  const { data, width: sw } = img;
  const out = new Uint8ClampedArray(dw * dh * 4);
  for (let dy = 0; dy < dh; dy++) {
    const sy = t.y + Math.min(t.h - 1, Math.floor(dy * t.h / dh));
    for (let dx = 0; dx < dw; dx++) {
      const sx = t.x + Math.min(t.w - 1, Math.floor(dx * t.w / dw));
      const i = (sy * sw + sx) * 4, o = (dy * dw + dx) * 4;
      out[o] = data[i]; out[o + 1] = data[i + 1]; out[o + 2] = data[i + 2]; out[o + 3] = data[i + 3];
    }
  }
  return { w: dw, h: dh, data: out };
}

// ─── Palette quantization (median cut) ───────────────────────────────────────

function buildPalette(pixels, k) {
  if (!pixels.length) return [[0, 0, 0]];
  let buckets = [pixels];
  while (buckets.length < k) {
    let bi = -1, bRange = -1, bCh = 0;
    buckets.forEach((bk, i) => {
      if (bk.length < 2) return;
      for (let ch = 0; ch < 3; ch++) {
        let lo = 255, hi = 0;
        for (const p of bk) { if (p[ch] < lo) lo = p[ch]; if (p[ch] > hi) hi = p[ch]; }
        if (hi - lo > bRange) { bRange = hi - lo; bi = i; bCh = ch; }
      }
    });
    if (bi < 0 || bRange === 0) break;
    const bk = buckets[bi];
    bk.sort((a, b) => a[bCh] - b[bCh]);
    const mid = bk.length >> 1;
    buckets.splice(bi, 1, bk.slice(0, mid), bk.slice(mid));
  }
  return buckets.map((bk) => {
    let r = 0, g = 0, b = 0;
    for (const p of bk) { r += p[0]; g += p[1]; b += p[2]; }
    return [Math.round(r / bk.length), Math.round(g / bk.length), Math.round(b / bk.length)];
  });
}

function nearestIndex(pal, r, g, b) {
  let best = 0, bd = Infinity;
  for (let i = 0; i < pal.length; i++) {
    const dr = pal[i][0] - r, dg = pal[i][1] - g, db = pal[i][2] - b;
    const d = dr * dr + dg * dg + db * db;
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}

function samplePixels(small, out, stride) {
  const d = small.data;
  for (let i = 0; i < d.length; i += 4 * stride) {
    if (d[i + 3] > 0) out.push([d[i], d[i + 1], d[i + 2]]);
  }
}

function quantizeFrame(small, pal) {
  const d = small.data;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue;
    const p = pal[nearestIndex(pal, d[i], d[i + 1], d[i + 2])];
    d[i] = p[0]; d[i + 1] = p[1]; d[i + 2] = p[2];
  }
}

// ─── Outline + final canvas ──────────────────────────────────────────────────

function finalizeFrame(frame) {
  if (!frame.small) { frame.processed = null; return; }
  const addOutline = outlineCb.checked;
  const pad = addOutline ? 1 : 0;
  const w = frame.small.w + pad * 2, h = frame.small.h + pad * 2;
  const out = new Uint8ClampedArray(w * h * 4);
  const src = frame.small.data, sw = frame.small.w;

  for (let y = 0; y < frame.small.h; y++) {
    for (let x = 0; x < sw; x++) {
      const i = (y * sw + x) * 4, o = ((y + pad) * w + (x + pad)) * 4;
      out[o] = src[i]; out[o + 1] = src[i + 1]; out[o + 2] = src[i + 2]; out[o + 3] = src[i + 3];
    }
  }

  if (addOutline) {
    const isOpaque = (x, y) =>
      x >= 0 && y >= 0 && x < w && y < h && out[(y * w + x) * 4 + 3] === 255;
    const [or_, og, ob] = OUTLINE_COLOR;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        if (out[o + 3] !== 0) continue;
        if (isOpaque(x - 1, y) || isOpaque(x + 1, y) || isOpaque(x, y - 1) || isOpaque(x, y + 1)) {
          out[o] = or_; out[o + 1] = og; out[o + 2] = ob; out[o + 3] = 254; // 254 marks outline
        }
      }
    }
    for (let i = 3; i < out.length; i += 4) if (out[i] === 254) out[i] = 255;
  }

  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  c.getContext('2d').putImageData(new ImageData(out, w, h), 0, 0);
  frame.processed = c;
}

// ─── Reprocess orchestration ─────────────────────────────────────────────────

let reprocessTimer = 0;
function reprocessAll() {
  clearTimeout(reprocessTimer);
  reprocessTimer = setTimeout(doReprocess, 60);
}

function doReprocess() {
  frames.forEach(processFrameSmall);

  const k = Number(colorCount.value);
  if (sharedPalCb.checked) {
    const pixels = [];
    frames.forEach((f) => {
      if (!f.small) return;
      const stride = Math.max(1, Math.floor((f.small.w * f.small.h) / 8000));
      samplePixels(f.small, pixels, stride);
    });
    if (pixels.length) {
      const pal = buildPalette(pixels, k);
      frames.forEach((f) => f.small && quantizeFrame(f.small, pal));
    }
  } else {
    frames.forEach((f) => {
      if (!f.small) return;
      const pixels = [];
      samplePixels(f.small, pixels, 1);
      quantizeFrame(f.small, buildPalette(pixels, k));
    });
  }

  frames.forEach(finalizeFrame);
  frames = frames.filter((f) => {
    if (!f.processed) toast(`"${f.name}" vanished after background removal — lower the tolerance?`);
    return f.processed;
  });

  renderFrameCards();
  rebuildExport();
}

// ─── Frame cards UI ──────────────────────────────────────────────────────────

function renderFrameCards() {
  frameList.querySelectorAll('.frame-card').forEach((el) => el.remove());
  framesEmpty.style.display = frames.length ? 'none' : '';

  frames.forEach((frame, idx) => {
    const card = document.createElement('div');
    card.className = 'frame-card';

    const prev = document.createElement('div');
    prev.className = 'preview';
    const pc = document.createElement('canvas');
    pc.width = frame.processed.width;
    pc.height = frame.processed.height;
    drawCardCanvas(pc, frame);
    const cardScale = Math.min(108 / pc.width, 96 / pc.height, 3);
    pc.style.width = (pc.width * cardScale) + 'px';
    pc.style.height = (pc.height * cardScale) + 'px';
    pc.title = 'Click to set anchor (ax)';
    pc.addEventListener('click', (e) => {
      const r = pc.getBoundingClientRect();
      frame.axFrac = clamp((e.clientX - r.left) / r.width, 0, 1);
      drawCardCanvas(pc, frame);
      rebuildExport();
    });
    prev.appendChild(pc);
    card.appendChild(prev);

    const nameIn = document.createElement('input');
    nameIn.type = 'text';
    nameIn.value = frame.name;
    nameIn.spellcheck = false;
    nameIn.addEventListener('change', () => {
      frame.name = sanitizeName(nameIn.value) || frame.name;
      nameIn.value = frame.name;
      rebuildExport();
    });
    card.appendChild(nameIn);

    const dims = document.createElement('div');
    dims.className = 'dims';
    dims.textContent = `${frame.processed.width}×${frame.processed.height} · ax ${frameAx(frame)}`;
    card.appendChild(dims);

    const row = document.createElement('div');
    row.className = 'row';
    const mk = (label, title, fn, cls) => {
      const b = document.createElement('button');
      b.innerHTML = label; b.title = title;
      if (cls) b.className = cls;
      b.addEventListener('click', fn);
      row.appendChild(b);
    };
    mk('&#9664;', 'Move earlier', () => moveFrame(idx, -1));
    mk('&#9889;', 'Auto-animate: run cycle if legs are detected, else a bounce', () => generateAnimation(idx));
    mk('&#10005;', 'Delete frame', () => { frames.splice(idx, 1); renderFrameCards(); rebuildExport(); }, 'del');
    mk('&#9654;', 'Move later', () => moveFrame(idx, +1));
    card.appendChild(row);

    frameList.appendChild(card);
  });
}

function drawCardCanvas(pc, frame) {
  const ctx = pc.getContext('2d');
  ctx.clearRect(0, 0, pc.width, pc.height);
  ctx.drawImage(frame.processed, 0, 0);
  const ax = frameAx(frame);
  ctx.fillStyle = 'rgba(245,197,66,0.7)';
  ctx.fillRect(ax, 0, 1, pc.height);
}

function frameAx(frame) {
  return clamp(Math.round(frame.axFrac * frame.processed.width), 0, frame.processed.width - 1);
}

function moveFrame(idx, dir) {
  const j = idx + dir;
  if (j < 0 || j >= frames.length) return;
  [frames[idx], frames[j]] = [frames[j], frames[idx]];
  renderFrameCards();
  rebuildExport();
}

function sanitizeName(s) {
  s = s.trim().replace(/[^A-Za-z0-9_$]/g, '_');
  if (/^[0-9]/.test(s)) s = '_' + s;
  return s.slice(0, 32);
}

// ─── Packing + export ────────────────────────────────────────────────────────

function rebuildExport() {
  if (!frames.length) {
    packed = null;
    sheetCtx.clearRect(0, 0, sheetCanvas.width, sheetCanvas.height);
    jsOut.value = '';
    downloadPngBtn.disabled = downloadJsonBtn.disabled = copyJsBtn.disabled = true;
    return;
  }

  // Ensure unique names in the metadata object.
  const used = new Set();
  frames.forEach((f) => {
    let n = f.name, i = 2;
    while (used.has(n)) n = f.name + '_' + i++;
    f.exportName = n;
    used.add(n);
  });

  const scale = Number(exportScale.value);
  const maxH = Math.max(...frames.map((f) => f.processed.height));
  const sheetH = (maxH + PAD * 2) * scale;
  let x = PAD;
  const rects = frames.map((f) => {
    const w = f.processed.width, h = f.processed.height;
    // Bottom-aligned: feet rest on a shared baseline, like hera-sheet.png.
    const r = {
      name: f.exportName,
      x: x * scale,
      y: (PAD + maxH - h) * scale,
      w: w * scale,
      h: h * scale,
      ax: frameAx(f) * scale,
      frame: f,
    };
    x += w + PAD;
    return r;
  });
  const sheetW = x * scale;

  const c = document.createElement('canvas');
  c.width = sheetW; c.height = sheetH;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  rects.forEach((r) => ctx.drawImage(r.frame.processed, r.x, r.y, r.w, r.h));

  packed = { canvas: c, rects, scale };

  // Preview.
  sheetCanvas.width = c.width;
  sheetCanvas.height = c.height;
  sheetCtx.imageSmoothingEnabled = false;
  sheetCtx.drawImage(c, 0, 0);

  jsOut.value = buildJsSnippet();
  downloadPngBtn.disabled = downloadJsonBtn.disabled = copyJsBtn.disabled = false;
}

function sheetBase() {
  return sanitizeName(sheetNameIn.value).toLowerCase() || 'sprites';
}

function buildJsSnippet() {
  const base = sheetBase();
  const constName = base.toUpperCase() + '_FRAMES';
  const pngName = base + '-sheet.png';
  const pad = (n) => String(n).padStart(3);
  const lines = packed.rects.map((r) =>
    `  ${r.name}: { x: ${pad(r.x)}, y: ${pad(r.y)}, w: ${pad(r.w)}, h: ${pad(r.h)}, ax: ${pad(r.ax)} },`);
  return [
    `// ${pngName} (${packed.canvas.width}x${packed.canvas.height}) — generated by 16-Bit Sprite Maker`,
    `// Frames are bottom-aligned (feet on a shared baseline). ax is the`,
    `// horizontal anchor: draw with the sprite's ax over the character's x.`,
    `//   ctx.drawImage(img, f.x, f.y, f.w, f.h,`,
    `//                 Math.round(charX - f.ax * s), Math.round(footY - f.h * s),`,
    `//                 f.w * s, f.h * s);`,
    `const ${constName} = {`,
    ...lines,
    `};`,
  ].join('\n');
}

downloadPngBtn.addEventListener('click', () => {
  packed.canvas.toBlob((blob) => downloadBlob(blob, sheetBase() + '-sheet.png'));
});

downloadJsonBtn.addEventListener('click', () => {
  const framesObj = {};
  packed.rects.forEach((r) => {
    framesObj[r.name] = { x: r.x, y: r.y, w: r.w, h: r.h, ax: r.ax };
  });
  const json = JSON.stringify({
    image: sheetBase() + '-sheet.png',
    sheetWidth: packed.canvas.width,
    sheetHeight: packed.canvas.height,
    baseline: 'bottom',
    frames: framesObj,
  }, null, 2);
  downloadBlob(new Blob([json], { type: 'application/json' }), sheetBase() + '-sheet.json');
});

copyJsBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(jsOut.value);
    toast('Frame data copied');
  } catch {
    jsOut.select();
    document.execCommand('copy');
    toast('Frame data copied');
  }
});

function downloadBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ─── Animation preview ───────────────────────────────────────────────────────

playBtn.addEventListener('click', () => {
  playing = !playing;
  playBtn.innerHTML = playing ? '&#10074;&#10074; Pause' : '&#9654; Play';
});

function animLoop(t) {
  requestAnimationFrame(animLoop);
  const dt = Math.min(0.1, (t - lastT) / 1000);
  lastT = t;
  if (playing && frames.length) {
    animAccum += dt * Number(fpsInput.value);
    if (animAccum >= 1) { animFrame += Math.floor(animAccum); animAccum %= 1; }
  }

  const w = animCanvas.width, h = animCanvas.height;
  animCtx.clearRect(0, 0, w, h);
  const ready = frames.filter((fr) => fr.processed);
  if (!ready.length) return;

  const f = ready[animFrame % ready.length];
  const maxH = Math.max(...ready.map((fr) => fr.processed.height));
  const maxW = Math.max(...ready.map((fr) => fr.processed.width));
  const s = Math.max(1, Math.floor(Math.min((w - 20) / maxW, (h - 30) / maxH)));

  const groundY = Math.round(h / 2 + (maxH * s) / 2);
  animCtx.strokeStyle = '#3a2a52';
  animCtx.beginPath();
  animCtx.moveTo(0, groundY + 0.5);
  animCtx.lineTo(w, groundY + 0.5);
  animCtx.stroke();

  // Pin by anchor, like the game does: ax sits on the canvas center line.
  const ax = frameAx(f);
  animCtx.imageSmoothingEnabled = false;
  animCtx.drawImage(f.processed,
    Math.round(w / 2 - ax * s),
    groundY - f.processed.height * s,
    f.processed.width * s,
    f.processed.height * s);
}
requestAnimationFrame(animLoop);

// ─── Settings wiring ─────────────────────────────────────────────────────────

targetHInput.addEventListener('input', () => {
  targetHOut.textContent = targetHInput.value + 'px';
  reprocessAll();
});
tolInput.addEventListener('input', () => {
  tolOut.textContent = tolInput.value;
  reprocessAll();
});
fpsInput.addEventListener('input', () => { fpsOut.textContent = fpsInput.value; });
[colorCount, bgModeSel, sharedPalCb, outlineCb, despeckleCb].forEach((el) =>
  el.addEventListener('change', reprocessAll));
[sheetNameIn, exportScale].forEach((el) =>
  el.addEventListener('change', rebuildExport));
window.addEventListener('resize', drawRef);

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

let toastTimer = 0;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200);
}

drawRef();
updateRefButtons();

// Hooks for automated testing (harmless in normal use).
window.__spriteMaker = {
  addReferenceImage,
  get frames() { return frames; },
  get refs() { return refs; },
  get packed() { return packed; },
  doReprocess,
};

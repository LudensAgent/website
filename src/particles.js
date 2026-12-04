import {
  BufferAttribute, BufferGeometry, DynamicDrawUsage, OrthographicCamera, Points, Scene,
  ShaderMaterial, Vector2, Vector3, Vector4, WebGLRenderer,
} from 'three';

const GRID_SIZE = 32;
const GRID_CELLS = GRID_SIZE * GRID_SIZE;
const DIRTY_BLOCK_PARTICLES = 1024;
const ORDER_BANDS = 20;
const ORDER_COLS = 32;
const ORDER_BUCKETS = ORDER_BANDS * ORDER_COLS;
const LIGHT_BLUE = new Vector3(.19, .43, .82);
const DARK_BLUE = new Vector3(.38, .64, 1.);
const DUST_LIGHT_BLUE = new Vector3(.24, .46, .81);
const DUST_DARK_BLUE = new Vector3(.5, .74, 1.);

function yieldMainThread() {
  if (typeof window !== 'undefined' && window.scheduler?.yield) return window.scheduler.yield();
  return new Promise(resolve => setTimeout(resolve, 0));
}

function buildSpatialGrid(cellIds, count) {
  const counts = new Int32Array(GRID_CELLS);
  for (let i = 0; i < count; i++) counts[cellIds[i]]++;
  const offsets = new Int32Array(GRID_CELLS + 1);
  for (let c = 0; c < GRID_CELLS; c++) offsets[c + 1] = offsets[c] + counts[c];
  const cursor = offsets.slice(0, GRID_CELLS);
  const indices = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    const c = cellIds[i];
    indices[cursor[c]++] = i;
  }
  return { offsets, indices };
}

/** O(N) counting/bucket sort over 20×32 spatial cells — replaces ~2.5M JS comparator calls. */
function bucketOrder2D(count, xs, ys, stride) {
  const counts = new Int32Array(ORDER_BUCKETS);
  const buckets = new Uint16Array(count);
  for (let i = 0; i < count; i++) {
    const base = stride === 2 ? i * 2 : i;
    const x = xs[base];
    const y = stride === 2 ? xs[base + 1] : ys[i];
    const bx = Math.max(0, Math.min(ORDER_COLS - 1, Math.floor(x * ORDER_COLS)));
    const by = Math.max(0, Math.min(ORDER_BANDS - 1, Math.floor(y * ORDER_BANDS)));
    const b = by * ORDER_COLS + bx;
    buckets[i] = b;
    counts[b]++;
  }
  const offsets = new Int32Array(ORDER_BUCKETS);
  let sum = 0;
  for (let b = 0; b < ORDER_BUCKETS; b++) {
    offsets[b] = sum;
    sum += counts[b];
  }
  const order = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    order[offsets[buckets[i]]++] = i;
  }
  return order;
}

/**
 * Asynchronously samples a unified dual-polarity artwork from BOTH light and dark PNGs
 * at identical (u, v) coordinates, yielding between small slices so animation never janks.
 * Writes directly into the pre-allocated GPU attribute buffers.
 */
async function sampleUnifiedArtworkAsync(
  lightImage,
  darkImage,
  count,
  portraitOrder,
  targetOut,
  lightRgbaOut,
  darkRgbaOut,
  isDisposed,
  { tintLight = false } = {},
) {
  await Promise.all([lightImage.decode(), darkImage.decode()]);
  if (isDisposed()) return null;

  const tw = Math.min(820, lightImage.naturalWidth || 820);
  const th = Math.round(tw * (lightImage.naturalHeight / Math.max(1, lightImage.naturalWidth)));

  const canvasL = document.createElement('canvas');
  canvasL.width = tw; canvasL.height = th;
  const ctxL = canvasL.getContext('2d', { willReadFrequently: true });
  ctxL.drawImage(lightImage, 0, 0, tw, th);
  const dataL = ctxL.getImageData(0, 0, tw, th).data;
  await yieldMainThread();
  if (isDisposed()) return null;

  const canvasD = document.createElement('canvas');
  canvasD.width = tw; canvasD.height = th;
  const ctxD = canvasD.getContext('2d', { willReadFrequently: true });
  ctxD.drawImage(darkImage, 0, 0, tw, th);
  const dataD = ctxD.getImageData(0, 0, tw, th).data;
  await yieldMainThread();
  if (isDisposed()) return null;

  let minPx = tw, maxPx = 0, minPy = th, maxPy = 0;
  let visibleCount = 0;
  for (let py = 0; py < th; py++) {
    const row = py * tw;
    for (let px = 0; px < tw; px++) {
      const off = (row + px) * 4;
      if (dataL[off + 3] >= 24 || dataD[off + 3] >= 24) {
        visibleCount++;
        if (px < minPx) minPx = px;
        if (px > maxPx) maxPx = px;
        if (py < minPy) minPy = py;
        if (py > maxPy) maxPy = py;
      }
    }
  }

  const spanX = Math.max(1, maxPx - minPx);
  const spanY = Math.max(1, maxPy - minPy);
  const visiblePixels = new Int32Array(visibleCount);
  let vp = 0;
  for (let py = minPy; py <= maxPy; py++) {
    const row = py * tw;
    for (let px = minPx; px <= maxPx; px++) {
      const off = (row + px) * 4;
      if (dataL[off + 3] >= 24 || dataD[off + 3] >= 24) visiblePixels[vp++] = row + px;
    }
  }
  await yieldMainThread();
  if (isDisposed()) return null;

  let s = 0x517cc1b7;
  const rand = () => {
    s = (Math.imul(s, 1664525) + 1013904223) | 0;
    return ((s >>> 0) / 4294967296);
  };

  const rawU = new Float32Array(count);
  const rawV = new Float32Array(count);
  const rawLightRgba = new Uint8Array(count * 4);
  const rawDarkRgba = new Uint8Array(count * 4);

  const clamp01 = v => Math.max(0, Math.min(1, v));
  const smooth = (a, b, x) => {
    const t = clamp01((x - a) / (b - a));
    return t * t * (3 - 2 * t);
  };
  const mix = (a, b, t) => a + (b - a) * t;

  let sliceStarted = performance.now();
  for (let k = 0; k < count; k++) {
    const pIdx = visiblePixels[Math.floor((k * visibleCount) / count)];
    const px = pIdx % tw;
    const py = (pIdx / tw) | 0;
    const off = pIdx * 4;
    const u = (px - minPx + (rand() - .5) * .6) / spanX;
    const v = (py - minPy + (rand() - .5) * .6) / spanY;
    rawU[k] = u;
    rawV[k] = v;

    const aL = dataL[off + 3];
    const aD = dataD[off + 3];
    const k4 = k * 4;

    if (aL > 0) {
      if (tintLight) {
        const lum = (0.299 * dataL[off] + 0.587 * dataL[off + 1] + 0.114 * dataL[off + 2]) / 255;
        const ink = clamp01(1 - lum);
        const crustLine = .79 - Math.abs(u - .50) * .63;
        const belowCrust = smooth(crustLine - .025, crustLine + .04, v);
        const deepRock = smooth(crustLine + .065, crustLine + .15, v);
        const treeZone = 1 - smooth(.24, .39, v);
        const mr = mix(.42, .22, ink), mg = mix(.69, .48, ink), mb = mix(.72, .58, ink);
        const tr = mix(.24, .14, ink), tg = mix(.58, .38, ink), tb = mix(.58, .44, ink);
        const topR = mix(mr, tr, treeZone * .75), topG = mix(mg, tg, treeZone * .75), topB = mix(mb, tb, treeZone * .75);
        const lr = mix(.38, .24, ink), lg = mix(.44, .31, ink), lb = mix(.56, .46, ink);
        const br = mix(.20, .09, ink), bg = mix(.38, .22, ink), bb = mix(.72, .52, ink);
        rawLightRgba[k4] = Math.round(clamp01(mix(mix(topR, lr, belowCrust), br, deepRock)) * 255);
        rawLightRgba[k4 + 1] = Math.round(clamp01(mix(mix(topG, lg, belowCrust), bg, deepRock)) * 255);
        rawLightRgba[k4 + 2] = Math.round(clamp01(mix(mix(topB, lb, belowCrust), bb, deepRock)) * 255);
      } else {
        rawLightRgba[k4] = dataL[off];
        rawLightRgba[k4 + 1] = dataL[off + 1];
        rawLightRgba[k4 + 2] = dataL[off + 2];
      }
      rawLightRgba[k4 + 3] = aL;
    } else {
      // Invisible in Light mode: seed RGB from Dark polarity to avoid black-fringe crossfade.
      rawLightRgba[k4] = aD > 0 ? dataD[off] : 165;
      rawLightRgba[k4 + 1] = aD > 0 ? dataD[off + 1] : 195;
      rawLightRgba[k4 + 2] = aD > 0 ? dataD[off + 2] : 205;
      rawLightRgba[k4 + 3] = 0;
    }

    if (aD > 0) {
      rawDarkRgba[k4] = dataD[off];
      rawDarkRgba[k4 + 1] = dataD[off + 1];
      rawDarkRgba[k4 + 2] = dataD[off + 2];
      rawDarkRgba[k4 + 3] = aD;
    } else {
      // Invisible in Dark mode: seed RGB from Light polarity to keep Light <-> Dark transitions fringe-free.
      rawDarkRgba[k4] = rawLightRgba[k4];
      rawDarkRgba[k4 + 1] = rawLightRgba[k4 + 1];
      rawDarkRgba[k4 + 2] = rawLightRgba[k4 + 2];
      rawDarkRgba[k4 + 3] = 0;
    }

    if ((k & 8191) === 8191 && performance.now() - sliceStarted > 4.5) {
      await yieldMainThread();
      if (isDisposed()) return null;
      sliceStarted = performance.now();
    }
  }

  const tOrder = bucketOrder2D(count, rawU, rawV, 1);
  await yieldMainThread();
  if (isDisposed()) return null;

  const cells = new Uint16Array(count);
  sliceStarted = performance.now();
  for (let rank = 0; rank < count; rank++) {
    const pi = portraitOrder[rank];
    const ti = tOrder[rank];
    const u = rawU[ti];
    const v = rawV[ti];
    targetOut[pi * 2] = u;
    targetOut[pi * 2 + 1] = v;
    const tcx = Math.max(0, Math.min(GRID_SIZE - 1, Math.floor(u * GRID_SIZE)));
    const tcy = Math.max(0, Math.min(GRID_SIZE - 1, Math.floor(v * GRID_SIZE)));
    cells[pi] = (tcy << 5) | tcx;
    const p4 = pi * 4;
    const t4 = ti * 4;
    lightRgbaOut[p4] = rawLightRgba[t4];
    lightRgbaOut[p4 + 1] = rawLightRgba[t4 + 1];
    lightRgbaOut[p4 + 2] = rawLightRgba[t4 + 2];
    lightRgbaOut[p4 + 3] = rawLightRgba[t4 + 3];
    darkRgbaOut[p4] = rawDarkRgba[t4];
    darkRgbaOut[p4 + 1] = rawDarkRgba[t4 + 1];
    darkRgbaOut[p4 + 2] = rawDarkRgba[t4 + 2];
    darkRgbaOut[p4 + 3] = rawDarkRgba[t4 + 3];

    if ((rank & 16383) === 16383 && performance.now() - sliceStarted > 4.5) {
      await yieldMainThread();
      if (isDisposed()) return null;
      sliceStarted = performance.now();
    }
  }
  return { cells, aspect: spanX / spanY };
}

/** GPU entrance, 4-scene C2 curl-flow starfield morph, dual-polarity theme crossfade, and fluid spring interaction. */
export async function createParticlePortrait({
  canvas,
  image,
  terrainLightImage,
  terrainDarkImage,
  stellarisLightImage,
  stellarisDarkImage,
  stardewLightImage,
  stardewDarkImage,
  anchor,
  terrainAnchor,
  stellarisAnchor,
  stardewAnchor,
  reducedMotion,
  theme,
  initialScene = 'hero',
  onUpdate,
}) {
  await image.decode();
  const compact = matchMedia('(max-width: 700px)').matches;
  const sample = document.createElement('canvas');
  const density = Math.min(devicePixelRatio, 1.4);
  const sampleWidth = Math.round(Math.max(384, Math.min(compact ? 440 : 780, anchor.getBoundingClientRect().width * density)) / 2) * 2;
  sample.width = sampleWidth;
  sample.height = Math.round(sampleWidth * image.naturalHeight / image.naturalWidth);
  const sampling = sample.getContext('2d', { willReadFrequently: true });
  sampling.drawImage(image, 0, 0, sample.width, sample.height);
  const pixels = sampling.getImageData(0, 0, sample.width, sample.height).data;
  const step = 2;
  const capacity = Math.ceil(sample.width / step) * Math.ceil(sample.height / step);
  const positions = new Float32Array(capacity * 3);
  const colors = new Uint8Array(capacity * 4);
  const randoms = new Float32Array(capacity * 3);
  const meta = new Float32Array(capacity * 4);
  const formedPositions = new Float32Array(capacity * 2);
  const formedCells = new Uint16Array(capacity);
  const scatteredCells = new Uint16Array(capacity);
  const aspectRatio = image.naturalWidth / image.naturalHeight;
  let count = 0;
  let sliceStarted = performance.now();

  for (let y = 0; y < sample.height; y += step) {
    const v = y / sample.height;
    const edge = .25 + Math.sin(v * 15) * .025;
    const upperRaw = Math.max(0, Math.min(1, (v - .06) / .12));
    const upper = upperRaw * upperRaw * (3 - 2 * upperRaw);
    const lowerRaw = Math.max(0, Math.min(1, (v - .55) / .15));
    const verticalMask = upper * (1 - lowerRaw * lowerRaw * (3 - 2 * lowerRaw));
    const rowOffset = y * sample.width;

    for (let x = 0; x < sample.width; x += step) {
      const offset = (rowOffset + x) * 4;
      const alpha = pixels[offset + 3];
      if (alpha < 32) continue;

      const u = x / sample.width;
      const r0 = Math.random();
      const r1 = Math.random();
      const seed = Math.random();
      const seed2 = seed * seed;
      const seed6 = seed2 * seed2 * seed2;

      let h = 0;
      if (verticalMask > 0 && u < edge + .11) {
        const blendRaw = Math.max(0, Math.min(1, (u - edge + .11) / .22));
        const brRaw = Math.max(0, Math.min(1, ((pixels[offset + 2] - pixels[offset]) / 255 - .035) / .085));
        const bgRaw = Math.max(0, Math.min(1, ((pixels[offset + 2] - pixels[offset + 1]) / 255 - .015) / .075));
        if (brRaw > 0 && bgRaw > 0) {
          h = (1 - blendRaw * blendRaw * (3 - 2 * blendRaw))
            * verticalMask
            * brRaw * brRaw * (3 - 2 * brRaw)
            * bgRaw * bgRaw * (3 - 2 * bgRaw) * .9;
        }
      }

      let formedX = u;
      let formedY = v;
      if (h > 0) {
        const drift = h * Math.sqrt(h) * (.12 + seed6 * .88) / 760;
        formedX = u - drift * (30 + r0 * 160);
        formedY = v - drift * (r1 - .5) * 110 * aspectRatio;
      }

      const index3 = count * 3;
      const index4 = count * 4;
      positions[index3] = formedX;
      positions[index3 + 1] = formedY;
      positions[index3 + 2] = count & 3;
      colors[index4] = pixels[offset];
      colors[index4 + 1] = pixels[offset + 1];
      colors[index4 + 2] = pixels[offset + 2];
      colors[index4 + 3] = alpha;
      randoms[index3] = r0;
      randoms[index3 + 1] = r1;
      randoms[index3 + 2] = seed;
      meta[index4] = h;
      meta[index4 + 1] = h * seed;
      meta[index4 + 2] = .035 + seed6 * .32;
      meta[index4 + 3] = .3 + seed * .5;
      formedPositions[count * 2] = formedX;
      formedPositions[count * 2 + 1] = formedY;

      const fcx = Math.max(0, Math.min(GRID_SIZE - 1, Math.floor(formedX * GRID_SIZE)));
      const fcy = Math.max(0, Math.min(GRID_SIZE - 1, Math.floor(formedY * GRID_SIZE)));
      formedCells[count] = (fcy << 5) | fcx;
      const scx = Math.min(GRID_SIZE - 1, Math.floor(r0 * GRID_SIZE));
      const scy = Math.min(GRID_SIZE - 1, Math.floor(r1 * GRID_SIZE));
      scatteredCells[count] = (scy << 5) | scx;
      count++;
    }
    if (y % 32 === 0 && performance.now() - sliceStarted > 6) {
      if (window.scheduler?.yield) await window.scheduler.yield();
      else await new Promise(resolve => setTimeout(resolve, 0));
      sliceStarted = performance.now();
    }
  }

  const formedGrid = buildSpatialGrid(formedCells, count);
  const scatteredGrid = buildSpatialGrid(scatteredCells, count);
  const portraitOrder = bucketOrder2D(count, formedPositions, null, 2);

  // Pre-allocate Scene 2 (Minecraft), Scene 3 (Stellaris), & Scene 4 (Stardew Valley) GPU buffers so shader compiles once.
  const terrainPositions = new Float32Array(count * 2);
  const terrainLightRgba = new Uint8Array(count * 4);
  const terrainDarkRgba = new Uint8Array(count * 4);
  let terrainGrid = null;
  let terrainAspect = 1.365;
  let terrainReady = false;

  const stellarisPositions = new Float32Array(count * 2);
  const stellarisLightRgba = new Uint8Array(count * 4);
  const stellarisDarkRgba = new Uint8Array(count * 4);
  let stellarisGrid = null;
  let stellarisAspect = 1.9248;
  let stellarisReady = false;

  const stardewPositions = new Float32Array(count * 2);
  const stardewLightRgba = new Uint8Array(count * 4);
  const stardewDarkRgba = new Uint8Array(count * 4);
  let stardewGrid = null;
  let stardewAspect = 1.563;
  let stardewReady = false;

  let pendingScene = null;

  const context = canvas.getContext('webgl2', {
    alpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: 'high-performance',
  });
  if (!context) throw new Error('WebGL 2 is unavailable');
  const renderer = new WebGLRenderer({ canvas, context, alpha: true, antialias: false, depth: false, stencil: false });
  renderer.setClearColor(0x000000, 0);
  const scene = new Scene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, -100, 100);
  camera.position.z = 10;

  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(positions.subarray(0, count * 3), 3));
  geometry.setAttribute('rgba', new BufferAttribute(colors.subarray(0, count * 4), 4, true));
  geometry.setAttribute('randoms', new BufferAttribute(randoms.subarray(0, count * 3), 3));
  geometry.setAttribute('meta', new BufferAttribute(meta.subarray(0, count * 4), 4));
  const worldTargetAttr = new BufferAttribute(terrainPositions, 2);
  const worldLightAttr = new BufferAttribute(terrainLightRgba, 4, true);
  const worldDarkAttr = new BufferAttribute(terrainDarkRgba, 4, true);
  geometry.setAttribute('worldTarget', worldTargetAttr);
  geometry.setAttribute('worldLightRgba', worldLightAttr);
  geometry.setAttribute('worldDarkRgba', worldDarkAttr);
  const stellarisTargetAttr = new BufferAttribute(stellarisPositions, 2);
  const stellarisLightAttr = new BufferAttribute(stellarisLightRgba, 4, true);
  const stellarisDarkAttr = new BufferAttribute(stellarisDarkRgba, 4, true);
  geometry.setAttribute('stellarisTarget', stellarisTargetAttr);
  geometry.setAttribute('stellarisLightRgba', stellarisLightAttr);
  geometry.setAttribute('stellarisDarkRgba', stellarisDarkAttr);
  const stardewTargetAttr = new BufferAttribute(stardewPositions, 2);
  const stardewLightAttr = new BufferAttribute(stardewLightRgba, 4, true);
  const stardewDarkAttr = new BufferAttribute(stardewDarkRgba, 4, true);
  geometry.setAttribute('stardewTarget', stardewTargetAttr);
  geometry.setAttribute('stardewLightRgba', stardewLightAttr);
  geometry.setAttribute('stardewDarkRgba', stardewDarkAttr);

  const offsets = new Float32Array(count * 2);
  const velocities = new Float32Array(count * 2);
  const interactionAttribute = new BufferAttribute(offsets, 2).setUsage(DynamicDrawUsage);
  geometry.setAttribute('interactionOffset', interactionAttribute);

  const activeList = new Int32Array(count);
  const activeMask = new Uint8Array(count);
  let activeCount = 0;
  const blockCount = Math.ceil(count / DIRTY_BLOCK_PARTICLES);
  const dirtyBlocks = new Uint8Array(blockCount);

  const entryModes = ['converge', 'vortex', 'stream'];
  const entryDuration = 4.2;
  let entryMode = Math.floor(Math.random() * entryModes.length);
  const initialDark = theme === 'dark' ? 1 : 0;
  const portraitBlue = new Vector3().lerpVectors(LIGHT_BLUE, DARK_BLUE, initialDark);
  const dustBlue = new Vector3().lerpVectors(DUST_LIGHT_BLUE, DUST_DARK_BLUE, initialDark);

  const material = new ShaderMaterial({
    transparent: true, depthTest: false, depthWrite: false,
    uniforms: {
      pointSize: { value: 2 },
      terrainPointSize: { value: 2 },
      stellarisPointSize: { value: 2 },
      stardewPointSize: { value: 2 },
      assembly: { value: 0 },
      dark: { value: initialDark },
      uBlue: { value: portraitBlue },
      time: { value: 0 },
      intro: { value: 0 },
      spread: { value: 0 },
      sceneFrom: { value: 0 },
      sceneTo: { value: 0 },
      sceneMix: { value: 0 },
      entryMode: { value: entryMode },
      viewport: { value: new Vector2(1, 1) },
      figure: { value: new Vector4() },
      terrainBox: { value: new Vector4() },
      stellarisBox: { value: new Vector4() },
      stardewBox: { value: new Vector4() },
      motion: { value: reducedMotion ? .25 : 1 },
    },
    vertexShader: `
      attribute vec4 rgba;
      attribute vec3 randoms;
      attribute vec4 meta;
      attribute vec2 worldTarget;
      attribute vec4 worldLightRgba;
      attribute vec4 worldDarkRgba;
      attribute vec2 stellarisTarget;
      attribute vec4 stellarisLightRgba;
      attribute vec4 stellarisDarkRgba;
      attribute vec2 stardewTarget;
      attribute vec4 stardewLightRgba;
      attribute vec4 stardewDarkRgba;
      attribute vec2 interactionOffset;
      uniform float pointSize, terrainPointSize, stellarisPointSize, stardewPointSize, assembly, dark, time, intro, spread, sceneFrom, sceneTo, sceneMix, entryMode, motion;
      uniform vec3 uBlue;
      uniform vec2 viewport;
      uniform vec4 figure;
      uniform vec4 terrainBox;
      uniform vec4 stellarisBox;
      uniform vec4 stardewBox;
      varying vec3 vColor;
      varying float vAlpha;
      varying float vInnerSq;

      struct SceneSample {
        vec2 pos;
        vec3 color;
        float alpha;
        float ptSize;
        float inner;
        float waveCoord;
        float assemblyMul;
      };

      // Divergence-free 2D curl velocity derived analytically from a smooth streamfunction.
      vec2 flowField(vec2 uv, float t) {
        float a = uv.x * 2.4 + t * .55;
        float b = uv.y * 2.1 - t * .42;
        float c = (uv.x - uv.y) * 3.1 + t * .38;
        float dpsiDx = 2.4 * cos(a) * cos(b) + 1.55 * cos(c);
        float dpsiDy = -2.1 * sin(a) * sin(b) - 1.55 * cos(c);
        return vec2(dpsiDy, -dpsiDx);
      }

      SceneSample evalScene(float id, float settleAmt, float seed, float haze, float hazeSeed) {
        SceneSample res;
        if (id < .5) {
          vec2 target = figure.xy + vec2(position.x * figure.z, -position.y * figure.w);
          if (hazeSeed > 0.0001 && settleAmt > 0.001) {
            target += vec2(sin(time * .4 + seed * 40.) * 3., cos(time * .3 + seed * 30.) * 2.) * hazeSeed * motion * settleAmt;
          }
          vec2 p = target;
          if (intro < 1.) {
            float delay = entryMode > 1.5 ? position.y * .24 + seed * .06 : seed * .16;
            float t = clamp((intro - delay) / (1. - delay), 0., 1.);
            float invT = 1. - t;
            float invT2 = invT * invT;
            float ease = 1. - invT2 * invT2;
            float arc = sin(t * 3.14159265) * invT * 1.35;
            if (entryMode < .5) {
              vec2 origin = (randoms.xy - .5) * viewport * 1.5;
              if (position.z < .5) origin.x = -viewport.x * .65;
              else if (position.z < 1.5) origin.x = viewport.x * .65;
              else if (position.z < 2.5) origin.y = -viewport.y * .65;
              else origin.y = viewport.y * .65;
              p = mix(origin, target, ease) + vec2(arc * (seed - .5) * 130., 0.);
            } else if (entryMode < 1.5) {
              float angle = randoms.x * 6.2831853 + t * 5.5;
              float radius = max(viewport.x, viewport.y) * (.55 + randoms.y * .3);
              vec2 center = figure.xy + vec2(figure.z * .5, -figure.w * .42);
              vec2 orbit = center + vec2(cos(angle), sin(angle) * .7) * radius;
              p = mix(orbit, target, ease);
            } else {
              vec2 origin = viewport * vec2(.6 + randoms.x * .55, .55 + randoms.y * .45);
              p = mix(origin, target, ease);
              p += vec2(-arc * viewport.x * .18, sin(t * 6.2831853 + seed * 3.) * arc * 65.);
            }
          }
          if (spread > 0.) {
            vec2 scattered = (randoms.xy - .5) * viewport * 1.08;
            scattered += vec2(sin(time * .45 + seed * 40.), cos(time * .35 + seed * 30.)) * 6.;
            p = mix(p, scattered, spread * settleAmt);
          }
          float vHaze = haze * assembly * settleAmt;
          res.pos = p;
          res.color = mix(rgba.rgb, vec3(.35, .61, .95), vHaze * .25);
          res.alpha = rgba.a * (1. - .25 * vHaze);
          res.ptSize = pointSize * mix(1., .4 + seed * .46, vHaze);
          res.inner = mix(.43, .22, vHaze);
          res.waveCoord = clamp(position.x * .62 + (1. - position.y) * .38, 0., 1.);
          res.assemblyMul = assembly;
          return res;
        }
        if (id < 1.5) {
          vec4 terrainRgba = mix(worldLightRgba, worldDarkRgba, dark);
          vec2 tPos = terrainBox.xy + vec2(worldTarget.x * terrainBox.z, -worldTarget.y * terrainBox.w);
          float canopyMask = 1. - smoothstep(.26, .42, worldTarget.y);
          if (canopyMask > 0.001 && terrainRgba.a > .35 && settleAmt > 0.001) {
            float scale = terrainBox.z / 700.;
            float gust = sin(time * 1.25 + worldTarget.x * 4.5) * .72 + sin(time * 2.1 + worldTarget.x * 9. + seed * 1.4) * .28;
            float sway = canopyMask * settleAmt * motion * scale;
            tPos += vec2(gust * 2.2, cos(time * 1.05 + worldTarget.x * 5. + seed * 1.2) * .75) * sway;
          }
          res.pos = tPos;
          res.color = terrainRgba.rgb;
          res.alpha = terrainRgba.a;
          res.ptSize = terrainPointSize * mix(.82, 1.08, terrainRgba.a);
          res.inner = .38;
          res.waveCoord = clamp(worldTarget.y * .65 + worldTarget.x * .35, 0., 1.);
          res.assemblyMul = 1.;
          return res;
        }
        if (id < 2.5) {
          // Scene 2: Stellaris Dyson Sphere study (convective star plasma, stately orbital habitat hover, & cruising fleet).
          vec4 dysonRgba = mix(stellarisLightRgba, stellarisDarkRgba, dark);
          vec2 dPos = stellarisBox.xy + vec2(stellarisTarget.x * stellarisBox.z, -stellarisTarget.y * stellarisBox.w);
          float starPulseBoost = 1.;
          if (dysonRgba.a > .08 && settleAmt > 0.001) {
            float scale = stellarisBox.z / 700.;
            float cosmicAmp = settleAmt * motion * scale;
            // 1. Blazing central star plasma behind geodesic Dyson struts:
            //    selected by radial star disc + cyan chroma so dark-cobalt Dyson frame & armor stay rock-solid.
            vec2 starDelta = vec2((stellarisTarget.x - .296) * 1.925, stellarisTarget.y - .506);
            float starDist = length(starDelta);
            float inStar = 1. - smoothstep(.23, .285, starDist);
            float cyanChroma = smoothstep(.46, .58, stellarisLightRgba.g) * smoothstep(.17, .24, stellarisLightRgba.g - stellarisLightRgba.r);
            float starPlasma = inStar * max(cyanChroma, 1. - smoothstep(.04, .12, stellarisLightRgba.a));
            if (starPlasma > 0.001) {
              vec2 radialDir = starDist > 0.004 ? starDelta / starDist : vec2(0., 1.);
              float starAngle = starDist > 0.004 ? atan(starDelta.y, starDelta.x) : 0.;
              float swirl = sin(time * 1.35 + starDist * 22. - starAngle * 2.) * 1.9;
              float breathe = sin(time * .95 + starDist * 10.) * 1.5;
              vec2 tangDir = vec2(-radialDir.y, radialDir.x);
              dPos += (radialDir * breathe + tangDir * swirl) * starPlasma * cosmicAmp;
              starPulseBoost = 1. + sin(time * 1.4 + seed * 6.2831) * .08 * starPlasma * settleAmt * motion;
            } else {
              // 2. Floating orbital habitats: each megacity hovers smoothly as one rigid platform.
              float mainHab = smoothstep(.43, .465, stellarisTarget.x) * (1. - smoothstep(.685, .715, stellarisTarget.x))
                * smoothstep(.56, .60, stellarisTarget.y) * (1. - smoothstep(.80, .84, stellarisTarget.y));
              float midHab = smoothstep(.54, .57, stellarisTarget.x) * (1. - smoothstep(.73, .76, stellarisTarget.x))
                * smoothstep(.43, .465, stellarisTarget.y) * (1. - smoothstep(.56, .59, stellarisTarget.y));
              float leftHab = (1. - smoothstep(.10, .13, stellarisTarget.x))
                * smoothstep(.60, .64, stellarisTarget.y) * (1. - smoothstep(.82, .86, stellarisTarget.y));
              float habitatMask = max(mainHab, max(midHab, leftHab));
              if (habitatMask > 0.001) {
                float habHover = sin(time * .88) * mainHab + sin(time * .82 + 1.9) * midHab + sin(time * .92 + 3.6) * leftHab;
                dPos.y += habHover * 2.2 * cosmicAmp;
              } else {
                // 3. Receding starship fleet on the right: smooth orbital cruise & subtle vertical drift.
                float fleetMask = smoothstep(.70, .74, stellarisTarget.x) * smoothstep(.42, .47, stellarisTarget.y) * (1. - smoothstep(.82, .88, stellarisTarget.y));
                if (fleetMask > 0.001) {
                  float cruisePhase = time * 1.25 - stellarisTarget.x * 6.5;
                  dPos += vec2(sin(cruisePhase) * 2.6, cos(cruisePhase * .9 + stellarisTarget.y * 5.) * 1.1) * fleetMask * cosmicAmp;
                }
              }
            }
          }
          res.pos = dPos;
          res.color = dysonRgba.rgb;
          res.alpha = dysonRgba.a;
          res.ptSize = stellarisPointSize * mix(.84, 1.08, dysonRgba.a) * starPulseBoost;
          res.inner = .38;
          res.waveCoord = clamp(stellarisTarget.x * .66 + stellarisTarget.y * .34, 0., 1.);
          res.assemblyMul = 1.;
          return res;
        }
        // Scene 3: Stardew Valley horizon study (coherent rising chimney smoke, tree breeze, & slow cloud drift).
        vec4 stardewRgba = mix(stardewLightRgba, stardewDarkRgba, dark);
        vec2 sPos = stardewBox.xy + vec2(stardewTarget.x * stardewBox.z, -stardewTarget.y * stardewBox.w);
        if (stardewRgba.a > .08 && settleAmt > 0.001) {
          float scale = stardewBox.z / 700.;
          float breezeAmp = settleAmt * motion * scale;
          // 1. Chimney smoke plume (u: 0.36..0.49, v: 0.0..0.23): anchored at chimney rim, curls visibly upward.
          float smokeX = smoothstep(.35, .385, stardewTarget.x) * (1. - smoothstep(.46, .495, stardewTarget.x));
          float smokeRise = 1. - smoothstep(.02, .225, stardewTarget.y);
          float smokeMask = smokeX * smokeRise;
          if (smokeMask > 0.001) {
            float plumePhase = time * 1.9 - stardewTarget.y * 28.;
            float curlX = sin(plumePhase) * 6.5 + sin(plumePhase * 1.7 + seed * 1.6) * 2.2;
            float liftY = (sin(plumePhase * .85 + 1.1) * 1.8 + cos(time * 1.2 + seed * 2.2) * 1.1);
            sPos += vec2(curlX + smokeRise * 2.8, liftY) * smokeMask * breezeAmp;
          } else {
            // 2. Right oak crown (u: 0.76..1.0, v: 0.20..0.54) & left pine tops (u: 0.0..0.15, v: 0.12..0.52):
            //    spatially coherent valley breeze anchored toward trunks, with delicate per-leaf rustle.
            float oakMask = smoothstep(.75, .81, stardewTarget.x) * smoothstep(.18, .25, stardewTarget.y) * (1. - smoothstep(.44, .56, stardewTarget.y));
            float pineMask = (1. - smoothstep(.11, .165, stardewTarget.x)) * smoothstep(.10, .18, stardewTarget.y) * (1. - smoothstep(.42, .54, stardewTarget.y));
            float foliageMask = max(oakMask, pineMask);
            if (foliageMask > 0.001) {
              float gust = sin(time * 1.35 + stardewTarget.x * 3.8 + stardewTarget.y * 2.2) * .72
                + sin(time * 2.45 + stardewTarget.x * 8.5 + seed * 1.5) * .28;
              float bob = cos(time * 1.15 + stardewTarget.x * 5. + seed * 1.3);
              sPos += vec2(gust * 3.8, bob * 1.25) * foliageMask * breezeAmp;
            } else {
              // 3. Distant drifting clouds & subtle gliding birds in upper sky (v < 0.17).
              float leftCloud = smoothstep(.16, .20, stardewTarget.x) * (1. - smoothstep(.29, .33, stardewTarget.x)) * (1. - smoothstep(.09, .14, stardewTarget.y));
              float rightCloud = smoothstep(.74, .78, stardewTarget.x) * (1. - smoothstep(.89, .93, stardewTarget.x)) * (1. - smoothstep(.12, .16, stardewTarget.y));
              float cloudMask = max(leftCloud, rightCloud);
              float birdMask = smoothstep(.61, .64, stardewTarget.x) * (1. - smoothstep(.73, .76, stardewTarget.x))
                * smoothstep(.07, .10, stardewTarget.y) * (1. - smoothstep(.16, .19, stardewTarget.y));
              if (cloudMask > 0.001) {
                sPos.x += sin(time * .42 + stardewTarget.x * 2.) * 4.2 * cloudMask * breezeAmp;
              } else if (birdMask > 0.001) {
                sPos += vec2(sin(time * .85 + stardewTarget.x * 6.) * 2.4, sin(time * 3.6 + stardewTarget.x * 24.) * 1.5) * birdMask * breezeAmp;
              }
            }
          }
        }
        res.pos = sPos;
        res.color = stardewRgba.rgb;
        res.alpha = stardewRgba.a;
        res.ptSize = stardewPointSize * mix(.82, 1.08, stardewRgba.a);
        res.inner = .38;
        res.waveCoord = clamp(stardewTarget.x * .62 + stardewTarget.y * .38, 0., 1.);
        res.assemblyMul = 1.;
        return res;
      }

      void main() {
        float seed = randoms.z;
        float haze = meta.x;
        float hazeSeed = meta.y;

        vec2 p;
        vec3 targetColor;
        float rawAlpha;
        float basePt;
        float inner;
        float baseAssembly;
        float disperseAmt = 0.;

        if (abs(sceneTo - sceneFrom) < .5 || sceneMix <= 0.0001) {
          SceneSample cur = evalScene(sceneFrom, 1., seed, haze, hazeSeed);
          p = cur.pos;
          targetColor = cur.color;
          rawAlpha = cur.alpha;
          basePt = cur.ptSize;
          inner = cur.inner;
          baseAssembly = cur.assemblyMul;
        } else if (sceneMix >= 0.9999) {
          SceneSample cur = evalScene(sceneTo, 1., seed, haze, hazeSeed);
          p = cur.pos;
          targetColor = cur.color;
          rawAlpha = cur.alpha;
          basePt = cur.ptSize;
          inner = cur.inner;
          baseAssembly = cur.assemblyMul;
        } else {
          SceneSample fromS = evalScene(sceneFrom, 1. - sceneMix, seed, haze, hazeSeed);
          SceneSample toS = evalScene(sceneTo, smoothstep(.65, 1., sceneMix), seed, haze, hazeSeed);

          // Spatial breeze wave + organic micro-stagger, strictly in [0, 0.24].
          float wDelay = mix(fromS.waveCoord, toS.waveCoord, .5) * .13 + seed * .11;
          float wt = clamp(sceneMix * 1.24 - wDelay, 0., 1.);

          // Full-screen starfield waypoint S with subtle continuous drift.
          vec2 scattered = (randoms.xy - .5) * viewport * 1.14;
          scattered += vec2(sin(time * .42 + seed * 40.), cos(time * .34 + seed * 30.)) * 9.;

          // C2-smooth monotonic progress: airy lift-off -> dreamy starfield cruise -> unhurried settle.
          float w = wt * (1.34 - .34 * wt);
          float s0 = w * w * (3. - 2. * w);
          float s = clamp(s0 + .068 * sin(s0 * 6.2831853), 0., 1.);
          float invS = 1. - s;

          // Divergence-free 2D curl flow field shapes cohesive fluid ribbons across the starfield.
          vec2 flowUv = mix(randoms.xy, vec2(fromS.waveCoord, toS.waveCoord), .22);
          vec2 curl = flowField(flowUv, time * .7 + sceneMix * 1.4);
          float minDim = min(viewport.x, viewport.y);
          vec2 tangent = curl * (minDim * .072) + vec2(minDim * .035, -minDim * .02) * (seed - .5);

          // Cubic Bezier where B(0)=fromS.pos, B(1)=toS.pos, and B(0.5)=scattered exactly (zero ring collapse).
          vec2 cMid = scattered * 1.3333333 - (fromS.pos + toS.pos) * .1666667;
          vec2 c1 = cMid - tangent;
          vec2 c2 = cMid + tangent;
          float invS2 = invS * invS;
          float s2 = s * s;
          vec2 bezierPos =
            (invS2 * invS) * fromS.pos +
            (3. * invS2 * s) * c1 +
            (3. * invS * s2) * c2 +
            (s2 * s) * toS.pos;

          float bell = sin(s * 3.14159265);
          p = bezierPos + curl * (bell * 18.);
          disperseAmt = clamp(bell * (1.26 - .26 * bell), 0., 1.);

          float shapeBlend = smoothstep(.30, .58, wt);
          targetColor = mix(fromS.color, toS.color, shapeBlend);
          rawAlpha = mix(fromS.alpha, toS.alpha, shapeBlend);
          basePt = mix(fromS.ptSize, toS.ptSize, shapeBlend);
          inner = mix(fromS.inner, toS.inner, shapeBlend);
          baseAssembly = mix(fromS.assemblyMul, toS.assemblyMul, shapeBlend);
        }

        // Apply pointer spring interaction in all settled scenes; attenuate only mid-flight.
        p += interactionOffset * (1. - disperseAmt);

        vInnerSq = inner * inner;
        float effectiveAssembly = baseAssembly * (1. - disperseAmt);
        vColor = mix(uBlue, targetColor, effectiveAssembly);
        // Smoothly fade ultra-faint mist dots near peak dispersion so vertex culling cuts transition overdraw.
        float mistFade = 1. - smoothstep(.42, .84, disperseAmt) * (1. - smoothstep(.36, .52, seed));
        vAlpha = rawAlpha * mix(meta.z, 1., effectiveAssembly) * mistFade;
        float ptSize = basePt * mix(meta.w, 1., effectiveAssembly);
        // Zero-cost GPU vertex cull: skip rasterization & fragment blending for invisible theme/mist dots.
        if (vAlpha < 0.004 || ptSize < 0.2) {
          gl_PointSize = 0.;
          gl_Position = vec4(2., 2., 2., 1.);
          return;
        }
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 0., 1.);
        gl_PointSize = ptSize;
      }`,
    fragmentShader: `
      varying vec3 vColor;
      varying float vAlpha;
      varying float vInnerSq;
      void main() {
        vec2 d = gl_PointCoord - vec2(.5);
        float r2 = dot(d, d);
        if (r2 > .25) discard;
        float edge = 1. - smoothstep(vInnerSq, .25, r2);
        gl_FragColor = vec4(vColor, vAlpha * edge);
      }`,
  });
  const portrait = new Points(geometry, material);
  portrait.frustumCulled = false;
  scene.add(portrait);
  const uniforms = material.uniforms;

  const dustCount = compact ? 140 : 380;
  const dustSeeds = Float32Array.from({ length: dustCount * 3 }, () => Math.random());
  const dustGeometry = new BufferGeometry();
  dustGeometry.setAttribute('position', new BufferAttribute(dustSeeds, 3));
  const dustMaterial = new ShaderMaterial({
    transparent: true, depthWrite: false, depthTest: false,
    uniforms: { time: { value: 0 }, width: { value: 1 }, height: { value: 1 }, ratio: { value: 1 }, uBlue: { value: dustBlue } },
    vertexShader: `
      uniform float time; uniform float width; uniform float height; uniform float ratio;
      varying float intensity;
      void main() {
        intensity = .12 + position.z * .38;
        vec3 p = vec3((position.x - .5) * width, (position.y - .5) * height, 0.);
        p.x += sin(time * .18 + position.z * 42.) * 10.;
        p.y += cos(time * .14 + position.x * 20.) * 9.;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.);
        float z2 = position.z * position.z;
        float z4 = z2 * z2;
        gl_PointSize = (.8 + z4 * z4 * 3.5) * ratio;
      }`,
    fragmentShader: `
      uniform vec3 uBlue; varying float intensity;
      void main() { gl_FragColor = vec4(uBlue, intensity); }`,
  });
  const dust = new Points(dustGeometry, dustMaterial);
  dust.frustumCulled = false;
  scene.add(dust);

  const pointer = { x: -10000, y: -10000, prevX: -10000, prevY: -10000, vx: 0, vy: 0, active: false, moved: false };
  const events = new AbortController();
  let bounds;
  let width = 1;
  let height = 1;
  let figureWidth = 1;
  let terrainFitWidth = 460;
  let stellarisFitWidth = 520;
  let stardewFitWidth = 480;
  let clock = 0;
  let entryStartedAt = 0;
  let spreadStartedAt = 0;
  let spreadFrom = 0;
  let spreadTarget = 0;
  let spreadCurrent = 0;
  let sceneFromIdx = 0;
  let sceneToIdx = 0;
  let sceneMixFrom = 0;
  let sceneMixTarget = 0;
  let sceneMixCurrent = 0;
  let sceneMixStartedAt = 0;
  const sceneMorphDuration = 2.5;
  let sceneMorphActiveDuration = sceneMorphDuration;
  let lastTime = 0;
  let prevDelta = 0;
  let lastUpdate = -1;
  let assembled = true;
  let paused = false;
  let settled = false;
  let started = false;
  let progress = 0;
  let frameId = 0;
  let disposed = false;
  let themeFrom = initialDark;
  let themeTarget = initialDark;
  let themeStartedAt = 0;
  let currentDark = initialDark;
  let baseRatio = 1;
  let dprScale = 1;
  let ratio = 1;
  let emaFrameMs = 16.67;
  let slowFrames = 0;
  let fastFrames = 0;
  canvas.dataset.particleCount = String(count);
  canvas.dataset.entryMode = entryModes[entryMode];

  function applyPixelRatio() {
    const nextRatio = Math.max(.95, baseRatio * dprScale);
    if (Math.abs(nextRatio - ratio) < .03) return;
    ratio = nextRatio;
    renderer.setPixelRatio(ratio);
    renderer.setSize(width, height, false);
    uniforms.pointSize.value = step * figureWidth / sampleWidth * ratio * 1.55;
    uniforms.terrainPointSize.value = Math.max(1.35, (terrainFitWidth / 460) * ratio * 1.12);
    uniforms.stellarisPointSize.value = Math.max(1.35, (stellarisFitWidth / 500) * ratio * 1.12);
    uniforms.stardewPointSize.value = Math.max(1.35, (stardewFitWidth / 480) * ratio * 1.08);
    dustMaterial.uniforms.ratio.value = ratio;
  }

  function clearInteraction() {
    pointer.active = false;
    pointer.moved = false;
    pointer.vx = 0;
    pointer.vy = 0;
    if (!activeCount) return;
    for (let k = 0; k < activeCount; k++) {
      const i = activeList[k];
      activeMask[i] = 0;
      const offset = i * 2;
      offsets[offset] = 0;
      offsets[offset + 1] = 0;
      velocities[offset] = 0;
      velocities[offset + 1] = 0;
    }
    activeCount = 0;
    interactionAttribute.clearUpdateRanges();
    interactionAttribute.needsUpdate = true;
  }

  function activateGridCells(gOff, gIdx, box, useBox, scaleX, scaleY, marginX, marginY, px, py, filterTerrainRgba) {
    const cx0 = useBox ? (px - box.x) / scaleX : px / scaleX + .5;
    const cy0 = useBox ? (box.y - py) / scaleY : py / scaleY + .5;
    const minCx = Math.max(0, Math.floor((cx0 - marginX) * GRID_SIZE));
    const maxCx = Math.min(GRID_SIZE - 1, Math.floor((cx0 + marginX) * GRID_SIZE));
    const minCy = Math.max(0, Math.floor((cy0 - marginY) * GRID_SIZE));
    const maxCy = Math.min(GRID_SIZE - 1, Math.floor((cy0 + marginY) * GRID_SIZE));
    for (let cy = minCy; cy <= maxCy; cy++) {
      const rowBase = cy << 5;
      for (let cx = minCx; cx <= maxCx; cx++) {
        const cell = rowBase | cx;
        for (let k = gOff[cell], end = gOff[cell + 1]; k < end; k++) {
          const i = gIdx[k];
          if (activeMask[i]) continue;
          if (filterTerrainRgba && filterTerrainRgba[i * 4 + 3] < 4) continue;
          activeMask[i] = 1;
          activeList[activeCount++] = i;
        }
      }
    }
  }

  function updateArtworkBox(anchorEl, aspect, boxUniform, ptUniform, baseScale, ptBoost, onFitWidth) {
    if (!bounds) return;
    if (anchorEl) {
      const rect = anchorEl.getBoundingClientRect();
      if (rect.width > 10 && rect.height > 10) {
        let fitW = rect.width;
        let fitH = fitW / aspect;
        if (fitH > rect.height) {
          fitH = rect.height;
          fitW = fitH * aspect;
        }
        const fitLeft = rect.left + (rect.width - fitW) * .5;
        const fitTop = rect.top + (rect.height - fitH) * .5;
        onFitWidth(fitW);
        boxUniform.value.set(fitLeft - bounds.left - width / 2, height / 2 - (fitTop - bounds.top), fitW, fitH);
        ptUniform.value = Math.max(1.35, (fitW / baseScale) * ratio * ptBoost);
        return;
      }
    }
    const tWidth = Math.min(width * .49, 720);
    const tHeight = tWidth / aspect;
    const tLeft = width * .69 - tWidth * .5;
    const tTop = (height - tHeight) * .46;
    onFitWidth(tWidth);
    boxUniform.value.set(tLeft - width / 2, height / 2 - tTop, tWidth, tHeight);
    ptUniform.value = Math.max(1.35, (tWidth / baseScale) * ratio * ptBoost);
  }

  function updateTerrainBox() {
    updateArtworkBox(terrainAnchor, terrainAspect, uniforms.terrainBox, uniforms.terrainPointSize, 460, 1.12, w => { terrainFitWidth = w; });
  }

  function updateStellarisBox() {
    updateArtworkBox(stellarisAnchor, stellarisAspect, uniforms.stellarisBox, uniforms.stellarisPointSize, 500, 1.12, w => { stellarisFitWidth = w; });
  }

  function updateStardewBox() {
    updateArtworkBox(stardewAnchor, stardewAspect, uniforms.stardewBox, uniforms.stardewPointSize, 480, 1.08, w => { stardewFitWidth = w; });
  }

  function updateSceneBoxes() {
    updateTerrainBox();
    updateStellarisBox();
    updateStardewBox();
  }

  function resize() {
    bounds = canvas.getBoundingClientRect();
    const figure = anchor.getBoundingClientRect();
    width = bounds.width;
    height = bounds.height;
    figureWidth = figure.width;
    baseRatio = Math.min(devicePixelRatio, compact ? 1.25 : 1.5);
    ratio = Math.max(.95, baseRatio * dprScale);
    renderer.setPixelRatio(ratio);
    renderer.setSize(width, height, false);
    camera.left = -width / 2; camera.right = width / 2;
    camera.top = height / 2; camera.bottom = -height / 2;
    camera.updateProjectionMatrix();
    uniforms.figure.value.set(figure.left - bounds.left - width / 2, height / 2 - (figure.top - bounds.top), figure.width, figure.height);
    uniforms.viewport.value.set(width, height);
    uniforms.pointSize.value = step * figureWidth / sampleWidth * ratio * 1.55;
    updateSceneBoxes();
    dustMaterial.uniforms.width.value = width;
    dustMaterial.uniforms.height.value = height;
    dustMaterial.uniforms.ratio.value = ratio;
    clearInteraction();
  }

  function transition(nextAssembled) {
    clearInteraction();
    assembled = nextAssembled;
    spreadFrom = spreadCurrent;
    spreadTarget = assembled ? 0 : 1;
    spreadStartedAt = clock;
    settled = false;
    if (paused) {
      uniforms.intro.value = 1;
      entryStartedAt = clock - entryDuration;
      spreadCurrent = spreadTarget;
      spreadFrom = spreadTarget;
      uniforms.spread.value = spreadTarget;
      progress = assembled ? 1 : 0;
      settled = true;
      uniforms.assembly.value = progress;
      renderer.render(scene, camera);
    }
    onUpdate({ assembled, paused, progress, settled, time: clock });
  }

  function updateThemeColors(dark) {
    currentDark = dark;
    uniforms.dark.value = dark;
    portraitBlue.lerpVectors(LIGHT_BLUE, DARK_BLUE, dark);
    dustBlue.lerpVectors(DUST_LIGHT_BLUE, DUST_DARK_BLUE, dark);
  }

  function animate(now) {
    if (disposed) return;
    const rawMs = lastTime ? now - lastTime : 16.67;
    const rawDelta = Math.min(rawMs / 1000, .033);
    lastTime = now;
    // Mild frame-time smoothing damps isolated 1-frame compositor hitches without adding lag.
    const delta = prevDelta ? rawDelta * .75 + prevDelta * .25 : rawDelta;
    prevDelta = delta;

    // Adaptive DPR protection: gently trim pixel ratio during sustained GPU pressure, restore when smooth.
    if (rawMs > 4 && rawMs < 100 && baseRatio > 1.05) {
      emaFrameMs += (rawMs - emaFrameMs) * .12;
      if (emaFrameMs > 23.5) {
        slowFrames++;
        fastFrames = 0;
        if (slowFrames > 18 && dprScale > .72) {
          dprScale = Math.max(.72, dprScale - .14);
          slowFrames = 0;
          applyPixelRatio();
        }
      } else if (emaFrameMs < 17.5) {
        fastFrames++;
        slowFrames = 0;
        if (fastFrames > 90 && dprScale < 1) {
          dprScale = Math.min(1, dprScale + .14);
          fastFrames = 0;
          applyPixelRatio();
        }
      } else {
        slowFrames = 0;
        fastFrames = 0;
      }
    }

    if (!paused) {
      clock += delta;
      const intro = Math.min((clock - entryStartedAt) / entryDuration, 1);
      uniforms.intro.value = intro;

      const sFrac = Math.min((clock - spreadStartedAt) / 2.4, 1);
      const sEase = sFrac * sFrac * (3 - 2 * sFrac);
      spreadCurrent = spreadFrom + (spreadTarget - spreadFrom) * sEase;
      uniforms.spread.value = spreadCurrent;

      // Linear timeline with proportional reversal duration; all C2 flow choreography lives in the shader.
      const wFrac = Math.min((clock - sceneMixStartedAt) / sceneMorphActiveDuration, 1);
      sceneMixCurrent = sceneMixFrom + (sceneMixTarget - sceneMixFrom) * wFrac;
      uniforms.sceneMix.value = sceneMixCurrent;
      if (width < 701 && (sceneFromIdx !== 0 || sceneToIdx !== 0)) updateSceneBoxes();

      progress = intro * (1 - spreadCurrent);
      settled = assembled ? progress === 1 : spreadCurrent === 1;
      const appearance = intro * intro * (3 - 2 * intro);
      uniforms.assembly.value = appearance * (1 - spreadCurrent);
      uniforms.time.value = clock;
      uniforms.motion.value = reducedMotion ? .25 : 1;

      const settledScene = sceneFromIdx === sceneToIdx
        ? sceneFromIdx
        : sceneMixCurrent <= .02 ? sceneFromIdx
        : sceneMixCurrent >= .98 ? sceneToIdx
        : -1;
      const inPortrait = settledScene === 0 && settled;
      const inTerrain = settledScene === 1 && terrainReady && terrainGrid && intro === 1;
      const inStellaris = settledScene === 2 && stellarisReady && stellarisGrid && intro === 1;
      const inStardew = settledScene === 3 && stardewReady && stardewGrid && intro === 1;
      const canInteract = pointer.active && (inPortrait || inTerrain || inStellaris || inStardew);
      const radius = width < 701 ? 52 : 78;
      const radiusSq = radius * radius;
      const figure = uniforms.figure.value;
      const tBox = uniforms.terrainBox.value;
      const dBox = uniforms.stellarisBox.value;
      const sBox = uniforms.stardewBox.value;
      const sweepDx = pointer.moved ? pointer.x - pointer.prevX : 0;
      const sweepDy = pointer.moved ? pointer.y - pointer.prevY : 0;
      const useMidpoint = canInteract && (sweepDx * sweepDx + sweepDy * sweepDy) > radiusSq * .3;
      const midX = useMidpoint ? pointer.prevX + sweepDx * .5 : pointer.x;
      const midY = useMidpoint ? pointer.prevY + sweepDy * .5 : pointer.y;

      const wakeLerp = 1 - Math.exp(-18 * delta);
      if (canInteract) {
        const invDt = 1 / Math.max(delta, .008);
        const rawVx = pointer.moved ? Math.max(-1350, Math.min(1350, sweepDx * invDt)) : 0;
        const rawVy = pointer.moved ? Math.max(-1350, Math.min(1350, sweepDy * invDt)) : 0;
        pointer.vx += (rawVx - pointer.vx) * wakeLerp;
        pointer.vy += (rawVy - pointer.vy) * wakeLerp;

        const grid = inTerrain ? terrainGrid : inStellaris ? stellarisGrid : inStardew ? stardewGrid : (assembled ? formedGrid : scatteredGrid);
        const box = inTerrain ? tBox : inStellaris ? dBox : inStardew ? sBox : figure;
        const useBox = inTerrain || inStellaris || inStardew || assembled;
        const scaleX = useBox ? box.z : width * 1.08;
        const scaleY = useBox ? box.w : height * 1.08;
        const marginX = (radius + 6) / Math.max(scaleX, 1);
        const marginY = (radius + 6) / Math.max(scaleY, 1);
        const { offsets: gOff, indices: gIdx } = grid;
        // Skip complementary artwork particles that are transparent in the current theme (~45% less CPU work).
        const filterArtworkRgba = inTerrain
          ? (currentDark < .02 ? terrainLightRgba : currentDark > .98 ? terrainDarkRgba : null)
          : inStellaris
            ? (currentDark < .02 ? stellarisLightRgba : currentDark > .98 ? stellarisDarkRgba : null)
            : inStardew
              ? (currentDark < .02 ? stardewLightRgba : currentDark > .98 ? stardewDarkRgba : null)
              : null;
        activateGridCells(gOff, gIdx, box, useBox, scaleX, scaleY, marginX, marginY, pointer.x, pointer.y, filterArtworkRgba);
        if (useMidpoint) {
          activateGridCells(gOff, gIdx, box, useBox, scaleX, scaleY, marginX, marginY, midX, midY, filterArtworkRgba);
        }
        pointer.prevX = pointer.x;
        pointer.prevY = pointer.y;
        pointer.moved = false;
      } else {
        pointer.vx *= 1 - wakeLerp;
        pointer.vy *= 1 - wakeLerp;
      }

      if (activeCount > 0) {
        const damping = Math.exp(-9.5 * delta);
        const motionVal = uniforms.motion.value;
        const wScaled = width * 1.08;
        const hScaled = height * 1.08;
        const wakeX = pointer.vx * .52;
        const wakeY = pointer.vy * .52;
        let minDirty = count;
        let maxDirty = -1;
        let dirtyBlockTotal = 0;

        let idx = 0;
        while (idx < activeCount) {
          const i = activeList[idx];
          const offset = i * 2;
          const oldX = offsets[offset];
          const oldY = offsets[offset + 1];
          let forceX = -oldX * 44;
          let forceY = -oldY * 44;

          if (canInteract) {
            let x;
            let y;
            if (inTerrain) {
              x = tBox.x + terrainPositions[offset] * tBox.z;
              y = tBox.y - terrainPositions[offset + 1] * tBox.w;
            } else if (inStellaris) {
              x = dBox.x + stellarisPositions[offset] * dBox.z;
              y = dBox.y - stellarisPositions[offset + 1] * dBox.w;
            } else if (inStardew) {
              x = sBox.x + stardewPositions[offset] * sBox.z;
              y = sBox.y - stardewPositions[offset + 1] * sBox.w;
            } else {
              const index3 = i * 3;
              const seed = randoms[index3 + 2];
              if (assembled) {
                const hs = meta[i * 4 + 1];
                x = figure.x + formedPositions[offset] * figure.z;
                y = figure.y - formedPositions[offset + 1] * figure.w;
                if (hs > .0001) {
                  x += Math.sin(clock * .4 + seed * 40) * hs * 3 * motionVal;
                  y += Math.cos(clock * .3 + seed * 30) * hs * 2 * motionVal;
                }
              } else {
                x = (randoms[index3] - .5) * wScaled + Math.sin(clock * .45 + seed * 40) * 6;
                y = (randoms[index3 + 1] - .5) * hScaled + Math.cos(clock * .35 + seed * 30) * 6;
              }
            }
            const px = x + oldX;
            const py = y + oldY;
            const dx = px - pointer.x;
            const dy = py - pointer.y;
            const distSq = dx * dx + dy * dy;
            if (distSq < radiusSq) {
              const distance = distSq > 1 ? Math.sqrt(distSq) : 1;
              const falloff = 1 - distance / radius;
              const smoothFalloff = falloff * falloff * (3 - 2 * falloff);
              const force = (smoothFalloff * 960) / distance;
              forceX += dx * force + wakeX * smoothFalloff;
              forceY += dy * force + wakeY * smoothFalloff;
            } else if (useMidpoint) {
              const mdx = px - midX;
              const mdy = py - midY;
              const mDistSq = mdx * mdx + mdy * mdy;
              if (mDistSq < radiusSq) {
                const distance = mDistSq > 1 ? Math.sqrt(mDistSq) : 1;
                const falloff = 1 - distance / radius;
                const smoothFalloff = falloff * falloff * (3 - 2 * falloff);
                const force = (smoothFalloff * 820) / distance;
                forceX += mdx * force + wakeX * smoothFalloff * .85;
                forceY += mdy * force + wakeY * smoothFalloff * .85;
              }
            }
          }

          const vx = (velocities[offset] + forceX * delta) * damping;
          const vy = (velocities[offset + 1] + forceY * delta) * damping;
          let nx = oldX + vx * delta;
          let ny = oldY + vy * delta;

          if (Math.abs(nx) + Math.abs(ny) + Math.abs(vx) + Math.abs(vy) < .015) {
            nx = 0;
            ny = 0;
            velocities[offset] = 0;
            velocities[offset + 1] = 0;
            activeMask[i] = 0;
            activeList[idx] = activeList[--activeCount];
          } else {
            velocities[offset] = vx;
            velocities[offset + 1] = vy;
            idx++;
          }

          if (nx !== oldX || ny !== oldY) {
            offsets[offset] = nx;
            offsets[offset + 1] = ny;
            if (i < minDirty) minDirty = i;
            if (i > maxDirty) maxDirty = i;
            const b = i >> 10;
            if (!dirtyBlocks[b]) {
              dirtyBlocks[b] = 1;
              dirtyBlockTotal++;
            }
          }
        }

        if (maxDirty >= minDirty) {
          interactionAttribute.clearUpdateRanges();
          if (dirtyBlockTotal > 10) {
            interactionAttribute.addUpdateRange(minDirty * 2, (maxDirty - minDirty + 1) * 2);
            dirtyBlocks.fill(0);
          } else {
            let b = minDirty >> 10;
            const endBlock = maxDirty >> 10;
            while (b <= endBlock) {
              if (dirtyBlocks[b]) {
                const startBlock = b;
                while (b <= endBlock && dirtyBlocks[b]) {
                  dirtyBlocks[b] = 0;
                  b++;
                }
                const startFloat = startBlock * DIRTY_BLOCK_PARTICLES * 2;
                const countFloat = Math.min((b - startBlock) * DIRTY_BLOCK_PARTICLES * 2, offsets.length - startFloat);
                interactionAttribute.addUpdateRange(startFloat, countFloat);
              } else {
                b++;
              }
            }
          }
          interactionAttribute.needsUpdate = true;
        }
      }

      dustMaterial.uniforms.time.value = clock * (reducedMotion ? .25 : 1);
    }

    const themeProgress = Math.min((now - themeStartedAt) / 800, 1);
    if (themeProgress < 1 || currentDark !== themeTarget) {
      const themeEase = themeProgress * themeProgress * (3 - 2 * themeProgress);
      updateThemeColors(themeProgress === 1 ? themeTarget : themeFrom + (themeTarget - themeFrom) * themeEase);
    }

    renderer.render(scene, camera);

    if (clock - lastUpdate > .08) {
      onUpdate({ assembled, paused, progress, settled, time: clock });
      lastUpdate = clock;
    }

    if ((!paused || themeProgress < 1) && !document.hidden) {
      frameId = requestAnimationFrame(animate);
    }
  }

  function schedule() {
    cancelAnimationFrame(frameId);
    lastTime = 0;
    if (started && (!paused || currentDark !== themeTarget) && !document.hidden) {
      frameId = requestAnimationFrame(animate);
    }
  }

  window.addEventListener('pointermove', event => {
    if (event.target.closest('a, button')) { pointer.active = false; pointer.moved = false; return; }
    const nx = event.clientX - bounds.left - width / 2;
    const ny = height / 2 - (event.clientY - bounds.top);
    if (!pointer.active) {
      pointer.prevX = nx;
      pointer.prevY = ny;
    } else {
      pointer.moved = true;
    }
    pointer.x = nx;
    pointer.y = ny;
    pointer.active = true;
  }, { signal: events.signal, passive: true });
  document.addEventListener('pointerleave', () => { pointer.active = false; pointer.moved = false; }, { signal: events.signal });
  window.addEventListener('blur', () => { pointer.active = false; pointer.moved = false; }, { signal: events.signal });
  window.addEventListener('pointerup', event => { if (event.pointerType !== 'mouse') { pointer.active = false; pointer.moved = false; } }, { signal: events.signal });
  window.addEventListener('pointercancel', () => { pointer.active = false; pointer.moved = false; }, { signal: events.signal });
  document.addEventListener('visibilitychange', schedule, { signal: events.signal });
  const worldsScrollEl = terrainAnchor?.closest('.scene-worlds');
  worldsScrollEl?.addEventListener('scroll', () => {
    if (sceneFromIdx === 1 || sceneToIdx === 1) updateTerrainBox();
  }, { signal: events.signal, passive: true });
  const stellarisScrollEl = stellarisAnchor?.closest('.scene-worlds');
  stellarisScrollEl?.addEventListener('scroll', () => {
    if (sceneFromIdx === 2 || sceneToIdx === 2) updateStellarisBox();
  }, { signal: events.signal, passive: true });
  const stardewScrollEl = stardewAnchor?.closest('.scene-worlds');
  stardewScrollEl?.addEventListener('scroll', () => {
    if (sceneFromIdx === 3 || sceneToIdx === 3) updateStardewBox();
  }, { signal: events.signal, passive: true });
  window.addEventListener('scroll', () => {
    bounds = canvas.getBoundingClientRect();
    if (sceneFromIdx !== 0 || sceneToIdx !== 0) updateSceneBoxes();
  }, { signal: events.signal, passive: true });

  function sceneNameToIndex(name) {
    if (name === 'stardew') return 3;
    if (name === 'stellaris') return 2;
    if (name === 'worlds') return 1;
    return 0;
  }

  function applySceneTransition(nextScene) {
    const nextIdx = sceneNameToIndex(nextScene);
    const activeTargetIdx = sceneMixTarget >= .5 ? sceneToIdx : sceneFromIdx;
    if (nextIdx === activeTargetIdx && (sceneFromIdx === sceneToIdx || sceneMixCurrent === sceneMixTarget)) return;
    clearInteraction();
    updateSceneBoxes();

    if (paused) {
      sceneFromIdx = nextIdx;
      sceneToIdx = nextIdx;
      sceneMixFrom = 0;
      sceneMixTarget = 0;
      sceneMixCurrent = 0;
      uniforms.sceneFrom.value = nextIdx;
      uniforms.sceneTo.value = nextIdx;
      uniforms.sceneMix.value = 0;
      renderer.render(scene, camera);
      return;
    }

    const isSettled = sceneFromIdx === sceneToIdx || sceneMixCurrent <= .001 || sceneMixCurrent >= .999;
    if (isSettled) {
      const settledIdx = sceneFromIdx === sceneToIdx ? sceneFromIdx : (sceneMixCurrent >= .999 ? sceneToIdx : sceneFromIdx);
      if (settledIdx === nextIdx) return;
      sceneFromIdx = settledIdx;
      sceneToIdx = nextIdx;
      sceneMixFrom = 0;
      sceneMixTarget = 1;
      sceneMixCurrent = 0;
      sceneMixStartedAt = clock;
      sceneMorphActiveDuration = sceneMorphDuration;
    } else if (nextIdx === sceneFromIdx) {
      sceneMixFrom = sceneMixCurrent;
      sceneMixTarget = 0;
      sceneMixStartedAt = clock;
      sceneMorphActiveDuration = Math.max(.7, sceneMorphDuration * sceneMixCurrent);
    } else if (nextIdx === sceneToIdx) {
      sceneMixFrom = sceneMixCurrent;
      sceneMixTarget = 1;
      sceneMixStartedAt = clock;
      sceneMorphActiveDuration = Math.max(.7, sceneMorphDuration * (1 - sceneMixCurrent));
    } else {
      // Switching to a 3rd scene mid-flight while dispersed in starfield: redirect smoothly.
      sceneToIdx = nextIdx;
      sceneMixFrom = sceneMixCurrent;
      sceneMixTarget = 1;
      sceneMixStartedAt = clock;
      sceneMorphActiveDuration = Math.max(.9, sceneMorphDuration * (1 - sceneMixCurrent));
    }

    uniforms.sceneFrom.value = sceneFromIdx;
    uniforms.sceneTo.value = sceneToIdx;
    uniforms.sceneMix.value = sceneMixCurrent;
    schedule();
  }

  // Prepare Scene 2 (Minecraft), Scene 3 (Stellaris), & Scene 4 (Stardew Valley) sequentially in non-blocking slices.
  const terrainPromise = sampleUnifiedArtworkAsync(
    terrainLightImage,
    terrainDarkImage,
    count,
    portraitOrder,
    terrainPositions,
    terrainLightRgba,
    terrainDarkRgba,
    () => disposed,
    { tintLight: true },
  ).then(result => {
    if (!result || disposed) return;
    terrainGrid = buildSpatialGrid(result.cells, count);
    terrainAspect = result.aspect || 1.365;
    worldTargetAttr.needsUpdate = true;
    worldLightAttr.needsUpdate = true;
    worldDarkAttr.needsUpdate = true;
    terrainReady = true;
    updateTerrainBox();
    if (pendingScene === 'worlds') {
      pendingScene = null;
      applySceneTransition('worlds');
    }
  }).catch(error => {
    console.error('Background Minecraft terrain sampling failed:', error);
  });

  const stellarisPromise = (initialScene === 'stellaris' ? Promise.resolve() : terrainPromise).then(() => {
    if (disposed || !stellarisLightImage || !stellarisDarkImage) return null;
    return sampleUnifiedArtworkAsync(
      stellarisLightImage,
      stellarisDarkImage,
      count,
      portraitOrder,
      stellarisPositions,
      stellarisLightRgba,
      stellarisDarkRgba,
      () => disposed,
      { tintLight: false },
    );
  }).then(result => {
    if (!result || disposed) return;
    stellarisGrid = buildSpatialGrid(result.cells, count);
    stellarisAspect = result.aspect || 1.9248;
    stellarisTargetAttr.needsUpdate = true;
    stellarisLightAttr.needsUpdate = true;
    stellarisDarkAttr.needsUpdate = true;
    stellarisReady = true;
    updateStellarisBox();
    if (pendingScene === 'stellaris') {
      pendingScene = null;
      applySceneTransition('stellaris');
    }
  }).catch(error => {
    console.error('Background Stellaris Dyson sphere sampling failed:', error);
  });

  const stardewPromise = (initialScene === 'stardew' ? Promise.resolve() : stellarisPromise).then(() => {
    if (disposed || !stardewLightImage || !stardewDarkImage) return null;
    return sampleUnifiedArtworkAsync(
      stardewLightImage,
      stardewDarkImage,
      count,
      portraitOrder,
      stardewPositions,
      stardewLightRgba,
      stardewDarkRgba,
      () => disposed,
      { tintLight: false },
    );
  }).then(result => {
    if (!result || disposed) return;
    stardewGrid = buildSpatialGrid(result.cells, count);
    stardewAspect = result.aspect || 1.563;
    stardewTargetAttr.needsUpdate = true;
    stardewLightAttr.needsUpdate = true;
    stardewDarkAttr.needsUpdate = true;
    stardewReady = true;
    updateStardewBox();
    if (pendingScene === 'stardew') {
      pendingScene = null;
      applySceneTransition('stardew');
    }
  }).catch(error => {
    console.error('Background Stardew Valley sampling failed:', error);
  });

  if (initialScene === 'worlds') await terrainPromise;
  else if (initialScene === 'stellaris') await stellarisPromise;
  else if (initialScene === 'stardew') await stardewPromise;

  resize();
  await renderer.compileAsync(scene, camera);
  renderer.render(scene, camera);

  const observer = new ResizeObserver(() => {
    const nextBounds = canvas.getBoundingClientRect();
    if (nextBounds.width === width && nextBounds.height === height) return;
    resize();
    renderer.render(scene, camera);
  });
  observer.observe(canvas.parentElement);

  return {
    start() {
      started = true;
      onUpdate({ assembled, paused, progress, settled, time: clock });
      schedule();
    },
    toggle() { reducedMotion = false; transition(!assembled); return assembled; },
    setScene(nextScene) {
      if (nextScene === 'worlds' && !terrainReady) {
        pendingScene = 'worlds';
        return;
      }
      if (nextScene === 'stellaris' && !stellarisReady) {
        pendingScene = 'stellaris';
        return;
      }
      if (nextScene === 'stardew' && !stardewReady) {
        pendingScene = 'stardew';
        return;
      }
      pendingScene = null;
      applySceneTransition(nextScene);
    },
    replay() {
      reducedMotion = false;
      paused = false;
      assembled = true;
      settled = false;
      progress = 0;
      entryStartedAt = clock;
      spreadFrom = 0;
      spreadTarget = 0;
      spreadCurrent = 0;
      uniforms.intro.value = 0;
      uniforms.spread.value = 0;
      uniforms.assembly.value = 0;
      clearInteraction();
      entryMode = (entryMode + 1 + Math.floor(Math.random() * (entryModes.length - 1))) % entryModes.length;
      uniforms.entryMode.value = entryMode;
      canvas.dataset.entryMode = entryModes[entryMode];
      onUpdate({ assembled, paused, progress, settled, time: clock });
      schedule();
    },
    togglePause() {
      paused = !paused;
      if (!paused) reducedMotion = false;
      pointer.active = false;
      onUpdate({ assembled, paused, progress, settled, time: clock });
      schedule();
    },
    setTheme(nextTheme) {
      themeFrom = currentDark;
      themeTarget = nextTheme === 'dark' ? 1 : 0;
      themeStartedAt = performance.now();
      schedule();
    },
    setReducedMotion(value) {
      reducedMotion = value;
      pointer.active = false;
      schedule();
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(frameId);
      events.abort(); observer.disconnect();
      geometry.dispose(); material.dispose(); dustGeometry.dispose(); dustMaterial.dispose();
      renderer.dispose();
    },
  };
}

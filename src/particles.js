import {
  BufferAttribute, BufferGeometry, DynamicDrawUsage, OrthographicCamera, Points, Scene,
  ShaderMaterial, Vector2, Vector3, Vector4, WebGLRenderer,
} from 'three';

const GRID_SIZE = 32;
const GRID_CELLS = GRID_SIZE * GRID_SIZE;
const DIRTY_BLOCK_PARTICLES = 1024;
const LIGHT_BLUE = new Vector3(.19, .43, .82);
const DARK_BLUE = new Vector3(.38, .64, 1.);
const DUST_LIGHT_BLUE = new Vector3(.24, .46, .81);
const DUST_DARK_BLUE = new Vector3(.5, .74, 1.);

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

function computePortraitOrder(count, formedPositions) {
  const BANDS = 20;
  const order = new Int32Array(count);
  const key = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    order[i] = i;
    const px = formedPositions[i * 2];
    const py = formedPositions[i * 2 + 1];
    key[i] = Math.floor(Math.max(0, Math.min(.999, py)) * BANDS) * 2 + Math.max(0, Math.min(.999, px));
  }
  order.sort((a, b) => key[a] - key[b]);
  return order;
}

/**
 * Samples the unified terrain silhouette from BOTH light and dark terrain PNGs at the
 * exact same (u, v) coordinates. Toggling Light <-> Dark smoothly fades color and alpha
 * in sync with the 0.8s background transition with ZERO particle position movement.
 */
function sampleUnifiedTerrain(terrainLightImage, terrainDarkImage, count, portraitOrder) {
  const tw = Math.min(820, terrainLightImage.naturalWidth || 820);
  const th = Math.round(tw * (terrainLightImage.naturalHeight / Math.max(1, terrainLightImage.naturalWidth)));

  const canvasL = document.createElement('canvas');
  canvasL.width = tw; canvasL.height = th;
  const ctxL = canvasL.getContext('2d', { willReadFrequently: true });
  ctxL.drawImage(terrainLightImage, 0, 0, tw, th);
  const dataL = ctxL.getImageData(0, 0, tw, th).data;

  const canvasD = document.createElement('canvas');
  canvasD.width = tw; canvasD.height = th;
  const ctxD = canvasD.getContext('2d', { willReadFrequently: true });
  ctxD.drawImage(terrainDarkImage, 0, 0, tw, th);
  const dataD = ctxD.getImageData(0, 0, tw, th).data;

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

  let s = 0x517cc1b7;
  const rand = () => {
    s = (Math.imul(s, 1664525) + 1013904223) | 0;
    return ((s >>> 0) / 4294967296);
  };

  const BANDS = 20;
  const rawU = new Float32Array(count);
  const rawV = new Float32Array(count);
  const rawLightRgba = new Uint8Array(count * 4);
  const rawDarkRgba = new Uint8Array(count * 4);
  const tOrder = new Int32Array(count);
  const tKey = new Float32Array(count);

  const clamp01 = v => Math.max(0, Math.min(1, v));
  const smooth = (a, b, x) => {
    const t = clamp01((x - a) / (b - a));
    return t * t * (3 - 2 * t);
  };
  const mix = (a, b, t) => a + (b - a) * t;

  for (let k = 0; k < count; k++) {
    const pIdx = visiblePixels[Math.floor((k * visibleCount) / count)];
    const px = pIdx % tw;
    const py = (pIdx / tw) | 0;
    const off = pIdx * 4;
    const u = (px - minPx + (rand() - .5) * .6) / spanX;
    const v = (py - minPy + (rand() - .5) * .6) / spanY;
    rawU[k] = u;
    rawV[k] = v;

    // Light Tint RGBA at exact pixel (px, py)
    const aL = dataL[off + 3];
    if (aL > 0) {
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
      rawLightRgba[k * 4] = Math.round(clamp01(mix(mix(topR, lr, belowCrust), br, deepRock)) * 255);
      rawLightRgba[k * 4 + 1] = Math.round(clamp01(mix(mix(topG, lg, belowCrust), bg, deepRock)) * 255);
      rawLightRgba[k * 4 + 2] = Math.round(clamp01(mix(mix(topB, lb, belowCrust), bb, deepRock)) * 255);
      rawLightRgba[k * 4 + 3] = aL;
    } else {
      // Invisible in Light mode (lit complement dot only shown in Dark mode)
      rawLightRgba[k * 4] = 165; rawLightRgba[k * 4 + 1] = 195; rawLightRgba[k * 4 + 2] = 205; rawLightRgba[k * 4 + 3] = 0;
    }

    // Dark Tint RGBA at exact same pixel (px, py)
    rawDarkRgba[k * 4] = dataD[off];
    rawDarkRgba[k * 4 + 1] = dataD[off + 1];
    rawDarkRgba[k * 4 + 2] = dataD[off + 2];
    rawDarkRgba[k * 4 + 3] = dataD[off + 3];

    tOrder[k] = k;
    tKey[k] = Math.floor(clamp01(v * .999) * BANDS) * 2 + clamp01(u * .999);
  }

  tOrder.sort((a, b) => tKey[a] - tKey[b]);

  const target = new Float32Array(count * 2);
  const terrainCells = new Uint16Array(count);
  const lightRgba = new Uint8Array(count * 4);
  const darkRgba = new Uint8Array(count * 4);
  for (let rank = 0; rank < count; rank++) {
    const pi = portraitOrder[rank];
    const ti = tOrder[rank];
    const u = rawU[ti];
    const v = rawV[ti];
    target[pi * 2] = u;
    target[pi * 2 + 1] = v;
    const tcx = Math.max(0, Math.min(GRID_SIZE - 1, Math.floor(u * GRID_SIZE)));
    const tcy = Math.max(0, Math.min(GRID_SIZE - 1, Math.floor(v * GRID_SIZE)));
    terrainCells[pi] = (tcy << 5) | tcx;
    const p4 = pi * 4;
    const t4 = ti * 4;
    lightRgba[p4] = rawLightRgba[t4];
    lightRgba[p4 + 1] = rawLightRgba[t4 + 1];
    lightRgba[p4 + 2] = rawLightRgba[t4 + 2];
    lightRgba[p4 + 3] = rawLightRgba[t4 + 3];
    darkRgba[p4] = rawDarkRgba[t4];
    darkRgba[p4 + 1] = rawDarkRgba[t4 + 1];
    darkRgba[p4 + 2] = rawDarkRgba[t4 + 2];
    darkRgba[p4 + 3] = rawDarkRgba[t4 + 3];
  }
  return { target, terrainCells, lightRgba, darkRgba, aspect: spanX / spanY };
}

/** GPU entrance, 2.5s full-screen starfield disperse->converge morph into dual-polarity Tint terrain, and spring interaction. */
export async function createParticlePortrait({ canvas, image, terrainLightImage, terrainDarkImage, anchor, terrainAnchor, reducedMotion, theme, onUpdate }) {
  await Promise.all([image.decode(), terrainLightImage.decode(), terrainDarkImage.decode()]);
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
  const portraitOrder = computePortraitOrder(count, formedPositions);
  const terrain = sampleUnifiedTerrain(terrainLightImage, terrainDarkImage, count, portraitOrder);
  const terrainGrid = buildSpatialGrid(terrain.terrainCells, count);
  const terrainPositions = terrain.target;
  const terrainAspect = terrain.aspect || 1.365;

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
  geometry.setAttribute('worldTarget', new BufferAttribute(terrain.target, 2));
  geometry.setAttribute('worldLightRgba', new BufferAttribute(terrain.lightRgba, 4, true));
  geometry.setAttribute('worldDarkRgba', new BufferAttribute(terrain.darkRgba, 4, true));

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
      assembly: { value: 0 },
      dark: { value: initialDark },
      uBlue: { value: portraitBlue },
      time: { value: 0 },
      intro: { value: 0 },
      spread: { value: 0 },
      worldMix: { value: 0 },
      entryMode: { value: entryMode },
      viewport: { value: new Vector2(1, 1) },
      figure: { value: new Vector4() },
      terrainBox: { value: new Vector4() },
      motion: { value: reducedMotion ? .25 : 1 },
    },
    vertexShader: `
      attribute vec4 rgba;
      attribute vec3 randoms;
      attribute vec4 meta;
      attribute vec2 worldTarget;
      attribute vec4 worldLightRgba;
      attribute vec4 worldDarkRgba;
      attribute vec2 interactionOffset;
      uniform float pointSize, terrainPointSize, assembly, dark, time, intro, spread, worldMix, entryMode, motion;
      uniform vec3 uBlue;
      uniform vec2 viewport;
      uniform vec4 figure;
      uniform vec4 terrainBox;
      varying vec3 vColor;
      varying float vAlpha;
      varying float vInnerSq;

      void main() {
        float seed = randoms.z;
        float haze = meta.x;
        float hazeSeed = meta.y;
        vec2 target = figure.xy + vec2(position.x * figure.z, -position.y * figure.w);
        if (hazeSeed > 0.0001 && worldMix < .99) {
          target += vec2(sin(time * .4 + seed * 40.) * 3., cos(time * .3 + seed * 30.) * 2.) * hazeSeed * motion * (1. - worldMix);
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
          p = mix(p, scattered, spread * (1. - worldMix));
        }

        float wm = 0.;
        float disperseAmt = 0.;
        // Fixed (u, v) target across themes: Light <-> Dark only crossfades color & alpha cleanly.
        vec4 terrainRgba = mix(worldLightRgba, worldDarkRgba, dark);
        if (worldMix > 0.0001) {
          float wDelay = seed * .20;
          float wt = clamp((worldMix * 1.20 - wDelay), 0., 1.);
          vec2 tPos = terrainBox.xy + vec2(worldTarget.x * terrainBox.z, -worldTarget.y * terrainBox.w);
          if (terrainRgba.a > .65) {
            tPos += vec2(sin(time * .55 + seed * 28.) * .7, cos(time * .45 + seed * 22.) * .7) * smoothstep(.65, 1., wt) * motion;
          }

          vec2 scattered = (randoms.xy - .5) * viewport * 1.12;
          scattered += vec2(sin(time * .45 + seed * 40.), cos(time * .35 + seed * 30.)) * 8.;

          if (wt < .42) {
            float u = wt / .42;
            float e = u * u * (3. - 2. * u);
            float drift = sin(u * 3.14159265) * 28.;
            p = mix(p, scattered, e) + vec2((randoms.y - .5) * drift, (seed - .5) * drift);
            disperseAmt = e;
            wm = 0.;
          } else {
            float u = (wt - .42) / .58;
            float inv = 1. - u;
            float e = 1. - inv * inv * inv;
            float arc = sin(u * 3.14159265) * inv * 44.;
            p = mix(scattered, tPos, e) + vec2((seed - .5) * arc, (randoms.x - .5) * arc * .7);
            disperseAmt = 1. - e;
            wm = e;
          }
        }

        // Apply pointer spring interaction in BOTH Screen 1 (portrait) and Screen 2 (terrain); attenuate only mid-flight.
        p += interactionOffset * (1. - disperseAmt);

        float shapeBlend = step(.42, clamp(worldMix * 1.20 - seed * .20, 0., 1.));
        float vHaze = haze * assembly * (1. - shapeBlend) * (1. - disperseAmt);
        float inner = mix(mix(.43, .22, vHaze), .38, shapeBlend);
        vInnerSq = inner * inner;
        vec3 portraitColor = mix(rgba.rgb, vec3(.35, .61, .95), vHaze * .25);
        vec3 targetColor = mix(portraitColor, terrainRgba.rgb, shapeBlend);
        float effectiveAssembly = mix(assembly, 1., shapeBlend) * (1. - disperseAmt);
        vColor = mix(uBlue, targetColor, effectiveAssembly);
        float portraitAlpha = rgba.a * (1. - .25 * vHaze);
        float terrainAlpha = terrainRgba.a;
        vAlpha = mix(portraitAlpha, terrainAlpha, shapeBlend) * mix(meta.z, 1., effectiveAssembly);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 0., 1.);
        float portraitPt = pointSize * mix(1., .4 + seed * .46, vHaze);
        float terrainPt = terrainPointSize * mix(.82, 1.08, terrainRgba.a);
        gl_PointSize = mix(portraitPt, terrainPt, shapeBlend) * mix(meta.w, 1., effectiveAssembly);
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

  const pointer = { x: -10000, y: -10000, prevX: -10000, prevY: -10000, active: false, moved: false };
  const events = new AbortController();
  let bounds;
  let width = 1;
  let height = 1;
  let clock = 0;
  let entryStartedAt = 0;
  let spreadStartedAt = 0;
  let spreadFrom = 0;
  let spreadTarget = 0;
  let spreadCurrent = 0;
  let worldMixFrom = 0;
  let worldMixTarget = 0;
  let worldMixCurrent = 0;
  let worldMixStartedAt = 0;
  const worldMorphDuration = 2.5;
  let lastTime = 0;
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
  let ratio = 1;
  canvas.dataset.particleCount = String(count);
  canvas.dataset.entryMode = entryModes[entryMode];

  function clearInteraction() {
    pointer.active = false;
    pointer.moved = false;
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

  function updateTerrainBox() {
    if (!bounds) return;
    const natAspect = terrainAspect;
    if (terrainAnchor) {
      const rect = terrainAnchor.getBoundingClientRect();
      if (rect.width > 10 && rect.height > 10) {
        // Aspect-fit inside terrainAnchor so isometric angles stay exact and nothing clips.
        let fitW = rect.width;
        let fitH = fitW / natAspect;
        if (fitH > rect.height) {
          fitH = rect.height;
          fitW = fitH * natAspect;
        }
        const fitLeft = rect.left + (rect.width - fitW) * .5;
        const fitTop = rect.top + (rect.height - fitH) * .5;
        uniforms.terrainBox.value.set(fitLeft - bounds.left - width / 2, height / 2 - (fitTop - bounds.top), fitW, fitH);
        uniforms.terrainPointSize.value = Math.max(1.35, (fitW / 460) * ratio * 1.12);
        return;
      }
    }
    const tWidth = Math.min(width * .49, 704);
    const tHeight = tWidth / natAspect;
    const tLeft = width * .69 - tWidth * .5;
    const tTop = (height - tHeight) * .46;
    uniforms.terrainBox.value.set(tLeft - width / 2, height / 2 - tTop, tWidth, tHeight);
    uniforms.terrainPointSize.value = Math.max(1.35, (tWidth / 460) * ratio * 1.12);
  }

  function resize() {
    bounds = canvas.getBoundingClientRect();
    const figure = anchor.getBoundingClientRect();
    width = bounds.width;
    height = bounds.height;
    ratio = Math.min(devicePixelRatio, compact ? 1.25 : 1.5);
    renderer.setPixelRatio(ratio);
    renderer.setSize(width, height, false);
    camera.left = -width / 2; camera.right = width / 2;
    camera.top = height / 2; camera.bottom = -height / 2;
    camera.updateProjectionMatrix();
    uniforms.figure.value.set(figure.left - bounds.left - width / 2, height / 2 - (figure.top - bounds.top), figure.width, figure.height);
    uniforms.viewport.value.set(width, height);
    uniforms.pointSize.value = step * figure.width / sampleWidth * ratio * 1.55;
    updateTerrainBox();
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
    const delta = Math.min((now - (lastTime || now)) / 1000, .033);
    lastTime = now;

    if (!paused) {
      clock += delta;
      const intro = Math.min((clock - entryStartedAt) / entryDuration, 1);
      uniforms.intro.value = intro;

      const sFrac = Math.min((clock - spreadStartedAt) / 2.4, 1);
      const sEase = sFrac * sFrac * (3 - 2 * sFrac);
      spreadCurrent = spreadFrom + (spreadTarget - spreadFrom) * sEase;
      uniforms.spread.value = spreadCurrent;

      // Pure linear 2.5s timeline; all easing & two-stage disperse->converge choreography live in the shader.
      const wFrac = Math.min((clock - worldMixStartedAt) / worldMorphDuration, 1);
      worldMixCurrent = worldMixFrom + (worldMixTarget - worldMixFrom) * wFrac;
      uniforms.worldMix.value = worldMixCurrent;
      if (width < 701 && worldMixCurrent > .01) updateTerrainBox();

      progress = intro * (1 - spreadCurrent);
      settled = assembled ? progress === 1 : spreadCurrent === 1;
      const appearance = intro * intro * (3 - 2 * intro);
      uniforms.assembly.value = appearance * (1 - spreadCurrent);
      uniforms.time.value = clock;
      uniforms.motion.value = reducedMotion ? .25 : 1;

      const inTerrain = worldMixCurrent >= .98 && intro === 1;
      const inPortrait = worldMixCurrent <= .02 && settled;
      const canInteract = pointer.active && (inPortrait || inTerrain);
      const radius = width < 701 ? 50 : 75;
      const radiusSq = radius * radius;
      const figure = uniforms.figure.value;
      const tBox = uniforms.terrainBox.value;
      const sweepDx = pointer.moved ? pointer.x - pointer.prevX : 0;
      const sweepDy = pointer.moved ? pointer.y - pointer.prevY : 0;
      const useMidpoint = canInteract && (sweepDx * sweepDx + sweepDy * sweepDy) > radiusSq * .3;
      const midX = useMidpoint ? pointer.prevX + sweepDx * .5 : pointer.x;
      const midY = useMidpoint ? pointer.prevY + sweepDy * .5 : pointer.y;

      if (canInteract) {
        const grid = inTerrain ? terrainGrid : (assembled ? formedGrid : scatteredGrid);
        const box = inTerrain ? tBox : figure;
        const useBox = inTerrain || assembled;
        const scaleX = useBox ? box.z : width * 1.08;
        const scaleY = useBox ? box.w : height * 1.08;
        const marginX = (radius + 6) / Math.max(scaleX, 1);
        const marginY = (radius + 6) / Math.max(scaleY, 1);
        const { offsets: gOff, indices: gIdx } = grid;
        const activateAt = (px, py) => {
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
                if (!activeMask[i]) {
                  activeMask[i] = 1;
                  activeList[activeCount++] = i;
                }
              }
            }
          }
        };
        activateAt(pointer.x, pointer.y);
        if (useMidpoint) activateAt(midX, midY);
        pointer.prevX = pointer.x;
        pointer.prevY = pointer.y;
        pointer.moved = false;
      }

      if (activeCount > 0) {
        const damping = Math.exp(-10 * delta);
        const motionVal = uniforms.motion.value;
        const wScaled = width * 1.08;
        const hScaled = height * 1.08;
        let minDirty = count;
        let maxDirty = -1;
        let dirtyBlockTotal = 0;

        let idx = 0;
        while (idx < activeCount) {
          const i = activeList[idx];
          const offset = i * 2;
          const oldX = offsets[offset];
          const oldY = offsets[offset + 1];
          let forceX = -oldX * 46;
          let forceY = -oldY * 46;

          if (canInteract) {
            let x;
            let y;
            if (inTerrain) {
              x = tBox.x + terrainPositions[offset] * tBox.z;
              y = tBox.y - terrainPositions[offset + 1] * tBox.w;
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
              const force = (1 - distance / radius) * 1000 / distance;
              forceX += dx * force;
              forceY += dy * force;
            } else if (useMidpoint) {
              const mdx = px - midX;
              const mdy = py - midY;
              const mDistSq = mdx * mdx + mdy * mdy;
              if (mDistSq < radiusSq) {
                const distance = mDistSq > 1 ? Math.sqrt(mDistSq) : 1;
                const force = (1 - distance / radius) * 850 / distance;
                forceX += mdx * force;
                forceY += mdy * force;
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
    if (worldMixCurrent > .01) updateTerrainBox();
  }, { signal: events.signal, passive: true });
  window.addEventListener('scroll', () => {
    bounds = canvas.getBoundingClientRect();
    if (worldMixCurrent > .01) updateTerrainBox();
  }, { signal: events.signal, passive: true });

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
      const target = nextScene === 'worlds' ? 1 : 0;
      if (target === worldMixTarget) return;
      clearInteraction();
      worldMixFrom = worldMixCurrent;
      worldMixTarget = target;
      worldMixStartedAt = clock;
      updateTerrainBox();
      if (paused) {
        worldMixCurrent = target;
        worldMixFrom = target;
        uniforms.worldMix.value = target;
        renderer.render(scene, camera);
      }
      schedule();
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

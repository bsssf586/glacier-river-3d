import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LANDFORM_DATA } from './data/landform-data.js';

const $ = (sel) => document.querySelector(sel);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const STAGE_META = {
  1: { title: '第一阶段 · 地貌骨架、地形基底与基础数据表', desc: '真实 DEM 地形、200 m 等高线骨架、经纬网格与基础数据表已生成。' },
  2: { title: '第二阶段 · 冰川与河流基础体量', desc: '以棱柱、圆柱、圆盘与锥体等基础几何体构建冰体、河道、湖泊与冰碛体量。' },
  3: { title: '第三阶段 · 材质与细节', desc: '赋予冰川冰面裂隙、融水流动、中碛/侧碛/终碛、冰洞与植被细节。' },
  4: { title: '第四阶段 · 交互功能', desc: '点选地貌查看信息、拆解图层、调节水位与冰面厚度/冰舌退缩。' },
  5: { title: '第五阶段 · 光照与性能优化', desc: '启用 ACES 电影级色调映射、阴影与大气雾效，并按设备性能自适应画质。' }
};

const CATEGORY_LABELS = {
  ice: '冰川与冰洞', moraine: '冰碛地貌', river: '河流水系', water: '冰前湖泊', vegetation: '植被分布', erosion: '冰蚀地貌', point: '实地勘查点'
};

function pointInPolygon(lon, lat, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
    if (((yi > lat) !== (yj > lat)) && (lon < (xj - xi) * (lat - yi) / ((yj - yi) || 1e-12) + xi)) inside = !inside;
  }
  return inside;
}

function catmull(p0, p1, p2, p3, t) {
  const t2 = t * t, t3 = t2 * t;
  return 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
}

async function loadImage(src) {
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const img = new Image();
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { img.onload = img.onerror = null; reject(new Error('图像加载超时: ' + src)); }, 45000);
        img.onload = () => { clearTimeout(timer); resolve(); };
        img.onerror = () => { clearTimeout(timer); reject(new Error('图像加载失败: ' + src)); };
        img.src = attempt === 0 ? src : src + (src.includes('?') ? '&' : '?') + 'r=' + attempt;
      });
      return img;
    } catch (e) {
      lastErr = e;
      if (attempt < 4) await new Promise(r => setTimeout(r, 700 * (attempt + 1)));
    }
  }
  throw lastErr;
}

async function boot() {
  const progress = (pct, text) => {
    const fill = $('#loader-fill'), label = $('#loader-text');
    if (fill) fill.style.width = pct + '%';
    if (label && text) label.textContent = text;
  };

  progress(14, '初始化 WebGL 渲染器与真实高程数据…');
  const summary = LANDFORM_DATA.summary;
  const bbox = summary.bbox;
  const datum = summary.elevDatum;
  const widthU = summary.widthUnits;
  const lengthU = summary.lengthUnits;

  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.xr.enabled = true;
  $('#canvas-wrap').appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xb9d4e6);

  const camera = new THREE.PerspectiveCamera(42, window.innerWidth / window.innerHeight, 0.4, 2800);
  const DEFAULT_POS = new THREE.Vector3(92, 106, 136);
  const DEFAULT_TARGET = new THREE.Vector3(-6, 13, -5);
  camera.position.copy(DEFAULT_POS);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.copy(DEFAULT_TARGET);
  controls.enableDamping = true;
  controls.dampingFactor = 0.075;
  controls.minDistance = 4;
  controls.maxDistance = 460;
  controls.maxPolarAngle = Math.PI * 0.492;
  controls.screenSpacePanning = false;
  controls.update();

  const hemiLight = new THREE.HemisphereLight(0xe6f5ff, 0x55636e, 1.65);
  scene.add(hemiLight);
  const dirLight = new THREE.DirectionalLight(0xffffff, 2.05);
  dirLight.position.set(70, 125, 55);
  scene.add(dirLight);
  scene.add(dirLight.target);

  const world = new THREE.Group();
  world.name = 'WorldRoot';
  scene.add(world);

  const groupNames = ['terrain', 'skeleton', 'basicVolumes', 'glacier', 'moraine', 'water', 'vegetation', 'hotspots'];
  const groups = {};
  for (const name of groupNames) {
    const g = new THREE.Group();
    g.name = 'layer-' + name;
    groups[name] = g;
    world.add(g);
  }

  // Coordinate helpers (1 scene unit = 100 m; -Z north, +X east)
  const mPerDegLat = 111132.0;
  const centerLon = (bbox.lonMin + bbox.lonMax) / 2;
  const centerLat = (bbox.latMin + bbox.latMax) / 2;
  const mPerDegLon = 111320.0 * Math.cos(THREE.MathUtils.degToRad(centerLat));
  const elevToY = (e) => (e - datum) / 100.0;
  const yToElev = (y) => y * 100.0 + datum;
  const lonLatToXZ = (lon, lat) => ({
    x: ((lon - centerLon) / (bbox.lonMax - bbox.lonMin)) * widthU,
    z: ((centerLat - lat) / (bbox.latMax - bbox.latMin)) * lengthU
  });
  const xzToLonLat = (x, z) => ({
    lon: centerLon + (x / widthU) * (bbox.lonMax - bbox.lonMin),
    lat: centerLat - (z / lengthU) * (bbox.latMax - bbox.latMin)
  });

  // Decode 16-bit RG heightmap losslessly
  progress(28, '解码无损 RG 高程图（R×256+G，米级精度）…');
  const [hmImg, satImg] = await Promise.all([
    loadImage('./assets/heightmap-rg.png'),
    loadImage('./assets/satellite.jpg')
  ]);

  const hmCanvas = document.createElement('canvas');
  hmCanvas.width = hmImg.width; hmCanvas.height = hmImg.height;
  const hmCtx = hmCanvas.getContext('2d', { willReadFrequently: true });
  hmCtx.drawImage(hmImg, 0, 0);
  const hmPixels = hmCtx.getImageData(0, 0, hmCanvas.width, hmCanvas.height).data;
  const hmW = hmCanvas.width, hmH = hmCanvas.height;
  const elevValues = new Float32Array(hmW * hmH);
  for (let i = 0; i < hmW * hmH; i++) elevValues[i] = hmPixels[i * 4] * 256 + hmPixels[i * 4 + 1];

  function sampleElevation(lon, lat) {
    const fx = clamp((lon - bbox.lonMin) / (bbox.lonMax - bbox.lonMin), 0, 1) * (hmW - 1);
    const fy = clamp((bbox.latMax - lat) / (bbox.latMax - bbox.latMin), 0, 1) * (hmH - 1);
    const x0 = clamp(Math.floor(fx), 0, hmW - 2), y0 = clamp(Math.floor(fy), 0, hmH - 2);
    const tx = fx - x0, ty = fy - y0;
    const i00 = y0 * hmW + x0;
    return (1 - tx) * (1 - ty) * elevValues[i00] + tx * (1 - ty) * elevValues[i00 + 1]
      + (1 - tx) * ty * elevValues[i00 + hmW] + tx * ty * elevValues[i00 + hmW + 1];
  }

  function slopeAndAspect(lon, lat) {
    const dLon = 60 / mPerDegLon, dLat = 60 / mPerDegLat;
    const eE = sampleElevation(lon + dLon, lat), eW = sampleElevation(lon - dLon, lat);
    const eN = sampleElevation(lon, lat + dLat), eS = sampleElevation(lon, lat - dLat);
    const dzdx = (eE - eW) / 120.0, dzdy = (eN - eS) / 120.0;
    const slopeDeg = Math.atan(Math.hypot(dzdx, dzdy)) * 180 / Math.PI;
    // downslope vector is (-dzdx, -dzdy); azimuth clockwise from north
    let aspectDeg = (Math.atan2(-dzdx, -dzdy) * 180 / Math.PI + 360) % 360;
    const dirs = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'];
    return { slopeDeg, aspectDeg, aspectCn: dirs[Math.floor((aspectDeg + 22.5) / 45) % 8] };
  }

  const satCanvas = document.createElement('canvas');
  satCanvas.width = satImg.width; satCanvas.height = satImg.height;
  const satCtx = satCanvas.getContext('2d', { willReadFrequently: true });
  satCtx.drawImage(satImg, 0, 0);
  const satData = satCtx.getImageData(0, 0, satCanvas.width, satCanvas.height).data;

  function sampleSatColor(lon, lat) {
    const x = clamp(Math.round((lon - bbox.lonMin) / (bbox.lonMax - bbox.lonMin) * (satCanvas.width - 1)), 0, satCanvas.width - 1);
    const y = clamp(Math.round((bbox.latMax - lat) / (bbox.latMax - bbox.latMin) * (satCanvas.height - 1)), 0, satCanvas.height - 1);
    const k = (y * satCanvas.width + x) * 4;
    const r = satData[k], g = satData[k + 1], b = satData[k + 2];
    return { r, g, b, lum: r * 0.299 + g * 0.587 + b * 0.114, green: g - (r + b) / 2 };
  }

  const satTexture = new THREE.Texture(satImg);
  satTexture.colorSpace = THREE.SRGBColorSpace;
  satTexture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  satTexture.wrapS = satTexture.wrapT = THREE.ClampToEdgeWrapping;
  satTexture.needsUpdate = true;

  // Glacier row interpolation & helpers
  const rows = LANDFORM_DATA.glacierRows;
  function sampleGlacierRow(t) {
    const f = clamp(t, 0, 1) * (rows.length - 1);
    const i1 = clamp(Math.floor(f), 0, rows.length - 2);
    const s = f - i1;
    const i0 = Math.max(0, i1 - 1), i2 = i1 + 1, i3 = Math.min(rows.length - 1, i1 + 2);
    const l0 = rows[i0].l, l1 = rows[i1].l, l2 = rows[i2].l, l3 = rows[i3].l;
    const r0 = rows[i0].r, r1 = rows[i1].r, r2 = rows[i2].r, r3 = rows[i3].r;
    const lonL = catmull(l0[0], l1[0], l2[0], l3[0], s);
    const latL = catmull(l0[1], l1[1], l2[1], l3[1], s);
    const lonR = catmull(r0[0], r1[0], r2[0], r3[0], s);
    const latR = catmull(r0[1], r1[1], r2[1], r3[1], s);
    const thickM = catmull(rows[i0].thickM, rows[i1].thickM, rows[i2].thickM, rows[i3].thickM, s);
    return { l: [lonL, latL], r: [lonR, latR], c: [(lonL + lonR) / 2, (latL + latR) / 2], thickM };
  }

  function glacierPointAt(t, u) {
    const r = sampleGlacierRow(t);
    return {
      lon: r.l[0] * (1 - u) + r.r[0] * u,
      lat: r.l[1] * (1 - u) + r.r[1] * u,
      thickM: r.thickM
    };
  }

  const glacierPoly = rows.map(r => r.l).concat([...rows].reverse().map(r => r.r));
  const rowMids = rows.map(r => ({
    x: (r.l[0] + r.r[0]) / 2 * mPerDegLon, z: r.c[1] * mPerDegLat, thickM: r.thickM
  }));
  function sampleThicknessEst(lon, lat) {
    const px = lon * mPerDegLon, pz = lat * mPerDegLat;
    let best = 1e30, bestI = 0;
    for (let i = 0; i < rowMids.length; i++) {
      const dx = rowMids[i].x - px, dz = rowMids[i].z - pz;
      const d = dx * dx + dz * dz;
      if (d < best) { best = d; bestI = i; }
    }
    const t = rowMids[bestI].thickM;
    const neighbor = rowMids[Math.max(0, Math.min(rowMids.length - 1, bestI + 1))].thickM;
    return t * 0.75 + neighbor * 0.25;
  }

  const state = {
    stage: 1,
    explode: 0,
    explodeCurrent: 0,
    terrainOpacity: 1,
    exaggeration: 1,
    forceSkeleton: false,
    showBasicVolumes: false,
    iceState: { thicknessDelta: 0, retreatM: 0, waterDelta: 0 }
  };

  const layers = [
    { key: 'terrain', label: '地形基底与冰蚀地貌', color: '#a3b18a', explodeOffset: 0, userVisible: true, minStage: 1 },
    { key: 'glacier', label: '冰川冰体与冰洞', color: '#67e8f9', explodeOffset: 38, userVisible: true, minStage: 3 },
    { key: 'moraine', label: '冰碛物（中碛/侧碛/终碛）', color: '#fbbf24', explodeOffset: 23, userVisible: true, minStage: 3 },
    { key: 'water', label: '河流与湖泊水系', color: '#38bdf8', explodeOffset: 13, userVisible: true, minStage: 3 },
    { key: 'vegetation', label: '植被分布（针叶林/草甸）', color: '#4ade80', explodeOffset: 29, userVisible: true, minStage: 3 }
  ];
  const layerByKey = Object.fromEntries(layers.map(l => [l.key, l]));

  const tickCallbacks = [];
  const stageCallbacks = [];
  const pickables = [];
  const api = {};
  let maxStageLoaded = 0;
  let flyAnim = null;
  let bannerTimer = null;
  const featureMap = new Map(LANDFORM_DATA.features.map(f => [f.id, f]));

  function renderLayerList() {
    const container = $('#layer-list');
    container.innerHTML = layers.map(l => `
      <div class="layer-item" data-layer-row="${l.key}">
        <label><input type="checkbox" data-layer-check="${l.key}" ${l.userVisible ? 'checked' : ''} />
        <span class="layer-dot" style="background:${l.color}"></span><span>${esc(l.label)}</span></label>
        <span class="layer-badge" data-layer-badge="${l.key}">阶段${l.minStage}构建</span>
      </div>`).join('');
    container.querySelectorAll('[data-layer-check]').forEach(cb => {
      cb.addEventListener('change', () => setLayerVisible(cb.dataset.layerCheck, cb.checked));
    });
  }

  function updateLayerBadges() {
    layers.forEach(l => {
      const badge = document.querySelector(`[data-layer-badge="${l.key}"]`);
      const cb = document.querySelector(`[data-layer-check="${l.key}"]`);
      if (badge) {
        const built = groups[l.key].children.length > 0;
        badge.textContent = built ? (l.userVisible ? '已加载' : '已隐藏') : `阶段${l.minStage}构建`;
      }
      if (cb) cb.checked = l.userVisible;
    });
  }

  function setLayerVisible(key, visible) {
    if (!layerByKey[key]) return;
    layerByKey[key].userVisible = !!visible;
    applyGroupVisibility();
    updateLayerBadges();
  }

  function applyGroupVisibility() {
    const s = state.stage;
    const allow = {
      terrain: true,
      skeleton: (s === 1 || state.forceSkeleton),
      basicVolumes: (s === 2 || (s >= 3 && state.showBasicVolumes)),
      glacier: s >= 3,
      moraine: s >= 3,
      water: s >= 3,
      vegetation: s >= 3,
      hotspots: s >= 4
    };
    for (const key of groupNames) {
      const lv = layerByKey[key];
      groups[key].visible = !!allow[key] && (!lv || lv.userVisible);
    }
  }

  function setTerrainOpacity(v) {
    state.terrainOpacity = clamp(v, 0.1, 1);
    const mats = api.terrainMaterials || [];
    for (const m of mats) {
      m.transparent = state.terrainOpacity < 0.995;
      m.opacity = state.terrainOpacity;
      m.depthWrite = state.terrainOpacity >= 0.6;
      m.needsUpdate = true;
    }
  }

  function setExaggeration(ex) {
    state.exaggeration = clamp(ex, 0.4, 3.0);
    world.scale.y = state.exaggeration;
    $('#exagg-label').textContent = `垂直比例 ${state.exaggeration.toFixed(1)}×`;
  }

  function setExplode(v) {
    state.explode = clamp(v, 0, 1);
  }

  function makeTextSprite(text, opts = {}) {
    const canvas = document.createElement('canvas');
    const ctx2 = canvas.getContext('2d');
    const fontSize = opts.fontSize || 32;
    const padX = 18, padY = 10;
    ctx2.font = `600 ${fontSize}px "Microsoft YaHei", sans-serif`;
    const w = Math.ceil(ctx2.measureText(text).width) + padX * 2;
    const h = fontSize + padY * 2;
    canvas.width = w; canvas.height = h;
    ctx2.fillStyle = opts.bg || 'rgba(8,26,42,0.86)';
    ctx2.beginPath();
    ctx2.roundRect(1, 1, w - 2, h - 2, 12);
    ctx2.fill();
    ctx2.strokeStyle = opts.border || 'rgba(103,232,249,0.6)';
    ctx2.lineWidth = 2; ctx2.stroke();
    ctx2.font = `600 ${fontSize}px "Microsoft YaHei", sans-serif`;
    ctx2.fillStyle = opts.color || '#e0f7ff';
    ctx2.textBaseline = 'middle';
    ctx2.fillText(text, padX, h / 2 + 1);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: opts.depthTest !== false });
    const sprite = new THREE.Sprite(mat);
    const scale = opts.scale || 0.035;
    sprite.scale.set(w * scale, h * scale, 1);
    return sprite;
  }

  function flyTo(lon, lat, opts = {}) {
    const { x, z } = lonLatToXZ(lon, lat);
    const elev = opts.elev ?? sampleElevation(lon, lat);
    const localTarget = new THREE.Vector3(x, elevToY(elev), z);
    world.updateMatrixWorld(true);
    const target = localTarget.applyMatrix4(world.matrixWorld);
    if (opts.layerOffset) target.y += opts.layerOffset * state.exaggeration;
    let toPos;
    if (opts.position) {
      toPos = opts.position.clone();
    } else {
      const dist = opts.distance ?? 26;
      const dir = opts.dir ? new THREE.Vector3(...opts.dir).normalize() : new THREE.Vector3(0.82, 0.78, 1.18).normalize();
      toPos = target.clone().addScaledVector(dir, dist);
      const llGround = xzToLonLat(toPos.x, toPos.z);
      toPos.y = Math.max(toPos.y, yToWorldElev(sampleElevation(llGround.lon, llGround.lat)) + 3);
    }
    flyAnim = {
      t: 0, dur: opts.duration ?? 1.25,
      fromPos: camera.position.clone(), toPos,
      fromTarget: controls.target.clone(), toTarget: target
    };
  }

  function yToWorldElev(elevMeters) {
    return elevToY(elevMeters) * state.exaggeration;
  }

  function resetView() {
    flyAnim = {
      t: 0, dur: 1.2,
      fromPos: camera.position.clone(), toPos: DEFAULT_POS.clone(),
      fromTarget: controls.target.clone(), toTarget: DEFAULT_TARGET.clone()
    };
  }

  renderer.domElement.addEventListener('pointerdown', () => { flyAnim = null; });

  // Toast & banner
  function toast(msg, ms = 2800) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    $('#toast-root').appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; setTimeout(() => el.remove(), 320); }, ms);
  }

  function banner(title, desc, ms = 3600) {
    const el = $('#stage-banner');
    el.innerHTML = `<strong style="color:#67e8f9">${esc(title)}</strong>　${esc(desc || '')}`;
    el.classList.add('show');
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => el.classList.remove('show'), ms);
  }

  // Thumbnail crop from satellite for feature cards
  const cropCache = new Map();
  function featureThumb(lon, lat) {
    const key = lon.toFixed(3) + ',' + lat.toFixed(3);
    if (cropCache.has(key)) return cropCache.get(key);
    const c = document.createElement('canvas');
    c.width = 360; c.height = 150;
    const cctx = c.getContext('2d');
    const sx = (lon - bbox.lonMin) / (bbox.lonMax - bbox.lonMin) * satImg.width;
    const sy = (bbox.latMax - lat) / (bbox.latMax - bbox.latMin) * satImg.height;
    const winW = 250, winH = 104;
    cctx.drawImage(satImg, sx - winW / 2, sy - winH / 2, winW, winH, 0, 0, c.width, c.height);
    cctx.strokeStyle = '#67e8f9'; cctx.lineWidth = 2;
    cctx.beginPath(); cctx.arc(c.width / 2, c.height / 2, 15, 0, Math.PI * 2); cctx.stroke();
    cctx.beginPath(); cctx.moveTo(c.width / 2 - 23, c.height / 2); cctx.lineTo(c.width / 2 + 23, c.height / 2);
    cctx.moveTo(c.width / 2, c.height / 2 - 23); cctx.lineTo(c.width / 2, c.height / 2 + 23); cctx.stroke();
    const url = c.toDataURL('image/jpeg', 0.85);
    cropCache.set(key, url);
    return url;
  }

  let currentInfoFeature = null;
  function showFeature(feature, extra = {}) {
    currentInfoFeature = feature;
    const card = $('#info-card');
    const layerKey = feature.layer || (feature.category === 'water' || feature.category === 'river' ? 'water' : feature.category === 'moraine' ? 'moraine' : feature.category === 'vegetation' ? 'vegetation' : feature.category === 'glacier' || feature.category === 'ice' ? 'glacier' : 'terrain');
    const rowsHtml = Object.entries(feature.metrics || {}).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('');
    const extraRows = (extra.rows || []).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('');
    const verifiedWarn = feature.verified && (feature.verified.includes('示意') || feature.verified.includes('估算'));
    card.innerHTML = `
      <div class="info-card-head">
        <div class="info-tags">
          <span class="tag">${esc(CATEGORY_LABELS[feature.category] || feature.category || '地貌要素')}</span>
          <span class="tag ${verifiedWarn ? 'warn' : 'verified'}">${esc(feature.verified || '模型要素')}</span>
        </div>
        <button class="ghost-btn" data-info-close="1" aria-label="关闭信息卡">×</button>
      </div>
      <h3>${esc(feature.name)}</h3>
      <p class="info-summary">${esc(feature.summary || '')}</p>
      <img class="thumb-crop" src="${featureThumb(feature.lon, feature.lat)}" alt="${esc(feature.name)}卫星位置缩略图" />
      <table class="kv-table">
        <tr><td>经纬度</td><td>${feature.lat.toFixed(5)}°N, ${feature.lon.toFixed(5)}°E</td></tr>
        <tr><td>参考高程</td><td>${Number(feature.elevM).toFixed(1)} m</td></tr>
        ${extraRows}
        ${rowsHtml}
      </table>
      <div class="info-block"><b>地貌成因与机制</b><p>${esc(feature.formation || '—')}</p></div>
      <div class="btn-row">
        <button class="ui-btn small accent" data-info-fly="1">镜头飞到此处</button>
        ${feature.category !== 'point' ? `<button class="ui-btn small" data-info-solo="${layerKey}">单看所在层</button>` : ''}
        ${maxStageLoaded >= 4 ? `<button class="ui-btn small" data-info-explode="1">拆解图层</button>` : ''}
      </div>`;
    card.querySelector('[data-info-close]').addEventListener('click', () => {
      card.innerHTML = '';
      if (api.clearSelection) api.clearSelection();
    });
    card.querySelector('[data-info-fly]').addEventListener('click', () => {
      flyTo(feature.lon, feature.lat, { elev: feature.elevM, distance: extra.distance || 24 });
    });
    const soloBtn = card.querySelector('[data-info-solo]');
    if (soloBtn) soloBtn.addEventListener('click', () => {
      if (state.stage < 3 && maxStageLoaded >= 3) setStage(3);
      soloLayer(soloBtn.dataset.infoSolo);
    });
    const exBtn = card.querySelector('[data-info-explode]');
    if (exBtn) exBtn.addEventListener('click', () => {
      if (maxStageLoaded >= 4 && state.stage < 4) setStage(4);
      setExplode(state.explode > 0.2 ? 0 : 0.7);
      toast(state.explode > 0.2 ? '图层已恢复叠合' : '已展开地貌图层拆解，可在左侧调节拆解程度');
    });
  }

  let soloBackup = null;
  function soloLayer(key) {
    if (soloBackup) {
      layers.forEach(l => { l.userVisible = soloBackup[l.key]; });
      soloBackup = null;
      toast('已恢复全部图层显示');
    } else {
      soloBackup = Object.fromEntries(layers.map(l => [l.key, l.userVisible]));
      layers.forEach(l => { l.userVisible = (l.key === key) || (l.key === 'terrain' && false); });
      toast(`已单独显示「${layerByKey[key]?.label || key}」（再次点击该按钮恢复）`);
    }
    applyGroupVisibility();
    updateLayerBadges();
  }

  function getFeature(id) { return featureMap.get(id); }

  function registerPickable(object, featureId, layerKey) {
    pickables.push({ object, featureId, layerKey });
    object.traverse ? object.traverse(ch => { ch.userData.pickFeatureId = featureId; ch.userData.pickLayerKey = layerKey; })
      : (object.userData.pickFeatureId = featureId);
  }

  // Modal system
  let activeModalCleanup = null;
  function closeModal() {
    if (activeModalCleanup) { try { activeModalCleanup(); } catch (e) { console.warn(e); } activeModalCleanup = null; }
    $('#modal-root').hidden = true;
  }

  function openModal({ title, tabs, activeTab = 0 }) {
    closeModal();
    $('#modal-title').textContent = title;
    $('#modal-root').hidden = false;
    const tabsEl = $('#modal-tabs'), bodyEl = $('#modal-body');
    tabsEl.innerHTML = ''; bodyEl.innerHTML = '';
    let current = clamp(activeTab, 0, Math.max(0, tabs.length - 1));
    const buttons = tabs.map((t, idx) => {
      const b = document.createElement('button');
      b.className = 'modal-tab' + (idx === current ? ' active' : '');
      b.textContent = t.label;
      b.addEventListener('click', () => selectTab(idx));
      tabsEl.appendChild(b);
      return b;
    });
    function selectTab(idx) {
      current = idx;
      if (activeModalCleanup) { try { activeModalCleanup(); } catch (e) { console.warn(e); } activeModalCleanup = null; }
      buttons.forEach((b, i) => b.classList.toggle('active', i === idx));
      bodyEl.innerHTML = '';
      activeModalCleanup = tabs[idx].render(bodyEl) || null;
    }
    selectTab(current);
  }

  function openLibrary(tabIndex = 0) {
    openModal({
      title: '地貌素材库 · 元素清单与基础数据表',
      tabs: [
        { label: '四类准备素材', render: renderMaterialsTab },
        { label: '冰川与河流元素清单', render: renderElementsTab },
        { label: '基础数据表', render: renderDataTableTab },
        { label: '总平面图', render: renderPlanTab },
        { label: '零建模基础指南', render: renderGuideTab }
      ],
      activeTab: tabIndex
    });
  }

  function downloadBlob(filename, content, type = 'text/plain;charset=utf-8') {
    const blob = content instanceof Blob ? content : new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }

  function renderMaterialsTab(body) {
    const s = summary;
    body.innerHTML = `
      <p class="muted small" style="margin-top:0">选址为随机抽取的欧洲阿尔卑斯实景：<b style="color:#e0f7ff">${esc(s.name)}</b>（${esc(s.nameEn)}）。建模仅需卫星影像与范围经纬度，AI 与脚本自动完成其余处理。</p>
      <div class="mat-grid">
        <div class="mat-card">
          <h4>① 目标区域河流冰川总平面图</h4>
          <img src="./assets/site-plan.jpg" alt="总平面图" />
          <p>含 200 m 等高线、经纬网、比例尺、指北针、冰体边界、马萨河/罗讷河走向与 12 处编号地貌标注。区域 ${s.areaKm2} km²，DEM 高程 ${s.demMinM.toFixed(0)}–${s.demMaxM.toFixed(0)} m。</p>
          <div class="btn-row"><button class="ui-btn small accent" data-go="plan">查看大图</button><a class="ui-btn small" href="./assets/site-plan.jpg" download="阿莱奇冰川河流地貌总平面图.jpg">下载</a></div>
        </div>
        <div class="mat-card">
          <h4>② 真实卫星影像</h4>
          <img src="./assets/satellite.jpg" alt="Esri 卫星影像" />
          <p>联网取自 Esri World Imagery（ArcGIS Online 公开瓦片 z14，范围 ${bbox.lonMin}–${bbox.lonMax}°E / ${bbox.latMin}–${bbox.latMax}°N），直接作为 3D 地形与冰面基础纹理。</p>
          <div class="btn-row"><button class="ui-btn small accent" data-go="sat">缩放浏览</button><a class="ui-btn small" href="./assets/satellite.jpg" download="阿莱奇冰川卫星影像.jpg">下载</a></div>
        </div>
        <div class="mat-card">
          <h4>③ 全景 VR 素材</h4>
          <img src="./assets/panorama-2k.jpg" alt="360度全景素材" style="object-position:center 45%" />
          <p>提供两种 VR 体验：模型内部实景 360° 环视（真实 DEM 与冰河几何），以及 Poly Haven CC0 雪山 360° 球幕环境素材（支持陀螺仪、全屏及 WebXR 头显接口）。</p>
          <div class="btn-row"><button class="ui-btn small accent" data-go="pano">进入全景 VR</button></div>
        </div>
        <div class="mat-card">
          <h4>④ 冰川与河流元素清单</h4>
          <img src="${featureThumb(8.065, 46.445)}" alt="元素分布缩略图" />
          <p>覆盖冰碛物（中碛/侧碛/终碛）、冰洞（典型位置示意）、河道走向与纵剖面、植被分布、冰前湖泊与水库、U 型槽谷、角峰刃脊冰斗等 <b>${LANDFORM_DATA.features.length}</b> 类交互要素。</p>
          <div class="btn-row"><button class="ui-btn small accent" data-go="elements">查看清单</button></div>
        </div>
      </div>
      <div class="info-block" style="margin-top:14px"><b>素材口径说明（真实 vs 示意）</b><p>地形、冰面、水系路径、冰碛与植被分布位置均来自真实 DEM 和卫星影像；冰洞为冰舌出水口区的地貌要素示意模型；CC0 球幕是雪山环境氛围全景而非阿莱奇当地实拍 360° 照片；冰厚为基于谷宽的经验估算。</p></div>
      <ul class="source-list">${LANDFORM_DATA.sources.map(src => `<li><a href="${esc(src.url)}" target="_blank" rel="noopener">${esc(src.name)}</a> — ${esc(src.license)}</li>`).join('')}</ul>
      <p class="muted small">${esc(LANDFORM_DATA.coordinateNote)}</p>`;
    body.querySelectorAll('[data-go]').forEach(btn => btn.addEventListener('click', () => {
      const go = btn.dataset.go;
      if (go === 'plan') openModal({ title: '河流冰川地貌总平面图', tabs: [{ label: '总平面图', render: renderPlanTab }] });
      if (go === 'sat') openModal({ title: '真实卫星影像缩放浏览', tabs: [{ label: '卫星影像', render: renderSatTab }] });
      if (go === 'elements') openLibrary(1);
      if (go === 'pano') { closeModal(); enterPano('model'); }
    }));
  }

  function renderElementsTab(body) {
    const features = LANDFORM_DATA.features;
    const cats = [['all', '全部'], ['ice', '冰体与冰洞'], ['moraine', '冰碛物'], ['river', '河流'], ['water', '湖泊水库'], ['vegetation', '植被'], ['erosion', '冰蚀地貌']];
    let activeCat = 'all', keyword = '';
    body.innerHTML = `
      <div class="table-tools">
        <div class="filter-pills">${cats.map(([k, n]) => `<button class="ui-btn small ${k === 'all' ? 'active' : ''}" data-cat="${k}">${n}</button>`).join('')}</div>
        <input id="elem-search" type="search" placeholder="搜索名称 / 地貌类型…" style="background:#0d2235;color:#e6f7ff;border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12px" />
      </div>
      <p class="muted small">点击任意一行即可关闭表格、飞行定位至该要素并弹出地貌详情卡（第四、五阶段下也可直接在 3D 场景中点击编号标注或地貌表面）。</p>
      <div class="data-table-wrap"><table class="data-table">
        <thead><tr><th>#</th><th>要素名称</th><th>类别</th><th>参考高程</th><th>经纬度</th><th>数据口径</th></tr></thead>
        <tbody id="elem-tbody"></tbody>
      </table></div>`;
    const tbody = body.querySelector('#elem-tbody');
    function refresh() {
      const list = features.map((f, i) => ({ f, idx: i })).filter(({ f }) => (activeCat === 'all' || f.category === activeCat) && (!keyword || (f.name + f.summary).toLowerCase().includes(keyword.toLowerCase())));
      tbody.innerHTML = list.map(({ f, idx }) => `<tr data-idx="${idx}">
        <td>${idx + 1}</td><td style="white-space:normal;min-width:170px">${esc(f.name)}</td><td>${esc(CATEGORY_LABELS[f.category])}</td>
        <td>${Number(f.elevM).toFixed(0)} m</td><td>${f.lon.toFixed(4)}°E, ${f.lat.toFixed(4)}°N</td><td>${esc(f.verified)}</td></tr>`).join('') || `<tr><td colspan="6">无匹配要素</td></tr>`;
      tbody.querySelectorAll('tr[data-idx]').forEach(tr => tr.addEventListener('click', () => {
        const f = features[Number(tr.dataset.idx)];
        closeModal();
        if (maxStageLoaded >= 4 && state.stage < 4) setStage(Math.min(4, maxStageLoaded));
        flyTo(f.lon, f.lat, { elev: f.elevM, distance: 25 });
        showFeature(f);
      }));
    }
    body.querySelectorAll('[data-cat]').forEach(btn => btn.addEventListener('click', () => {
      activeCat = btn.dataset.cat;
      body.querySelectorAll('[data-cat]').forEach(b => b.classList.toggle('active', b.dataset.cat === activeCat));
      refresh();
    }));
    body.querySelector('#elem-search').addEventListener('input', (e) => { keyword = e.target.value; refresh(); });
    refresh();
  }

  function renderDataTableTab(body) {
    const s = summary, lit = s.literature;
    const rowsData = LANDFORM_DATA.stationTable;
    let sortKey = 'no', sortAsc = true;
    body.innerHTML = `
      <div class="stat-grid" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr))">
        <div class="stat-mini"><b>${s.areaKm2} km²</b><span>模型范围面积（${s.widthM.toFixed(0)}×${s.lengthM.toFixed(0)} m）</span></div>
        <div class="stat-mini"><b>${s.demMinM.toFixed(0)}–${s.demMaxM.toFixed(0)} m</b><span>DEM 高程范围（均值 ${s.demMeanM.toFixed(0)} m）</span></div>
        <div class="stat-mini"><b>${s.glacierAxisKmInView} km</b><span>模型内冰体轴线长度</span></div>
        <div class="stat-mini"><b>${s.glacierAreaKm2InView} km²</b><span>模型内冰体多边形面积</span></div>
        <div class="stat-mini"><b>${s.massaLengthKmInView} km</b><span>模型内马萨河长度</span></div>
        <div class="stat-mini"><b>${s.massaDirectionCn}（${s.massaBearingDeg}°）</b><span>马萨河总体流向（方位角）</span></div>
        <div class="stat-mini"><b>${s.medialMoraineU.length} 条</b><span>自动识别纵向中碛暗带</span></div>
        <div class="stat-mini"><b>${s.vegCoverPctInBelt}%</b><span>780–2150 m 非冰区绿度植被覆盖占比</span></div>
      </div>
      <div class="info-block"><b>完整冰川文献口径（区分于上方本模型范围实测值）</b>
        <p>完整大阿莱奇冰川全长约 ${esc(lit.totalLengthKm)}；面积约 ${esc(lit.totalAreaKm2)}；Konkordiaplatz 汇合区最大实测冰厚 ${esc(lit.maxThicknessM)}；${esc(lit.retreatSince1870Km)}；世界遗产：${esc(lit.unesco)}。<a href="https://en.wikipedia.org/wiki/Aletsch_Glacier" target="_blank" rel="noopener">来源链接</a></p>
      </div>
      <div class="table-tools">
        <span class="muted small">下表为沿冰体轴线 30 个横断面采样点（点击表头排序；冰厚/谷底高程为模型估算值）</span>
        <div class="btn-row" style="margin:0">
          <a class="ui-btn small accent" href="./data/station-table.csv" download>导出 CSV</a>
          <a class="ui-btn small" href="./data/landform-data.json" download>下载完整 GeoJSON 结构数据</a>
          <a class="ui-btn small" href="./data/build_assets.py" download>下载可复用数据脚本</a>
        </div>
      </div>
      <div class="data-table-wrap"><table class="data-table">
        <thead><tr>
          <th data-k="no">编号</th><th data-k="distKm">距北界(km)</th><th data-k="lon">经度</th><th data-k="lat">纬度</th>
          <th data-k="surfaceElevM">冰面高程(m)</th><th data-k="widthM">冰面宽度(m)</th><th data-k="thicknessEstM">估算冰厚(m)</th><th data-k="bedElevEstM">估算谷底(m)</th>
        </tr></thead>
        <tbody id="st-tbody"></tbody>
      </table></div>`;
    const tbody = body.querySelector('#st-tbody');
    function refresh() {
      const sorted = [...rowsData].sort((a, b) => (a[sortKey] - b[sortKey]) * (sortAsc ? 1 : -1));
      tbody.innerHTML = sorted.map(r => `<tr data-lon="${r.lon}" data-lat="${r.lat}"><td>${r.no}</td><td>${r.distKm.toFixed(2)}</td><td>${r.lon.toFixed(4)}</td><td>${r.lat.toFixed(4)}</td><td>${r.surfaceElevM.toFixed(1)}</td><td>${r.widthM.toFixed(0)}</td><td>${r.thicknessEstM.toFixed(0)}</td><td>${r.bedElevEstM.toFixed(0)}</td></tr>`).join('');
      tbody.querySelectorAll('tr').forEach(tr => tr.addEventListener('click', () => {
        const lon = Number(tr.dataset.lon), lat = Number(tr.dataset.lat);
        closeModal();
        flyTo(lon, lat, { distance: 18 });
      }));
    }
    body.querySelectorAll('th[data-k]').forEach(th => th.addEventListener('click', () => {
      const k = th.dataset.k;
      if (sortKey === k) sortAsc = !sortAsc; else { sortKey = k; sortAsc = true; }
      refresh();
    }));
    refresh();
  }

  function renderPlanTab(body) {
    body.innerHTML = `
      <div class="plan-viewer">
        <div class="plan-img-wrap"><img id="plan-zoom-img" src="./assets/site-plan.jpg" alt="阿莱奇冰川总平面图" style="cursor:zoom-in" /></div>
        <div class="plan-side">
          <h4 style="margin:0 0 8px;color:#e6f8ff">图面构成与图例</h4>
          <p><span style="color:#5affaa">● 绿线</span>：冰体边界（结合侧碛外缘的矢量多边形）</p>
          <p><span style="color:#ffdc3c">● 黄线</span>：冰流轴线与 200 m 间隔等高线（1000 m 整倍数加粗）</p>
          <p><span style="color:#00e1ff">● 青线</span>：马萨河冰融水河道（经 DEM 纵比降单调修正）</p>
          <p><span style="color:#0096ff">● 蓝线</span>：南缘罗讷河过境干流</p>
          <p><span style="color:#ff5046">● 红圈数字</span>：1–12 号可交互地貌要素，编号顺序与「元素清单」一致。</p>
          <p class="muted small">投影与坐标：WGS84 经纬度标注；局部三维模型按等距米制映射（1 场景单位 = 100 m）。DEM 来源为 SRTM/GMTED 合成的 Terrarium 瓦片。</p>
          <div class="btn-row">
            <a class="ui-btn small accent" href="./assets/site-plan.jpg" download="阿莱奇冰川河流地貌总平面图.jpg">下载高清总平面图</a>
            <button class="ui-btn small" id="btn-3d-skeleton">在 3D 中查看骨架</button>
          </div>
          <p class="muted small">提示：点击左侧平面图可切换原尺寸缩放查看细节。</p>
        </div>
      </div>`;
    const img = body.querySelector('#plan-zoom-img');
    let zoomed = false;
    img.addEventListener('click', () => {
      zoomed = !zoomed;
      img.style.maxWidth = zoomed ? 'none' : '100%';
      img.style.width = zoomed ? '1260px' : '100%';
    });
    body.querySelector('#btn-3d-skeleton').addEventListener('click', () => {
      closeModal(); setStage(1); resetView();
    });
  }

  function renderSatTab(body) {
    body.innerHTML = `
      <div class="sat-pan-wrap" id="sat-pan"><img id="sat-pan-img" src="./assets/satellite.jpg" alt="卫星影像" /><div class="sat-credit">滚轮缩放 · 按住拖动平移 · 双击复位 ｜ 影像 © Esri World Imagery 及数据提供方</div></div>
      <div class="btn-row" style="margin-top:10px"><button class="ui-btn small" id="sat-reset">复位视图</button><a class="ui-btn small accent" href="./assets/satellite.jpg" download>下载原图</a></div>`;
    const wrap = body.querySelector('#sat-pan'), img = body.querySelector('#sat-pan-img');
    let scale = 1, tx = 0, ty = 0, dragging = false, lx = 0, ly = 0;
    function apply() { img.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`; }
    function reset() {
      scale = Math.max(wrap.clientWidth / satImg.width, wrap.clientHeight / satImg.height);
      tx = (wrap.clientWidth - satImg.width * scale) / 2;
      ty = (wrap.clientHeight - satImg.height * scale) / 2;
      apply();
    }
    const onDown = (e) => { dragging = true; lx = e.clientX; ly = e.clientY; wrap.setPointerCapture(e.pointerId); };
    const onMove = (e) => { if (!dragging) return; tx += e.clientX - lx; ty += e.clientY - ly; lx = e.clientX; ly = e.clientY; apply(); };
    const onUp = () => { dragging = false; };
    const onWheel = (e) => {
      e.preventDefault();
      const rect = wrap.getBoundingClientRect();
      const mx = e.clientX - rect.left, my = e.clientY - rect.top;
      const ns = clamp(scale * (e.deltaY < 0 ? 1.14 : 0.88), 0.2, 8);
      tx = mx - (mx - tx) * (ns / scale); ty = my - (my - ty) * (ns / scale);
      scale = ns; apply();
    };
    wrap.addEventListener('pointerdown', onDown);
    wrap.addEventListener('pointermove', onMove);
    wrap.addEventListener('pointerup', onUp);
    wrap.addEventListener('wheel', onWheel, { passive: false });
    wrap.addEventListener('dblclick', reset);
    body.querySelector('#sat-reset').addEventListener('click', reset);
    requestAnimationFrame(reset);
    return () => {
      wrap.removeEventListener('pointerdown', onDown);
      wrap.removeEventListener('pointermove', onMove);
      wrap.removeEventListener('pointerup', onUp);
      wrap.removeEventListener('wheel', onWheel);
    };
  }

  function renderGuideTab(body) {
    const promptTemplate = `你是一位基于 Three.js 的冰川河流地貌建模专家。我已提供以下素材（我不具备任何建模基础）：\n1) 目标区域总平面图/经纬度范围：\n2) 联网获取或本地提供的卫星影像：\n3) 全景 VR 素材（可选）：\n4) 元素清单（冰碛物、冰洞、河道走向、植被分布等）：\n请严格分五阶段生成，每轮只修改当前阶段内容，其余代码与素材保持不变：\n- 第一阶段：地貌骨架、DEM 地形基底、基础数据表；\n- 第二阶段：冰川与河流的基础几何体量（基础形状呈现）；\n- 第三阶段：冰川/河流材质与细节（冰面纹理、水流、冰碛物分布等）；\n- 第四阶段：点选地貌信息、图层拆解、水位与冰面控制；\n- 第五阶段：光照与性能优化、跨设备流畅运行并发布到 GitHub Pages。`;
    body.innerHTML = `
      <p style="margin-top:0">本项目演示的正是“<b>用户只提供素材，AI 完成全部建模与网页制作</b>”的流程。你不需要学习 Blender、C4D 或 GIS 建模，只需提供 4 类材料。</p>
      <div class="guide-steps">
        <div class="guide-card"><h4>第一步：准备素材</h4><p>给出任意一处目标冰川/河流经纬度范围（例如直接说“选中国西藏某冰川”），其余卫星图、DEM 高程、总平面图和元素清单均可由 AI 联网获取并自动计算。</p></div>
        <div class="guide-card"><h4>第二步：五阶段递进生成</h4><p>顶部「骨架基底 → 基础体量 → 材质细节 → 交互拆解 → 光影性能」可点击回看每个阶段成果；后续阶段在独立模块中扩展，不破坏前序成果。</p></div>
        <div class="guide-card"><h4>第三步：交互操作方式</h4><ul style="padding-left:18px;margin:0"><li>鼠标左键拖动 / 单指：旋转视角</li><li>右键拖动 / 双指拖动：平移视角</li><li>滚轮 / 双指捏合：缩放距离</li><li>点选地貌或编号：查看详情（阶段 4/5）</li><li>快捷键：数字 1–5 切换阶段，R 复位视角，Esc 关闭面板</li></ul></div>
        <div class="guide-card"><h4>第四步：更换为你自己的区域</h4><p>下载左侧数据脚本 <code>build_assets.py</code>，修改顶部经纬度边界后交给 AI 或 Python 运行，即可自动生成新的高程图、冰川轮廓、水系、等高线与总平面图。</p>
          <div class="btn-row"><a class="ui-btn small accent" href="./data/build_assets.py" download>下载数据脚本</a><button class="ui-btn small" id="btn-copy-prompt">下载 AI 提示词模板</button></div>
        </div>
      </div>`;
    body.querySelector('#btn-copy-prompt').addEventListener('click', () => {
      downloadBlob('AI冰川地貌建模提示词模板.txt', promptTemplate);
      toast('AI 提示词模板已下载');
    });
  }

  // Panorama & VR
  const panoScene = new THREE.Scene();
  const panoCamera = new THREE.PerspectiveCamera(74, window.innerWidth / window.innerHeight, 0.1, 300);
  const panoSphereGeo = new THREE.SphereGeometry(100, 64, 40);
  let panoTexture = null;
  const panoMat = new THREE.MeshBasicMaterial({ color: 0x9bc7df });
  const panoSphere = new THREE.Mesh(panoSphereGeo, panoMat);
  panoSphere.geometry.scale(-1, 1, 1);
  panoScene.add(panoSphere);

  const panoState = { mode: null, lon: 0, lat: 8, auto: false, gyro: false, dragging: false, lx: 0, ly: 0, saved: null };
  let panoOrient = 0;
  const zee = new THREE.Vector3(0, 0, 1);
  const eulerGyro = new THREE.Euler();
  const qGyroFix = new THREE.Quaternion(-Math.sqrt(0.5), 0, 0, Math.sqrt(0.5));
  const qScreen = new THREE.Quaternion();

  function applyGyroQuaternion(cam) {
    const alpha = THREE.MathUtils.degToRad(panoState.gyroAlpha || 0);
    const beta = THREE.MathUtils.degToRad(panoState.gyroBeta || 0);
    const gamma = THREE.MathUtils.degToRad(panoState.gyroGamma || 0);
    eulerGyro.set(beta, alpha, -gamma, 'YXZ');
    cam.quaternion.setFromEuler(eulerGyro);
    cam.quaternion.multiply(qGyroFix);
    qScreen.setFromAxisAngle(zee, -panoOrient);
    cam.quaternion.multiply(qScreen);
  }

  async function toggleGyro() {
    if (panoState.gyro) {
      panoState.gyro = false;
      window.removeEventListener('deviceorientation', onGyroEvent);
      $('#pano-gyro').classList.remove('active');
      toast('已关闭陀螺仪');
      return;
    }
    try {
      if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
        const res = await DeviceOrientationEvent.requestPermission();
        if (res !== 'granted') { toast('浏览器未授予陀螺仪权限'); return; }
      }
      window.addEventListener('deviceorientation', onGyroEvent);
      panoState.gyro = true;
      $('#pano-gyro').classList.add('active');
      toast('陀螺仪已开启，转动手机即可环视');
    } catch (e) {
      toast('当前设备不支持陀螺仪控制');
    }
  }

  function onGyroEvent(e) {
    if (e.alpha == null) return;
    panoState.gyroAlpha = e.alpha; panoState.gyroBeta = e.beta; panoState.gyroGamma = e.gamma;
    panoOrient = (screen.orientation && screen.orientation.angle) ? THREE.MathUtils.degToRad(screen.orientation.angle) : 0;
  }

  function enterPano(mode) {
    const overlay = $('#pano-overlay');
    overlay.hidden = false;
    closeModal();
    if (!panoState.mode) {
      panoState.saved = {
        pos: camera.position.clone(), target: controls.target.clone(), fov: camera.fov,
        minD: controls.minDistance, maxD: controls.maxDistance, pan: controls.enablePan, zoom: controls.enableZoom
      };
    }
    panoState.mode = mode;
    ctx.panoActive = true;
    $('#pano-mode-model').classList.toggle('accent', mode === 'model');
    $('#pano-mode-model').classList.toggle('active', mode === 'model');
    $('#pano-mode-sphere').classList.toggle('accent', mode === 'sphere');

    if (mode === 'sphere') {
      controls.enabled = false;
      flyAnim = null;
      if (!panoTexture) {
        const url = window.innerWidth < 768 ? './assets/panorama-2k.jpg' : './assets/panorama-4k.jpg';
        new THREE.TextureLoader().load(url, (tex) => {
          tex.colorSpace = THREE.SRGBColorSpace;
          panoTexture = tex;
          panoMat.map = tex; panoMat.color.set(0xffffff); panoMat.needsUpdate = true;
        });
      }
    } else {
      controls.enabled = true;
      flyAnim = null;
      const vLon = 8.091, vLat = 46.439;
      const { x, z } = lonLatToXZ(vLon, vLat);
      const yLocal = elevToY(sampleElevation(vLon, vLat)) + 0.32;
      const posWorld = new THREE.Vector3(x, yLocal, z).applyMatrix4(world.matrixWorld);
      const lookAtGlacier = new THREE.Vector3(-20, posWorld.y + 2, -18).sub(posWorld).normalize();
      camera.fov = 78; camera.updateProjectionMatrix();
      camera.position.copy(posWorld);
      controls.target.copy(posWorld).addScaledVector(lookAtGlacier, 0.6);
      controls.minDistance = 0.6; controls.maxDistance = 0.6;
      controls.enablePan = false; controls.enableZoom = false;
      controls.minPolarAngle = 0.05; controls.maxPolarAngle = Math.PI - 0.05;
      controls.update();
      toast('已进入真实地形 360° 环视（视角位于冰川东侧山脊）');
    }
  }

  function exitPano() {
    if (!panoState.mode) return;
    panoState.mode = null;
    ctx.panoActive = false;
    $('#pano-overlay').hidden = true;
    if (panoState.gyro) toggleGyro();
    if (panoState.saved) {
      const s = panoState.saved;
      camera.position.copy(s.pos); controls.target.copy(s.target);
      camera.fov = s.fov; camera.updateProjectionMatrix();
      controls.minDistance = s.minD; controls.maxDistance = s.maxD;
      controls.enablePan = s.pan; controls.enableZoom = s.zoom;
      controls.minPolarAngle = 0; controls.maxPolarAngle = Math.PI * 0.492;
    }
    controls.enabled = true;
    controls.update();
  }

  renderer.domElement.addEventListener('pointerdown', (e) => {
    if (panoState.mode !== 'sphere') return;
    panoState.dragging = true; panoState.lx = e.clientX; panoState.ly = e.clientY;
  });
  window.addEventListener('pointermove', (e) => {
    if (!panoState.dragging || panoState.mode !== 'sphere') return;
    panoState.lon -= (e.clientX - panoState.lx) * 0.13;
    panoState.lat = clamp(panoState.lat + (e.clientY - panoState.ly) * 0.13, -78, 78);
    panoState.lx = e.clientX; panoState.ly = e.clientY;
  });
  window.addEventListener('pointerup', () => { panoState.dragging = false; });
  renderer.domElement.addEventListener('wheel', (e) => {
    if (panoState.mode !== 'sphere') return;
    panoCamera.fov = clamp(panoCamera.fov + Math.sign(e.deltaY) * 3, 35, 95);
    panoCamera.updateProjectionMatrix();
  }, { passive: true });

  $('#pano-mode-model').addEventListener('click', () => enterPano('model'));
  $('#pano-mode-sphere').addEventListener('click', () => enterPano('sphere'));
  $('#pano-exit').addEventListener('click', exitPano);
  $('#pano-gyro').addEventListener('click', toggleGyro);
  $('#pano-autorotate').addEventListener('click', () => {
    panoState.auto = !panoState.auto;
    $('#pano-autorotate').textContent = `自动旋转：${panoState.auto ? '开' : '关'}`;
    $('#pano-autorotate').classList.toggle('active', panoState.auto);
  });
  $('#pano-fullscreen').addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch (e) { toast('当前环境不支持全屏切换'); }
  });
  $('#btn-pano').addEventListener('click', () => enterPano('model'));

  if (navigator.xr && navigator.xr.isSessionSupported) {
    navigator.xr.isSessionSupported('immersive-vr').then((ok) => {
      if (ok) $('#pano-vr-btn').hidden = false;
    }).catch(() => {});
  }
  $('#pano-vr-btn').addEventListener('click', async () => {
    try {
      const session = await navigator.xr.requestSession('immersive-vr', { optionalFeatures: ['local-floor', 'bounded-floor'] });
      await renderer.xr.setSession(session);
      panoState.mode = null;
      $('#pano-overlay').hidden = true;
      controls.enabled = false;
      session.addEventListener('end', () => { controls.enabled = true; exitPano(); });
      toast('已进入 WebXR 沉浸模式，佩戴头显环视冰川');
    } catch (e) {
      toast('无法启动 WebXR 会话：' + (e.message || '设备不可用'));
    }
  });

  // Context object shared with stage modules
  const ctx = {
    THREE, scene, camera, renderer, controls, data: LANDFORM_DATA, summary,
    heightField: { w: hmW, h: hmH, values: elevValues, sample: sampleElevation, slopeAndAspect },
    satSampler: sampleSatColor,
    elevToY, yToElev, lonLatToXZ, xzToLonLat,
    sampleGlacierRow, glacierPointAt, sampleThicknessEst,
    isInsideGlacier: (lon, lat) => pointInPolygon(lon, lat, glacierPoly),
    world, groups, layers, layerByKey, state, api,
    uvFromLonLat: (lon, lat) => [(lon - bbox.lonMin) / (bbox.lonMax - bbox.lonMin), (lat - bbox.latMin) / (bbox.latMax - bbox.latMin)],
    applyIceState() {
      if (api.deformTerrainFootprint) api.deformTerrainFootprint(state.iceState);
      if (api.updateGlacier) api.updateGlacier(state.iceState);
    },
    satTexture, makeTextSprite,
    flyTo, resetView, setStage: (n) => setStage(n), setExplode, setLayerVisible, setTerrainOpacity, setExaggeration,
    onTick: (fn) => tickCallbacks.push(fn),
    onStageChange: (fn) => stageCallbacks.push(fn),
    registerPickable,
    ui: { toast, banner, showFeature },
    getFeature,
    openLibrary,
    enterPano, exitPano
  };

  function setStage(n) {
    n = clamp(Math.round(n), 1, Math.max(1, maxStageLoaded));
    state.stage = n;
    document.querySelectorAll('.stage-btn').forEach(btn => {
      const s = Number(btn.dataset.stage);
      btn.classList.toggle('active', s === n);
      btn.disabled = s > maxStageLoaded;
    });
    applyGroupVisibility();
    updateLayerBadges();
    for (const fn of stageCallbacks) { try { fn(n); } catch (e) { console.error('阶段切换回调异常:', e); } }
    const meta = STAGE_META[n];
    banner(meta.title, meta.desc, 3200);
  }

  // Top UI bindings
  renderLayerList();
  document.querySelectorAll('.stage-btn').forEach(btn => btn.addEventListener('click', () => setStage(Number(btn.dataset.stage))));
  $('#btn-library').addEventListener('click', () => openLibrary(0));
  $('#btn-plan').addEventListener('click', () => openModal({ title: '河流冰川地貌总平面图', tabs: [{ label: '总平面图', render: renderPlanTab }] }));
  $('#btn-guide').addEventListener('click', () => openModal({ title: '零建模基础使用与交互指南', tabs: [{ label: '操作与替换素材指南', render: renderGuideTab }] }));
  $('#btn-shot').addEventListener('click', () => {
    renderer.render(panoState.mode === 'sphere' ? panoScene : scene, panoState.mode === 'sphere' ? panoCamera : camera);
    const a = document.createElement('a');
    a.href = renderer.domElement.toDataURL('image/png');
    a.download = `阿莱奇冰川3D地貌_阶段${state.stage}_${Date.now()}.png`;
    a.click();
    toast('当前视角截图已导出');
  });

  function setPanelCollapsed(collapsed) {
    $('#control-panel').classList.toggle('collapsed', collapsed);
    $('#btn-toggle-panel').setAttribute('aria-expanded', String(!collapsed));
  }
  $('#btn-toggle-panel').addEventListener('click', () => setPanelCollapsed(!$('#control-panel').classList.contains('collapsed')));
  $('#btn-close-panel-mobile').addEventListener('click', () => setPanelCollapsed(true));
  if (window.innerWidth < 960) setPanelCollapsed(true);

  document.querySelectorAll('[data-close-modal]').forEach(el => el.addEventListener('click', closeModal));
  window.addEventListener('keydown', (e) => {
    if (e.target && ['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;
    if (e.key >= '1' && e.key <= '5') setStage(Number(e.key));
    if (e.key === 'r' || e.key === 'R') resetView();
    if (e.key === 'Escape') {
      if (!$('#modal-root').hidden) closeModal();
      else if (panoState.mode) exitPano();
    }
  });

  window.addEventListener('resize', () => {
    const w = window.innerWidth, h = window.innerHeight;
    camera.aspect = w / h; camera.updateProjectionMatrix();
    panoCamera.aspect = w / h; panoCamera.updateProjectionMatrix();
    renderer.setSize(w, h);
  });

  // Initial info card
  $('#info-card').innerHTML = `
    <div class="info-card-head">
      <div class="info-tags"><span class="tag verified">实景建模选址</span><span class="tag">UNESCO 世界自然遗产</span></div>
      <button class="ghost-btn" id="welcome-collapse" aria-label="收起简介">×</button>
    </div>
    <h3>${esc(summary.name)}</h3>
    <p class="info-summary">本次随机选取瑞士瓦莱州<b>大阿莱奇冰川</b>下游冰舌与<b>马萨河</b>流域。模型直接使用联网获取的 Esri 卫星影像与 Terrarium DEM 高程构建，无需人工建模。</p>
    <div class="stat-grid">
      <div class="stat-mini"><b>${summary.areaKm2} km²</b><span>模型覆盖面积</span></div>
      <div class="stat-mini"><b>${summary.demMinM.toFixed(0)}–${summary.demMaxM.toFixed(0)} m</b><span>DEM 实测高程范围</span></div>
      <div class="stat-mini"><b>${summary.glacierAxisKmInView} km</b><span>模型内冰舌轴长</span></div>
      <div class="stat-mini"><b>${summary.massaDirectionCn}</b><span>马萨河总体流向</span></div>
    </div>
    <div class="info-block"><b>分阶段查看方式</b><p>点击顶部「1–5」阶段时间轴可逐一回看五轮生成成果；阶段五为完整效果。点击左侧各控制台控件或「素材与数据」查看总平面图、卫星原图、元素清单和数据表。</p></div>
    <div class="btn-row">
      <button class="ui-btn small accent" id="welcome-pano">全景 VR 环视</button>
      <button class="ui-btn small" id="welcome-plan">查看总平面图</button>
    </div>`;
  $('#welcome-collapse').addEventListener('click', () => { $('#info-card').innerHTML = ''; });
  $('#welcome-pano').addEventListener('click', () => enterPano('model'));
  $('#welcome-plan').addEventListener('click', () => $('#btn-plan').click());

  // Dynamically discover stage modules without modifying main.js across phases
  const stageFiles = [
    './stages/stage1-skeleton.js',
    './stages/stage2-volumes.js',
    './stages/stage3-detail.js',
    './stages/stage4-interaction.js',
    './stages/stage5-performance.js'
  ];
  const urlParams = new URLSearchParams(location.search);
  const forceMaxStage = urlParams.has('maxStage') ? Number(urlParams.get('maxStage')) : 5;
  const stageModules = [];
  for (let i = 0; i < stageFiles.length; i++) {
    const stageNo = i + 1;
    if (stageNo > forceMaxStage) break;
    try {
      const mod = await import(/* @vite-ignore */ stageFiles[i]);
      if (mod && mod.STAGE_READY && typeof mod.mount === 'function') {
        progress(66 + stageNo * 5, `装载第 ${stageNo} 阶段模块…`);
        await mod.mount(ctx);
        stageModules.push(stageNo);
        maxStageLoaded = stageNo;
      }
    } catch (err) {
      if (err && err.message && !/Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/i.test(err.message)) {
        console.error(`阶段 ${stageNo} 模块装载异常:`, err);
      }
    }
  }
  ctx.maxStageLoaded = maxStageLoaded;

  const defaultStage = urlParams.has('stage') ? clamp(Number(urlParams.get('stage')), 1, maxStageLoaded) : maxStageLoaded;
  setStage(defaultStage);

  // Animation loop (works for normal display and WebXR sessions)
  let lastTime = performance.now(), elapsed = 0;
  const fpsState = { frames: 0, lastCheck: performance.now(), fps: 60 };
  function tick(now) {
    const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
    lastTime = now;
    elapsed += dt;

    if (flyAnim) {
      flyAnim.t = Math.min(1, flyAnim.t + dt / flyAnim.dur);
      const k = flyAnim.t < 0.5 ? 4 * flyAnim.t ** 3 : 1 - Math.pow(-2 * flyAnim.t + 2, 3) / 2;
      camera.position.lerpVectors(flyAnim.fromPos, flyAnim.toPos, k);
      controls.target.lerpVectors(flyAnim.fromTarget, flyAnim.toTarget, k);
      if (flyAnim.t >= 1) flyAnim = null;
    }

    state.explodeCurrent += (state.explode - state.explodeCurrent) * Math.min(1, dt * 6.5);
    for (const l of layers) {
      if (l.explodeOffset !== 0) groups[l.key].position.y = state.explodeCurrent * l.explodeOffset;
    }

    if (panoState.mode === 'model') {
      if (panoState.gyro) applyGyroQuaternion(camera);
      else if (panoState.auto) {
        const offset = camera.position.clone().sub(controls.target);
        offset.applyAxisAngle(new THREE.Vector3(0, 1, 0), dt * 0.18);
        camera.position.copy(controls.target).add(offset);
      }
    }

    if (controls.enabled && !renderer.xr.isPresenting) controls.update();

    for (const fn of tickCallbacks) {
      try { fn(dt, elapsed); } catch (e) { console.error('帧更新回调异常:', e); }
    }

    if (panoState.mode === 'sphere') {
      if (panoState.gyro) applyGyroQuaternion(panoCamera);
      else {
        if (panoState.auto && !panoState.dragging) panoState.lon += dt * 7;
        const phi = THREE.MathUtils.degToRad(90 - panoState.lat);
        const theta = THREE.MathUtils.degToRad(panoState.lon);
        const look = new THREE.Vector3(Math.sin(phi) * Math.sin(theta), Math.cos(phi), Math.sin(phi) * Math.cos(theta));
        panoCamera.lookAt(look);
      }
      renderer.render(panoScene, panoCamera);
    } else {
      renderer.render(scene, camera);
    }

    const azDeg = controls.getAzimuthalAngle() * 180 / Math.PI;
    $('#compass-needle').style.transform = `rotate(${azDeg.toFixed(1)}deg)`;

    fpsState.frames++;
    if (now - fpsState.lastCheck >= 1000) {
      fpsState.fps = fpsState.frames * 1000 / (now - fpsState.lastCheck);
      fpsState.frames = 0; fpsState.lastCheck = now;
    }
  }
  renderer.setAnimationLoop(tick);

  // Hide loader after first frame
  setTimeout(() => {
    progress(100, '模型构建完成');
    $('#loader').classList.add('done');
    banner(STAGE_META[state.stage].title, STAGE_META[state.stage].desc, 4200);
  }, 350);

  // Verification & automation handle (also used by automated browser tests)
  window.__APP__ = {
    ctx, THREE, scene, camera, renderer, controls,
    get maxStageLoaded() { return maxStageLoaded; },
    setStage,
    get fps() { return fpsState.fps; },
    projectLonLat(lon, lat, yElev, groupKey) {
      const { x, z } = lonLatToXZ(lon, lat);
      const local = new THREE.Vector3(x, elevToY(yElev ?? sampleElevation(lon, lat)), z);
      let group = groupKey ? groups[groupKey] : world;
      group.updateMatrixWorld(true);
      const p = local.applyMatrix4(group.matrixWorld).project(camera);
      return { x: (p.x * 0.5 + 0.5) * window.innerWidth, y: (-p.y * 0.5 + 0.5) * window.innerHeight, visible: p.z < 1 && p.z > -1 };
    },
    getFeatureScreenPoint(id) {
      const f = featureMap.get(id);
      if (!f) return null;
      return this.projectLonLat(f.lon, f.lat, f.elevM, f.layer);
    }
  };
}

boot().catch((err) => {
  console.error('模型初始化失败:', err);
  const label = document.querySelector('#loader-text');
  if (label) label.textContent = '初始化失败：' + (err.message || String(err));
});

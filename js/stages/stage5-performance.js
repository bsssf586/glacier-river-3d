export const STAGE_READY = true;

export async function mount(ctx) {
  const { THREE, renderer, scene } = ctx;
  const dirLight = scene.children.find(o => o.isDirectionalLight);
  const hemiLight = scene.children.find(o => o.isHemisphereLight);

  const base = {
    toneMapping: renderer.toneMapping,
    exposure: renderer.toneMappingExposure,
    shadowMapEnabled: renderer.shadowMap.enabled,
    bg: scene.background,
    fog: scene.fog,
    dirPos: dirLight ? dirLight.position.clone() : new THREE.Vector3(70, 125, 55),
    dirColor: dirLight ? dirLight.color.clone() : new THREE.Color(0xffffff),
    dirInt: dirLight ? dirLight.intensity : 2.05,
    hemiSky: hemiLight ? hemiLight.color.clone() : new THREE.Color(0xe6f5ff),
    hemiGround: hemiLight ? hemiLight.groundColor.clone() : new THREE.Color(0x55636e),
    hemiInt: hemiLight ? hemiLight.intensity : 1.65,
    terrainCast: ctx.api.terrainMesh ? ctx.api.terrainMesh.castShadow : false
  };

  // --- Sky dome (camera-following, excluded from vertical exaggeration) ---
  const skyUniforms = {
    uZenith: { value: new THREE.Color(0x2f7cc4) },
    uHorizon: { value: new THREE.Color(0xcfe6f5) },
    uNadir: { value: new THREE.Color(0x8fa9ba) },
    uSunDir: { value: new THREE.Vector3(0.45, 0.78, 0.35).normalize() },
    uSunColor: { value: new THREE.Color(0xfff4dc) },
    uNight: { value: 0 }
  };
  const skyMat = new THREE.ShaderMaterial({
    uniforms: skyUniforms,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = position;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `
      uniform vec3 uZenith, uHorizon, uNadir, uSunDir, uSunColor;
      uniform float uNight;
      varying vec3 vDir;
      float hash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
      void main() {
        vec3 d = normalize(vDir);
        float h = d.y;
        vec3 col = h >= 0.0 ? mix(uHorizon, uZenith, pow(clamp(h, 0.0, 1.0), 0.62))
                            : mix(uHorizon, uNadir, clamp(-h * 2.2, 0.0, 1.0));
        float sd = max(dot(d, normalize(uSunDir)), 0.0);
        col += uSunColor * (pow(sd, 18.0) * 0.28 + pow(sd, 320.0) * 1.6);
        if (uNight > 0.01) {
          vec3 cell = floor(d * 420.0);
          float star = step(0.9945, hash(cell)) * smoothstep(0.0, 0.12, h);
          col += vec3(0.85, 0.92, 1.0) * star * uNight * 1.6;
        }
        gl_FragColor = vec4(col, 1.0);
      }`
  });
  const skyDome = new THREE.Mesh(new THREE.SphereGeometry(1500, 40, 24), skyMat);
  skyDome.name = 'Stage5SkyDome';
  skyDome.frustumCulled = false;
  skyDome.renderOrder = -10;
  skyDome.visible = false;
  scene.add(skyDome);

  const PRESETS = {
    noon: {
      label: '正午', pos: [70, 125, 55], sunColor: 0xffffff, sunInt: 2.3,
      hemiSky: 0xe6f5ff, hemiGround: 0x55636e, hemiInt: 1.5, exposure: 1.02,
      zenith: 0x2b78c4, horizon: 0xd2e8f7, nadir: 0x8fa9ba,
      sunGlow: 0xfff4dc, fog: 0xcbe2f0, fogDensity: 0.0014, night: 0
    },
    morning: {
      label: '清晨', pos: [138, 50, -30], sunColor: 0xffd0a0, sunInt: 2.1,
      hemiSky: 0xcfe4ff, hemiGround: 0x5d5a52, hemiInt: 1.15, exposure: 1.06,
      zenith: 0x3a74b8, horizon: 0xf7d8ba, nadir: 0x9c8d80,
      sunGlow: 0xffc887, fog: 0xecd9c6, fogDensity: 0.0019, night: 0
    },
    dusk: {
      label: '黄昏', pos: [-138, 38, 44], sunColor: 0xffa259, sunInt: 2.0,
      hemiSky: 0x9bb4e2, hemiGround: 0x4d3f46, hemiInt: 1.05, exposure: 1.1,
      zenith: 0x2a487a, horizon: 0xf29c68, nadir: 0x5b4b5e,
      sunGlow: 0xff9a52, fog: 0xd29d87, fogDensity: 0.0018, night: 0.06
    },
    night: {
      label: '夜景', pos: [55, 112, -80], sunColor: 0xa8c8ff, sunInt: 0.72,
      hemiSky: 0x4a6fa8, hemiGround: 0x223044, hemiInt: 0.85, exposure: 1.32,
      zenith: 0x051024, horizon: 0x1a3358, nadir: 0x0b1524,
      sunGlow: 0xd6e6ff, fog: 0x13253e, fogDensity: 0.0016, night: 1
    }
  };

  let lightPreset = 'noon';
  let fogEnabled = true;
  const currentFog = new THREE.FogExp2(0xcbe2f0, 0.0014);

  // --- Quality tiers ---
  const TIERS = {
    high: { label: '高', dprCap: 1.5, lod: 1, shadows: true, mapSize: 2048, veg: 1.0, mor: 1.0 },
    medium: { label: '中', dprCap: 1.15, lod: 2, shadows: true, mapSize: 1024, veg: 0.7, mor: 0.7 },
    low: { label: '低', dprCap: 0.85, lod: 5, shadows: false, mapSize: 0, veg: 0.36, mor: 0.45 }
  };
  const isMobileLike = () => window.innerWidth < 860 || window.matchMedia('(pointer: coarse)').matches;
  const initialAutoTier = (isMobileLike() || (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4)) ? 'medium' : 'high';

  let qualityMode = 'auto'; // 'auto' | 'high' | 'medium' | 'low'
  let autoTier = initialAutoTier;
  let shadowOverride = null;

  function activeTierKey() { return qualityMode === 'auto' ? autoTier : qualityMode; }
  function effectiveShadow(tierKey) {
    return shadowOverride !== null ? shadowOverride : TIERS[tierKey].shadows;
  }

  function markMaterialsDirty() {
    scene.traverse(o => {
      if (!o.material) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) if (m !== skyMat) m.needsUpdate = true;
    });
  }

  function applyQuality() {
    const tk = activeTierKey();
    const t = TIERS[tk];
    const wantShadow = effectiveShadow(tk);
    const prevEnabled = renderer.shadowMap.enabled;
    const prevCast = dirLight ? dirLight.castShadow : false;
    const prevMap = dirLight ? dirLight.shadow.mapSize.x : 0;

    const dpr = Math.min(window.devicePixelRatio || 1, t.dprCap);
    renderer.setPixelRatio(dpr);
    ctx.api.setTerrainLod(t.lod);
    ctx.api.setVegetationFraction?.(t.veg);
    ctx.api.setMoraineFraction?.(t.mor);

    if (dirLight) {
      dirLight.castShadow = wantShadow && ctx.state.stage >= 5;
      if (wantShadow) {
        const sc = dirLight.shadow.camera;
        sc.left = -92; sc.right = 92; sc.top = 92; sc.bottom = -92; sc.near = 10; sc.far = 420;
        dirLight.shadow.bias = -0.00035;
        dirLight.shadow.normalBias = 0.04;
        sc.updateProjectionMatrix();
        if (dirLight.shadow.mapSize.x !== t.mapSize) {
          if (dirLight.shadow.map) { dirLight.shadow.map.dispose(); dirLight.shadow.map = null; }
          dirLight.shadow.mapSize.set(t.mapSize, t.mapSize);
        }
      }
    }
    if (ctx.api.terrainMesh) ctx.api.terrainMesh.castShadow = wantShadow && ctx.state.stage >= 5;
    renderer.shadowMap.enabled = wantShadow && ctx.state.stage >= 5;
    const nextCast = dirLight ? dirLight.castShadow : false;
    const nextMap = dirLight ? dirLight.shadow.mapSize.x : 0;
    if (prevEnabled !== renderer.shadowMap.enabled || prevCast !== nextCast || (renderer.shadowMap.enabled && prevMap !== nextMap)) {
      markMaterialsDirty();
    }
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    updatePerfUI();
  }

  function applyLightingPreset(key, persist = true) {
    if (!PRESETS[key]) return;
    lightPreset = key;
    const p = PRESETS[key];
    if (dirLight) {
      dirLight.position.set(...p.pos);
      dirLight.color.setHex(p.sunColor);
      dirLight.intensity = p.sunInt;
    }
    if (hemiLight) {
      hemiLight.color.setHex(p.hemiSky);
      hemiLight.groundColor.setHex(p.hemiGround);
      hemiLight.intensity = p.hemiInt;
    }
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = p.exposure;
    skyUniforms.uZenith.value.setHex(p.zenith);
    skyUniforms.uHorizon.value.setHex(p.horizon);
    skyUniforms.uNadir.value.setHex(p.nadir);
    skyUniforms.uSunColor.value.setHex(p.sunGlow);
    skyUniforms.uNight.value = p.night;
    skyUniforms.uSunDir.value.set(...p.pos).normalize();
    currentFog.color.setHex(p.fog);
    currentFog.density = p.fogDensity;
    applyAtmosphere();
    document.querySelectorAll('[data-light-preset]').forEach(b => b.classList.toggle('accent', b.dataset.lightPreset === key));
    if (persist && ctx.state.stage < 5) {
      // Selecting a preset from the panel brings user straight into stage 5
      ctx.setStage(5);
    }
  }

  function applyAtmosphere() {
    if (ctx.state.stage >= 5) {
      scene.fog = fogEnabled ? currentFog : null;
      scene.background = null;
    } else {
      scene.fog = base.fog;
      scene.background = base.bg;
    }
  }

  function restoreBaselineLighting() {
    renderer.toneMapping = base.toneMapping;
    renderer.toneMappingExposure = base.exposure;
    skyDome.visible = false;
    if (dirLight) {
      dirLight.castShadow = false;
      dirLight.position.copy(base.dirPos);
      dirLight.color.copy(base.dirColor);
      dirLight.intensity = base.dirInt;
    }
    if (hemiLight) {
      hemiLight.color.copy(base.hemiSky);
      hemiLight.groundColor.copy(base.hemiGround);
      hemiLight.intensity = base.hemiInt;
    }
    renderer.shadowMap.enabled = false;
    if (ctx.api.terrainMesh) ctx.api.terrainMesh.castShadow = base.terrainCast;
    scene.fog = base.fog;
    scene.background = base.bg;
    markMaterialsDirty();
  }

  function applyStage5Lighting() {
    applyLightingPreset(lightPreset, false);
    skyDome.visible = true;
    applyQuality();
    applyAtmosphere();
    markMaterialsDirty();
  }

  // --- Panel UI: appended as its own section, no edits to frozen files ---
  const scroll = document.querySelector('#control-panel .panel-scroll');
  let sec = document.getElementById('sec-perf');
  if (!sec) {
    sec = document.createElement('section');
    sec.id = 'sec-perf';
    sec.className = 'panel-section';
    sec.innerHTML = `
      <h3 class="sec-title">光影场景与性能适配 <span class="stage-tag">阶段五</span></h3>
      <p class="muted small" style="margin:0 0 7px">按光照场景切换太阳方位与色温；画质档位联动分辨率、地形精度、阴影与植被实例数，「自动」在帧率偏低时逐级降载。</p>
      <div class="p5-group-label">光照与天空预设</div>
      <div class="p5-btn-row" id="light-preset-row">
        <button class="ui-btn accent" data-light-preset="noon">正午</button>
        <button class="ui-btn" data-light-preset="morning">清晨</button>
        <button class="ui-btn" data-light-preset="dusk">黄昏</button>
        <button class="ui-btn" data-light-preset="night">夜景</button>
      </div>
      <div class="p5-group-label">画质档位</div>
      <div class="p5-btn-row" id="quality-row">
        <button class="ui-btn accent" data-quality="auto">自动</button>
        <button class="ui-btn" data-quality="high">高</button>
        <button class="ui-btn" data-quality="medium">中</button>
        <button class="ui-btn" data-quality="low">低</button>
      </div>
      <label class="toggle-line"><input type="checkbox" id="perf-shadows" checked /><span>开启地形与冰川实时阴影</span></label>
      <label class="toggle-line"><input type="checkbox" id="perf-fog" checked /><span>开启远景大气雾与渐变天空</span></label>
      <div id="perf-summary" class="p5-summary"></div>`;
    const credit = scroll.querySelector('.data-credit');
    if (credit) scroll.insertBefore(sec, credit);
    else scroll.appendChild(sec);
  }

  const styleEl = document.createElement('style');
  styleEl.textContent = `
    .p5-group-label { font-size: 11px; color: #9ec7db; margin: 8px 0 5px; }
    .p5-btn-row { display: grid; grid-template-columns: repeat(4, 1fr); gap: 5px; margin-bottom: 6px; }
    .p5-btn-row .ui-btn { padding: 5px 4px; font-size: 11.5px; justify-content: center; }
    .p5-summary { margin-top: 7px; padding: 7px 9px; background: rgba(8, 24, 38, 0.55); border: 1px solid rgba(125,211,252,0.18); border-radius: 8px; font-size: 11px; color: #cdeafa; line-height: 1.6; }
    @media (max-width: 960px) {
      .topbar .top-actions { flex-wrap: wrap; justify-content: flex-end; gap: 4px; }
      .topbar .top-actions .ui-btn { padding: 5px 8px; font-size: 11.5px; }
      .topbar .stage-timeline { overflow-x: auto; justify-content: flex-start; scrollbar-width: none; max-width: 100%; }
      .topbar .stage-timeline::-webkit-scrollbar { display: none; }
      .topbar .stage-btn { flex: 1 0 auto; min-width: 60px; padding: 5px 5px; }
      .topbar .stage-btn .s-label { font-size: 10.5px; }
      .control-panel { top: 148px; }
      .panel-fab { top: 152px; }
      .perf-hud { bottom: 44px !important; right: 8px !important; max-width: 92vw; flex-wrap: wrap; gap: 6px !important; font-size: 9.5px !important; }
    }
    @media (max-width: 480px) {
      .topbar .top-actions .ui-btn { padding: 4px 6px; font-size: 10.5px; }
      .topbar .brand-text h1 { font-size: 13px; white-space: nowrap; }
      .topbar .stage-btn .s-label { display: none; }
      .topbar .stage-btn { flex: 1; min-width: 0; }
    }
  `;
  document.head.appendChild(styleEl);

  const perfHud = document.getElementById('perf-hud');
  const summaryEl = document.getElementById('perf-summary');
  const shadowChk = document.getElementById('perf-shadows');
  const fogChk = document.getElementById('perf-fog');

  function updatePerfUI() {
    const tk = activeTierKey();
    const t = TIERS[tk];
    const sh = effectiveShadow(tk);
    document.querySelectorAll('[data-quality]').forEach(b => b.classList.toggle('accent', b.dataset.quality === qualityMode));
    shadowChk.checked = sh;
    fogChk.checked = fogEnabled;
    const lodTris = ctx.api.getTerrainTriangles ? ctx.api.getTerrainTriangles() : 0;
    const dpr = renderer.getPixelRatio().toFixed(2);
    summaryEl.innerHTML =
      `当前画质：<b style="color:#7dd3fc">${qualityMode === 'auto' ? '自动（' + t.label + '）' : t.label}</b>` +
      ` · 像素比 ${dpr} · 地形三角面 ${(lodTris / 10000).toFixed(1)} 万<br/>` +
      `阴影贴图：${sh ? t.mapSize + '² PCF 软阴影' : '已关闭'} · 植被/冰碛实例保留 ${Math.round(t.veg * 100)}% / ${Math.round(t.mor * 100)}%`;
    renderHud();
  }

  sec.addEventListener('click', e => {
    const lp = e.target.closest('[data-light-preset]');
    if (lp) { applyLightingPreset(lp.dataset.lightPreset); return; }
    const qb = e.target.closest('[data-quality]');
    if (qb) {
      qualityMode = qb.dataset.quality;
      if (qualityMode === 'auto') autoTier = initialAutoTier;
      shadowOverride = null;
      applyQuality();
    }
  });
  shadowChk.addEventListener('change', () => { shadowOverride = shadowChk.checked; applyQuality(); });
  fogChk.addEventListener('change', () => {
    fogEnabled = fogChk.checked;
    applyAtmosphere();
    updatePerfUI();
  });

  // Sync sky dome to camera & update HUD on tick
  let lastHudMs = 0;
  const renderHud = () => {
    if (perfHud && !perfHud.hidden) {
      const fps = window.__APP__ ? Math.round(window.__APP__.fps) : 60;
      const info = renderer.info.render;
      const tk = activeTierKey();
      perfHud.innerHTML =
        `<span>FPS <b>${fps}</b></span>` +
        `<span>绘制 <b>${info.calls}</b></span>` +
        `<span>面片 <b>${(info.triangles / 10000).toFixed(1)}万</b></span>` +
        `<span>DPR <b>${renderer.getPixelRatio().toFixed(2)}</b></span>` +
        `<span>档位 <b>${qualityMode === 'auto' ? '自动·' + TIERS[tk].label : TIERS[tk].label}</b></span>`;
      lastHudMs = performance.now();
    }
  };
  ctx.onTick(() => {
    skyDome.position.copy(ctx.camera.position);
    if (performance.now() - lastHudMs >= 500) {
      renderHud();
    }
  });

  // Auto quality governor (real wall-clock FPS, hysteresis + cooldown)
  let warmupUntil = performance.now() + 5000;
  let lastGovCheck = performance.now();
  let lowHits = 0;
  setInterval(() => {
    const now = performance.now();
    if (now - lastGovCheck < 2500) return;
    lastGovCheck = now;
    if (ctx.state.stage !== 5 || qualityMode !== 'auto' || now < warmupUntil) return;
    const fps = window.__APP__ ? window.__APP__.fps : 60;
    if (fps > 0 && fps < 30) lowHits++;
    else lowHits = 0;
    if (lowHits >= 2) {
      lowHits = 0;
      warmupUntil = now + 4500;
      if (autoTier === 'high') autoTier = 'medium';
      else if (autoTier === 'medium') autoTier = 'low';
      else return;
      applyQuality();
      ctx.ui.toast(`帧率 ${Math.round(fps)} FPS 偏低，自动画质已调至「${TIERS[autoTier].label}」档位以保持流畅`);
    }
  }, 800);

  ctx.onStageChange((s) => {
    const active = s >= 5;
    perfHud.hidden = !active;
    if (active) applyStage5Lighting();
    else restoreBaselineLighting();
    updatePerfUI();
  });

  // Public API for automation & diagnostics
  ctx.api.setLightPreset = (k) => applyLightingPreset(k);
  ctx.api.getLightPreset = () => lightPreset;
  ctx.api.setQualityMode = (m) => {
    if (m !== 'auto' && !TIERS[m]) return;
    qualityMode = m;
    if (m === 'auto') autoTier = initialAutoTier;
    shadowOverride = null;
    applyQuality();
  };
  ctx.api.getPerfStats = () => ({
    qualityMode,
    tier: activeTierKey(),
    lightPreset,
    fps: window.__APP__ ? Math.round(window.__APP__.fps) : 0,
    calls: renderer.info.render.calls,
    triangles: renderer.info.render.triangles,
    terrainTriangles: ctx.api.getTerrainTriangles ? ctx.api.getTerrainTriangles() : 0,
    dpr: renderer.getPixelRatio(),
    shadowEnabled: renderer.shadowMap.enabled,
    fogEnabled: !!scene.fog,
    toneMapping: renderer.toneMapping,
    skyVisible: skyDome.visible
  });

  updatePerfUI();
  if (ctx.state.stage >= 5) {
    perfHud.hidden = false;
    applyStage5Lighting();
  }
}

export const STAGE_READY = true;

export async function mount(ctx) {
  const { THREE, data } = ctx;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  // =========================================================================
  // 1. Projected HTML hotspot badges in #hotspot-layer
  // =========================================================================
  const hotspotLayer = document.getElementById('hotspot-layer');
  hotspotLayer.style.display = 'none';
  let markersEnabled = true;
  let activeId = null;

  function layerForFeature(f) {
    if (f.category === 'ice') return f.id === 'ice-cave' ? 'glacier' : 'glacier';
    if (f.category === 'moraine') return 'moraine';
    if (f.category === 'river' || f.category === 'water') return 'water';
    if (f.category === 'vegetation') return 'vegetation';
    return 'terrain';
  }

  const markerItems = data.features.map((f, idx) => {
    const el = document.createElement('div');
    el.className = 'hotspot-marker';
    el.dataset.featureId = f.id;
    const dotColor = f.category === 'ice' ? '#67e8f9' : f.category === 'moraine' ? '#fbbf24' : (f.category === 'river' || f.category === 'water') ? '#38bdf8' : f.category === 'vegetation' ? '#4ade80' : '#fda4af';
    el.innerHTML = `<span class="hs-dot" style="background:${dotColor}">${idx + 1}</span><span class="hs-name">${f.name.split('（')[0].slice(0, 9)}</span>`;
    el.title = `${idx + 1}. ${f.name}（点击查看地貌详情）`;
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      selectFeatureById(f.id, false);
    });
    hotspotLayer.appendChild(el);
    return { f, el, layerKey: layerForFeature(f) };
  });

  function featureLocalAnchor(item) {
    const f = item.f;
    if (f.id === 'ice-cave') {
      const tF = ctx.api.getGlacierFrontT ? ctx.api.getGlacierFrontT() : 0.995;
      const r = ctx.sampleGlacierRow(tF);
      const { x, z } = ctx.lonLatToXZ(r.c[0], r.c[1]);
      return { groupKey: 'glacier', local: new THREE.Vector3(x, ctx.elevToY(ctx.heightField.sample(r.c[0], r.c[1])) + 2.6, z) };
    }
    if (f.id === 'terminus-till') {
      const tF = ctx.api.getGlacierFrontT ? ctx.api.getGlacierFrontT() : 0.99;
      const r = ctx.sampleGlacierRow(Math.min(0.99, tF + 0.008));
      const { x, z } = ctx.lonLatToXZ(r.c[0], r.c[1]);
      return { groupKey: 'moraine', local: new THREE.Vector3(x, ctx.elevToY(ctx.heightField.sample(r.c[0], r.c[1])) + 1.4, z) };
    }
    const { x, z } = ctx.lonLatToXZ(f.lon, f.lat);
    const elev = ctx.heightField.sample(f.lon, f.lat);
    let y = ctx.elevToY(elev) + 1.6;
    if (item.groupOverrideY !== undefined) y = item.groupOverrideY;
    if (f.category === 'ice') y = ctx.elevToY(elev) + 2.4;
    if (f.category === 'water') y = ctx.elevToY(f.elevM || elev) + 1.5;
    return { groupKey: item.layerKey, local: new THREE.Vector3(x, y, z) };
  }

  const stStyle = document.createElement('style');
  stStyle.textContent = '#hotspot-layer .hotspot-marker:hover { z-index: 40; }';
  document.head.appendChild(stStyle);

  const tmpV = new THREE.Vector3();
  const NUDGES = [[0, 0], [0, -26], [26, 0], [-26, 0], [22, 22], [-22, 22], [22, -22], [-22, -22], [0, -48], [0, 48], [46, 0], [-46, 0], [48, -34], [-48, -34], [48, 34], [-48, 34], [0, -72], [0, 72], [70, -16], [-70, -16], [70, 26], [-70, 26]];
  function updateMarkers() {
    const show = ctx.state.stage >= 4 && markersEnabled && document.getElementById('pano-overlay').hidden;
    if (hotspotLayer.style.display !== (show ? '' : 'none')) hotspotLayer.style.display = show ? '' : 'none';
    if (!show) return;
    const W = window.innerWidth, H = window.innerHeight;
    const panelEl = document.getElementById('control-panel');
    const toBox = (r) => ({ x0: r.left, x1: r.right, y0: r.top, y1: r.bottom });
    const panelRect = (panelEl && !panelEl.classList.contains('collapsed')) ? toBox(panelEl.getBoundingClientRect()) : null;
    const infoCard = document.getElementById('info-card');
    const infoRect = (infoCard && infoCard.querySelector('h3') && infoCard.offsetHeight > 10) ? toBox(infoCard.getBoundingClientRect()) : null;

    const cands = [];
    for (const item of markerItems) {
      const { groupKey, local } = featureLocalAnchor(item);
      const g = ctx.groups[groupKey] || ctx.groups.terrain;
      g.updateMatrixWorld(true);
      tmpV.copy(local).applyMatrix4(g.matrixWorld).project(ctx.camera);
      if (tmpV.z > 1 || tmpV.z < -1 || tmpV.x < -1.05 || tmpV.x > 1.05 || tmpV.y < -1.05 || tmpV.y > 1.05) {
        item.el.style.display = 'none';
      } else {
        cands.push({ item, sx: (tmpV.x * 0.5 + 0.5) * W, sy: (-tmpV.y * 0.5 + 0.5) * H - 4 });
      }
    }
    // Active first, then higher screen position first (upstream to downstream)
    cands.sort((a, b) => (a.item.f.id === activeId ? -1 : b.item.f.id === activeId ? 1 : a.sy - b.sy));
    const placed = [];
    const overlaps = (r, q) => !(r.x1 + 4 < q.x0 || r.x0 - 4 > q.x1 || r.y1 + 4 < q.y0 || r.y0 - 4 > q.y1);
    for (const c of cands) {
      let chosen = null, chosenName = true;
      for (const [nx, ny] of NUDGES) {
        for (const withName of [true, false]) {
          const w = withName ? 112 : 26, h = 24;
          const x = c.sx + nx, y = c.sy + ny;
          const r = { x0: x - w / 2, x1: x + w / 2, y0: y - h, y1: y };
          if (panelRect && overlaps(r, panelRect)) continue;
          if (infoRect && overlaps(r, infoRect)) continue;
          if (r.x0 < 4 || r.x1 > W - 4 || r.y0 < 86 || r.y1 > H - 44) continue;
          if (placed.some(pr => overlaps(r, pr))) continue;
          chosen = r; chosenName = withName;
          break;
        }
        if (chosen) break;
      }
      if (!chosen) { c.item.el.style.display = 'none'; continue; }
      placed.push(chosen);
      c.item.el.style.display = 'flex';
      c.item.el.style.left = ((chosen.x0 + chosen.x1) / 2).toFixed(1) + 'px';
      c.item.el.style.top = chosen.y1.toFixed(1) + 'px';
      const nameSpan = c.item.el.querySelector('.hs-name');
      nameSpan.style.display = chosenName ? '' : 'none';
    }
  }
  ctx.onTick(updateMarkers);

  // =========================================================================
  // 2. Selection highlight ring & vertical beacon
  // =========================================================================
  const selGroup = new THREE.Group();
  const ringGeo = new THREE.RingGeometry(1.35, 1.72, 48);
  ringGeo.rotateX(-Math.PI / 2);
  const ringMesh = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color: 0x67e8f9, side: THREE.DoubleSide, transparent: true, opacity: 0.95, depthTest: false }));
  ringMesh.renderOrder = 30;
  const ring2Geo = new THREE.RingGeometry(2.05, 2.18, 48);
  ring2Geo.rotateX(-Math.PI / 2);
  const ring2Mesh = new THREE.Mesh(ring2Geo, new THREE.MeshBasicMaterial({ color: 0xfde047, side: THREE.DoubleSide, transparent: true, opacity: 0.75, depthTest: false }));
  ring2Mesh.renderOrder = 30;
  const beam = new THREE.Mesh(
    new THREE.CylinderGeometry(0.045, 0.045, 9, 8),
    new THREE.MeshBasicMaterial({ color: 0x67e8f9, transparent: true, opacity: 0.65, depthTest: false })
  );
  beam.position.y = 4.5;
  beam.renderOrder = 29;
  selGroup.add(ringMesh, ring2Mesh, beam);
  selGroup.visible = false;
  ctx.world.add(selGroup);

  function placeSelectionAtLocal(x, y, z, groupOffsetY = 0) {
    // Convert from exploded-group local elevation back to world root local space
    selGroup.position.set(x, y + groupOffsetY, z);
    selGroup.visible = true;
  }

  ctx.api.clearSelection = () => {
    selGroup.visible = false;
    activeId = null;
    markerItems.forEach(it => it.el.classList.remove('active'));
  };

  function dynamicExtraRows(f) {
    const st = ctx.state.iceState;
    const rows = [];
    if (f.category === 'ice' || f.category === 'moraine') {
      rows.push(['当前冰面厚度调节', `${st.thicknessDelta >= 0 ? '+' : ''}${st.thicknessDelta.toFixed(0)} m`]);
      rows.push(['当前冰舌退缩量', `${st.retreatM.toFixed(0)} m`]);
    }
    if (f.category === 'river' || f.category === 'water') {
      rows.push(['当前水位调节', `${st.waterDelta >= 0 ? '+' : ''}${st.waterDelta.toFixed(0)} m`]);
    }
    const lon = f.lon, lat = f.lat;
    const sa = ctx.heightField.slopeAndAspect(lon, lat);
    rows.push(['点位坡度 / 坡向', `${sa.slopeDeg.toFixed(1)}° / ${sa.aspectCn}`]);
    return rows;
  }

  function selectFeatureById(id, fly = false) {
    const f = ctx.getFeature(id);
    if (!f) return;
    activeId = id;
    markerItems.forEach(it => it.el.classList.toggle('active', it.f.id === id));
    const item = markerItems.find(it => it.f.id === id);
    const anchor = item ? featureLocalAnchor(item) : null;
    if (anchor) {
      const g = ctx.groups[anchor.groupKey];
      placeSelectionAtLocal(anchor.local.x, anchor.local.y - 1.2, anchor.local.z, g.position.y);
    } else {
      const { x, z } = ctx.lonLatToXZ(f.lon, f.lat);
      placeSelectionAtLocal(x, ctx.elevToY(f.elevM), z, 0);
    }
    ctx.ui.showFeature(f, { rows: dynamicExtraRows(f), distance: f.category === 'water' ? 30 : 22 });
    if (fly) {
      const fx = f.lon, fy = f.lat;
      ctx.flyTo(fx, fy, { elev: f.elevM, distance: f.category === 'water' ? 30 : 24 });
    }
  }
  ctx.api.selectFeatureById = selectFeatureById;
  ctx.api.getActiveFeatureId = () => activeId;

  ctx.onTick((dt, elapsed) => {
    if (!selGroup.visible) return;
    const pulse = 1 + 0.14 * Math.sin(elapsed * 4.2);
    ring2Mesh.scale.setScalar(pulse);
    ring2Mesh.material.opacity = 0.5 + 0.3 * (0.5 + 0.5 * Math.sin(elapsed * 4.2));
  });

  // Real raycast picking on canvas (distinguish click from camera drag)
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const dom = ctx.renderer.domElement;
  let downX = 0, downY = 0, downTime = 0;

  function isObjVisible(o) {
    let cur = o;
    while (cur) { if (!cur.visible) return false; cur = cur.parent; }
    return true;
  }

  function resolveFeatureId(obj) {
    let cur = obj;
    while (cur) {
      if (cur.userData && cur.userData.pickFeatureId) return cur.userData.pickFeatureId;
      cur = cur.parent;
    }
    return null;
  }

  dom.addEventListener('pointerdown', (e) => { downX = e.clientX; downY = e.clientY; downTime = performance.now(); });
  dom.addEventListener('pointerup', (e) => {
    if (ctx.state.stage < 4 || !document.getElementById('pano-overlay').hidden) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if (Math.hypot(e.clientX - downX, e.clientY - downY) > 6 || performance.now() - downTime > 650) return;

    const rect = dom.getBoundingClientRect();
    ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(ndc, ctx.camera);

    const targets = [];
    for (const key of ['glacier', 'moraine', 'water', 'vegetation', 'basicVolumes']) {
      const g = ctx.groups[key];
      if (g.visible && g.children.length) targets.push(g);
    }
    const featureHits = raycaster.intersectObjects(targets, true).filter(h => isObjVisible(h.object) && resolveFeatureId(h.object));
    if (featureHits.length) {
      // Pick the nearest non-degenerate feature; InstancedMesh returns featureId of group
      const id = resolveFeatureId(featureHits[0].object);
      if (id && ctx.getFeature(id)) {
        selectFeatureById(id, false);
        return;
      }
    }

    // Fallback: terrain surface point inspection
    const tHits = ctx.api.terrainMesh ? raycaster.intersectObject(ctx.api.terrainMesh, false) : [];
    if (tHits.length) {
      const local = ctx.world.worldToLocal(tHits[0].point.clone());
      const { lon, lat } = ctx.xzToLonLat(local.x, local.z);
      const elev = ctx.heightField.sample(lon, lat);
      const sa = ctx.heightField.slopeAndAspect(lon, lat);
      const sc = ctx.satSampler(lon, lat);
      const landcover = sc.green > 10 && sc.lum < 120 ? '植被覆盖区' : sc.lum > 172 ? '冰雪 / 高反照率区' : sc.lum < 75 ? '水体 / 冰碛 / 阴影岩壁' : '裸岩与高山草甸过渡带';
      activeId = null;
      markerItems.forEach(it => it.el.classList.remove('active'));
      placeSelectionAtLocal(local.x, ctx.elevToY(elev) + 0.4, local.z, 0);
      ctx.ui.showFeature({
        id: 'custom-probe', name: '自定义地貌点（射线探测）', category: 'point',
        lon, lat, elevM: elev, verified: 'DEM 实测 + 光谱判读',
        summary: `点选位置海拔 ${elev.toFixed(1)} m，坡度 ${sa.slopeDeg.toFixed(1)}°，坡向 ${sa.aspectCn}（${sa.aspectDeg.toFixed(0)}°），地表判读为${landcover}。`,
        formation: '通过三维射线与真实 DEM 三角网格求交获得精确落点坐标，再由无损高程场和卫星 RGB 值计算坡度、坡向及覆盖类型。',
        metrics: { '坡度': sa.slopeDeg.toFixed(1) + '°', '坡向': sa.aspectCn, '地表覆盖判读': landcover, '所在冰体内部': ctx.isInsideGlacier(lon, lat) ? '是' : '否' }
      });
    }
  });

  // =========================================================================
  // 3. Layer explode & visibility controls (#explode-slot)
  // =========================================================================
  const exSlot = document.getElementById('explode-slot');
  exSlot.innerHTML = `
    <div class="slider-block">
      <div class="slider-head"><span>图层垂直拆解程度</span><b id="ex-pct">0%</b></div>
      <input type="range" id="ex-slider" min="0" max="100" step="1" value="0" />
    </div>
    <div class="btn-row">
      <button class="ui-btn small accent" data-ex-preset="0">完全叠合</button>
      <button class="ui-btn small" data-ex-preset="0.45">中度拆解</button>
      <button class="ui-btn small" data-ex-preset="1">完全拆解</button>
    </div>
    <div class="slider-block">
      <div class="slider-head"><span>地形基底不透明度（透视下方岩体）</span><b id="ex-op-val">100%</b></div>
      <input type="range" id="ex-opacity" min="15" max="100" step="1" value="100" />
    </div>
    <label class="toggle-line"><input type="checkbox" id="ex-markers" checked /><span>显示地貌编号标注徽章（可点击）</span></label>
    <div class="btn-row">
      <button class="ui-btn small" id="ex-all-vis">恢复全部图层可见</button>
      <button class="ui-btn small" id="ex-only-ice-water">仅看冰体与水系</button>
    </div>
    <p class="muted small" style="margin:6px 0 0">拆解开启时：冰川冰体层抬升最高，中碛/侧碛与冰碛物层居中，河流水系居中下层，地形基底固定不动，便于观察各要素空间叠置关系。</p>`;

  const exSlider = document.getElementById('ex-slider');
  function applyExplodeUI(v01) {
    ctx.setExplode(v01);
    exSlider.value = Math.round(v01 * 100);
    document.getElementById('ex-pct').textContent = Math.round(v01 * 100) + '%';
  }
  exSlider.addEventListener('input', () => {
    if (ctx.state.stage < 3 && ctx.maxStageLoaded >= 3) ctx.setStage(3);
    applyExplodeUI(Number(exSlider.value) / 100);
  });
  document.querySelectorAll('[data-ex-preset]').forEach(btn => btn.addEventListener('click', () => {
    if (ctx.state.stage < 3) ctx.setStage(Math.min(ctx.maxStageLoaded, 4));
    applyExplodeUI(Number(btn.dataset.exPreset));
  }));

  const opSlider = document.getElementById('ex-opacity');
  opSlider.addEventListener('input', () => {
    ctx.setTerrainOpacity(Number(opSlider.value) / 100);
    document.getElementById('ex-op-val').textContent = opSlider.value + '%';
  });

  document.getElementById('ex-markers').addEventListener('change', (e) => { markersEnabled = e.target.checked; });
  document.getElementById('ex-all-vis').addEventListener('click', () => {
    for (const l of ctx.layers) ctx.setLayerVisible(l.key, true);
    ctx.ui.toast('已恢复全部地貌图层显示');
  });
  document.getElementById('ex-only-ice-water').addEventListener('click', () => {
    ctx.setLayerVisible('terrain', true);
    ctx.setLayerVisible('glacier', true);
    ctx.setLayerVisible('water', true);
    ctx.setLayerVisible('moraine', false);
    ctx.setLayerVisible('vegetation', false);
    ctx.ui.toast('仅保留冰川与水系图层（可再点“恢复全部图层可见”）');
  });

  // Sync explode slider when changed elsewhere (e.g. info card button)
  ctx.onTick(() => {
    const pct = Math.round(ctx.state.explode * 100);
    if (document.activeElement !== exSlider && Math.abs(Number(exSlider.value) - pct) >= 1) {
      exSlider.value = pct;
      document.getElementById('ex-pct').textContent = pct + '%';
    }
  });

  // =========================================================================
  // 4. Water level & ice surface / retreat controls (#env-slot)
  // =========================================================================
  const envSlot = document.getElementById('env-slot');
  envSlot.innerHTML = `
    <div class="slider-block">
      <div class="slider-head"><span>河流水位抬升 / 下降</span><b id="env-water-val">0 m</b></div>
      <input type="range" id="env-water" min="-25" max="60" step="1" value="0" />
    </div>
    <div class="slider-block">
      <div class="slider-head"><span>冰川冰面厚度变化（平均估算）</span><b id="env-thick-val">0 m</b></div>
      <input type="range" id="env-thick" min="-140" max="80" step="1" value="0" />
    </div>
    <div class="slider-block">
      <div class="slider-head"><span>冰舌末端向上游退缩距离</span><b id="env-retreat-val">0 m</b></div>
      <input type="range" id="env-retreat" min="0" max="2400" step="25" value="0" />
    </div>
    <div class="btn-row">
      <button class="ui-btn small accent" data-scenario="baseline">现状基准</button>
      <button class="ui-btn small" data-scenario="little-ice-age">小冰期增厚</button>
      <button class="ui-btn small danger-soft" data-scenario="retreat-2100">强退缩情景</button>
    </div>
    <div class="stat-grid" style="grid-template-columns:1fr 1fr;margin-top:10px">
      <div class="stat-mini"><b id="env-out-ice-len">11.27 km</b><span>当前冰舌轴线长度（模型内）</span></div>
      <div class="stat-mini"><b id="env-out-delta">基准状态</b><span>当前相对现状情景</span></div>
    </div>
    <p class="muted small" style="margin:6px 0 0">冰面厚度与退缩控制实时驱动第三阶段冰体网格、冰洞位置和终碛块石分布；冰厚为经验估算模型，情景数值用于地貌演变教学演示而非正式冰川预测。</p>`;

  const wSlider = document.getElementById('env-water');
  const tSlider = document.getElementById('env-thick');
  const rSlider = document.getElementById('env-retreat');

  function refreshIceWaterState() {
    const waterDelta = Number(wSlider.value);
    const thicknessDelta = Number(tSlider.value);
    const retreatM = Number(rSlider.value);
    ctx.api.setWaterLevel(waterDelta, 1 + waterDelta / 120);
    ctx.state.iceState.thicknessDelta = thicknessDelta;
    ctx.state.iceState.retreatM = retreatM;
    ctx.applyIceState();

    document.getElementById('env-water-val').textContent = (waterDelta > 0 ? '+' : '') + waterDelta + ' m';
    document.getElementById('env-thick-val').textContent = (thicknessDelta > 0 ? '+' : '') + thicknessDelta + ' m';
    document.getElementById('env-retreat-val').textContent = retreatM + ' m';
    const baseLen = data.summary.glacierAxisKmInView;
    const curLen = Math.max(0.5, baseLen * (1 - retreatM / data.glacierAxisLengthM));
    document.getElementById('env-out-ice-len').textContent = curLen.toFixed(2) + ' km';
    const label = (waterDelta === 0 && thicknessDelta === 0 && retreatM === 0) ? '现状基准'
      : (thicknessDelta > 20 ? '冰期增厚/补给增强' : (retreatM > 800 || thicknessDelta < -40 ? '气候变暖消融退缩' : '自定义冰面调节'));
    document.getElementById('env-out-delta').textContent = label;
  }

  for (const el of [wSlider, tSlider, rSlider]) el.addEventListener('input', refreshIceWaterState);

  const SCENARIOS = {
    'baseline': { water: 0, thick: 0, retreat: 0 },
    'little-ice-age': { water: 12, thick: 75, retreat: 0 },
    'retreat-2100': { water: -18, thick: -120, retreat: 2100 }
  };
  document.querySelectorAll('[data-scenario]').forEach(btn => btn.addEventListener('click', () => {
    const s = SCENARIOS[btn.dataset.scenario];
    wSlider.value = s.water; tSlider.value = s.thick; rSlider.value = s.retreat;
    refreshIceWaterState();
    ctx.ui.toast(`已应用情景：${btn.textContent}（冰厚变化 ${s.thick} m，冰舌退缩 ${s.retreat} m）`);
  }));

  ctx.api.setScenario = (name) => {
    const s = SCENARIOS[name];
    if (!s) return;
    wSlider.value = s.water; tSlider.value = s.thick; rSlider.value = s.retreat;
    refreshIceWaterState();
  };

  ctx.api.getEnvReadouts = () => ({
    waterDelta: Number(wSlider.value), thicknessDelta: Number(tSlider.value), retreatM: Number(rSlider.value),
    frontT: ctx.api.getGlacierFrontT ? ctx.api.getGlacierFrontT() : 1
  });

  ctx.onStageChange((st) => {
    if (st === 4) {
      const sec = document.getElementById('sec-explode');
      if (sec) setTimeout(() => sec.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
    }
    updateMarkers();
  });
}

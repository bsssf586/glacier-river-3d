export const STAGE_READY = true;
export async function mount(ctx) {
  const { THREE, data, summary } = ctx;
  const bbox = summary.bbox;
  const groups = ctx.groups;
  const skel = groups.skeleton;

  // 1. High-resolution real-DEM terrain mesh (230x330 cells, both divisible by LOD strides 1/2/5)
  const NX = 230, NZ = 330;
  const cols = NX + 1, rowsN = NZ + 1;
  const positions = new Float32Array(cols * rowsN * 3);
  const uvs = new Float32Array(cols * rowsN * 2);
  const lons = new Float32Array(cols * rowsN);
  const lats = new Float32Array(cols * rowsN);
  const surfaceElevM = new Float32Array(cols * rowsN);

  for (let j = 0; j <= NZ; j++) {
    const lat = bbox.latMax - (j / NZ) * (bbox.latMax - bbox.latMin);
    for (let i = 0; i <= NX; i++) {
      const lon = bbox.lonMin + (i / NX) * (bbox.lonMax - bbox.lonMin);
      const idx = j * cols + i;
      const { x, z } = ctx.lonLatToXZ(lon, lat);
      const elev = ctx.heightField.sample(lon, lat);
      positions[idx * 3] = x;
      positions[idx * 3 + 1] = ctx.elevToY(elev);
      positions[idx * 3 + 2] = z;
      const [u, v] = ctx.uvFromLonLat(lon, lat);
      uvs[idx * 2] = u; uvs[idx * 2 + 1] = v;
      lons[idx] = lon; lats[idx] = lat; surfaceElevM[idx] = elev;
    }
  }

  function buildIndex(s) {
    const out = [];
    for (let j = 0; j < NZ; j += s) {
      for (let i = 0; i < NX; i += s) {
        const a = j * cols + i, b = a + s, c = a + s * cols, d = c + s;
        out.push(a, c, b, b, c, d);
      }
    }
    return new THREE.Uint32BufferAttribute(new Uint32Array(out), 1);
  }

  const terrainGeo = new THREE.BufferGeometry();
  terrainGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  terrainGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  const lodIndices = { 1: buildIndex(1), 2: buildIndex(2), 5: buildIndex(5) };
  terrainGeo.setIndex(lodIndices[1]);
  terrainGeo.computeVertexNormals();

  const terrainMat = new THREE.MeshStandardMaterial({
    map: ctx.satTexture, roughness: 0.93, metalness: 0.0
  });
  const terrainMesh = new THREE.Mesh(terrainGeo, terrainMat);
  terrainMesh.name = 'DEM_Terrain';
  terrainMesh.receiveShadow = true;
  terrainMesh.castShadow = false;
  groups.terrain.add(terrainMesh);
  ctx.api.terrainMesh = terrainMesh;
  ctx.api.terrainMaterials = [terrainMat];
  ctx.registerPickable(terrainMesh, null, 'terrain');

  let currentLod = 1;
  ctx.api.setTerrainLod = (lodStride) => {
    const s = lodIndices[lodStride] ? lodStride : 1;
    if (s === currentLod) return;
    currentLod = s;
    terrainGeo.setIndex(lodIndices[s]);
    terrainGeo.index.needsUpdate = true;
  };
  ctx.api.getTerrainTriangles = () => (NX / currentLod) * (NZ / currentLod) * 2;

  // Wireframe overlay sharing terrain geometry
  const wireMat = new THREE.MeshBasicMaterial({ color: 0x7dd3fc, wireframe: true, transparent: true, opacity: 0.2, depthWrite: false });
  const wireMesh = new THREE.Mesh(terrainGeo, wireMat);
  wireMesh.position.y = 0.08;
  wireMesh.visible = false;
  skel.add(wireMesh);

  // 2. Solid geologic block skirt & sedimentary base plinth (Stage 1 terrain base)
  const baseBottomY = -16;
  const perim = [];
  for (let i = 0; i <= NX; i++) perim.push(i);                       // north edge
  for (let j = 1; j <= NZ; j++) perim.push(j * cols + NX);           // east edge
  for (let i = NX - 1; i >= 0; i--) perim.push(NZ * cols + i);       // south edge
  for (let j = NZ - 1; j >= 1; j--) perim.push(j * cols);            // west edge
  perim.push(perim[0]);

  const skirtPos = [], skirtCol = [];
  const topC = new THREE.Color(0x6e6758), midC = new THREE.Color(0x4c463d), botC = new THREE.Color(0x262b31);
  const tmpC = new THREE.Color();
  for (let k = 0; k < perim.length - 1; k++) {
    const a = perim[k], b = perim[k + 1];
    const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
    const bx = positions[b * 3], by = positions[b * 3 + 1], bz = positions[b * 3 + 2];
    const quad = [
      [ax, ay, az, topC], [ax, baseBottomY, az, botC], [bx, by, bz, topC],
      [bx, by, bz, topC], [ax, baseBottomY, az, botC], [bx, baseBottomY, bz, botC]
    ];
    for (const [x, y, z, c] of quad) {
      skirtPos.push(x, y, z);
      if (y > baseBottomY + 1) tmpC.copy(midC).lerp(c, Math.min(1, (y - 4) / 18)); else tmpC.copy(c);
      skirtCol.push(tmpC.r, tmpC.g, tmpC.b);
    }
  }
  const skirtGeo = new THREE.BufferGeometry();
  skirtGeo.setAttribute('position', new THREE.Float32BufferAttribute(skirtPos, 3));
  skirtGeo.setAttribute('color', new THREE.Float32BufferAttribute(skirtCol, 3));
  skirtGeo.computeVertexNormals();
  const skirtMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, side: THREE.DoubleSide });
  const skirtMesh = new THREE.Mesh(skirtGeo, skirtMat);
  skirtMesh.name = 'TerrainStrataSkirt';
  groups.terrain.add(skirtMesh);
  ctx.api.terrainMaterials.push(skirtMat);

  const basePlate = new THREE.Mesh(
    new THREE.BoxGeometry(summary.widthUnits + 1.4, 2.2, summary.lengthUnits + 1.4),
    new THREE.MeshStandardMaterial({ color: 0x1b2836, roughness: 0.88, metalness: 0.08 })
  );
  basePlate.position.y = baseBottomY - 1.1;
  basePlate.name = 'ModelPlinthPlate';
  groups.terrain.add(basePlate);

  // Bedding lines on block sides
  const strataGroup = new THREE.Group();
  for (const sy of [5, 13, 21]) {
    const pts = [];
    for (let k = 0; k < perim.length - 1; k++) {
      const a = perim[k];
      const x = positions[a * 3], z = positions[a * 3 + 2];
      const outX = x * 1.002, outZ = z * 1.002;
      pts.push(new THREE.Vector3(outX, sy, outZ));
    }
    const loop = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: 0x94a3b8, transparent: true, opacity: 0.38 }));
    strataGroup.add(loop);
  }
  groups.terrain.add(strataGroup);

  // 3. Contour lines from precomputed marching-squares segments (scene XZ, level in meters)
  const contourGroup = new THREE.Group();
  const minorPos = [], majorPos = [];
  for (const c of data.contours) {
    const target = (c.level % 1000 === 0) ? majorPos : minorPos;
    const segs = c.segs;
    for (let k = 0; k < segs.length; k += 5) {
      const x1 = segs[k], z1 = segs[k + 1], x2 = segs[k + 2], z2 = segs[k + 3];
      const y = ctx.elevToY(c.level) + 0.24;
      target.push(x1, y, z1, x2, y, z2);
    }
  }
  const minorGeo = new THREE.BufferGeometry();
  minorGeo.setAttribute('position', new THREE.Float32BufferAttribute(minorPos, 3));
  const majorGeo = new THREE.BufferGeometry();
  majorGeo.setAttribute('position', new THREE.Float32BufferAttribute(majorPos, 3));
  contourGroup.add(new THREE.LineSegments(minorGeo, new THREE.LineBasicMaterial({ color: 0xfde68a, transparent: true, opacity: 0.48 })));
  contourGroup.add(new THREE.LineSegments(majorGeo, new THREE.LineBasicMaterial({ color: 0xffb347, transparent: true, opacity: 0.85 })));
  skel.add(contourGroup);

  // 4. Graticule lines + coordinate labels (draped above terrain)
  const gratGroup = new THREE.Group();
  const gratMat = new THREE.LineBasicMaterial({ color: 0x67e8f9, transparent: true, opacity: 0.34 });
  for (let lon = 7.98; lon <= 8.121; lon += 0.02) {
    const pts = [];
    for (let s = 0; s <= 40; s++) {
      const lat = bbox.latMin + (s / 40) * (bbox.latMax - bbox.latMin);
      const { x, z } = ctx.lonLatToXZ(lon, lat);
      pts.push(new THREE.Vector3(x, ctx.elevToY(ctx.heightField.sample(lon, lat)) + 0.32, z));
    }
    gratGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), gratMat));
    const { x, z } = ctx.lonLatToXZ(lon, bbox.latMin);
    const lbl = ctx.makeTextSprite(lon.toFixed(2) + '°E', { fontSize: 26, scale: 0.024, bg: 'rgba(8,24,38,0.78)' });
    lbl.position.set(x, 3.2, z + 4.5);
    gratGroup.add(lbl);
  }
  for (let lat = 46.34; lat <= 46.471; lat += 0.02) {
    const pts = [];
    for (let s = 0; s <= 32; s++) {
      const lon = bbox.lonMin + (s / 32) * (bbox.lonMax - bbox.lonMin);
      const { x, z } = ctx.lonLatToXZ(lon, lat);
      pts.push(new THREE.Vector3(x, ctx.elevToY(ctx.heightField.sample(lon, lat)) + 0.32, z));
    }
    gratGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), gratMat));
    const { x, z } = ctx.lonLatToXZ(bbox.lonMax, lat);
    const lbl = ctx.makeTextSprite(lat.toFixed(2) + '°N', { fontSize: 26, scale: 0.024, bg: 'rgba(8,24,38,0.78)' });
    lbl.position.set(x + 7.5, ctx.elevToY(ctx.heightField.sample(bbox.lonMax - 0.005, lat)) + 2.5, z);
    gratGroup.add(lbl);
  }
  skel.add(gratGroup);

  // 5. Glacier boundary, flow axis & cross-section skeleton lines
  const iceSkelGroup = new THREE.Group();
  const rows = data.glacierRows;
  function surfaceYAt(lon, lat) { return ctx.elevToY(ctx.heightField.sample(lon, lat)) + 0.42; }

  const leftPts = rows.map(r => { const { x, z } = ctx.lonLatToXZ(r.l[0], r.l[1]); return new THREE.Vector3(x, surfaceYAt(r.l[0], r.l[1]), z); });
  const rightPts = rows.map(r => { const { x, z } = ctx.lonLatToXZ(r.r[0], r.r[1]); return new THREE.Vector3(x, surfaceYAt(r.r[0], r.r[1]), z); });
  iceSkelGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(leftPts), new THREE.LineBasicMaterial({ color: 0x67e8f9, linewidth: 2 })));
  iceSkelGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(rightPts), new THREE.LineBasicMaterial({ color: 0x67e8f9, linewidth: 2 })));

  const axisPts = [];
  for (let k = 0; k <= 80; k++) {
    const p = ctx.sampleGlacierRow(k / 80).c;
    const { x, z } = ctx.lonLatToXZ(p[0], p[1]);
    axisPts.push(new THREE.Vector3(x, surfaceYAt(p[0], p[1]) + 0.1, z));
  }
  iceSkelGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(axisPts), new THREE.LineBasicMaterial({ color: 0x5eead4, transparent: true, opacity: 0.85 })));

  const crossPos = [];
  for (let j = 5; j < rows.length - 5; j += 10) {
    const r = rows[j];
    const a = ctx.lonLatToXZ(r.l[0], r.l[1]), b = ctx.lonLatToXZ(r.r[0], r.r[1]);
    crossPos.push(a.x, surfaceYAt(r.l[0], r.l[1]) + 0.05, a.z, b.x, surfaceYAt(r.r[0], r.r[1]) + 0.05, b.z);
  }
  const crossGeo = new THREE.BufferGeometry();
  crossGeo.setAttribute('position', new THREE.Float32BufferAttribute(crossPos, 3));
  iceSkelGroup.add(new THREE.LineSegments(crossGeo, new THREE.LineBasicMaterial({ color: 0xfbbf24, transparent: true, opacity: 0.7 })));

  // Massa & Rhone path skeleton in cyan/blue for orientation
  for (const [ptsArr, col] of [[data.massaRiver, 0x22d3ee], [data.rhoneRiver, 0x60a5fa]]) {
    const pts = ptsArr.map(p => {
      const { x, z } = ctx.lonLatToXZ(p.lon, p.lat);
      return new THREE.Vector3(x, ctx.elevToY(Math.max(p.water, ctx.heightField.sample(p.lon, p.lat))) + 0.35, z);
    });
    iceSkelGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: col })));
  }
  skel.add(iceSkelGroup);

  // 6. Elevation ruler on west plinth + north arrow
  const rulerGroup = new THREE.Group();
  const rulerX = -summary.widthUnits / 2 - 4.5;
  rulerGroup.add(new THREE.Line(
    new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(rulerX, 0, 0), new THREE.Vector3(rulerX, 35, 0)]),
    new THREE.LineBasicMaterial({ color: 0x7dd3fc })
  ));
  for (const e of [1000, 2000, 3000, 4000]) {
    const y = ctx.elevToY(e);
    const tick = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(rulerX - 1.5, y, 0), new THREE.Vector3(rulerX + 1.5, y, 0)]), new THREE.LineBasicMaterial({ color: 0x7dd3fc }));
    rulerGroup.add(tick);
    const lbl = ctx.makeTextSprite(e + ' m', { fontSize: 24, scale: 0.021 });
    lbl.position.set(rulerX - 6.2, y, 0);
    rulerGroup.add(lbl);
  }
  skel.add(rulerGroup);

  // North arrow standing at southeast corner
  const naGroup = new THREE.Group();
  const naX = summary.widthUnits / 2 - 8, naZ = summary.lengthUnits / 2 - 10;
  const naY = ctx.elevToY(ctx.heightField.sample(ctx.xzToLonLat(naX, naZ).lon, ctx.xzToLonLat(naX, naZ).lat)) + 2.0;
  const arrowShaft = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 7, 10), new THREE.MeshBasicMaterial({ color: 0xf87171 }));
  arrowShaft.position.set(naX, naY + 3.5, naZ);
  const arrowHead = new THREE.Mesh(new THREE.ConeGeometry(1.1, 3.2, 16), new THREE.MeshBasicMaterial({ color: 0xf87171 }));
  arrowHead.position.set(naX, naY + 8.4, naZ);
  // Cone tip points +Y; rotate to point north (-Z)
  arrowHead.rotation.x = -Math.PI / 2;
  arrowHead.position.set(naX, naY + 0.2, naZ - 5.2);
  arrowShaft.rotation.x = Math.PI / 2;
  arrowShaft.position.set(naX, naY, naZ + 1.5);
  const nLabel = ctx.makeTextSprite('N 正北', { fontSize: 26, scale: 0.03, border: 'rgba(248,113,113,0.8)' });
  nLabel.position.set(naX, naY + 3.0, naZ - 7.5);
  naGroup.add(arrowShaft, arrowHead, nLabel);
  skel.add(naGroup);

  // Hover elevation probe marker (works in all stages)
  const probeDot = new THREE.Mesh(
    new THREE.SphereGeometry(0.55, 16, 12),
    new THREE.MeshBasicMaterial({ color: 0x67e8f9, depthTest: false, transparent: true, opacity: 0.92 })
  );
  probeDot.renderOrder = 20;
  probeDot.visible = false;
  ctx.world.add(probeDot);

  const raycaster = new THREE.Raycaster();
  const pointerNDC = new THREE.Vector2();
  let pointerDirty = false, hoverCheckTimer = 0;
  const dom = ctx.renderer.domElement;

  dom.addEventListener('pointermove', (e) => {
    const r = dom.getBoundingClientRect();
    pointerNDC.x = ((e.clientX - r.left) / r.width) * 2 - 1;
    pointerNDC.y = -((e.clientY - r.top) / r.height) * 2 + 1;
    pointerDirty = true;
  });
  dom.addEventListener('pointerleave', () => { probeDot.visible = false; });

  // Simple probe info on click before Stage 4 interactions take over
  let downX = 0, downY = 0;
  dom.addEventListener('pointerdown', (e) => { downX = e.clientX; downY = e.clientY; });
  dom.addEventListener('pointerup', (e) => {
    if (ctx.state.stage >= 4 || ctx.groups.basicVolumes.visible && ctx.state.stage === 2) {
      if (ctx.state.stage >= 4) return;
    }
    if (ctx.state.stage >= 4) return;
    if (Math.hypot(e.clientX - downX, e.clientY - downY) > 5) return;
    const r = dom.getBoundingClientRect();
    pointerNDC.x = ((e.clientX - r.left) / r.width) * 2 - 1;
    pointerNDC.y = -((e.clientY - r.top) / r.height) * 2 + 1;
    raycaster.setFromCamera(pointerNDC, ctx.camera);
    const hits = raycaster.intersectObject(terrainMesh, false);
    if (!hits.length) return;
    const hit = hits[0].point;
    const local = ctx.world.worldToLocal(hit.clone());
    const { lon, lat } = ctx.xzToLonLat(local.x, local.z);
    const elev = ctx.heightField.sample(lon, lat);
    const sa = ctx.heightField.slopeAndAspect(lon, lat);
    const sc = ctx.satSampler(lon, lat);
    const landcover = sc.green > 10 && sc.lum < 120 ? '植被覆盖（暗绿光谱特征）' : sc.lum > 175 ? '冰雪或高反照率岩面' : sc.lum < 78 ? '阴影岩壁 / 水体 / 冰碛' : '裸露基岩与高山草甸过渡';
    ctx.ui.showFeature({
      id: 'probe-' + lon.toFixed(3), name: '地形探测点（点击位置）', category: 'point',
      lon, lat, elevM: elev, verified: 'DEM 实测高程',
      summary: `该点海拔 ${elev.toFixed(1)} m，坡度 ${sa.slopeDeg.toFixed(1)}°，坡向 ${sa.aspectCn}（${sa.aspectDeg.toFixed(0)}°）。`,
      formation: '海拔与坡向由真实 DEM 双线性插值计算；坡向按坡面下降方向方位角划分八方位。地表覆盖类型基于卫星影像 RGB 亮度与绿度快速判别。',
      metrics: { '坡度': sa.slopeDeg.toFixed(1) + '°', '坡向': sa.aspectCn, '地表判读': landcover },
      layer: 'terrain'
    }, { rows: [['探测方式', '鼠标点选地形表面']] });
  });

  ctx.onTick((dt) => {
    hoverCheckTimer += dt;
    if (!pointerDirty || hoverCheckTimer < 0.07 || ctx.panoActive) return;
    hoverCheckTimer = 0; pointerDirty = false;
    raycaster.setFromCamera(pointerNDC, ctx.camera);
    const hits = raycaster.intersectObject(terrainMesh, false);
    if (hits.length) {
      const local = ctx.world.worldToLocal(hits[0].point.clone());
      const { lon, lat } = ctx.xzToLonLat(local.x, local.z);
      const elev = ctx.heightField.sample(lon, lat);
      document.getElementById('cursor-coords').textContent = `${lat.toFixed(4)}°N · ${lon.toFixed(4)}°E · 海拔 ${elev.toFixed(0)} m`;
      probeDot.position.set(local.x, ctx.elevToY(elev) + 0.5, local.z);
      probeDot.visible = true;
    } else {
      probeDot.visible = false;
    }
  });

  // Control panel UI for Stage 1
  const slot = document.getElementById('skeleton-slot');
  slot.innerHTML = `
    <label class="toggle-line"><input type="checkbox" id="skl-contours" checked /><span>等高线骨架（200 m / 1000 m 加粗）</span></label>
    <label class="toggle-line"><input type="checkbox" id="skl-grat" checked /><span>经纬网与坐标网格标注</span></label>
    <label class="toggle-line"><input type="checkbox" id="skl-ice" checked /><span>冰体边界、冰流轴线与横断面线</span></label>
    <label class="toggle-line"><input type="checkbox" id="skl-wire" /><span>地形三角网格线框</span></label>
    <label class="toggle-line"><input type="checkbox" id="skl-pin" /><span>在其他阶段叠加骨架参考</span></label>
    <div class="slider-block">
      <div class="slider-head"><span>垂直地形夸张比例</span><b id="skl-exagg-val">1.0×</b></div>
      <input type="range" id="skl-exagg" min="0.6" max="2.4" step="0.1" value="1" />
    </div>
    <div class="btn-row">
      <button class="ui-btn small accent" id="skl-btn-data">基础数据表</button>
      <button class="ui-btn small" id="skl-btn-plan">总平面图</button>
    </div>
    <p class="muted small" style="margin:8px 0 0">地形来自 Terrarium DEM（±0.5 m 量化精度），非程序化噪声造山；模型内岩层侧剖面与底座仅用于直观展示地块厚度，不代表真实地质分层年代。</p>`;

  const bindCheck = (id, fn) => document.getElementById(id).addEventListener('change', (e) => fn(e.target.checked));
  bindCheck('skl-contours', (v) => { contourGroup.visible = v; });
  bindCheck('skl-grat', (v) => { gratGroup.visible = v; });
  bindCheck('skl-ice', (v) => { iceSkelGroup.visible = v; });
  bindCheck('skl-wire', (v) => { wireMesh.visible = v; });
  bindCheck('skl-pin', (v) => { ctx.state.forceSkeleton = v; ctx.setStage(ctx.state.stage); });

  const exSlider = document.getElementById('skl-exagg');
  exSlider.addEventListener('input', () => {
    const v = Number(exSlider.value);
    document.getElementById('skl-exagg-val').textContent = v.toFixed(1) + '×';
    ctx.setExaggeration(v);
  });

  document.getElementById('skl-btn-data').addEventListener('click', () => ctx.openLibrary(2));
  document.getElementById('skl-btn-plan').addEventListener('click', () => ctx.openLibrary(3));

  // Hide the skeleton-only explanatory tags when outside stage 1 (handled by main group visibility)
  ctx.api.getSurfaceYAt = (lon, lat, offset = 0) => ctx.elevToY(ctx.heightField.sample(lon, lat)) + offset;
}

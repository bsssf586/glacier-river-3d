import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

export const STAGE_READY = true;

export async function mount(ctx) {
  const { THREE, data } = ctx;
  const basic = ctx.groups.basicVolumes;
  basic.name = 'BasicGeometricVolumes';

  // Subgroups so users can toggle each primitive family independently
  const gGlacier = new THREE.Group();
  const gRiver = new THREE.Group();
  const gMoraine = new THREE.Group();
  const gOutline = new THREE.Group();
  basic.add(gGlacier, gRiver, gMoraine, gOutline);

  // --- 1. Glacier: 46 oriented BoxGeometry prisms along the glacier valley ---
  const N_BOX = 46;
  const boxGeos = [];
  const boxInfo = [];
  for (let i = 0; i < N_BOX; i++) {
    const t0 = (i / N_BOX) * 0.995;
    const t1 = ((i + 1) / N_BOX) * 0.995;
    const tm = (t0 + t1) / 2;
    const r = ctx.sampleGlacierRow(tm);
    const r0 = ctx.sampleGlacierRow(t0), r1 = ctx.sampleGlacierRow(t1);
    const pL0 = ctx.lonLatToXZ(r0.l[0], r0.l[1]), pR0 = ctx.lonLatToXZ(r0.r[0], r0.r[1]);
    const pL1 = ctx.lonLatToXZ(r1.l[0], r1.l[1]), pR1 = ctx.lonLatToXZ(r1.r[0], r1.r[1]);
    const midA = ctx.lonLatToXZ(r0.c[0], r0.c[1]);
    const midB = ctx.lonLatToXZ(r1.c[0], r1.c[1]);
    const dx = midB.x - midA.x, dz = midB.z - midA.z;
    const segLen = Math.max(0.5, Math.hypot(dx, dz) + 0.35);
    const halfW0 = Math.hypot(pL0.x - pR0.x, pL0.z - pR0.z) / 2;
    const halfW1 = Math.hypot(pL1.x - pR1.x, pL1.z - pR1.z) / 2;
    const width = Math.max(0.7, (halfW0 + halfW1) * 0.98);
    const height = Math.max(1.35, r.thickM / 100 * 0.85 + 0.9);

    const cLon = (r.l[0] + r.r[0]) / 2, cLat = (r.l[1] + r.r[1]) / 2;
    const surfY = ctx.elevToY(ctx.heightField.sample(cLon, cLat));
    const embed = 1.05;
    const bottomY = surfY - embed;
    const topY = bottomY + height;

    const g = new THREE.BoxGeometry(width, height, segLen);
    // Rotate box local +Z to segment direction (dx, dz)
    const yaw = Math.atan2(dx, dz);
    g.rotateY(yaw);
    g.translate(midA.x, bottomY + height / 2, midA.z);
    boxGeos.push(g);
    boxInfo.push({ t: tm, topY, bottomY, width, height, lon: cLon, lat: cLat });
  }
  const mergedGlacier = mergeGeometries(boxGeos, false);
  boxGeos.forEach(g => g.dispose());
  const glacierMat = new THREE.MeshStandardMaterial({
    color: 0x93e6fb, roughness: 0.48, metalness: 0.05, transparent: true, opacity: 0.92
  });
  const glacierMesh = new THREE.Mesh(mergedGlacier, glacierMat);
  glacierMesh.name = 'BasicGlacierBoxes';
  gGlacier.add(glacierMesh);
  ctx.registerPickable(glacierMesh, 'glacier-tongue', 'basicVolumes');

  const glacierEdges = new THREE.LineSegments(
    new THREE.EdgesGeometry(mergedGlacier, 18),
    new THREE.LineBasicMaterial({ color: 0x0369a1, transparent: true, opacity: 0.72 })
  );
  gOutline.add(glacierEdges);

  // --- 2. Medial moraine basic strips: long thin boxes along detected dark stripes ---
  const medGeos = [];
  for (const uM of data.summary.medialMoraineU) {
    const sFrac = (uM + 1) / 2;
    const N = 26;
    for (let i = 0; i < N; i++) {
      const t0 = 0.04 + (i / N) * 0.88, t1 = 0.04 + ((i + 1) / N) * 0.88;
      const ra = ctx.sampleGlacierRow(t0), rb = ctx.sampleGlacierRow(t1);
      const la0 = ra.l[0] * (1 - sFrac) + ra.r[0] * sFrac, la1 = ra.l[1] * (1 - sFrac) + ra.r[1] * sFrac;
      const lb0 = rb.l[0] * (1 - sFrac) + rb.r[0] * sFrac, lb1 = rb.l[1] * (1 - sFrac) + rb.r[1] * sFrac;
      const a = ctx.lonLatToXZ(la0, la1), b = ctx.lonLatToXZ(lb0, lb1);
      const len = Math.max(0.4, Math.hypot(b.x - a.x, b.z - a.z) + 0.2);
      const y = ctx.elevToY(ctx.heightField.sample(la0, la1)) + Math.max(1.35, ra.thickM / 100 * 0.85 + 0.9) - 1.05 + 0.16;
      const bg = new THREE.BoxGeometry(0.34, 0.26, len);
      bg.rotateY(Math.atan2(b.x - a.x, b.z - a.z));
      bg.translate((a.x + b.x) / 2, y, (a.z + b.z) / 2);
      medGeos.push(bg);
    }
  }
  const mergedMed = mergeGeometries(medGeos, false);
  medGeos.forEach(g => g.dispose());
  const medMesh = new THREE.Mesh(mergedMed, new THREE.MeshStandardMaterial({ color: 0x4b5563, roughness: 0.85 }));
  medMesh.name = 'BasicMedialMoraineStrips';
  gMoraine.add(medMesh);
  ctx.registerPickable(medMesh, 'medial-moraine', 'basicVolumes');

  // --- 3. Lateral & terminal moraine: ConeGeometry mounds along margins and snout ---
  const coneGeos = [];
  for (let i = 4; i < 112; i += 2) {
    const r = data.glacierRows[i];
    for (const side of [r.l, r.r]) {
      const { x, z } = ctx.lonLatToXZ(side[0], side[1]);
      const y = ctx.elevToY(ctx.heightField.sample(side[0], side[1]));
      const cg = new THREE.ConeGeometry(0.95, 1.6, 6);
      cg.translate(x, y + 0.65, z);
      coneGeos.push(cg);
    }
  }
  // Terminal moraine arc cluster just below snout
  const snoutC = data.glacierRows[data.glacierRows.length - 6].c;
  for (let k = -4; k <= 4; k++) {
    const lon = snoutC[0] + k * 0.0011, lat = snoutC[1] - 0.0035 - Math.abs(k) * 0.0003;
    const { x, z } = ctx.lonLatToXZ(lon, lat);
    const y = ctx.elevToY(ctx.heightField.sample(lon, lat));
    const cg = new THREE.ConeGeometry(1.15, 2.0, 7);
    cg.translate(x, y + 0.85, z);
    coneGeos.push(cg);
  }
  const mergedCones = mergeGeometries(coneGeos, false);
  coneGeos.forEach(g => g.dispose());
  const coneMesh = new THREE.Mesh(mergedCones, new THREE.MeshStandardMaterial({ color: 0xb98d58, roughness: 0.9, flatShading: true }));
  coneMesh.name = 'BasicMoraineCones';
  gMoraine.add(coneMesh);
  ctx.registerPickable(coneMesh, 'lateral-moraine', 'basicVolumes');

  // --- 4. River volumes: CylinderGeometry reaches + SphereGeometry joints ---
  function buildRiverVolume(points, radius, color, featureId) {
    const geos = [];
    const pts3 = points.map(p => {
      const { x, z } = ctx.lonLatToXZ(p.lon, p.lat);
      const groundY = ctx.elevToY(ctx.heightField.sample(p.lon, p.lat));
      const y = Math.max(ctx.elevToY(p.water), groundY) + 0.85;
      return new THREE.Vector3(x, y, z);
    });
    const up = new THREE.Vector3(0, 1, 0);
    for (let i = 0; i < pts3.length - 1; i++) {
      const a = pts3[i], b = pts3[i + 1];
      const dir = b.clone().sub(a);
      const len = dir.length();
      if (len < 0.05) continue;
      const cg = new THREE.CylinderGeometry(radius, radius, len + radius * 0.6, 10, 1, false);
      const q = new THREE.Quaternion().setFromUnitVectors(up, dir.normalize());
      cg.applyQuaternion(q);
      cg.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
      geos.push(cg);
      if (i % 2 === 0) {
        const sg = new THREE.SphereGeometry(radius * 1.03, 10, 8);
        sg.translate(a.x, a.y, a.z);
        geos.push(sg);
      }
    }
    const merged = mergeGeometries(geos, false);
    geos.forEach(g => g.dispose());
    const mesh = new THREE.Mesh(merged, new THREE.MeshStandardMaterial({
      color, roughness: 0.32, metalness: 0.08, emissive: color, emissiveIntensity: 0.12
    }));
    mesh.name = 'BasicRiverCylinders';
    gRiver.add(mesh);
    ctx.registerPickable(mesh, featureId, 'basicVolumes');
    return mesh;
  }
  buildRiverVolume(data.massaRiver, 0.62, 0x1ca8e8, 'massa-river');
  buildRiverVolume(data.rhoneRiver, 0.85, 0x1677c8, 'massa-river');

  // Braided outwash channels near snout using thin cylinder strips
  const braidGeos = [];
  const start = data.massaRiver[0];
  for (const off of [-0.45, 0.5]) {
    for (let i = 0; i < 10; i++) {
      const la = start.lat - i * 0.00075, lb = start.lat - (i + 1) * 0.00075;
      const loa = start.lon + off * 0.0008 * Math.sin(i * 0.8) - i * 0.00012;
      const lob = start.lon + off * 0.0008 * Math.sin((i + 1) * 0.8) - (i + 1) * 0.00012;
      const a = ctx.lonLatToXZ(loa, la), b = ctx.lonLatToXZ(lob, lb);
      const ya = ctx.elevToY(ctx.heightField.sample(loa, la)) + 0.55;
      const yb = ctx.elevToY(ctx.heightField.sample(lob, lb)) + 0.55;
      const va = new THREE.Vector3(a.x, ya, a.z), vb = new THREE.Vector3(b.x, yb, b.z);
      const dir = vb.clone().sub(va);
      const cg = new THREE.CylinderGeometry(0.24, 0.24, dir.length(), 8);
      cg.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize()));
      cg.translate((va.x + vb.x) / 2, (va.y + vb.y) / 2, (va.z + vb.z) / 2);
      braidGeos.push(cg);
    }
  }
  const mergedBraid = mergeGeometries(braidGeos, false);
  braidGeos.forEach(g => g.dispose());
  const braidMesh = new THREE.Mesh(mergedBraid, new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.4 }));
  gRiver.add(braidMesh);
  ctx.registerPickable(braidMesh, 'outwash-plain', 'basicVolumes');

  // --- 5. Lake basic volumes: flat CylinderGeometry discs at real lake surface elevations ---
  for (const lake of data.lakes) {
    const rad = Math.sqrt(lake.areaM2 / Math.PI) / 100;
    const g = new THREE.CylinderGeometry(rad, rad, 0.55, 28);
    const { x, z } = ctx.lonLatToXZ(lake.center[0], lake.center[1]);
    g.translate(x, ctx.elevToY(lake.elevation) + 0.45, z);
    const mesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: 0x0ea5e9, roughness: 0.25, metalness: 0.15, transparent: true, opacity: 0.9 }));
    mesh.name = 'BasicLakeDisc';
    gRiver.add(mesh);
    ctx.registerPickable(mesh, lake.name.includes('马萨') ? 'reservoir' : 'marjelensee', 'basicVolumes');
  }

  // Panel controls
  const slot = document.getElementById('volume-slot');
  slot.innerHTML = `
    <p class="muted small" style="margin:0 0 6px">以基础几何体近似冰川与河流水量骨架：冰体为 <b>${N_BOX}</b> 段定向长方体棱柱（真实谷宽与估算冰厚），河道为圆柱段+球节点，湖泊为圆柱薄片，冰碛垄为锥体群。</p>
    <label class="toggle-line"><input type="checkbox" id="vol-g-glacier" checked /><span>显示冰川长方体棱柱体量</span></label>
    <label class="toggle-line"><input type="checkbox" id="vol-g-water" checked /><span>显示河流圆柱与湖泊圆盘体量</span></label>
    <label class="toggle-line"><input type="checkbox" id="vol-g-mor" checked /><span>显示冰碛中碛条带与侧碛/终碛锥体</span></label>
    <label class="toggle-line"><input type="checkbox" id="vol-g-edge" checked /><span>显示基础几何描边线</span></label>
    <label class="toggle-line"><input type="checkbox" id="vol-overlay-later" /><span>在后续精细阶段叠加基础体量作对比</span></label>
    <label class="toggle-line"><input type="checkbox" id="vol-xray" /><span>透视地形基底（30% 不透明度查看体量底部）</span></label>`;

  const on = (id, fn) => document.getElementById(id).addEventListener('change', e => fn(e.target.checked));
  on('vol-g-glacier', v => { gGlacier.visible = v; glacierEdges.visible = v && document.getElementById('vol-g-edge').checked; });
  on('vol-g-water', v => { gRiver.visible = v; });
  on('vol-g-mor', v => { gMoraine.visible = v; });
  on('vol-g-edge', v => { gOutline.visible = v; });
  on('vol-overlay-later', v => {
    ctx.state.showBasicVolumes = v;
    ctx.setStage(ctx.state.stage);
  });
  on('vol-xray', v => ctx.setTerrainOpacity(v ? 0.3 : 1));

  // Restore terrain opacity when leaving stage 2 unless xray box explicitly kept
  ctx.onStageChange((s) => {
    if (s !== 2 && !document.getElementById('vol-xray')?.checked) ctx.setTerrainOpacity(1);
  });
}

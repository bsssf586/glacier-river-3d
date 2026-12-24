import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

export const STAGE_READY = true;

export async function mount(ctx) {
  const { THREE, data } = ctx;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  const medSFrac = data.summary.medialMoraineU.map(u => (u + 1) / 2);

  // Scoped presentation style for immersive panorama mode (injected, frozen CSS untouched)
  const st = document.createElement('style');
  st.textContent = `
    body.in-pano .topbar, body.in-pano .control-panel, body.in-pano .info-card,
    body.in-pano #btn-toggle-panel, body.in-pano .bottom-left-hud { display: none !important; }
    body.in-pano #pano-overlay { background: transparent; pointer-events: none; }
    body.in-pano #pano-overlay .pano-bar, body.in-pano #pano-overlay .pano-hint { pointer-events: auto; }
  `;
  document.head.appendChild(st);
  let prevInPano = false;
  ctx.onTick(() => {
    const inP = !document.getElementById('pano-overlay').hidden;
    if (inP !== prevInPano) { prevInPano = inP; document.body.classList.toggle('in-pano', inP); }
  });

  // =========================================================================
  // 1. Detailed glacier ice volume: textured ice top + blue-ice walls/bottom
  // =========================================================================
  const NS = 156, NU = 26;
  const N_COLS = NU + 1, N_ROWS = NS + 1;
  const V_COUNT = N_ROWS * N_COLS;

  const topPos = new Float32Array(V_COUNT * 3);
  const topUV = new Float32Array(V_COUNT * 2);
  const topTU = new Float32Array(V_COUNT * 2);
  const gx = new Float32Array(V_COUNT);
  const gyTop = new Float32Array(V_COUNT);
  const gyBot = new Float32Array(V_COUNT);
  const gz = new Float32Array(V_COUNT);

  const topIndices = [];
  for (let j = 0; j < NS; j++) {
    for (let i = 0; i < NU; i++) {
      const a = j * N_COLS + i, b = a + 1, c = a + N_COLS, d = c + 1;
      topIndices.push(a, c, b, b, c, d);
    }
  }

  const topGeo = new THREE.BufferGeometry();
  topGeo.setAttribute('position', new THREE.BufferAttribute(topPos, 3).setUsage(THREE.DynamicDrawUsage));
  topGeo.setAttribute('uv', new THREE.BufferAttribute(topUV, 2).setUsage(THREE.DynamicDrawUsage));
  topGeo.setAttribute('aTU', new THREE.BufferAttribute(topTU, 2));
  topGeo.setIndex(topIndices);

  const iceUniforms = {
    uDetailAmt: { value: 1.0 },
    uMedS: { value: medSFrac }
  };

  const iceTopMat = new THREE.MeshStandardMaterial({
    map: ctx.satTexture, roughness: 0.56, metalness: 0.02
  });
  iceTopMat.onBeforeCompile = (shader) => {
    shader.uniforms.uDetailAmt = iceUniforms.uDetailAmt;
    shader.uniforms.uMedS = iceUniforms.uMedS;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec2 aTU;\nvarying vec2 vTU;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvTU = aTU;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uDetailAmt;\nuniform float uMedS[5];\nvarying vec2 vTU;')
      .replace('#include <color_fragment>', `#include <color_fragment>
      {
        float latEdge = min(vTU.y, 1.0 - vTU.y);
        float lateralTint = 1.0 - smoothstep(0.0, 0.05, latEdge);
        float med = 0.0;
        for (int i = 0; i < 5; i++) {
          float d = vTU.y - uMedS[i];
          med += exp(-d * d / 0.00045) * 0.32;
        }
        float crevPhase = vTU.x * 880.0 + sin(vTU.y * 43.0) * 2.6 + sin(vTU.y * 11.0) * 3.0;
        float crev = pow(0.5 + 0.5 * sin(crevPhase), 16.0);
        float fineCrev = pow(0.5 + 0.5 * sin(vTU.x * 1950.0 - vTU.y * 20.0), 20.0);
        float zone = smoothstep(0.06, 0.18, vTU.x) * (1.0 - smoothstep(0.86, 0.98, vTU.x));
        float edgeZone = 1.0 - smoothstep(0.0, 0.22, latEdge);
        vec3 iceBlue = vec3(0.80, 0.94, 1.0);
        diffuseColor.rgb = mix(diffuseColor.rgb, iceBlue, 0.26 * uDetailAmt);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.36, 0.69, 0.86), clamp((crev * zone * 0.55 + fineCrev * 0.18) * (0.6 + 0.6 * edgeZone), 0.0, 0.75) * uDetailAmt);
        float debris = clamp((lateralTint * 0.68 + med) * uDetailAmt, 0.0, 0.86);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.31, 0.29, 0.27), debris);
      }`);
  };
  iceTopMat.customProgramCacheKey = () => 'aletsch-ice-top-v1';

  const iceTopMesh = new THREE.Mesh(topGeo, iceTopMat);
  iceTopMesh.name = 'GlacierIceSurface';
  iceTopMesh.castShadow = true;
  iceTopMesh.receiveShadow = true;
  ctx.groups.glacier.add(iceTopMesh);
  ctx.registerPickable(iceTopMesh, 'glacier-tongue', 'glacier');

  // Walls & bottom (non-indexed positions rebuilt from grid corners on state change)
  const wallTriCount = (NS * 2 + NU * 2) * 2 + NS * NU * 2;
  const wallPosArr = new Float32Array(wallTriCount * 9);
  const wallColArr = new Float32Array(wallTriCount * 9);
  const wallGeo = new THREE.BufferGeometry();
  wallGeo.setAttribute('position', new THREE.BufferAttribute(wallPosArr, 3).setUsage(THREE.DynamicDrawUsage));
  wallGeo.setAttribute('color', new THREE.BufferAttribute(wallColArr, 3));
  const wallMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.36, metalness: 0.05, side: THREE.DoubleSide });
  const iceWallMesh = new THREE.Mesh(wallGeo, wallMat);
  iceWallMesh.name = 'GlacierIceWallsAndBase';
  iceWallMesh.castShadow = true;
  ctx.groups.glacier.add(iceWallMesh);

  // Colors for wall faces (top icy cyan -> bottom deep glacier blue)
  const cWallTop = new THREE.Color(0x9be5f7), cWallBot = new THREE.Color(0x246a9e);
  function setWallVertex(vOffset, idx, isBot) {
    wallPosArr[vOffset] = gx[idx];
    wallPosArr[vOffset + 1] = isBot ? gyBot[idx] : gyTop[idx];
    wallPosArr[vOffset + 2] = gz[idx];
    const col = isBot ? cWallBot : cWallTop;
    wallColArr[vOffset] = col.r; wallColArr[vOffset + 1] = col.g; wallColArr[vOffset + 2] = col.b;
  }

  // --- 3D medial moraine debris ribbons (follow ice surface dynamically) ---
  const MOR_SAMPLE = 96;
  const ribbonGroups = [];
  const moraineRibbonMat = new THREE.MeshStandardMaterial({ color: 0x4a433c, roughness: 0.96, side: THREE.DoubleSide });
  for (const sF of medSFrac) {
    const rGeo = new THREE.BufferGeometry();
    const rPos = new Float32Array((MOR_SAMPLE + 1) * 2 * 3);
    const rIdx = [];
    for (let k = 0; k < MOR_SAMPLE; k++) {
      const a = k * 2, b = a + 1, c = a + 2, d = a + 3;
      rIdx.push(a, c, b, b, c, d);
    }
    rGeo.setAttribute('position', new THREE.BufferAttribute(rPos, 3).setUsage(THREE.DynamicDrawUsage));
    rGeo.setIndex(rIdx);
    const mesh = new THREE.Mesh(rGeo, moraineRibbonMat);
    mesh.userData.sF = sF;
    mesh.userData.rPos = rPos;
    ctx.groups.moraine.add(mesh);
    ribbonGroups.push(mesh);
    ctx.registerPickable(mesh, 'medial-moraine', 'moraine');
  }

  // --- 2. Ice cave at glacier snout meltwater portal + icicles ---
  const caveGroup = new THREE.Group();
  const archGeo = new THREE.TorusGeometry(1.05, 0.34, 12, 28, Math.PI);
  const archMat = new THREE.MeshStandardMaterial({ color: 0xa8ecff, roughness: 0.24, metalness: 0.06, emissive: 0x155e85, emissiveIntensity: 0.32 });
  const archMesh = new THREE.Mesh(archGeo, archMat);
  caveGroup.add(archMesh);
  const darkMouth = new THREE.Mesh(
    new THREE.CircleGeometry(1.05, 28, 0, Math.PI),
    new THREE.MeshBasicMaterial({ color: 0x051c2c, side: THREE.DoubleSide })
  );
  darkMouth.position.z = 0.18;
  caveGroup.add(darkMouth);
  const innerBack = new THREE.Mesh(new THREE.CylinderGeometry(1.05, 1.05, 1.6, 24, 1, true, -Math.PI / 2, Math.PI), new THREE.MeshBasicMaterial({ color: 0x0b3552, side: THREE.BackSide }));
  innerBack.rotation.x = Math.PI / 2;
  innerBack.position.z = 0.7;
  caveGroup.add(innerBack);

  const icicleGeos = [];
  for (let k = 0; k <= 14; k++) {
    const ang = (k / 14) * Math.PI;
    const len = 0.28 + 0.32 * Math.abs(Math.sin(k * 2.7));
    const ic = new THREE.ConeGeometry(0.055, len, 6);
    ic.rotateZ(Math.PI);
    ic.translate(Math.cos(ang) * 0.98, Math.sin(ang) * 0.98 - len / 2, 0.02);
    icicleGeos.push(ic);
  }
  const icicleMesh = new THREE.Mesh(mergeGeometries(icicleGeos, false), new THREE.MeshStandardMaterial({ color: 0xd8f7ff, roughness: 0.15, metalness: 0.05 }));
  caveGroup.add(icicleMesh);
  const portalPool = new THREE.Mesh(new THREE.CircleGeometry(1.5, 24), new THREE.MeshBasicMaterial({ color: 0x1fb6c9, transparent: true, opacity: 0.72 }));
  portalPool.rotation.x = -Math.PI / 2;
  portalPool.position.set(0, -0.05, 0.7);
  caveGroup.add(portalPool);
  ctx.groups.glacier.add(caveGroup);
  ctx.registerPickable(archMesh, 'ice-cave', 'glacier');
  ctx.registerPickable(darkMouth, 'ice-cave', 'glacier');

  // --- Moraine boulders: InstancedMesh lateral + terminal debris ---
  const BOULDER_COUNT = 2800;
  const boulderGeo = new THREE.DodecahedronGeometry(0.12, 0);
  const boulderMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.92, flatShading: true });
  const boulders = new THREE.InstancedMesh(boulderGeo, boulderMat, BOULDER_COUNT);
  boulders.name = 'MoraineBoulders';
  boulders.castShadow = true;
  boulders.receiveShadow = true;
  const dummy = new THREE.Object3D();
  const bCol = new THREE.Color();
  const lateralCount = 2200;
  let seed = 12345;
  function rand() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }

  // Fixed lateral moraine boulders along valley flanks (left in place even if ice thins)
  for (let i = 0; i < lateralCount; i++) {
    const t = 0.05 + rand() * 0.9;
    const side = rand() < 0.5;
    const u = side ? (-0.075 + rand() * 0.125) : (0.95 + rand() * 0.125);
    const r = ctx.sampleGlacierRow(t);
    const lon = r.l[0] * (1 - u) + r.r[0] * u, lat = r.l[1] * (1 - u) + r.r[1] * u;
    const { x, z } = ctx.lonLatToXZ(lon, lat);
    const y = ctx.elevToY(ctx.heightField.sample(lon, lat)) + 0.08;
    const s = 0.42 + rand() * 0.95;
    dummy.position.set(x, y, z);
    dummy.rotation.set(rand() * 3, rand() * 3, rand() * 3);
    dummy.scale.set(s, s * (0.6 + rand() * 0.6), s);
    dummy.updateMatrix();
    boulders.setMatrixAt(i, dummy.matrix);
    const shade = 0.3 + rand() * 0.35;
    bCol.setRGB(shade * 1.08, shade * 1.0, shade * 0.9);
    boulders.setColorAt(i, bCol);
  }
  const terminalBoulderSlots = BOULDER_COUNT - lateralCount;
  const termRand = Array.from({ length: terminalBoulderSlots }, () => ({ a: (rand() - 0.5) * 2.8, b: rand() * 2.6, s: 0.5 + rand() * 1.0, rot: rand() * 6 }));
  for (let k = 0; k < terminalBoulderSlots; k++) {
    bCol.setRGB(0.3 + (k % 5) * 0.025, 0.28 + (k % 3) * 0.02, 0.25 + (k % 4) * 0.02);
    boulders.setColorAt(lateralCount + k, bCol);
  }
  boulders.instanceMatrix.needsUpdate = true;
  if (boulders.instanceColor) boulders.instanceColor.needsUpdate = true;
  ctx.groups.moraine.add(boulders);
  ctx.registerPickable(boulders, 'lateral-moraine', 'moraine');

  // =========================================================================
  // 3. Dynamic glacier + medial ribbons + cave + terminal moraine update
  // =========================================================================
  function updateGlacier(iceState = ctx.state.iceState) {
    const thicknessDelta = iceState?.thicknessDelta || 0;
    const retreatM = iceState?.retreatM || 0;
    const tFront = clamp(1 - retreatM / data.glacierAxisLengthM, 0.16, 0.999);
    const kThick = clamp(1 + thicknessDelta / 240, 0.2, 1.55);

    for (let j = 0; j < N_ROWS; j++) {
      const tOrig = (j / NS) * 0.9995;
      const tEff = Math.min(tOrig, tFront);
      const row = ctx.sampleGlacierRow(tEff);
      for (let i = 0; i < N_COLS; i++) {
        const u = i / NU;
        const lon = row.l[0] * (1 - u) + row.r[0] * u;
        const lat = row.l[1] * (1 - u) + row.r[1] * u;
        let { x, z } = ctx.lonLatToXZ(lon, lat);
        // Rounded convex tongue snout: front bulges forward at center, tapers smoothly at margins
        const snW = Math.max(0, Math.min(1, (tEff - 0.91) / (tFront - 0.91 || 0.09)));
        if (tEff > 0.9) {
          const rN = ctx.sampleGlacierRow(Math.min(0.999, tEff + 0.003));
          const p0 = ctx.lonLatToXZ(row.c[0], row.c[1]), p1 = ctx.lonLatToXZ(rN.c[0], rN.c[1]);
          let tx = p1.x - p0.x, tz = p1.z - p0.z;
          const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
          const cross = Math.pow(Math.max(0, Math.sin(Math.PI * u)), 0.85);
          const bulge = (cross * 1.9 - 0.5) * Math.pow(clamp((tEff - 0.9) / 0.1, 0, 1), 1.4) * clamp(tFront * 20, 0, 1);
          void snW;
          x += tx * bulge; z += tz * bulge;
        }
        const lon2 = ctx.xzToLonLat(x, z).lon, lat2 = ctx.xzToLonLat(x, z).lat;
        const baseElev = ctx.heightField.sample(lon2, lat2);
        const dome = 0.3 + 0.7 * Math.pow(Math.sin(Math.PI * u), 0.6);
        const liftM = thicknessDelta * (row.thickM / 250) * dome;
        const yT = ctx.elevToY(baseElev) + 0.3 + liftM / 100;
        const yB = yT - Math.max(0.12, (row.thickM * kThick / 100) * 0.96);

        const idx = j * N_COLS + i;
        gx[idx] = x; gyTop[idx] = yT; gyBot[idx] = yB; gz[idx] = z;
        topPos[idx * 3] = x; topPos[idx * 3 + 1] = yT; topPos[idx * 3 + 2] = z;
        const [tu, tv] = ctx.uvFromLonLat(lon2, lat2);
        topUV[idx * 2] = tu; topUV[idx * 2 + 1] = tv;
        topTU[idx * 2] = tEff; topTU[idx * 2 + 1] = u;
      }
    }
    topGeo.attributes.position.needsUpdate = true;
    topGeo.attributes.uv.needsUpdate = true;
    topGeo.computeVertexNormals();
    topGeo.computeBoundingSphere();

    // Fill wall geometry triangles
    let o = 0;
    function pushTri(a, abot, b, bbot, c, cbot) {
      setWallVertex(o, a, abot); setWallVertex(o + 3, b, bbot); setWallVertex(o + 6, c, cbot); o += 9;
    }
    for (let j = 0; j < NS; j++) {
      const iL = j * N_COLS, iL2 = (j + 1) * N_COLS;
      pushTri(iL, false, iL2, false, iL, true);
      pushTri(iL2, false, iL2, true, iL, true);
      const iR = j * N_COLS + NU, iR2 = (j + 1) * N_COLS + NU;
      pushTri(iR, false, iR, true, iR2, false);
      pushTri(iR2, false, iR, true, iR2, true);
    }
    const j0 = 0, jF = NS * N_COLS;
    for (let i = 0; i < NU; i++) {
      pushTri(j0 + i, false, j0 + i, true, j0 + i + 1, false);
      pushTri(j0 + i + 1, false, j0 + i, true, j0 + i + 1, true);
      pushTri(jF + i, false, jF + i + 1, false, jF + i, true);
      pushTri(jF + i + 1, false, jF + i + 1, true, jF + i, true);
    }
    for (let j = 0; j < NS; j++) {
      for (let i = 0; i < NU; i++) {
        const a = j * N_COLS + i, b = a + 1, c = a + N_COLS, d = c + 1;
        pushTri(a, true, b, true, c, true);
        pushTri(b, true, d, true, c, true);
      }
    }
    wallGeo.attributes.position.needsUpdate = true;
    wallGeo.attributes.color.needsUpdate = true;
    wallGeo.computeVertexNormals();
    wallGeo.computeBoundingSphere();

    // Medial moraine ribbons follow updated ice surface
    for (const mesh of ribbonGroups) {
      const sF = mesh.userData.sF, rp = mesh.userData.rPos;
      for (let k = 0; k <= MOR_SAMPLE; k++) {
        const t = 0.005 + (k / MOR_SAMPLE) * (tFront * 0.996 - 0.005);
        const r = ctx.sampleGlacierRow(t);
        const lon = r.l[0] * (1 - sF) + r.r[0] * sF, lat = r.l[1] * (1 - sF) + r.r[1] * sF;
        const { x, z } = ctx.lonLatToXZ(lon, lat);
        const dome = 0.3 + 0.7 * Math.pow(Math.sin(Math.PI * sF), 0.6);
        const liftM = thicknessDelta * (r.thickM / 250) * dome;
        const y = ctx.elevToY(ctx.heightField.sample(lon, lat)) + 0.37 + liftM / 100;
        // approximate lateral offset perpendicular to flow direction
        const rNext = ctx.sampleGlacierRow(Math.min(0.999, t + 0.004));
        const a = ctx.lonLatToXZ(r.c[0], r.c[1]), b = ctx.lonLatToXZ(rNext.c[0], rNext.c[1]);
        let tx = b.x - a.x, tz = b.z - a.z;
        const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
        const nx = -tz, nz = tx;
        const w = (0.19 + 0.05 * Math.sin(k * 0.7)) * (1 - 0.38 * (k / MOR_SAMPLE));
        rp[k * 6] = x - nx * w * 0.5; rp[k * 6 + 1] = y; rp[k * 6 + 2] = z - nz * w * 0.5;
        rp[k * 6 + 3] = x + nx * w * 0.5; rp[k * 6 + 4] = y; rp[k * 6 + 5] = z + nz * w * 0.5;
      }
      mesh.geometry.attributes.position.needsUpdate = true;
      mesh.geometry.computeVertexNormals();
      mesh.geometry.computeBoundingSphere();
    }

    // Ice cave sits at current snout portal (u = 0.56), oriented downstream
    const tc = Math.min(tFront, 0.998);
    const rc = ctx.sampleGlacierRow(Math.max(0.02, tc - 0.012)), rf = ctx.sampleGlacierRow(tc);
    const aC = ctx.lonLatToXZ(rc.c[0], rc.c[1]), bC = ctx.lonLatToXZ(rf.c[0], rf.c[1]);
    const yaw = Math.atan2(bC.x - aC.x, bC.z - aC.z);
    // Place meltwater portal at glacier terminus face aligned toward Massa river source
    const pRiver = ctx.lonLatToXZ(data.massaRiver[0].lon, data.massaRiver[0].lat);
    const pl = ctx.lonLatToXZ(rf.l[0], rf.l[1]), pr = ctx.lonLatToXZ(rf.r[0], rf.r[1]);
    const dxw = pr.x - pl.x, dzw = pr.z - pl.z;
    let uRiver = ((pRiver.x - pl.x) * dxw + (pRiver.z - pl.z) * dzw) / (dxw * dxw + dzw * dzw || 1);
    uRiver = clamp(uRiver, 0.32, 0.68);
    const uC = uRiver * 0.55 + 0.45 * 0.5;
    const lonCave = rf.l[0] * (1 - uC) + rf.r[0] * uC;
    const latCave = rf.l[1] * (1 - uC) + rf.r[1] * uC;
    const { x: cx, z: cz } = ctx.lonLatToXZ(lonCave, latCave);
    const outDist = 0.85;
    const pxCave = cx + Math.sin(yaw) * outDist, pzCave = cz + Math.cos(yaw) * outDist;
    const llCave = ctx.xzToLonLat(pxCave, pzCave);
    const gyCave = ctx.elevToY(ctx.heightField.sample(llCave.lon, llCave.lat)) + 0.12;
    const scCave = clamp(rf.thickM / 26, 1.05, 1.75);
    caveGroup.position.set(pxCave, gyCave, pzCave);
    caveGroup.rotation.set(0, yaw, 0);
    caveGroup.scale.setScalar(scCave);

    // Terminal moraine boulders migrate with retreating terminus
    const snLon = rf.c[0], snLat = rf.c[1];
    const sp = ctx.lonLatToXZ(snLon, snLat);
    const spBack = ctx.lonLatToXZ(rc.c[0], rc.c[1]);
    let fx = sp.x - spBack.x, fz = sp.z - spBack.z;
    const fl = Math.hypot(fx, fz) || 1; fx /= fl; fz /= fl;
    const lx = -fz, lz = fx;
    for (let k = 0; k < terminalBoulderSlots; k++) {
      const tr = termRand[k];
      const arcBend = tr.a * tr.a * 0.55;
      const x = sp.x + fx * (3.1 + tr.b * 0.45 - arcBend) + lx * tr.a * 4.8;
      const z = sp.z + fz * (3.1 + tr.b * 0.45 - arcBend) + lz * tr.a * 4.8;
      const ll = ctx.xzToLonLat(x, z);
      const y = ctx.elevToY(ctx.heightField.sample(ll.lon, ll.lat)) + 0.25;
      dummy.position.set(x, y, z);
      dummy.rotation.set(tr.rot, tr.rot * 1.3, 0.4);
      dummy.scale.setScalar(tr.s);
      dummy.updateMatrix();
      boulders.setMatrixAt(lateralCount + k, dummy.matrix);
    }
    boulders.instanceMatrix.needsUpdate = true;
  }
  ctx.api.updateGlacier = updateGlacier;
  ctx.api.getGlacierFrontT = () => clamp(1 - (ctx.state.iceState.retreatM || 0) / data.glacierAxisLengthM, 0.16, 0.999);
  ctx.api.getGlacierFrontWorld = () => {
    const tF = ctx.api.getGlacierFrontT();
    const r = ctx.sampleGlacierRow(tF);
    const { x, z } = ctx.lonLatToXZ(r.c[0], r.c[1]);
    const v = new THREE.Vector3(x, ctx.elevToY(ctx.heightField.sample(r.c[0], r.c[1])), z);
    ctx.groups.glacier.updateMatrixWorld(true);
    return v.applyMatrix4(ctx.groups.glacier.matrixWorld);
  };
  updateGlacier();
  ctx.onStageChange((st) => {
    if (st >= 3) {
      const target = document.getElementById(st === 3 ? 'sec-detail' : (st === 4 ? 'sec-explode' : 'sec-detail'));
      if (target) setTimeout(() => target.scrollIntoView({ behavior: 'smooth', block: 'start' }), 120);
    }
  }, false);

  // =========================================================================
  // 4. Flowing water ShaderMaterial for rivers and lakes
  // =========================================================================
  const waterUniforms = {
    uTime: { value: 0 },
    uWaterRise: { value: 0 },
    uWidthScale: { value: 1 }
  };

  function makeWaterMaterial(isLake, flowSpeed) {
    return new THREE.ShaderMaterial({
      uniforms: {
        uTime: waterUniforms.uTime,
        uWaterRise: waterUniforms.uWaterRise,
        uWidthScale: waterUniforms.uWidthScale,
        uFlowSpeed: { value: flowSpeed },
        uOpacity: { value: isLake ? 0.88 : 0.92 },
        uLake: { value: isLake ? 1 : 0 }
      },
      transparent: true,
      side: THREE.DoubleSide,
      depthWrite: true,
      vertexShader: `
        uniform float uWaterRise;
        uniform float uWidthScale;
        attribute vec2 aAcross;
        varying vec2 vUv;
        void main() {
          vUv = uv;
          vec3 p = position;
          p.xz += aAcross * (uWidthScale - 1.0);
          p.y += uWaterRise;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: `
        uniform float uTime;
        uniform float uFlowSpeed;
        uniform float uOpacity;
        uniform float uLake;
        varying vec2 vUv;
        float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1,311.7))) * 43758.5453); }
        float noise(vec2 p){
          vec2 i = floor(p), f = fract(p);
          f = f*f*(3.0-2.0*f);
          return mix(mix(hash(i), hash(i+vec2(1.0,0.0)), f.x), mix(hash(i+vec2(0.0,1.0)), hash(i+vec2(1.0,1.0)), f.x), f.y);
        }
        void main(){
          float flow = vUv.y * 3.0 - uTime * uFlowSpeed;
          float n1 = noise(vec2(vUv.x * 7.0, flow * 1.5));
          float n2 = noise(vec2(vUv.x * 16.0 + 5.0, flow * 2.6));
          float streak = smoothstep(0.6, 0.93, n1 * 0.62 + n2 * 0.38);
          float edge = pow(abs(vUv.x - 0.5) * 2.0, 3.0);
          vec3 milk = vec3(0.48, 0.86, 0.88);
          vec3 deep = vec3(0.06, 0.45, 0.68);
          vec3 col = mix(deep, milk, 0.45 + 0.4 * n1);
          col = mix(col, vec3(0.94, 0.99, 1.0), clamp(streak * (0.58 - 0.42 * uLake) + edge * 0.28 * (1.0 - uLake), 0.0, 0.8));
          float ripple = sin(vUv.x * 30.0 + uTime * 1.7) * sin(vUv.y * 14.0 - uTime * 1.3) * 0.04;
          col += ripple;
          gl_FragColor = vec4(col, uOpacity);
        }`
    });
  }

  const riverMat = makeWaterMaterial(false, 1.35);
  const lakeMat = makeWaterMaterial(true, 0.25);
  const waterMeshes = [];

  function buildRiverRibbon(points, halfWidth, featureId) {
    const n = points.length;
    const pos = new Float32Array(n * 2 * 3);
    const uv = new Float32Array(n * 2 * 2);
    const across = new Float32Array(n * 2 * 2);
    const idx = [];
    let arc = 0;
    const pts = points.map(p => {
      const { x, z } = ctx.lonLatToXZ(p.lon, p.lat);
      const gy = ctx.heightField.sample(p.lon, p.lat);
      const y = Math.max(ctx.elevToY(p.water), ctx.elevToY(gy)) + 0.48;
      return { x, y, z };
    });
    for (let i = 0; i < n; i++) {
      const p = pts[i];
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)];
      let tx = b.x - a.x, tz = b.z - a.z;
      const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
      if (i > 0) arc += Math.hypot(p.x - pts[i - 1].x, p.z - pts[i - 1].z);
      const hw = halfWidth * (0.75 + 0.35 * Math.sin(i * 0.37 + 1.3));
      const ox = -tz * hw, oz = tx * hw;
      for (let side = 0; side < 2; side++) {
        const sgn = side === 0 ? -1 : 1;
        const k = i * 2 + side;
        pos[k * 3] = p.x + sgn * ox; pos[k * 3 + 1] = p.y; pos[k * 3 + 2] = p.z + sgn * oz;
        uv[k * 2] = side; uv[k * 2 + 1] = arc / Math.max(0.6, hw * 2);
        across[k * 2] = sgn * ox; across[k * 2 + 1] = sgn * oz;
      }
      if (i < n - 1) {
        const a0 = i * 2, b0 = a0 + 1, c0 = a0 + 2, d0 = a0 + 3;
        idx.push(a0, c0, b0, b0, c0, d0);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setAttribute('aAcross', new THREE.BufferAttribute(across, 2));
    g.setIndex(idx);
    g.computeVertexNormals();
    const m = new THREE.Mesh(g, riverMat);
    m.renderOrder = 3;
    ctx.groups.water.add(m);
    waterMeshes.push(m);
    ctx.registerPickable(m, featureId, 'water');
    return m;
  }
  buildRiverRibbon(data.massaRiver, 0.55, 'massa-river');
  buildRiverRibbon(data.rhoneRiver, 0.95, 'massa-river');

  // Braided channels across outwash plain near snout
  const braidStart = data.massaRiver[0];
  for (const [offset, phase] of [[-0.42, 0.4], [0.48, 2.1], [-0.12, 4.0]]) {
    const chain = [];
    for (let i = 0; i <= 18; i++) {
      const f = i / 18;
      const lat = braidStart.lat - f * 0.0135;
      const lon = braidStart.lon - f * 0.0135 + offset * 0.0009 * Math.sin(i * 0.85 + phase);
      const gy = ctx.heightField.sample(lon, lat);
      chain.push({ lon, lat, water: (ctx.elevToY(gy) * 100 + 600) });
    }
    buildRiverRibbon(chain, 0.18, 'outwash-plain');
  }

  // Lake surface polygons (exact satellite-derived outlines)
  for (const lake of data.lakes) {
    const shape = new THREE.Shape();
    lake.polygon.forEach(([lon, lat], i) => {
      const { x, z } = ctx.lonLatToXZ(lon, lat);
      if (i === 0) shape.moveTo(x, -z); else shape.lineTo(x, -z);
    });
    const g = new THREE.ShapeGeometry(shape);
    g.rotateX(-Math.PI / 2);
    const pAttr = g.attributes.position;
    const uvArr = new Float32Array(pAttr.count * 2);
    for (let k = 0; k < pAttr.count; k++) {
      pAttr.setY(k, ctx.elevToY(lake.elevation) + 0.42);
      uvArr[k * 2] = (k % 3) * 0.5; uvArr[k * 2 + 1] = k * 0.35;
    }
    g.setAttribute('uv', new THREE.BufferAttribute(uvArr, 2));
    g.setAttribute('aAcross', new THREE.BufferAttribute(new Float32Array(pAttr.count * 2), 2));
    g.computeVertexNormals();
    const m = new THREE.Mesh(g, lakeMat);
    m.renderOrder = 2;
    ctx.groups.water.add(m);
    waterMeshes.push(m);
    const fid = lake.name.includes('马萨') ? 'reservoir' : (lake.name.includes('马耶伦') ? 'marjelensee' : 'marjelensee');
    ctx.registerPickable(m, fid, 'water');
  }

  // Water level control API for Stage 4
  ctx.api.setWaterLevel = (deltaM, widthScale = 1) => {
    ctx.state.iceState.waterDelta = deltaM;
    waterUniforms.uWaterRise.value = deltaM / 100;
    waterUniforms.uWidthScale.value = clamp(widthScale, 0.45, 2.2);
  };
  ctx.api.setWaterFlowEnabled = (on) => { waterFlowEnabled = on; };
  let waterFlowEnabled = true;
  ctx.onTick((dt, elapsed) => { if (waterFlowEnabled) waterUniforms.uTime.value = elapsed; });

  // =========================================================================
  // 5. Vegetation distribution (InstancedMesh conifer crowns from real satellite greenness)
  // =========================================================================
  const crownGeo = new THREE.ConeGeometry(0.34, 1.25, 5);
  crownGeo.translate(0, 0.82, 0);
  const trunkGeo = new THREE.CylinderGeometry(0.06, 0.08, 0.42, 5);
  trunkGeo.translate(0, 0.2, 0);
  const treeGeo = mergeGeometries([crownGeo, trunkGeo], false);
  const treeMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, flatShading: true });
  const fp = data.forestPoints;
  const trees = new THREE.InstancedMesh(treeGeo, treeMat, fp.length);
  trees.name = 'ConiferForestInstances';
  const cGreen = new THREE.Color();
  let tSeed = 777;
  function trand() { tSeed = (tSeed * 1103515245 + 12345) >>> 0; return tSeed / 4294967296; }
  let placed = 0;
  for (let i = 0; i < fp.length; i++) {
    const [lon, lat, elev] = fp[i];
    if (ctx.isInsideGlacier(lon, lat)) continue;
    const { x, z } = ctx.lonLatToXZ(lon, lat);
    const y = ctx.elevToY(ctx.heightField.sample(lon, lat)) + 0.08;
    const sc = (0.62 + trand() * 0.65) * 0.31 * (elev > 1850 ? 0.7 : 1.0);
    dummy.position.set(x, y, z);
    dummy.rotation.set(0, trand() * Math.PI * 2, 0);
    dummy.scale.set(sc, sc * (0.9 + trand() * 0.35), sc);
    dummy.updateMatrix();
    trees.setMatrixAt(placed, dummy.matrix);
    const hueShift = trand();
    cGreen.setHSL(0.31 + hueShift * 0.06, 0.36 + hueShift * 0.14, 0.13 + hueShift * 0.09);
    trees.setColorAt(placed, cGreen);
    placed++;
  }
  trees.count = placed;
  trees.instanceMatrix.needsUpdate = true;
  if (trees.instanceColor) trees.instanceColor.needsUpdate = true;
  ctx.groups.vegetation.add(trees);
  ctx.registerPickable(trees, 'forest-belt', 'vegetation');

  const totalTrees = placed, totalBoulders = BOULDER_COUNT;
  ctx.api.setVegetationFraction = (f) => { trees.count = Math.max(1, Math.floor(totalTrees * clamp(f, 0.05, 1))); };
  ctx.api.setMoraineFraction = (f) => { boulders.count = Math.max(1, Math.floor(totalBoulders * clamp(f, 0.05, 1))); };

  // =========================================================================
  // 6. Stage 3 detail controls
  // =========================================================================
  const slot = document.getElementById('detail-slot');
  slot.innerHTML = `
    <label class="toggle-line"><input type="checkbox" id="dt-cave" checked /><span>显示冰舌末端冰洞与冰挂模型（示意位置）</span></label>
    <label class="toggle-line"><input type="checkbox" id="dt-boulders" checked /><span>显示中碛条带与侧碛/终碛块石分布</span></label>
    <label class="toggle-line"><input type="checkbox" id="dt-flow" checked /><span>启用融水流动动画效果</span></label>
    <div class="slider-block">
      <div class="slider-head"><span>冰面裂隙与冰碛着色强度</span><b id="dt-ice-val">1.0×</b></div>
      <input type="range" id="dt-ice-str" min="0" max="1.8" step="0.1" value="1" />
    </div>
    <p class="muted small" style="margin:6px 0 0">冰川表面直接叠合 Esri 卫星纹理并程序化增强横向冰裂隙、5 条实测中碛暗带与两侧侧碛色调；<b>${totalTrees}</b> 株针叶树实例来自真实卫星绿度分布；冰川厚度为谷宽经验估算值。</p>`;

  document.getElementById('dt-cave').addEventListener('change', (e) => { caveGroup.visible = e.target.checked; });
  document.getElementById('dt-boulders').addEventListener('change', (e) => {
    const v = e.target.checked;
    boulders.visible = v;
    ribbonGroups.forEach(m => { m.visible = v; });
  });
  document.getElementById('dt-flow').addEventListener('change', (e) => ctx.api.setWaterFlowEnabled(e.target.checked));
  document.getElementById('dt-ice-str').addEventListener('input', (e) => {
    iceUniforms.uDetailAmt.value = Number(e.target.value);
    document.getElementById('dt-ice-val').textContent = Number(e.target.value).toFixed(1) + '×';
  });
}

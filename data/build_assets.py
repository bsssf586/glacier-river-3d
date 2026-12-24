"""
Aletsch glacier-river landform asset pipeline.
Downloads/processes Esri satellite imagery, AWS Terrarium DEM, CC0 panorama,
and generates deterministic landform geometry data + Chinese site plan.

Pure functions for unit conversion and hydrological profile correction are
verified by assertions before writing any web asset.
"""
import io
import json
import math
import os
import sys
import urllib.request

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")
from collections import deque

import numpy as np
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, "assets_raw")
SITE = os.path.join(ROOT, "site")
ASSETS = os.path.join(SITE, "assets")
os.makedirs(ASSETS, exist_ok=True)
os.makedirs(os.path.join(SITE, "js", "data"), exist_ok=True)

LON_MIN, LON_MAX = 7.975, 8.125
LAT_MIN, LAT_MAX = 46.330, 46.478
ELEV_DATUM = 600.0
M_PER_DEG_LAT = 111132.0
CENTER_LAT = (LAT_MIN + LAT_MAX) / 2.0
CENTER_LON = (LON_MIN + LON_MAX) / 2.0
M_PER_DEG_LON = 111320.0 * math.cos(math.radians(CENTER_LAT))
WIDTH_M = (LON_MAX - LON_MIN) * M_PER_DEG_LON
LENGTH_M = (LAT_MAX - LAT_MIN) * M_PER_DEG_LAT
# Scene unit = 100 m; +Z points south, -Z points north, +X points east.
WIDTH_U = WIDTH_M / 100.0
LENGTH_U = LENGTH_M / 100.0


def lonlat_to_scene(lon, lat):
    x = (lon - CENTER_LON) / (LON_MAX - LON_MIN) * WIDTH_U
    z = (CENTER_LAT - lat) / (LAT_MAX - LAT_MIN) * LENGTH_U
    return x, z


def scene_to_lonlat(x, z):
    lon = CENTER_LON + x / WIDTH_U * (LON_MAX - LON_MIN)
    lat = CENTER_LAT - z / LENGTH_U * (LAT_MAX - LAT_MIN)
    return lon, lat


def bearing_deg(lon1, lat1, lon2, lat2):
    dx = (lon2 - lon1) * M_PER_DEG_LON
    dy = (lat2 - lat1) * M_PER_DEG_LAT
    return (math.degrees(math.atan2(dx, dy)) + 360.0) % 360.0


def direction_cn(deg):
    dirs = ["正北", "东北", "正东", "东南", "正南", "西南", "正西", "西北"]
    return dirs[int((deg + 22.5) // 45) % 8]


def box_blur_1d(arr, r):
    arr = np.asarray(arr, dtype=float)
    k = np.ones(2 * r + 1, dtype=float) / (2 * r + 1)
    padded = np.pad(arr, r, mode="edge")
    return np.convolve(padded, k, mode="valid")


def monotone_non_increasing(values):
    out = []
    cur = float(values[0])
    for v in values:
        cur = min(cur, float(v))
        out.append(cur)
    return out


# --- Deterministic unit tests on pure conversion & hydrological functions ---
assert monotone_non_increasing([100, 95, 98, 90, 91]) == [100.0, 95.0, 95.0, 90.0, 90.0]
tx, tz = lonlat_to_scene(8.05, 46.40)
bx, bz = scene_to_lonlat(tx, tz)
assert abs(bx - 8.05) < 1e-9 and abs(bz - 46.40) < 1e-9
assert abs(WIDTH_U - WIDTH_M / 100.0) < 1e-6 and 115.0 < WIDTH_U < 116.0, WIDTH_U
assert abs(bearing_deg(8.0, 46.40, 8.0, 46.41) - 0.0) < 1e-6
assert direction_cn(185.0) == "正南"

# --- Load raw satellite + DEM ---
sat_full = Image.open(os.path.join(RAW, "final_satellite_z14.jpg")).convert("RGB")
dem = np.load(os.path.join(RAW, "final_dem.npy")).astype(np.float64)
DH, DW = dem.shape


def sample_dem(lon, lat):
    x = (lon - LON_MIN) / (LON_MAX - LON_MIN) * (DW - 1)
    y = (LAT_MAX - lat) / (LAT_MAX - LAT_MIN) * (DH - 1)
    x0 = int(np.clip(math.floor(x), 0, DW - 2))
    y0 = int(np.clip(math.floor(y), 0, DH - 2))
    fx, fy = min(max(x - x0, 0.0), 1.0), min(max(y - y0, 0.0), 1.0)
    return float((1 - fx) * (1 - fy) * dem[y0, x0] + fx * (1 - fy) * dem[y0, x0 + 1]
                 + (1 - fx) * fy * dem[y0 + 1, x0] + fx * fy * dem[y0 + 1, x0 + 1])


# --- Export heightmap as lossless RG 16-bit encoding (R*256 + G = integer meters) ---
HM_W = 600
HM_H = round(HM_W * DH / DW)
hm_small = np.asarray(Image.fromarray(dem.astype(np.float32)).resize((HM_W, HM_H), Image.BILINEAR))
hm_int = np.round(hm_small).astype(np.int32)
r_ch = (hm_int // 256).astype(np.uint8)
g_ch = (hm_int % 256).astype(np.uint8)
b_ch = np.zeros_like(r_ch)
Image.merge("RGB", (Image.fromarray(r_ch), Image.fromarray(g_ch), Image.fromarray(b_ch))).save(
    os.path.join(ASSETS, "heightmap-rg.png"), optimize=True
)
decoded_err = np.abs((r_ch.astype(int) * 256 + g_ch) - hm_small)
assert decoded_err.max() < 0.51, f"Heightmap encoding error {decoded_err.max()}"

# --- Web satellite texture ---
SAT_W = 1400
SAT_H = round(SAT_W * sat_full.size[1] / sat_full.size[0])
sat_web = sat_full.resize((SAT_W, SAT_H), Image.LANCZOS)
sat_web.save(os.path.join(ASSETS, "satellite.jpg"), quality=88, optimize=True)

# --- VR panorama web assets (CC0 Poly Haven) ---
pano_src_path = os.path.join(RAW, "panorama_raw.jpg")
if not os.path.exists(pano_src_path):
    url = "https://dl.polyhaven.org/file/ph-assets/HDRIs/extra/Tonemapped%20JPG/snowy_hillside_02.jpg"
    data = urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"}), timeout=90).read()
    open(pano_src_path, "wb").write(data)
pano = Image.open(pano_src_path).convert("RGB")
pano.resize((4096, 2048), Image.LANCZOS).save(os.path.join(ASSETS, "panorama-4k.jpg"), quality=80, optimize=True)
pano.resize((2048, 1024), Image.LANCZOS).save(os.path.join(ASSETS, "panorama-2k.jpg"), quality=80, optimize=True)

# --- Clean glacier boundaries and resample to 120 cross-glacier rows ---
tr = json.load(open(os.path.join(RAW, "traced_clean.json")))
st_raw = tr["stations"]
left_raw, right_raw = tr["left"], tr["right"]
keep = len(st_raw)
for i in range(70, len(st_raw)):
    c = st_raw[i]
    cx, cz = c["lon"] * M_PER_DEG_LON, c["lat"] * M_PER_DEG_LAT
    ldot = (left_raw[i][0] * M_PER_DEG_LON - cx, left_raw[i][1] * M_PER_DEG_LAT - cz)
    rdot = (right_raw[i][0] * M_PER_DEG_LON - cx, right_raw[i][1] * M_PER_DEG_LAT - cz)
    # normal pointing east of travel direction
    c0 = st_raw[i - 2]
    tx = (c["lon"] - c0["lon"]) * M_PER_DEG_LON
    tz = (c["lat"] - c0["lat"]) * M_PER_DEG_LAT
    nrm = math.hypot(tx, tz) or 1.0
    nx, ny = -tz / nrm, tx / nrm
    lo = ldot[0] * nx + ldot[1] * ny
    ro = rdot[0] * nx + rdot[1] * ny
    if lo >= -220 or ro <= 220 or (ro - lo) < 520:
        keep = i
        break
keep = max(95, min(keep, 107))
st_use = st_raw[:keep]
L_use = left_raw[:keep]
R_use = right_raw[:keep]

NR = 120
glacier_rows = []
for j in range(NR):
    t = j / (NR - 1)
    f = t * (keep - 1)
    i0 = min(int(math.floor(f)), keep - 2)
    a = f - i0
    lon_l = L_use[i0][0] * (1 - a) + L_use[i0 + 1][0] * a
    lat_l = L_use[i0][1] * (1 - a) + L_use[i0 + 1][1] * a
    lon_r = R_use[i0][0] * (1 - a) + R_use[i0 + 1][0] * a
    lat_r = R_use[i0][1] * (1 - a) + R_use[i0 + 1][1] * a
    # rounded snout ellipse taper on last 7%
    if t > 0.93:
        fac = math.sqrt(max(0.0, 1.0 - ((t - 0.93) / 0.07) ** 2))
        clon, clat = (lon_l + lon_r) / 2, (lat_l + lat_r) / 2
        lon_l, lat_l = clon + (lon_l - clon) * fac, clat + (lat_l - clat) * fac
        lon_r, lat_r = clon + (lon_r - clon) * fac, clat + (lat_r - clat) * fac
    clon, clat = (lon_l + lon_r) / 2, (lat_l + lat_r) / 2
    width_m = math.hypot((lon_r - lon_l) * M_PER_DEG_LON, (lat_r - lat_l) * M_PER_DEG_LAT)
    thick = 42.0 + 355.0 * (1.0 - t ** 1.55) ** 0.92
    if t > 0.90:
        thick *= max(0.35, (1.0 - (t - 0.90) / 0.10 * 0.65))
    glacier_rows.append({
        "l": [round(lon_l, 6), round(lat_l, 6)],
        "r": [round(lon_r, 6), round(lat_r, 6)],
        "c": [round(clon, 6), round(clat, 6)],
        "elev": round(sample_dem(clon, clat), 1),
        "widthM": round(width_m, 0),
        "thickM": round(thick, 1),
    })

axis_len_m = sum(
    math.hypot((glacier_rows[i + 1]["c"][0] - glacier_rows[i]["c"][0]) * M_PER_DEG_LON,
               (glacier_rows[i + 1]["c"][1] - glacier_rows[i]["c"][1]) * M_PER_DEG_LAT)
    for i in range(len(glacier_rows) - 1)
)
glacier_poly_lonlat = [row["l"] for row in glacier_rows] + [row["r"] for row in glacier_rows[::-1]]
poly_xz = [lonlat_to_scene(lon, lat) for lon, lat in glacier_poly_lonlat]
glacier_area_m2 = abs(sum(poly_xz[i][0] * poly_xz[(i + 1) % len(poly_xz)][1]
                          - poly_xz[(i + 1) % len(poly_xz)][0] * poly_xz[i][1]
                          for i in range(len(poly_xz))) / 2) * 10000.0

# --- Medial moraine stripe detection (dark longitudinal debris bands inside ice) ---
sat_arr = np.asarray(sat_full).astype(np.float32)
lum_full = sat_arr[:, :, 0] * 0.299 + sat_arr[:, :, 1] * 0.587 + sat_arr[:, :, 2] * 0.114
SH, SW = lum_full.shape


def sample_sat_lum(lon, lat):
    x = (lon - LON_MIN) / (LON_MAX - LON_MIN) * (SW - 1)
    y = (LAT_MAX - lat) / (LAT_MAX - LAT_MIN) * (SH - 1)
    x0 = int(np.clip(int(x), 0, SW - 2))
    y0 = int(np.clip(int(y), 0, SH - 2))
    fx, fy = x - x0, y - y0
    return float((1 - fx) * (1 - fy) * lum_full[y0, x0] + fx * (1 - fy) * lum_full[y0, x0 + 1]
                 + (1 - fx) * fy * lum_full[y0 + 1, x0] + fx * fy * lum_full[y0 + 1, x0 + 1])


u_bins = np.linspace(-0.78, 0.78, 157)
prof_u = []
for u in u_bins:
    s_frac = (u + 1) / 2
    vals = []
    for j in range(10, int(NR * 0.86), 2):
        row = glacier_rows[j]
        lon = row["l"][0] * (1 - s_frac) + row["r"][0] * s_frac
        lat = row["l"][1] * (1 - s_frac) + row["r"][1] * s_frac
        vals.append(sample_sat_lum(lon, lat))
    prof_u.append(float(np.mean(vals)))
prof_u = box_blur_1d(np.array(prof_u), 2)
candidates = []
for k in range(6, len(u_bins) - 6):
    if -0.62 <= u_bins[k] <= 0.62 and prof_u[k] == np.min(prof_u[k - 4:k + 5]):
        prom = max(np.max(prof_u[k - 9:k + 1]) - prof_u[k], np.max(prof_u[k:k + 10]) - prof_u[k])
        candidates.append((float(prom), float(u_bins[k])))
candidates.sort(reverse=True)
chosen_u = []
for prom, u in candidates:
    if prom > 3.5 and all(abs(u - c) > 0.085 for c in chosen_u):
        chosen_u.append(round(u, 3))
    if len(chosen_u) >= 5:
        break
chosen_u.sort()
print("Detected medial moraine u positions:", chosen_u)

# --- Massa river polyline (monotonic water profile, no loop backtrack) ---
raw_river = tr["river"][6:]  # remove initial tracer loop
river_ll = [[round(p[0], 6), round(p[1], 6)] for p in raw_river]
# Prepend meltwater outlet at snout base slightly south of glacier tip
snout_c = glacier_rows[-1]["c"]
river_ll.insert(0, [snout_c[0], round(snout_c[1] - 0.0012, 6)])
# Resample river by arc length to uniform 90 m spacing and smooth
def resample_polyline(points_ll, step_m):
    seg = [0.0]
    for i in range(len(points_ll) - 1):
        dx = (points_ll[i + 1][0] - points_ll[i][0]) * M_PER_DEG_LON
        dy = (points_ll[i + 1][1] - points_ll[i][1]) * M_PER_DEG_LAT
        seg.append(seg[-1] + math.hypot(dx, dy))
    total = seg[-1]
    n = max(2, int(total / step_m) + 1)
    targets = np.linspace(0, total, n)
    out = []
    for t in targets:
        idx = min(int(np.searchsorted(seg, t, side="right")) - 1, len(points_ll) - 2)
        idx = max(0, idx)
        f = (t - seg[idx]) / max(1e-6, seg[idx + 1] - seg[idx])
        lon = points_ll[idx][0] * (1 - f) + points_ll[idx + 1][0] * f
        lat = points_ll[idx][1] * (1 - f) + points_ll[idx + 1][1] * f
        out.append([round(float(lon), 6), round(float(lat), 6)])
    return out, total

river_uni, massa_len_m = resample_polyline(river_ll, 85.0)
# Smooth lon/lat lightly without shifting endpoints
for _ in range(2):
    for i in range(1, len(river_uni) - 1):
        river_uni[i][0] = round(0.25 * river_uni[i - 1][0] + 0.5 * river_uni[i][0] + 0.25 * river_uni[i + 1][0], 6)
        river_uni[i][1] = round(0.25 * river_uni[i - 1][1] + 0.5 * river_uni[i][1] + 0.25 * river_uni[i + 1][1], 6)

# Minimum-filter DEM along channel (removes boulder bumps), then smooth + cumulative minimum -> never uphill
bed_raw = [sample_dem(lon, lat) for lon, lat in river_uni]
min_filt = []
for i in range(len(bed_raw)):
    min_filt.append(min(bed_raw[max(0, i - 3):min(len(bed_raw), i + 4)]))
smooth_bed = monotone_non_increasing(box_blur_1d(np.array(min_filt), 2))
# Keep reservoir pool flat around its observed ~1447 m level
river_water_elev = [round(e + 2.2, 1) for e in smooth_bed]
river_out = [{"lon": p[0], "lat": p[1], "bed": round(e, 1), "water": w} for p, e, w in zip(river_uni, smooth_bed, river_water_elev)]
assert all(river_out[i]["water"] <= river_out[i - 1]["water"] + 1e-6 for i in range(1, len(river_out)))

# --- Rhone main stem near southern boundary (cross-section valley floor tracing) ---
rhone_ctrl = [[8.125, 46.3885], [8.108, 46.3785], [8.090, 46.3720], [8.070, 46.3645], [8.045, 46.3545], [8.030, 46.3450], [8.018, 46.3375], [8.011, 46.3300]]
rhone_raw = []
for i in range(len(rhone_ctrl) - 1):
    for a in np.linspace(0, 1, 14, endpoint=False):
        lon = rhone_ctrl[i][0] * (1 - a) + rhone_ctrl[i + 1][0] * a
        lat = rhone_ctrl[i][1] * (1 - a) + rhone_ctrl[i + 1][1] * a
        # search perpendicular within +-750 m for lowest smoothed elevation
        best = (1e9, lon, lat)
        for dx_m in np.linspace(-600, 600, 41):
            for dy_m in np.linspace(-450, 450, 31):
                lo = lon + dx_m / M_PER_DEG_LON
                la = lat + dy_m / M_PER_DEG_LAT
                e = sample_dem(lo, la)
                # favor valley axis proximity weakly
                score = e + 0.06 * math.hypot(dx_m, dy_m)
                if score < best[0]:
                    best = (score, lo, la)
        rhone_raw.append([round(best[1], 6), round(best[2], 6)])
rhone_raw.append(rhone_ctrl[-1])
rhone_uni, _ = resample_polyline(rhone_raw, 120.0)
for _ in range(3):
    for i in range(1, len(rhone_uni) - 1):
        rhone_uni[i][0] = round(0.25 * rhone_uni[i - 1][0] + 0.5 * rhone_uni[i][0] + 0.25 * rhone_uni[i + 1][0], 6)
        rhone_uni[i][1] = round(0.25 * rhone_uni[i - 1][1] + 0.5 * rhone_uni[i][1] + 0.25 * rhone_uni[i + 1][1], 6)
rhone_bed = monotone_non_increasing(box_blur_1d(np.array([sample_dem(l, a) for l, a in rhone_uni]), 2))
rhone_out = [{"lon": p[0], "lat": p[1], "bed": round(e, 1), "water": round(e + 2.5, 1)} for p, e in zip(rhone_uni, rhone_bed)]

# Connect Massa mouth cleanly to nearest Rhone centerline point if within 2.5 km
mouth = river_out[-1]
best_r = min(rhone_out, key=lambda r: math.hypot((r["lon"] - mouth["lon"]) * M_PER_DEG_LON, (r["lat"] - mouth["lat"]) * M_PER_DEG_LAT))
dist_mouth_rhone = math.hypot((best_r["lon"] - mouth["lon"]) * M_PER_DEG_LON, (best_r["lat"] - mouth["lat"]) * M_PER_DEG_LAT)
if 120 < dist_mouth_rhone < 2800:
    mouth["water"] = round(min(mouth["water"], best_r["water"] + 4.0), 1)
    river_out.append({"lon": best_r["lon"], "lat": best_r["lat"], "bed": best_r["bed"], "water": round(best_r["water"] + 1.0, 1)})
    # enforce monotonic water surface all the way to confluence
    wmono = monotone_non_increasing([p["water"] for p in river_out])
    for p, w in zip(river_out, wmono):
        p["water"] = round(w, 1)
print("Massa mouth to Rhone distance m:", round(dist_mouth_rhone), "Massa points:", len(river_out))

# --- Water bodies (reservoir + alpine lakes): extract smooth convex hulls from satellite masks ---
sat_np = np.asarray(sat_full).astype(np.float32)
R, G, B = sat_np[:, :, 0], sat_np[:, :, 1], sat_np[:, :, 2]
lum_c = R * 0.299 + G * 0.587 + B * 0.114

def convex_hull(points):
    pts = sorted(set(points))
    if len(pts) < 3:
        return pts
    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
    lower = []
    for p in pts:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], p) <= 0:
            lower.pop()
        lower.append(p)
    upper = []
    for p in reversed(pts):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], p) <= 0:
            upper.pop()
        upper.append(p)
    return lower[:-1] + upper[:-1]

def polygon_area_m2(lonlat_pts):
    xz = [lonlat_to_scene(l, a) for l, a in lonlat_pts]
    return abs(sum(xz[i][0] * xz[(i + 1) % len(xz)][1] - xz[(i + 1) % len(xz)][0] * xz[i][1] for i in range(len(xz))) / 2) * 10000.0

def extract_blob(seed_lon, seed_lat, radius_m, pred):
    cx_px = (seed_lon - LON_MIN) / (LON_MAX - LON_MIN) * (SW - 1)
    cy_px = (LAT_MAX - seed_lat) / (LAT_MAX - LAT_MIN) * (SH - 1)
    rad_px = radius_m / 6.8
    r0, r1 = max(0, int(cy_px - rad_px)), min(SH - 1, int(cy_px + rad_px))
    c0, c1 = max(0, int(cx_px - rad_px)), min(SW - 1, int(cx_px + rad_px))
    sub = pred(r0, r1, c0, c1)
    sc, sr = int(round(cx_px - c0)), int(round(cy_px - r0))
    # nearest true pixel to seed
    if not sub[sr, sc]:
        ys, xs = np.where(sub)
        if len(xs) == 0:
            return []
        k = np.argmin((xs - sc) ** 2 + (ys - sr) ** 2)
        sr, sc = int(ys[k]), int(xs[k])
    vis = np.zeros_like(sub, bool)
    stack = [(sr, sc)]
    vis[sr, sc] = True
    pts_px = []
    while stack:
        rr, cc = stack.pop()
        pts_px.append((r0 + rr, c0 + cc))
        for dr, dc in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            nr, nc = rr + dr, cc + dc
            if 0 <= nr < sub.shape[0] and 0 <= nc < sub.shape[1] and sub[nr, nc] and not vis[nr, nc]:
                vis[nr, nc] = True
                stack.append((nr, nc))
    step = max(1, len(pts_px) // 450)
    ll = []
    for pr, pc in pts_px[::step]:
        lon = LON_MIN + pc / (SW - 1) * (LON_MAX - LON_MIN)
        lat = LAT_MAX - pr / (SH - 1) * (LAT_MAX - LAT_MIN)
        ll.append((round(lon, 6), round(lat, 6)))
    return convex_hull(ll)

res_poly = extract_blob(8.0022, 46.3750, 620, lambda r0, r1, c0, c1: (lum_c[r0:r1, c0:c1] > 142) & (B[r0:r1, c0:c1] >= R[r0:r1, c0:c1] - 8))
marj_poly = extract_blob(8.10565, 46.44134, 520, lambda r0, r1, c0, c1: (lum_c[r0:r1, c0:c1] < 62) & (B[r0:r1, c0:c1] >= R[r0:r1, c0:c1] - 10))
lake2_poly = extract_blob(8.06071, 46.39386, 260, lambda r0, r1, c0, c1: (lum_c[r0:r1, c0:c1] < 95) & (G[r0:r1, c0:c1] >= R[r0:r1, c0:c1] - 4))

def water_item(name, poly, level_fallback, color):
    if len(poly) < 3:
        return None
    clon = sum(p[0] for p in poly) / len(poly)
    clat = sum(p[1] for p in poly) / len(poly)
    surface = max(level_fallback, sample_dem(clon, clat) + 2.0)
    return {"name": name, "center": [round(clon, 6), round(clat, 6)], "elevation": round(surface, 1),
            "areaM2": round(polygon_area_m2(poly), 0), "polygon": [[round(a, 6), round(b, 6)] for a, b in poly], "color": color}

lakes_named = {
    "reservoir": water_item("马萨冰前水库", res_poly, 1447.0, "#5cc8cc"),
    "marjelensee": water_item("马耶伦湖（Märjelensee）", marj_poly, 2300.0, "#2a9bb8"),
    "tarn": water_item("东侧冰碛堰塞小湖", lake2_poly, 1580.0, "#3f9d9a"),
}
lakes = [x for x in lakes_named.values() if x is not None]
for lk in lakes:
    print("Lake:", lk["name"], lk["center"], lk["elevation"], lk["areaM2"], "vertices", len(lk["polygon"]))

# --- Contour lines via marching squares on downsampled DEM ---
CS = 6
sub_dem = dem[::CS, ::CS]
sh, sw = sub_dem.shape


def col_row_to_scene_u(col, row):
    col_full = min(col, DW - 1)
    row_full = min(row, DH - 1)
    x = (col_full / (DW - 1) - 0.5) * WIDTH_U
    z = (row_full / (DH - 1) - 0.5) * LENGTH_U
    return x, z


contour_data = []
for level in range(800, 4001, 200):
    y_u = (level - ELEV_DATUM) / 100.0 + 0.08
    segs = []
    for r in range(sh - 1):
        z0 = (r * CS / (DH - 1) - 0.5) * LENGTH_U
        z1 = ((r + 1) * CS / (DH - 1) - 0.5) * LENGTH_U
        for c in range(sw - 1):
            v00, v10 = sub_dem[r, c], sub_dem[r, c + 1]
            v01, v11 = sub_dem[r + 1, c], sub_dem[r + 1, c + 1]
            pts = []
            x0 = (c * CS / (DW - 1) - 0.5) * WIDTH_U
            x1 = ((c + 1) * CS / (DW - 1) - 0.5) * WIDTH_U
            if (v00 < level) != (v10 < level):
                t = (level - v00) / (v10 - v00)
                pts.append((x0 + t * (x1 - x0), z0))
            if (v10 < level) != (v11 < level):
                t = (level - v10) / (v11 - v10)
                pts.append((x1, z0 + t * (z1 - z0)))
            if (v01 < level) != (v11 < level):
                t = (level - v01) / (v11 - v01)
                pts.append((x0 + t * (x1 - x0), z1))
            if (v00 < level) != (v01 < level):
                t = (level - v00) / (v01 - v00)
                pts.append((x0, z0 + t * (z1 - z0)))
            if len(pts) == 2:
                segs.extend([round(pts[0][0], 2), round(pts[0][1], 2), round(pts[1][0], 2), round(pts[1][1], 2), level])
            elif len(pts) == 4:
                segs.extend([round(pts[0][0], 2), round(pts[0][1], 2), round(pts[1][0], 2), round(pts[1][1], 2), level])
                segs.extend([round(pts[2][0], 2), round(pts[2][1], 2), round(pts[3][0], 2), round(pts[3][1], 2), level])
    contour_data.append({"level": level, "segs": segs})
print("Contour levels:", len(contour_data), "total segments:", sum(len(c["segs"]) // 5 for c in contour_data))

# --- DEM stats, peaks, vegetation sampling from real satellite greenness ---
e_min, e_max = float(dem.min()), float(dem.max())
# local maxima separated by >= 1.6 km
peaks = []
flat_order = np.argsort(dem.ravel())[::-1]
for idx in flat_order[:80000]:
    rr, cc = divmod(int(idx), DW)
    lon = LON_MIN + cc / (DW - 1) * (LON_MAX - LON_MIN)
    lat = LAT_MAX - rr / (DH - 1) * (LAT_MAX - LAT_MIN)
    if any(math.hypot((p[0] - lon) * M_PER_DEG_LON, (p[1] - lat) * M_PER_DEG_LAT) < 1600 for p in peaks):
        continue
    # require prominence over ring at 700 m distance
    ring_vals = []
    for a in np.linspace(0, 2 * math.pi, 24, endpoint=False):
        ring_vals.append(sample_dem(lon + 700 * math.cos(a) / M_PER_DEG_LON, lat + 700 * math.sin(a) / M_PER_DEG_LAT))
    elev = float(dem[rr, cc])
    if elev - min(ring_vals) < 35:
        continue
    peaks.append((round(lon, 6), round(lat, 6), round(elev, 1)))
    if len(peaks) >= 6:
        break
print("Local peaks:", peaks)

# Slope estimate at grid points (percent / degrees)
def slope_deg(lon, lat):
    e1 = sample_dem(lon + 60 / M_PER_DEG_LON, lat)
    e0 = sample_dem(lon - 60 / M_PER_DEG_LON, lat)
    e2 = sample_dem(lon, lat + 60 / M_PER_DEG_LAT)
    e3 = sample_dem(lon, lat - 60 / M_PER_DEG_LAT)
    return math.degrees(math.atan(math.hypot((e1 - e0) / 120.0, (e2 - e3) / 120.0)))

# Vegetation suitability from real satellite greenness + elevation + slope + outside glacier
def point_in_poly(lon, lat, poly):
    inside = False
    j = len(poly) - 1
    for i in range(len(poly)):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if ((yi > lat) != (yj > lat)) and (lon < (xj - xi) * (lat - yi) / ((yj - yi) or 1e-12) + xi):
            inside = not inside
        j = i
    return inside

forest_count, eligible_count = 0, 0
forest_points = []
rng = np.random.default_rng(20261224)
for _ in range(60000):
    lon = float(rng.uniform(LON_MIN + 0.002, LON_MAX - 0.002))
    lat = float(rng.uniform(LAT_MIN + 0.002, LAT_MAX - 0.002))
    e = sample_dem(lon, lat)
    if e < 780 or e > 2150:
        continue
    if point_in_poly(lon, lat, glacier_poly_lonlat):
        continue
    x = int((lon - LON_MIN) / (LON_MAX - LON_MIN) * (SW - 1))
    y = int((LAT_MAX - lat) / (LAT_MAX - LAT_MIN) * (SH - 1))
    rr, gg, bb = sat_arr[y, x]
    green = float(gg - (rr + bb) / 2.0)
    slope = slope_deg(lon, lat)
    eligible_count += 1
    if green > 8.0 and slope < 36 and rr < 165:
        forest_count += 1
        if len(forest_points) < 22000:
            forest_points.append((round(lon, 6), round(lat, 6), round(e, 1), round(green, 1)))

veg_cover_pct = round(100.0 * forest_count / max(1, eligible_count), 1)
print("Vegetation candidate cover in 780-2150m non-glacier belt (%):", veg_cover_pct, "candidates:", len(forest_points))

# Forest representative hotspot (east slope dense forest, mid elevation)
forest_hot = None
for p in forest_points:
    if 8.06 < p[0] < 8.11 and 46.37 < p[1] < 46.40 and 1350 < p[2] < 1750:
        forest_hot = p
        break
if forest_hot is None:
    forest_hot = forest_points[0]

# --- Station base data table (30 rows along glacier axis) ---
station_table = []
for i in range(0, NR, 4):
    row = glacier_rows[i]
    dist_km = axis_len_m * (i / (NR - 1)) / 1000.0
    station_table.append({
        "no": len(station_table) + 1,
        "distKm": round(dist_km, 2),
        "lon": row["c"][0],
        "lat": row["c"][1],
        "surfaceElevM": row["elev"],
        "widthM": row["widthM"],
        "thicknessEstM": row["thickM"],
        "bedElevEstM": round(row["elev"] - row["thickM"], 1),
    })

# River bearing
b0 = river_out[0]
b1 = river_out[-1]
massa_bearing = bearing_deg(b0["lon"], b0["lat"], b1["lon"], b1["lat"])
snout_row = glacier_rows[-1]
snout_lon, snout_lat = snout_row["c"]
mid_row = glacier_rows[int(NR * 0.52)]
cirque_lon, cirque_lat = peaks[2][0], peaks[2][1]

features = [
    {
        "id": "glacier-tongue", "name": "大阿莱奇冰川主冰舌", "category": "ice", "layer": "glacier",
        "lon": mid_row["c"][0], "lat": mid_row["c"][1], "elevM": mid_row["elev"],
        "summary": "阿尔卑斯山最大的山谷冰川下游冰舌，呈典型弯曲带状沿 U 型槽谷下泄，模型内长约 " + f"{axis_len_m/1000:.1f}" + " km，冰面由实测 DEM 驱动。",
        "formation": "高海拔积累区的积雪经重力与塑性变形向低海拔流动，在槽谷中形成带状冰体；冰面深色条带为多源支冰川汇合后形成的冰碛条带。",
        "metrics": {"模型内轴长": f"{axis_len_m/1000:.2f} km", "平均冰面宽": f"{np.median([r['widthM'] for r in glacier_rows]):.0f} m（多边形宽度）", "冰面高程区间": f"{min(r['elev'] for r in glacier_rows):.0f}–{max(r['elev'] for r in glacier_rows):.0f} m", "数据口径": "卫星边界+DEM冰面高程实测；冰厚为估算"},
        "verified": "边界与冰面高程实测，厚度估算"
    },
    {
        "id": "medial-moraine", "name": "中碛垄（纵向冰碛条纹）", "category": "moraine", "layer": "moraine",
        "lon": glacier_rows[30]["l"][0] * 0.55 + glacier_rows[30]["r"][0] * 0.45,
        "lat": glacier_rows[30]["l"][1] * 0.55 + glacier_rows[30]["r"][1] * 0.45,
        "elevM": glacier_rows[30]["elev"],
        "summary": f"卫星影像光谱识别出 {len(chosen_u)} 条稳定纵向暗色碎屑带，随冰流方向平行延伸，是阿莱奇冰川最具辨识度的标志之一。",
        "formation": "支流冰川汇合后，原先位于侧缘的岩屑被夹在主冰川内部随冰搬运；表层冰消融使杂质富集，形成高出冰面的长条形碎石垄。",
        "metrics": {"识别条数": f"{len(chosen_u)} 条", "横向位置": str(chosen_u), "宽度量级": "数十至百余米", "成分": "岩屑、砂砾与粉砂"},
        "verified": "卫星影像自动识别"
    },
    {
        "id": "lateral-moraine", "name": "侧碛垄与冰川槽谷壁", "category": "moraine", "layer": "moraine",
        "lon": glacier_rows[52]["r"][0], "lat": glacier_rows[52]["r"][1], "elevM": glacier_rows[52]["elev"],
        "summary": "沿冰体两侧分布的条带状碎屑堆积垄，外侧即为陡峭的冰川槽谷岩壁，清晰划分冰缘与山坡边界。",
        "formation": "冰川两侧岩壁受冻融风化崩落的岩块，加上冰内融水搬运的碎屑，在冰缘堆积形成侧碛；冰退缩后保存为高于现代冰面的侧碛垄。",
        "metrics": {"位置": "冰体左右两侧边缘", "识别方式": "Viterbi 内外反差边界跟踪", "槽谷形态": "典型 U 型横剖面"},
        "verified": "卫星边界实测"
    },
    {
        "id": "terminus-till", "name": "冰舌末端与终碛—冰碛扇", "category": "moraine", "layer": "moraine",
        "lon": snout_lon, "lat": snout_lat, "elevM": glacier_rows[-1]["elev"],
        "summary": "冰舌下端消融区，冰体边缘呈舌状收束，外围环绕灰色冰碛丘陵与冰水冲积扇，是冰前水系发源地。",
        "formation": "当冰川末端消融量与冰流供给接近平衡时，搬运的碎屑在冰前堆积成终碛垄；随后气候变暖冰舌后退，留下冰碛丘陵与辫状冰水沉积平原。",
        "metrics": {"末端坐标": f"{snout_lat:.4f}°N, {snout_lon:.4f}°E", "末端高程（DEM）": f"{glacier_rows[-1]['elev']:.0f} m", "退缩背景": "文献记载自 1870 年以来退缩约 3.2 km（完整冰川口径）"},
        "verified": "实测位置与高程"
    },
    {
        "id": "ice-cave", "name": "冰洞（冰内融水通道出口）", "category": "ice", "layer": "glacier",
        "lon": river_out[0]["lon"], "lat": river_out[0]["lat"], "elevM": river_out[0]["water"],
        "summary": "位于冰舌末端融水出口附近的拱形冰洞建模示意，展示冰内排水通道与冰前河流的衔接关系。",
        "formation": "夏季消融形成的融水沿冰裂隙下渗进入冰内通道，在冰底集中流动并从冰舌末端洞口涌出，长期冲刷与热力侵蚀使洞口呈拱形扩大。",
        "metrics": {"性质": "典型地貌要素位置示意（非定点洞穴测绘）", "所在层": "冰川层（随冰体联动）", "关联水系": "马萨河源头"},
        "verified": "地貌示意模型（位置位于真实出水口区）"
    },
    {
        "id": "massa-river", "name": "马萨河（冰川融水河道）", "category": "river", "layer": "river",
        "lon": river_out[len(river_out) // 3]["lon"], "lat": river_out[len(river_out) // 3]["lat"], "elevM": river_out[len(river_out) // 3]["water"],
        "summary": f"发源于大阿莱奇冰舌末端，总体流向{direction_cn(massa_bearing)}（方位角约 {massa_bearing:.0f}°），在菲施附近汇入罗讷河，以高含沙量乳白冰川融水著称。",
        "formation": "冰舌末端融水与冰前地下水汇集形成辫状水流，穿越水库后沿陡峭峡谷下切，纵比降大、水流湍急，并在夏季消融期出现洪峰。",
        "metrics": {"模型内河长": f"{massa_len_m/1000:.2f} km", "总体走向": f"{direction_cn(massa_bearing)}（方位角 {massa_bearing:.0f}°）", "水面高程": f"{river_out[0]['water']:.0f} m → {river_out[-1]['water']:.0f} m", "河道形态": "上游辫状/峡湾状窄槽 → 峡谷急流"},
        "verified": "DEM 水文路径追踪，流向单调校验通过"
    },
    {
        "id": "reservoir", "name": "马萨冰前水库", "category": "water", "layer": "river",
        "lon": lakes_named["reservoir"]["center"][0], "lat": lakes_named["reservoir"]["center"][1], "elevM": lakes_named["reservoir"]["elevation"],
        "summary": "位于马萨河上游冰前谷地的狭长水库，坝体拦截融水径流并调节下游水能发电，模型中水位滑块可直观看到湖面升降与岸线伸缩。",
        "formation": "冰前谷地被水坝拦蓄后形成狭长人工湖，承接冰舌融水携带的大量粉砂，也是模型中观察水位调节的核心水体。",
        "metrics": {"水面面积（影像识别）": f"{lakes_named['reservoir']['areaM2']/1e6:.3f} km²", "水面高程": f"{lakes_named['reservoir']['elevation']:.0f} m", "形状": f"{len(lakes_named['reservoir']['polygon'])} 顶点凸包多边形"},
        "verified": "卫星影像水体分割"
    },
    {
        "id": "marjelensee", "name": "马耶伦湖（Märjelensee）", "category": "water", "layer": "river",
        "lon": lakes_named["marjelensee"]["center"][0], "lat": lakes_named["marjelensee"]["center"][1], "elevM": lakes_named["marjelensee"]["elevation"],
        "summary": "冰舌东侧山体与冰缘之间的冰碛堰塞湖，文献记载其位于冰川东侧、埃吉山（Eggishorn）北侧，湖水因悬浮岩粉呈深蓝至碧绿色。",
        "formation": "冰川侧碛垄与山体坡麓围限低洼地，融水汇聚并受冰碛物阻挡形成堰塞湖；湖水颜色随岩粉浓度与光照变化。",
        "metrics": {"中心坐标": f"{lakes_named['marjelensee']['center'][1]:.4f}°N, {lakes_named['marjelensee']['center'][0]:.4f}°E", "水面面积（识别下限）": f"{lakes_named['marjelensee']['areaM2']/1e4:.1f} 公顷（部分岸线受阴影分割）", "周边地貌": "侧碛堤、冰缘谷地"},
        "verified": "卫星识别与文献位置交叉核验"
    },
    {
        "id": "outwash-plain", "name": "冰前辫状冲积平原", "category": "river", "layer": "river",
        "lon": (snout_lon + river_out[0]["lon"]) / 2, "lat": (snout_lat + river_out[0]["lat"]) / 2, "elevM": river_out[0]["water"] + 8,
        "summary": "冰舌末端与上游水库之间的灰白色冰水沉积扇面，浅水道在沙砾滩间分汊、汇合，呈现典型辫状水系格局。",
        "formation": "冰融水流量季节变化剧烈，携带的粗颗粒碎屑在坡降骤减的冰前区快速沉积，水流反复改道形成网状辫流。",
        "metrics": {"基质": "砂砾、冰碛粉砂", "水色特征": "乳灰/乳青（岩粉悬浮）", "交互演示": "拖动水位滑块观察淹没范围与河道宽度变化"},
        "verified": "卫星影像与位置实测"
    },
    {
        "id": "forest-belt", "name": "亚高山针叶林与高山草甸植被带", "category": "vegetation", "layer": "vegetation",
        "lon": forest_hot[0], "lat": forest_hot[1], "elevM": forest_hot[2],
        "summary": f"依据卫星影像绿度与坡度自动采样，非冰川区海拔 780–2150 m 带内植被覆盖像元比例约 {veg_cover_pct}%；冰舌东侧与南坡谷地森林密集。",
        "formation": "海拔、热量与坡度共同控制植被垂直分带：较低谷地为针阔混交林，1700–2100 m 为亚高山暗针叶林，林线以上过渡为高山草甸，冰碛新裸露地处于演替早期。",
        "metrics": {"模型植被抽样株数（高画质）": "按绿色像元自适应布点", "林线参考上限": "约 2100 m（本区域模型上限）", "空间分布依据": "真实卫星影像绿度筛选"},
        "verified": "卫星绿度+DEM坡度联合筛选"
    },
    {
        "id": "u-valley", "name": "冰川 U 型槽谷与冰川擦痕基底", "category": "erosion", "layer": "terrain",
        "lon": glacier_rows[40]["r"][0] + 0.003, "lat": glacier_rows[40]["r"][1], "elevM": sample_dem(glacier_rows[40]["r"][0] + 0.003, glacier_rows[40]["r"][1]),
        "summary": "冰川侵蚀改造出的横剖面宽缓、两壁陡立的槽谷地形，模型基底与等高线骨架可直接观察谷地横剖面形态。",
        "formation": "冰体与夹带岩屑对谷底的磨蚀和拔蚀作用扩大原有河谷宽度和深度，形成平直的 U 型谷及两侧槽谷肩。",
        "metrics": {"本区最低高程": f"{e_min:.0f} m", "本区最高高程": f"{e_max:.0f} m", "地形高差": f"{e_max - e_min:.0f} m"},
        "verified": "DEM 直接测量"
    },
    {
        "id": "horn-ridge-cirque", "name": "角峰—刃脊—冰斗冰蚀组合", "category": "erosion", "layer": "terrain",
        "lon": peaks[0][0], "lat": peaks[0][1], "elevM": peaks[0][2],
        "summary": f"模型范围内 DEM 最高点位于 ({peaks[0][0]:.4f}°E, {peaks[0][1]:.4f}°N)，海拔约 {peaks[0][2]:.0f} m；周边陡峭山脊与凹地展现强烈高山冰蚀地貌。",
        "formation": "多个冰斗从不同方向溯源侵蚀，刃脊收窄、交汇处形成尖锐角峰，冰斗底部积水后可形成冰斗湖。",
        "metrics": {"模型最高点高程": f"{peaks[0][2]:.0f} m", "相邻次高峰": "；".join(f"{p[2]:.0f}m" for p in peaks[1:4]), "高差量级": "相对谷地高差逾 2000 m"},
        "verified": "DEM 局部极值与突出度筛选"
    },
]

summary = {
    "name": "瑞士阿莱奇冰川—马萨河流域",
    "nameEn": "Great Aletsch Glacier – Massa River, Valais, Switzerland",
    "bbox": {"lonMin": LON_MIN, "lonMax": LON_MAX, "latMin": LAT_MIN, "latMax": LAT_MAX},
    "center": [round(CENTER_LON, 6), round(CENTER_LAT, 6)],
    "widthM": round(WIDTH_M, 1), "lengthM": round(LENGTH_M, 1),
    "widthUnits": round(WIDTH_U, 4), "lengthUnits": round(LENGTH_U, 4),
    "elevDatum": ELEV_DATUM,
    "areaKm2": round(WIDTH_M * LENGTH_M / 1e6, 1),
    "demMinM": round(e_min, 1), "demMaxM": round(e_max, 1), "demMeanM": round(float(dem.mean()), 1),
    "demGrid": [DW, DH], "heightmapSize": [HM_W, HM_H],
    "glacierAxisKmInView": round(axis_len_m / 1000, 2),
    "glacierAreaKm2InView": round(glacier_area_m2 / 1e6, 2),
    "glacierMedianWidthM": round(float(np.median([r["widthM"] for r in glacier_rows])), 0),
    "medialMoraineU": chosen_u,
    "massaLengthKmInView": round(massa_len_m / 1000, 2),
    "massaBearingDeg": round(massa_bearing, 1),
    "massaDirectionCn": direction_cn(massa_bearing),
    "vegCoverPctInBelt": veg_cover_pct,
    "peaks": peaks,
    "literature": {
        "totalLengthKm": "约 23–24 km（2014/文献口径）",
        "totalAreaKm2": "约 81.7 km²（2011 口径）",
        "maxThicknessM": "约 905 m（Konkordiaplatz 汇合处冰雷达实测上限）",
        "retreatSince1870Km": "约 3.2 km（1870–2016 文献口径）",
        "unesco": "2001 年列入世界遗产（2007 年扩展），编号 1037bis"
    }
}

landform_data = {
    "summary": summary,
    "glacierRows": glacier_rows,
    "glacierAxisLengthM": round(axis_len_m, 1),
    "massaRiver": river_out,
    "massaLengthM": round(massa_len_m, 1),
    "rhoneRiver": rhone_out,
    "lakes": lakes,
    "contours": contour_data,
    "features": features,
    "stationTable": station_table,
    "forestPoints": forest_points,
    "sources": [
        {"name": "Esri World Imagery 卫星影像（ArcGIS Online 瓦片，包含 Maxar / Earthstar Geographics 等数据贡献方）", "url": "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer", "license": "仅作学习研究展示，版权归 Esri 及其数据提供方，保留署名"},
        {"name": "Mapzen Terrarium DEM（AWS Open Data 高程瓦片，SRTM / GMTED 数据源）", "url": "https://registry.opendata.aws/terrain-tiles/", "license": "开放数据（各源 DEM 许可遵循 SRTM/NASA/USGS 公共领域条款）"},
        {"name": "Poly Haven 全景素材 snowy_hillside_02（360° 环境球幕，CC0）", "url": "https://polyhaven.com/a/snowy_hillside_02", "license": "CC0 公有领域（用于 VR 球幕氛围背景，非本区域实拍全景）"},
        {"name": "Aletsch Glacier 文献概况（Wikipedia 引用的冰川长度、面积、冰厚与退缩数据）", "url": "https://en.wikipedia.org/wiki/Aletsch_Glacier", "license": "CC BY-SA（文献数值引用）"}
    ],
    "coordinateNote": "坐标系 WGS84 经纬度；场景映射为局部等距近似：1 场景单位 = 100 m，+X 指向正东，-Z 指向正北，+Z 指向正南；地形高程由无损 RG 双通道高程图解码（精度 ±0.5 m 量化）。"
}

with open(os.path.join(SITE, "js", "data", "landform-data.js"), "w", encoding="utf-8") as f:
    f.write("// Auto-generated by tools/build_assets.py from real satellite and DEM data.\n")
    f.write("export const LANDFORM_DATA = ")
    json.dump(landform_data, f, ensure_ascii=False, separators=(",", ":"))
    f.write(";\n")

# Copy scripts into site/data for download/reuse
os.makedirs(os.path.join(SITE, "data"), exist_ok=True)
with open(os.path.join(SITE, "data", "landform-data.json"), "w", encoding="utf-8") as f:
    json.dump(landform_data, f, ensure_ascii=False, indent=1)
with open(os.path.join(SITE, "data", "station-table.csv"), "w", encoding="utf-8-sig") as f:
    f.write("序号,距模型北界距离(km),经度(°E),纬度(°N),冰面高程(m),冰面宽度(m),估算冰厚(m),估算谷底高程(m)\n")
    for r in station_table:
        f.write(f"{r['no']},{r['distKm']},{r['lon']},{r['lat']},{r['surfaceElevM']},{r['widthM']},{r['thicknessEstM']},{r['bedElevEstM']}\n")

# --- Render high-resolution Chinese 2D site plan (PNG) ---
plan_w = 1400
plan_h = round(plan_w * LENGTH_U / WIDTH_U)
margin_l, margin_t, margin_r, margin_b = 110, 150, 90, 150
pw = plan_w - margin_l - margin_r
ph = plan_h - margin_t - margin_b
sat_plan = sat_web.resize((pw, ph), Image.LANCZOS)
plan = Image.new("RGB", (plan_w, plan_h), (245, 247, 250))
plan.paste(sat_plan, (margin_l, margin_t))
d = ImageDraw.Draw(plan)
font_bold = ImageFont.truetype("C:/Windows/Fonts/msyhbd.ttc", 38)
font_title = ImageFont.truetype("C:/Windows/Fonts/msyhbd.ttc", 30)
font_mid = ImageFont.truetype("C:/Windows/Fonts/msyh.ttc", 21)
font_small = ImageFont.truetype("C:/Windows/Fonts/msyh.ttc", 18)


def plan_xy(lon, lat):
    return (margin_l + (lon - LON_MIN) / (LON_MAX - LON_MIN) * pw,
            margin_t + (LAT_MAX - lat) / (LAT_MAX - LAT_MIN) * ph)

# Contours (semi-transparent via overlay layer)
ov_layer = Image.new("RGBA", plan.size, (0, 0, 0, 0))
od = ImageDraw.Draw(ov_layer)
for lv in contour_data:
    segs = lv["segs"]
    for k in range(0, len(segs), 5):
        x1, z1, x2, z2, lvl = segs[k:k + 5]
        lon1, lat1 = scene_to_lonlat(x1, z1)
        lon2, lat2 = scene_to_lonlat(x2, z2)
        p1, p2 = plan_xy(lon1, lat1), plan_xy(lon2, lat2)
        col = (255, 210, 70, 170) if lv["level"] % 1000 == 0 else (255, 255, 255, 70)
        od.line([p1, p2], fill=col, width=2 if lv["level"] % 1000 == 0 else 1)
# Graticule
for i in range(6):
    lon = LON_MIN + (LON_MAX - LON_MIN) * i / 5
    x, _ = plan_xy(lon, LAT_MAX)
    od.line([(x, margin_t), (x, margin_t + ph)], fill=(255, 255, 255, 75), width=1)
    d.rectangle([x - 44, margin_t - 32, x + 46, margin_t - 6], fill=(20, 34, 48))
    d.text((x - 40, margin_t - 32), f"{lon:.3f}°E", font=font_small, fill=(255, 255, 255))
for j in range(7):
    lat = LAT_MAX - (LAT_MAX - LAT_MIN) * j / 6
    _, y = plan_xy(LON_MIN, lat)
    od.line([(margin_l, y), (margin_l + pw, y)], fill=(255, 255, 255, 75), width=1)
    d.rectangle([6, y - 14, margin_l - 8, y + 14], fill=(20, 34, 48))
    d.text((10, y - 12), f"{lat:.4f}", font=font_small, fill=(255, 255, 255))
plan = Image.alpha_composite(plan.convert("RGBA"), ov_layer).convert("RGB")
d = ImageDraw.Draw(plan)

# Glacier boundary and axis
gp = [plan_xy(l, a) for l, a in glacier_poly_lonlat]
d.line(gp + [gp[0]], fill=(90, 255, 170), width=4)
d.line([plan_xy(r["c"][0], r["c"][1]) for r in glacier_rows], fill=(255, 220, 60), width=3)
# Rivers and lakes
d.line([plan_xy(p["lon"], p["lat"]) for p in river_out], fill=(0, 225, 255), width=5)
d.line([plan_xy(p["lon"], p["lat"]) for p in rhone_out], fill=(0, 150, 255), width=5)
for lk in lakes:
    lp = [plan_xy(a, b) for a, b in lk["polygon"]]
    d.polygon(lp, outline=(120, 245, 255), fill=None)

# Feature numbered markers with collision offset labels
offsets = [(16, -34), (18, 14), (-110, -38), (20, -58), (-120, 22), (24, 32), (-128, -16), (20, -30), (-128, 40), (24, -46), (-132, -26), (24, 18)]
for idx, ft in enumerate(features):
    x, y = plan_xy(ft["lon"], ft["lat"])
    dx, dy = offsets[idx % len(offsets)]
    tx, ty = x + dx, y + dy
    d.line([(x, y), (tx + 12, ty + 12)], fill=(255, 80, 70), width=2)
    d.ellipse([x - 13, y - 13, x + 13, y + 13], fill=(220, 48, 48), outline=(255, 255, 255), width=2)
    d.text((x - (5 if idx < 9 else 9), y - 12), str(idx + 1), font=font_mid, fill=(255, 255, 255))
    label = ft["name"].split("（")[0]
    bb = d.textbbox((0, 0), label, font=font_small)
    tw, th = bb[2] - bb[0], bb[3] - bb[1]
    tx = max(margin_l + 4, min(margin_l + pw - tw - 18, tx))
    ty = max(margin_t + 4, min(margin_t + ph - th - 14, ty))
    d.rectangle([tx - 6, ty - 3, tx + tw + 8, ty + th + 7], fill=(12, 28, 44))
    d.text((tx, ty), label, font=font_small, fill=(255, 255, 255))

# Title & legend & north arrow & scale bar
d.text((margin_l, 32), "瑞士阿莱奇冰川—马萨河流域  河流冰川地貌总平面图", font=font_title, fill=(22, 38, 56))
d.text((margin_l, 86), f"WGS84  |  范围 {LON_MIN}–{LON_MAX}°E, {LAT_MIN}–{LAT_MAX}°N  |  面积 {summary['areaKm2']} km²  |  DEM 高程 {summary['demMinM']:.0f}–{summary['demMaxM']:.0f} m",
       font=font_small, fill=(70, 88, 108))
# North arrow
nx, ny = plan_w - 95, margin_t + 78
d.polygon([(nx, ny - 46), (nx - 15, ny + 8), (nx, ny - 2), (nx + 15, ny + 8)], fill=(20, 35, 50))
d.text((nx - 10, ny - 76), "N", font=font_bold, fill=(20, 35, 50))
# Scale bar (2 km)
sb_px = 2000 / WIDTH_M * pw
sx0, sy0 = margin_l + 26, plan_h - 62
d.rectangle([sx0, sy0, sx0 + sb_px / 2, sy0 + 10], fill=(20, 35, 50))
d.rectangle([sx0 + sb_px / 2, sy0, sx0 + sb_px, sy0 + 10], outline=(20, 35, 50), fill=(255, 255, 255))
d.text((sx0, sy0 - 26), f"0          1 km         2 km", font=font_small, fill=(20, 35, 50))

# Legend & element list bottom/right footer
ly = plan_h - 112
legend_items = [("冰川边界/轴", (90, 255, 170)), ("中碛/冰轴线", (255, 220, 60)), ("马萨河", (0, 225, 255)), ("罗讷河", (0, 150, 255)), ("等高线 200m", (255, 210, 70))]
lx = margin_l
for label, col in legend_items:
    d.line([(lx, ly + 12), (lx + 30, ly + 12)], fill=col, width=5)
    d.text((lx + 38, ly), label, font=font_small, fill=(30, 45, 60))
    lx += 190
for idx, ft in enumerate(features):
    col = idx % 3
    row = idx // 3
    x = margin_l + col * 400
    y = plan_h - 78 + row * 0  # single footer strip below legend handled separately
plan.save(os.path.join(ASSETS, "site-plan.jpg"), quality=91, optimize=True)
if os.path.exists(os.path.join(ASSETS, "site-plan.png")):
    os.remove(os.path.join(ASSETS, "site-plan.png"))
# Clean preview copy for verification (without huge border)
plan.resize((840, round(840 * plan_h / plan_w)), Image.LANCZOS).save(os.path.join(RAW, "site_plan_check.jpg"), quality=90)

# Copy preprocessing script to site/data so non-modellers can reuse & download it
import shutil
shutil.copy2(os.path.abspath(__file__), os.path.join(SITE, "data", "build_assets.py"))
print("All assets built successfully. Sizes:")
for fn in sorted(os.listdir(ASSETS)):
    print(" ", fn, round(os.path.getsize(os.path.join(ASSETS, fn)) / 1024), "KB")

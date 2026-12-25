# -*- coding: utf-8 -*-
"""NFS Garage local server (pure Python standard library, no extra dependencies).

Run:  python server.py [--port 47800] [--no-browser]
"""
from __future__ import annotations

import argparse
import base64
import copy
import hashlib
import datetime
import json
import math
import mimetypes
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
import traceback
import urllib.parse
import uuid
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import scanner
from materials import (convert_texture, convert_derived, derive_glass, ensure_carbon_texture, CARBON_SRC,
                       normalize_glass_colors, derive_light_emit, derive_interior_emit, derive_alpha_tile,
                       derive_carbon_texture, CARBON_FINISH_DEFAULTS, CARBON_FINISHES, CARBON_WEAVES)
from scanner import derive_outer

# When packaged as a PyInstaller executable, bundled read-only assets live in sys._MEIPASS
# while workspace.txt / configs / exports / cache stay next to the .exe so the folder is portable.
FROZEN = bool(getattr(sys, "frozen", False))
PROGRAM_DIR = Path(sys.executable).resolve().parent if FROZEN else Path(__file__).resolve().parent
BUNDLE_DIR = Path(getattr(sys, "_MEIPASS", str(PROGRAM_DIR))) if FROZEN else PROGRAM_DIR
DEFAULT_WORKSPACE = PROGRAM_DIR.parent
WORKSPACE = DEFAULT_WORKSPACE
PREFERRED_BLENDER = None
APP_DIR = (BUNDLE_DIR / "app") if (BUNDLE_DIR / "app").is_dir() else (PROGRAM_DIR / "app")
BLENDER_SCRIPT = (BUNDLE_DIR / "blender" / "import_car.py")
if not BLENDER_SCRIPT.is_file():
    BLENDER_SCRIPT = PROGRAM_DIR / "blender" / "import_car.py"
CONFIG_DIR = PROGRAM_DIR / "configs"
EXPORT_DIR = PROGRAM_DIR / "exports"
CACHE_DIR = PROGRAM_DIR / "cache"
TEX_CACHE = CACHE_DIR / "tex"

for d in (CONFIG_DIR, EXPORT_DIR, CACHE_DIR, TEX_CACHE):
    d.mkdir(parents=True, exist_ok=True)

STATE = {"manifests": {}, "cars": [], "indexedAt": None, "indexError": None}
STATE_LOCK = threading.RLock()
PRESET_LOCK = threading.Lock()
ANIM_OV_FILE = CONFIG_DIR / "anim_overrides.json"
ANIM_OV_LOCK = threading.Lock()
JOBS = {}
JOBS_LOCK = threading.Lock()

SLOT_DEFAULT_LABELS = scanner.SLOT_LABELS
SIDE_BLENDER = None


def _workspace_file():
    return PROGRAM_DIR / "workspace.txt"


def _resolve_rel(raw):
    raw = (raw or "").strip()
    if not raw:
        return None
    p = Path(os.path.expandvars(raw)).expanduser()
    if not p.is_absolute():
        p = PROGRAM_DIR / p
    return p.resolve()


def _read_saved_workspace():
    wf = _workspace_file()
    if not wf.is_file():
        return None, None
    try:
        for line in wf.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                return _resolve_rel(line), line
    except OSError:
        pass
    return None, None


def save_workspace_choice(path):
    wf = _workspace_file()
    try:
        txt = ("# NFS Garage 资源目录（首次启动时选择；可改为相对本程序的路径，也可用 --workspace / NFS_WORKSPACE 覆盖）\n"
               + str(Path(path).resolve()) + "\n")
        tmp = wf.with_suffix(".tmp")
        tmp.write_text(txt, encoding="utf-8")
        os.replace(tmp, wf)
        return True
    except OSError:
        return False


def _workspace_looks_right(p):
    try:
        p = Path(p)
        if not p.is_dir():
            return False
        if (p / "Common").is_dir():
            return True
        return bool(scanner.discover_cars(p))
    except Exception:
        return False


def resolve_workspace(cli_value=None):
    """Resolve the resource workspace directory (portable, no hard-coded absolute paths).

    Priority: --workspace CLI > NFS_WORKSPACE env > workspace.txt next to server.py/exe > parent dir.
    Relative paths (CLI / env / file) are resolved against the program directory.
    """
    raw = (cli_value or "").strip() or (os.environ.get("NFS_WORKSPACE") or "").strip()
    if raw:
        return _resolve_rel(raw)
    p, _raw = _read_saved_workspace()
    if p is not None:
        return p
    return DEFAULT_WORKSPACE.resolve()


def _prompt_workspace_gui(reason, initial=None):
    try:
        import tkinter as tk
        from tkinter import filedialog, messagebox
    except Exception:
        return None
    try:
        root = tk.Tk()
        root.withdraw()
        try:
            root.attributes("-topmost", True)
        except Exception:
            pass
        if reason:
            messagebox.showinfo("NFS Garage", reason, parent=root)
        start = None
        if initial:
            try:
                if Path(initial).is_dir():
                    start = str(Path(initial))
            except OSError:
                pass
        if not start:
            cand = PROGRAM_DIR.parent
            start = str(cand if cand.is_dir() else Path.home())
        while True:
            d = filedialog.askdirectory(parent=root, mustexist=True, initialdir=start,
                                        title="选择 NFS 资源目录（包含 Common 与各车辆文件夹）")
            if not d:
                root.destroy()
                return False  # user cancelled the folder dialog
            d = Path(d).resolve()
            if _workspace_looks_right(d):
                root.destroy()
                return d
            if messagebox.askyesno("NFS Garage",
                                   "所选目录下没有找到 Common 文件夹或车辆资源：\n%s\n\n仍要使用这个目录吗？" % d,
                                   parent=root):
                root.destroy()
                return d
            start = str(d)
    except Exception:
        return None


def _prompt_workspace_console(initial=None):
    print("\n[首次启动] 需要指定 NFS 资源目录（包含 Common 与各车辆文件夹）。")
    print("也可以直接回车使用默认目录：", initial or DEFAULT_WORKSPACE)
    try:
        raw = input("资源目录路径: ").strip().strip('"')
    except (EOFError, KeyboardInterrupt):
        return None
    if not raw:
        return Path(initial or DEFAULT_WORKSPACE)
    return _resolve_rel(raw)


def choose_workspace(initial=None, reason=None, allow_gui=True):
    """Ask the user for the resource folder and persist it to workspace.txt."""
    d = None
    if allow_gui and os.name == "nt":
        d = _prompt_workspace_gui(reason, initial)
        if d is False:
            return None  # cancelled in the folder dialog; do not fall back to console input
    if d is None:
        if reason:
            print("\n" + reason)
        d = _prompt_workspace_console(initial)
    if d is not None:
        d = Path(d).resolve()
        save_workspace_choice(d)
        print("[garage] 资源目录已保存:", d, "->", _workspace_file())
    return d


# ---------------------------------------------------------------------------
# Library index / manifests
# ---------------------------------------------------------------------------
def reindex():
    t0 = time.time()
    cars = scanner.discover_cars(WORKSPACE)
    manifests = {}
    out_cars = []
    for c in cars:
        try:
            m = scanner.build_manifest(c, WORKSPACE)
            manifests[c["id"]] = m
            out_cars.append(_car_summary(c, m))
        except Exception:
            traceback.print_exc()
            out_cars.append(dict(c, stats=None, error="索引失败"))
    with STATE_LOCK:
        STATE["manifests"] = manifests
        STATE["cars"] = out_cars
        STATE["indexedAt"] = datetime.datetime.now().isoformat(timespec="seconds")
        STATE["indexError"] = None
    print("[garage] indexed %d cars in %.2fs" % (len(cars), time.time() - t0), flush=True)


def _car_summary(car, m):
    d = dict(car)
    d["stats"] = m["stats"]
    d["defaultPaintColor"] = m["car"]["defaultPaintColor"]
    d["kits"] = [{"id": k["id"], "label": k["label"]} for k in m["kits"]]
    d["flags"] = {
        "wheels": bool(m["wheels"]["available"]),
        "animations": m["stats"]["carAnimations"] > 0,
        "complete": bool(m["wheels"]["available"] and m["wheels"]["disk"] and m["skeleton"]["rootGltf"]),
    }
    d["preview"] = m["car"]["preview"]
    return d


def load_anim_overrides():
    try:
        if ANIM_OV_FILE.is_file():
            data = json.loads(ANIM_OV_FILE.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {}


def save_anim_overrides(data):
    ANIM_OV_LOCK.acquire()
    try:
        tmp = ANIM_OV_FILE.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, ANIM_OV_FILE)
    finally:
        ANIM_OV_LOCK.release()


def _valid_rot_override(perm, signs):
    try:
        p = [int(x) for x in (perm or [])]
        s = [int(x) for x in (signs or [])]
    except Exception:
        return None
    if sorted(p) != [0, 1, 2] or len(s) != 3 or any(x not in (-1, 1) for x in s):
        return None
    return {"perm": p, "signs": s}


def apply_anim_overrides(car_id, m):
    """Attach per-animation rotation transform (auto default + saved user override) to a manifest."""
    if not m:
        return m
    data = load_anim_overrides()
    per = data.get(car_id) if isinstance(data.get(car_id), dict) else {}
    for a in m.get("animations", []):
        if "autoRotPerm" not in a:
            a["autoRotPerm"] = list(a.get("rotPerm") or [0, 2, 1])
            a["autoRotSigns"] = list(a.get("rotSigns") or ([1, 1, 1] if a.get("flipRotation") else [-1, -1, -1]))
        a["rotPerm"] = list(a["autoRotPerm"])
        a["rotSigns"] = list(a["autoRotSigns"])
        ov = per.get(a["id"])
        valid = _valid_rot_override(ov.get("perm"), ov.get("signs")) if isinstance(ov, dict) else None
        if valid:
            a["rotPerm"] = valid["perm"]
            a["rotSigns"] = valid["signs"]
        a["override"] = bool(valid)
        sides = {}
        raw_sides = ov.get("sides") if isinstance(ov, dict) and isinstance(ov.get("sides"), dict) else {}
        for sk in ("L", "R"):
            sv = _valid_rot_override((raw_sides.get(sk) or {}).get("perm"), (raw_sides.get(sk) or {}).get("signs"))
            if sv:
                sides[sk] = sv
        a["sideFixes"] = sides
        if sides:
            a["override"] = True
    return m


def get_manifest(car_id):
    with STATE_LOCK:
        m = STATE["manifests"].get(car_id)
    if m:
        apply_anim_overrides(car_id, m)
    return m


# ---------------------------------------------------------------------------
# Config validation
# ---------------------------------------------------------------------------
def _f(v, default, lo, hi):
    try:
        x = float(v)
    except Exception:
        return default
    return max(lo, min(hi, x))


def _vsub(a, b):
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def _vcross(a, b):
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def _vdot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _vnorm(a):
    l = math.sqrt(_vdot(a, a))
    return (a[0] / l, a[1] / l, a[2] / l) if l > 1e-12 else None


def solve_ground_pose(points):
    """Rigid resting pose for the tyre contact points on the ground plane y = 0 (glTF frame).

    ``points``: the four tyre-bottom contact points in the car frame (metres, y up).
    The car rests on the lower supporting plane through 3+ contacts, like a real car
    standing on its tyres: returns ``{"quat": [x, y, z, w], "translation": [0, ty, 0]}``
    such that world = R(quat) * p + translation maps that plane onto y = 0.  Larger rear
    tyres (or a lower front ride height) therefore pitch the car naturally, and left/right
    differences roll it.  Kept in sync with ``solveGroundPose()`` in app/js/app.js.
    """
    pts = [(float(p[0]), float(p[1]), float(p[2])) for p in points]
    n = len(pts)
    if n < 3:
        ty = -min((p[1] for p in pts), default=0.0)
        return {"quat": [0.0, 0.0, 0.0, 1.0], "translation": [0.0, round(ty, 6), 0.0]}
    centroid = (sum(p[0] for p in pts) / n, sum(p[1] for p in pts) / n, sum(p[2] for p in pts) / n)
    best = None
    for i in range(n):
        for j in range(i + 1, n):
            for k in range(j + 1, n):
                nn = _vnorm(_vcross(_vsub(pts[j], pts[i]), _vsub(pts[k], pts[i])))
                if nn is None:
                    continue
                sgn = 1.0
                if nn[1] < 0:
                    nn = (-nn[0], -nn[1], -nn[2])
                    sgn = -1.0
                if nn[1] < 1e-9:
                    continue
                d = _vdot(nn, pts[i])
                ok, touching, max_above = True, 0, -1e9
                for m in range(n):
                    r = _vdot(nn, pts[m]) - d
                    if r < -1e-7:
                        ok = False
                        break
                    if r > max_above:
                        max_above = r
                    if abs(r) <= 2e-4:
                        touching += 1
                if not ok or touching < 3:
                    continue
                # stability: centroid projected onto the plane should lie inside the contact triangle
                h = _vdot(nn, centroid) - d
                proj = (centroid[0] - nn[0] * h, centroid[1] - nn[1] * h, centroid[2] - nn[2] * h)
                inside = True
                for a, b in ((i, j), (j, k), (k, i)):
                    e = _vsub(pts[b], pts[a])
                    en = _vnorm(_vcross(nn, e))
                    # flipping nn to point up reverses the triangle winding -> restore sign with sgn
                    if en is not None and sgn * _vdot(_vsub(proj, pts[a]), en) < -1e-6:
                        inside = False
                        break
                tilt = math.acos(max(-1.0, min(1.0, nn[1])))
                key = (0 if inside else 1, round(max_above, 5), tilt)
                if best is None or key < best[0]:
                    best = (key, nn)
    nn = best[1] if best else (0.0, 1.0, 0.0)
    ax = _vcross(nn, (0.0, 1.0, 0.0))
    s = math.sqrt(_vdot(ax, ax))
    c = _vdot(nn, (0.0, 1.0, 0.0))
    if s < 1e-9:
        q = [0.0, 0.0, 0.0, 1.0]
        Rm = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
    else:
        ax = _vnorm(ax)
        ang = math.atan2(s, c)
        sn = math.sin(ang * 0.5)
        q = [ax[0] * sn, ax[1] * sn, ax[2] * sn, math.cos(ang * 0.5)]
        x, y, z = ax
        ca, sa, t = math.cos(ang), math.sin(ang), 1.0 - math.cos(ang)
        Rm = [[t * x * x + ca, t * x * y - sa * z, t * x * z + sa * y],
              [t * x * y + sa * z, t * y * y + ca, t * y * z - sa * x],
              [t * x * z - sa * y, t * y * z + sa * x, t * z * z + ca]]
    min_y = min(Rm[1][0] * p[0] + Rm[1][1] * p[1] + Rm[1][2] * p[2] for p in pts)
    return {"quat": [round(v, 7) for v in q], "translation": [0.0, round(-min_y, 6), 0.0]}


def kit_track_offsets(m, parts_cfg):
    """Extra outward wheel offset per axle implied by the selected body kits (metres)."""
    out = {"front": 0.0, "rear": 0.0}
    for sid in ("base", "front_kit", "rear_kit"):
        slot = next((sl for sl in m.get("slots", []) if sl["id"] == sid), None)
        if not slot:
            continue
        oid = (parts_cfg or {}).get(sid)
        opt = next((o for o in slot["options"] if o["id"] == oid), None)
        to = (opt or {}).get("trackOffset") or {}
        for ax in ("front", "rear"):
            if sid == "front_kit" and ax != "front":
                continue
            if sid == "rear_kit" and ax != "rear":
                continue
            out[ax] += float(to.get(ax) or 0.0)
    return out


HEX_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
PAINT_TYPES = ("solid", "metallic", "pearl", "matte", "chameleon")


def _hex_or(v, fb):
    if isinstance(v, str) and HEX_RE.match(v.strip()):
        return v.strip().lower()
    return fb


def _bool_or(v, fb):
    return bool(v) if isinstance(v, bool) else bool(fb)


def _transform3_out(src, fb):
    t = scanner.normalize_transform3(src if isinstance(src, dict) else fb, fb if isinstance(fb, dict) else {}, 2000.0)
    return {k: t[k] for k in ("dx", "dy", "dz", "rx", "ry", "rz", "sx", "sy", "sz")}


def _zone_adj_out(src, fb=None):
    src = src if isinstance(src, dict) else {}
    fb = fb if isinstance(fb, dict) else {}
    out = {}
    for z in ("front", "rear", "left", "right"):
        out[z] = _transform3_out(src.get(z) or {}, fb.get(z) or {})
    return out


def sanitize_config(m, cfg):
    m = copy.deepcopy(m)
    d = m["defaultConfig"]
    cfg = cfg if isinstance(cfg, dict) else {}
    out = {"parts": {}, "paint": d["paint"], "wheels": copy.deepcopy(d["wheels"])}

    # parts
    src_parts = cfg.get("parts") if isinstance(cfg.get("parts"), dict) else {}
    for slot in m["slots"]:
        ids = {o["id"] for o in slot["options"]}
        val = src_parts.get(slot["id"])
        if val == "__none__" and not slot["required"]:
            out["parts"][slot["id"]] = "__none__"
        elif val in ids:
            out["parts"][slot["id"]] = val
        else:
            out["parts"][slot["id"]] = slot["stock"]

    # paint
    paint = str(cfg.get("paint") or d["paint"])
    if not re.match(r"^#[0-9a-fA-F]{6}$", paint):
        paint = d["paint"]
    out["paint"] = paint.lower()

    # per-category glass colours (hex or null = default baked Frame / Line / Back / Front colours)
    gc_src = cfg.get("glassColors") if isinstance(cfg.get("glassColors"), dict) else {}
    gc_def = d.get("glassColors") if isinstance(d.get("glassColors"), dict) else {}

    def _hexcol(v, fb=None):
        def ok(x):
            return isinstance(x, str) and bool(re.match(r"^#[0-9a-fA-F]{6}$", x.strip()))
        if ok(v):
            return v.strip().lower()
        if ok(fb):
            return fb.strip().lower()
        return None

    out["glassColors"] = {k: _hexcol(gc_src.get(k), gc_def.get(k)) for k in ("front", "rear", "window")}

    # spoiler mount redundancy/manual adjustment
    sa_src = cfg.get("spoilerAdj") if isinstance(cfg.get("spoilerAdj"), dict) else {}
    sa_def = d.get("spoilerAdj") if isinstance(d.get("spoilerAdj"), dict) else {}
    sa_en = sa_src.get("enabled") if isinstance(sa_src.get("enabled"), bool) else bool(sa_def.get("enabled", False))
    out["spoilerAdj"] = dict(enabled=bool(sa_en),
                             **scanner.normalize_mount_adj(sa_src if sa_src else sa_def, 1500.0))

    # wheels
    sw = cfg.get("wheels") if isinstance(cfg.get("wheels"), dict) else {}
    dw = d["wheels"]
    wh = m["wheels"]

    def pick(lst, val, default):
        ids = [o["id"] for o in lst] if lst else []
        return val if val in ids else default

    hub = pick(wh["hubs"], sw.get("hub"), dw["hub"])
    if hub is None and wh["hubs"]:
        hub = wh["hubs"][0]["id"]
    tyre = pick(wh["tyres"], sw.get("tyre"), dw["tyre"])
    brake = pick(wh["brakes"], sw.get("brake"), dw["brake"])
    if brake is None and wh["brakes"]:
        brake = wh["brakes"][0]["id"]

    def dims(src, fallback):
        """Real-world wheel spec: rim inch, section width mm, aspect ratio % -> derived outer diameter."""
        src = src if isinstance(src, dict) else {}
        rim = round(_f(src.get("rim"), fallback["rim"], 13.0, 27.0), 2)
        width = int(round(_f(src.get("width"), fallback["width"], 175, 415)))
        if "aspect" in src:
            aspect = _f(src.get("aspect"), fallback.get("aspect", 38.0), 15.0, 75.0)
        elif "outer" in src and src.get("outer") is not None:
            # legacy presets stored only rim/outer/width -> recover the sidewall aspect ratio
            outer_old = _f(src.get("outer"), fallback.get("outer", rim + 6.0), rim + 1.0, 42.0)
            aspect = ((outer_old - rim) * 25.4 * 0.5) / max(1.0, float(width)) * 100.0
        else:
            aspect = fallback.get("aspect", 38.0)
        aspect = round(max(15.0, min(75.0, aspect)), 2)
        outer = derive_outer(rim, width, aspect)
        return {"rim": rim, "width": width, "aspect": aspect, "outer": outer}

    front = dims(sw.get("front"), dw["front"])
    staggered = bool(sw.get("staggered", dw.get("staggered", False)))
    rear = dims(sw.get("rear"), front) if staggered else copy.deepcopy(front)
    gp = sw.get("groundPlace", dw.get("groundPlace", True))
    # suspension ride heights (mm, + raises the body relative to that axle's wheels; 0 = stock).
    # Legacy configs stored a single numeric ``rideHeight`` -> apply to both axles.
    legacy_ride = sw.get("rideHeight") if sw.get("rideHeight") is not None else dw.get("rideHeight", 0.0)
    # Brake disc and caliper scale independently; legacy single `brakeScale` seeds both.
    _legacy_sw = sw.get("brakeScale") if isinstance(sw.get("brakeScale"), (int, float)) else None
    _legacy_dw = dw.get("brakeScale", 1.0)
    _disc_src = sw.get("brakeDiscScale")
    if _disc_src is None: _disc_src = _legacy_sw if _legacy_sw is not None else dw.get("brakeDiscScale", _legacy_dw)
    _cal_src = sw.get("brakeCaliperScale")
    if _cal_src is None: _cal_src = _legacy_sw if _legacy_sw is not None else dw.get("brakeCaliperScale", _legacy_dw)
    _brake_disc_scale = round(_f(_disc_src, _legacy_dw, 0.5, 1.6), 2)
    _brake_caliper_scale = round(_f(_cal_src, _legacy_dw, 0.5, 1.6), 2)
    out["wheels"] = {
        "hub": hub, "tyre": tyre, "brake": brake, "front": front,
        "staggered": staggered, "rear": rear,
        "brakeScale": _brake_caliper_scale,
        "brakeDiscScale": _brake_disc_scale,
        "brakeCaliperScale": _brake_caliper_scale,
        "rideHeightFront": int(round(_f(sw.get("rideHeightFront"), _f(legacy_ride, dw.get("rideHeightFront", 0.0), -80.0, 80.0), -80.0, 80.0))),
        "rideHeightRear": int(round(_f(sw.get("rideHeightRear"), _f(legacy_ride, dw.get("rideHeightRear", 0.0), -80.0, 80.0), -80.0, 80.0))),
        # auto ground placement: rest the whole car naturally on its tyres (actual tyre sizes);
        # off = place using the stock tyre sizes so scaled tyres dip below / float above ground
        "groundPlace": bool(gp) if isinstance(gp, bool) else bool(dw.get("groundPlace", True)),
        # lateral offsets (mm, + = outward): hub+tyre and brake+disk move independently
        "hubOffsetFront": int(round(_f(sw.get("hubOffsetFront"), dw.get("hubOffsetFront", 0), -150.0, 150.0))),
        "hubOffsetRear": int(round(_f(sw.get("hubOffsetRear"), dw.get("hubOffsetRear", 0), -150.0, 150.0))),
        "brakeOffsetFront": int(round(_f(sw.get("brakeOffsetFront"), dw.get("brakeOffsetFront", 0), -150.0, 150.0))),
        "brakeOffsetRear": int(round(_f(sw.get("brakeOffsetRear"), dw.get("brakeOffsetRear", 0), -150.0, 150.0))),
        # redundant/manual wheel layout (mm; symmetric left/right around z=0)
        "manual": scanner.normalize_wheel_manual(
            sw.get("manual") if isinstance(sw.get("manual"), dict) else dw.get("manual"),
            dw.get("manual") if isinstance(dw.get("manual"), dict) else {}),
    }

    # license plates: model from Common/License + independent front / rear install toggles
    dp = d.get("plates") or {}
    sp = cfg.get("plates") if isinstance(cfg.get("plates"), dict) else {}
    lids = [p["id"] for p in (m.get("plates") or [])]
    model = sp.get("model", dp.get("model"))
    if model not in lids:
        model = dp.get("model") if dp.get("model") in lids else (lids[0] if lids else None)
    tids = [t["id"] for t in (m.get("plateTextures") or [])]
    ptex = sp.get("texture")
    if ptex not in tids:
        ptex = None
    red_src = sp.get("redundant")
    redundant = bool(red_src) if isinstance(red_src, bool) else bool(dp.get("redundant", False))
    fadj = scanner.normalize_mount_adj(sp.get("frontAdj") if isinstance(sp.get("frontAdj"), dict) else dp.get("frontAdj"), 500.0)
    radj = scanner.normalize_mount_adj(sp.get("rearAdj") if isinstance(sp.get("rearAdj"), dict) else dp.get("rearAdj"), 500.0)
    out["plates"] = {
        "model": model,
        "texture": ptex,
        "front": bool(sp.get("front", dp.get("front", False))),
        "rear": bool(sp.get("rear", dp.get("rear", False))),
        "redundant": redundant,
        "frontAdj": fadj,
        "rearAdj": radj,
    }

    # ---- multi-zone car paints (colour + paint type + clearcoat per paint material) ----
    dpaints = d.get("paints") if isinstance(d.get("paints"), dict) else {}
    spaints = cfg.get("paints") if isinstance(cfg.get("paints"), dict) else {}
    zone_order = list(dpaints.keys())
    if not zone_order:
        zone_order = ["paint"]
        dpaints = {"paint": {"color": d.get("paint", "#c0392b"), "color2": "#ffffff", "type": "metallic",
                             "metallic": 0.72, "roughness": 0.27, "clearcoat": 0.85, "clearcoatRoughness": 0.06}}
    out_paints = {}
    legacy_paint = _hex_or(cfg.get("paint"), None)
    for i, zn in enumerate(zone_order):
        zd = dpaints.get(zn) if isinstance(dpaints.get(zn), dict) else {}
        zs = spaints.get(zn) if isinstance(spaints.get(zn), dict) else {}
        fb_col = _hex_or(zd.get("color"), _hex_or(d.get("paint"), "#c0392b"))
        if i == 0 and not zs and legacy_paint:
            fb_col = legacy_paint
        col = _hex_or(zs.get("color"), fb_col)
        col2 = _hex_or(zs.get("color2"), _hex_or(zd.get("color2"), "#ffffff"))
        ptype = zs.get("type") if zs.get("type") in PAINT_TYPES else (zd.get("type") if zd.get("type") in PAINT_TYPES else "metallic")
        out_paints[zn] = {
            "color": col, "color2": col2, "type": ptype,
            "metallic": round(_f(zs.get("metallic"), float(zd.get("metallic", 0.72)), 0.0, 1.0), 3),
            "roughness": round(_f(zs.get("roughness"), float(zd.get("roughness", 0.27)), 0.02, 1.0), 3),
            "clearcoat": round(_f(zs.get("clearcoat"), float(zd.get("clearcoat", 0.85)), 0.0, 1.0), 3),
            "clearcoatRoughness": round(_f(zs.get("clearcoatRoughness"), float(zd.get("clearcoatRoughness", 0.06)), 0.01, 1.0), 3),
            "flake": round(_f(zs.get("flake"), float(zd.get("flake", 0.55 if ptype == "metallic" else 0.0)), 0.0, 1.0), 3),
        }
    out["paints"] = out_paints
    if zone_order:
        out["paint"] = out_paints[zone_order[0]]["color"]

    # ---- lights, underglow, exhaust, steering, alpha pre-tiling ----
    dl = d.get("lights") if isinstance(d.get("lights"), dict) else {}
    sl = cfg.get("lights") if isinstance(cfg.get("lights"), dict) else {}

    def _light_adj(k, extra_adj=True):
        sd = sl.get(k) if isinstance(sl.get(k), dict) else {}
        dd = dl.get(k) if isinstance(dl.get(k), dict) else {}
        o = {"color": _hex_or(sd.get("color"), _hex_or(dd.get("color"), "#ffffff"))}
        if "redundant" in dd or "redundant" in sd:
            o["redundant"] = _bool_or(sd.get("redundant"), dd.get("redundant", False))
        if extra_adj:
            has_adj = any(k in sd for k in ("dx", "dy", "dz", "rx", "ry", "rz", "scale", "spread"))
            o.update(scanner.normalize_light_adj(sd if has_adj else dd, 1500.0))
        return o

    out["lights"] = {
        "head": _light_adj("head", True), "tail": _light_adj("tail", True),
        "reverse": _light_adj("reverse", False), "interior": _light_adj("interior", False),
    }
    # interior glow mask can be inverted per car (packed ARM.R authored dark = emit)
    _di = dl.get("interior") if isinstance(dl.get("interior"), dict) else {}
    _si = sl.get("interior") if isinstance(sl.get("interior"), dict) else {}
    out["lights"]["interior"]["invert"] = _bool_or(_si.get("invert"), _di.get("invert", True))
    db = dl.get("beam") if isinstance(dl.get("beam"), dict) else {}
    sb = sl.get("beam") if isinstance(sl.get("beam"), dict) else {}
    out["lights"]["beam"] = {
        "source": round(_f(sb.get("source"), float(db.get("source", 160.0)), 30.0, 400.0), 1),
        "ratio": round(_f(sb.get("ratio"), float(db.get("ratio", 0.70)), 0.35, 1.3), 3),
        "angle": round(_f(sb.get("angle"), float(db.get("angle", 25.0)), 8.0, 55.0), 1),
    }
    du = d.get("underglow") if isinstance(d.get("underglow"), dict) else {}
    su = cfg.get("underglow") if isinstance(cfg.get("underglow"), dict) else {}
    zones_d = du.get("zones") if isinstance(du.get("zones"), dict) else {"front": True, "rear": True, "left": True, "right": True}
    zones_s = su.get("zones") if isinstance(su.get("zones"), dict) else {}
    out_ug = {
        "installed": _bool_or(su.get("installed"), du.get("installed", False)),
        "zones": {z: _bool_or(zones_s.get(z), zones_d.get(z, True)) for z in ("front", "rear", "left", "right")},
        "color": _hex_or(su.get("color"), _hex_or(du.get("color"), "#19e3ff")),
        "brightness": round(_f(su.get("brightness"), float(du.get("brightness", 1.0)), 0.1, 3.0), 2),
        "redundant": _bool_or(su.get("redundant"), du.get("redundant", True)),
    }
    out_ug.update(_transform3_out(su, du))
    out_ug["zoneAdj"] = _zone_adj_out(su.get("zoneAdj"), du.get("zoneAdj") or {})
    out["underglow"] = out_ug
    de = d.get("exhaust") if isinstance(d.get("exhaust"), dict) else {}
    se = cfg.get("exhaust") if isinstance(cfg.get("exhaust"), dict) else {}
    out_ex = {
        "installed": _bool_or(se.get("installed"), de.get("installed", False)),
        "color": _hex_or(se.get("color"), _hex_or(de.get("color"), "#ff7a1a")),
        "redundant": _bool_or(se.get("redundant"), de.get("redundant", True)),
    }
    out_ex.update(_transform3_out(se, de))
    _raw_ports = se.get("ports") if isinstance(se.get("ports"), list) else (de.get("ports") if isinstance(de.get("ports"), list) else [])
    _ports = []
    for _pi, _pp in enumerate(_raw_ports[:64]):
        if not isinstance(_pp, dict):
            continue
        _tp = scanner.normalize_transform3(_pp, None, 2000.0)
        _tp["id"] = str(_pp.get("id") or ("p%d" % (_pi + 1)))[:32]
        _ports.append(_tp)
    out_ex["ports"] = _ports
    out["exhaust"] = out_ex
    ds = d.get("steer") if isinstance(d.get("steer"), dict) else {}
    ss = cfg.get("steer") if isinstance(cfg.get("steer"), dict) else {}
    out["steer"] = {"angle": round(_f(ss.get("angle"), float(ds.get("angle", 0.0)), -45.0, 45.0), 1)}
    da = d.get("alphaTile") if isinstance(d.get("alphaTile"), dict) else {}
    sa = cfg.get("alphaTile") if isinstance(cfg.get("alphaTile"), dict) else {}
    out_at = {}
    for mn in (m.get("alphaTileMats") or []):
        mm = mn.get("mat")
        if not mm:
            continue
        dd = da.get(mm) if isinstance(da.get(mm), dict) else {}
        ss2 = sa.get(mm) if isinstance(sa.get(mm), dict) else {}
        out_at[mm] = {
            "enabled": _bool_or(ss2.get("enabled"), dd.get("enabled", True)),
            "tiles": int(round(_f(ss2.get("tiles"), float(dd.get("tiles", 16)), 1.0, 64.0))),
            "size": int(round(_f(ss2.get("size"), float(dd.get("size", 1024)), 128.0, 4096.0))),
            "uv": int(round(_f(ss2.get("uv"), float(dd.get("uv", 0)), 0.0, 3.0))),
        }
    out["alphaTile"] = out_at
    dcarbon = d.get("carbonTile") if isinstance(d.get("carbonTile"), dict) else {}
    scarbon = cfg.get("carbonTile") if isinstance(cfg.get("carbonTile"), dict) else {}
    out_carbon = {}
    for mn in (m.get("carbonTileMats") or []):
        mm = mn.get("mat")
        if not mm:
            continue
        dd = dcarbon.get(mm) if isinstance(dcarbon.get(mm), dict) else {}
        ss3 = scarbon.get(mm) if isinstance(scarbon.get(mm), dict) else {}
        _dfin = dd.get("finish") or mn.get("finish") or "gloss"
        _dwev = dd.get("weave") or mn.get("weave") or "twill"
        out_carbon[mm] = {
            "enabled": _bool_or(ss3.get("enabled"), dd.get("enabled", True)),
            "tiles": int(round(_f(ss3.get("tiles"), float(dd.get("tiles", mn.get("tiles", 11))), 1.0, 128.0))),
            "texSize": int(round(_f(ss3.get("texSize"), float(dd.get("texSize", mn.get("texSize", 1024))), 256.0, 4096.0))),
            "uv": int(round(_f(ss3.get("uv"), float(dd.get("uv", mn.get("uv", 2))), 0.0, 3.0))),
            "color1": _hex_or(ss3.get("color1"), _hex_or(dd.get("color1"), _hex_or(mn.get("color1"), "#575757"))),
            "color2": _hex_or(ss3.get("color2"), _hex_or(dd.get("color2"), _hex_or(mn.get("color2"), "#424242"))),
            "finish": ss3.get("finish") if ss3.get("finish") in CARBON_FINISHES else (_dfin if _dfin in CARBON_FINISHES else "gloss"),
            "weave": ss3.get("weave") if ss3.get("weave") in CARBON_WEAVES else (_dwev if _dwev in CARBON_WEAVES else "carbon1"),
        }
    out["carbonTile"] = out_carbon
    return out


# ---------------------------------------------------------------------------
# Presets
# ---------------------------------------------------------------------------
def _preset_dir(car_id):
    d = CONFIG_DIR / car_id
    d.mkdir(parents=True, exist_ok=True)
    return d


def get_default_preset(car_id):
    f = _preset_dir(car_id) / "_default.json"
    try:
        if f.is_file():
            pid = json.loads(f.read_text(encoding="utf-8")).get("id")
            if pid and (_preset_dir(car_id) / (pid + ".json")).is_file():
                return pid
    except Exception:
        pass
    return None


def set_default_preset(car_id, preset_id):
    d = _preset_dir(car_id)
    f = d / "_default.json"
    if preset_id:
        if not (d / (preset_id + ".json")).is_file():
            raise ValueError("存档不存在")
        f.write_text(json.dumps({"id": preset_id}, ensure_ascii=False), encoding="utf-8")
    elif f.exists():
        f.unlink()
    return preset_id or None


def list_presets(car_id):
    d = _preset_dir(car_id)
    items = []
    for p in sorted(d.glob("*.json"), key=lambda x: x.stat().st_mtime, reverse=True):
        if p.name.startswith("_"):
            continue
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            items.append({
                "id": p.stem, "name": data.get("name") or p.stem,
                "savedAt": data.get("savedAt", ""), "config": data.get("config", {}),
                "summary": data.get("summary", ""),
            })
        except Exception:
            continue
    return items


def save_preset(car_id, name, config, preset_id=None):
    m = get_manifest(car_id)
    if not m:
        raise ValueError("未知车辆")
    name = (name or "").strip()[:40] or "未命名配装"
    cfg = sanitize_config(m, config)
    d = _preset_dir(car_id)
    summary = describe_config(m, cfg)
    with PRESET_LOCK:
        pid = preset_id
        if not pid:
            # Same name -> overwrite existing preset for that car
            for p in d.glob("*.json"):
                try:
                    if json.loads(p.read_text(encoding="utf-8")).get("name") == name:
                        pid = p.stem
                        break
                except Exception:
                    pass
        if not pid:
            pid = "%s-%s" % (scanner.slugify(name)[:24], uuid.uuid4().hex[:6])
        data = {
            "schema": 1, "id": pid, "name": name, "carId": car_id, "carName": m["car"]["name"],
            "savedAt": datetime.datetime.now().isoformat(timespec="seconds"),
            "summary": summary, "config": cfg,
        }
        (d / (pid + ".json")).write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    return data


def delete_preset(car_id, preset_id):
    if not re.match(r"^[A-Za-z0-9_\-\u4e00-\u9fff]+$", preset_id or ""):
        return False
    p = _preset_dir(car_id) / (preset_id + ".json")
    if p.exists():
        p.unlink()
        try:
            if get_default_preset(car_id) is None:
                pass
        except Exception:
            pass
        try:
            f = _preset_dir(car_id) / "_default.json"
            if f.is_file() and json.loads(f.read_text(encoding="utf-8")).get("id") == preset_id:
                f.unlink()
        except Exception:
            pass
        return True
    return False


def describe_config(m, cfg):
    labels = []
    slot_map = {s["id"]: s for s in m["slots"]}
    rear = next((o for o in (slot_map.get("rear_kit") or {}).get("options", []) if o["id"] == cfg["parts"].get("rear_kit")), None)
    _sp_e = ((rear or {}).get("sockets") or {}).get("Spoiler") or {}
    _sp_m = _sp_e.get("matrix")
    _sp_src = _sp_e.get("source") or ("socket" if _sp_m else "missing")
    _sp_on = bool((cfg.get("spoilerAdj") or {}).get("enabled"))
    has_spoiler_sock = bool(_sp_m) and (_sp_src != "missing" or _sp_on)
    for slot in m["slots"]:
        if slot["id"] == "common_spoiler":
            continue  # universal spoiler is emitted via accessories (mounted on the rear kit socket)
        oid = cfg["parts"].get(slot["id"])
        if oid == "__none__":
            labels.append("%s:无" % slot["label"])
            continue
        opt = next((o for o in slot["options"] if o["id"] == oid), None)
        if opt and opt.get("embedded"):
            continue  # stock wing baked into the rear kit mesh
        if slot["id"] == "spoiler" and opt and opt.get("mount") and not has_spoiler_sock:
            continue  # origin-authored wing needs the rear kit's Spoiler socket
        if opt and not opt.get("stock"):
            labels.append("%s %s" % (slot["label"], opt["code"]))
    hub = next((o for o in m["wheels"]["hubs"] if o["id"] == cfg["wheels"]["hub"]), None)
    tyre = next((o for o in m["wheels"]["tyres"] if o["id"] == cfg["wheels"]["tyre"]), None)
    wh = cfg["wheels"]
    _wman = wh.get("manual") or {}
    _wman_on = bool(_wman.get("enabled"))
    if not m["wheels"]["available"] and not _wman_on:
        wheels = "轮组不可用（缺根骨架）"
    else:
        def fmt_t(d):
            asp = round(float(d.get("aspect", 38.0)), 1)
            asp_s = ("%d" % asp) if abs(asp - round(asp)) < 0.05 else ("%.1f" % asp)
            return "前 %d/%s R%g（外径 %g″）" % (d["width"], asp_s, d["rim"], d["outer"]) if d is wh["front"] else "后 %d/%s R%g（外径 %g″）" % (d["width"], asp_s, d["rim"], d["outer"])
        wheels = "%s / %s · %s" % ((hub or {}).get("label", "轮毂"), (tyre or {}).get("label", "轮胎"), fmt_t(wh["front"]))
        if wh.get("staggered"):
            wheels += " / " + fmt_t(wh["rear"])
    extras = []
    if _wman_on:
        _wdef = (m.get("defaultConfig") or {}).get("wheels", {}).get("manual") or {}
        if not m["wheels"]["available"] or any(_wman.get(k) != _wdef.get(k) for k in scanner.WHEEL_MANUAL_KEYS):
            extras.append("轮位手动兼容 前轴 X%+d/Y%d/±Z%d · 后轴 X%+d/Y%d/±Z%d mm" % (
                int(_wman.get("frontX", 0)), int(_wman.get("frontY", 0)), int(_wman.get("frontZ", 0)),
                int(_wman.get("rearX", 0)), int(_wman.get("rearY", 0)), int(_wman.get("rearZ", 0))))
    rf = int(round(float(wh.get("rideHeightFront") or 0)))
    rr = int(round(float(wh.get("rideHeightRear") or 0)))
    if rf or rr:
        extras.append("避震 前 %+d / 后 %+d mm" % (rf, rr))
    if wh.get("groundPlace") is False:
        extras.append("不自动贴地")
    hof, hor = int(wh.get("hubOffsetFront") or 0), int(wh.get("hubOffsetRear") or 0)
    bof, bor = int(wh.get("brakeOffsetFront") or 0), int(wh.get("brakeOffsetRear") or 0)
    if hof or hor or bof or bor:
        extras.append("横向偏移 轮毂 前%+d/后%+d · 刹车 前%+d/后%+d mm" % (hof, hor, bof, bor))
    gc = cfg.get("glassColors") or {}
    gsegs = []
    for gk, glbl in (("front", "车头"), ("rear", "车尾"), ("window", "车窗")):
        if gc.get(gk):
            gsegs.append("%s %s" % (glbl, str(gc[gk]).upper()))
    if gsegs:
        extras.append("玻璃颜色 " + " / ".join(gsegs))
    # paint zones (only list non-primary zones / non-default types when changed)
    try:
        zones = (m.get("defaultConfig") or {}).get("paints") or {}
        zones_now = cfg.get("paints") or {}
        zsegs = []
        for i, (zn, z0) in enumerate(zones.items()):
            z = zones_now.get(zn) or {}
            if i == 0:
                if z.get("type") and z.get("type") != "metallic":
                    zsegs.append("漆型 %s" % z.get("type"))
            elif z.get("color") and z.get("color") != z0.get("color"):
                zsegs.append("%s %s" % (zn, str(z.get("color")).upper()))
            if z.get("clearcoat") is not None and abs(float(z.get("clearcoat", 0.85)) - 0.85) > 0.01:
                pass
        if zsegs:
            extras.append("车漆 " + " / ".join(zsegs))
        cc0 = (next(iter(zones_now.values()), {}) or {}).get("clearcoat", 0.85)
        if abs(float(cc0) - 0.85) > 0.01:
            extras.append("清漆强度 %.2f" % float(cc0))
    except Exception:
        pass
    try:
        lg = cfg.get("lights") or {}
        if any((lg.get(k) or {}).get("redundant") for k in ("head", "tail")):
            extras.append("车灯冗余兼容")
        ug = cfg.get("underglow") or {}
        if ug.get("installed"):
            extras.append("底盘灯 %s%s" % (str(ug.get("color", "")).upper(), "（冗余）" if ug.get("redundant") else ""))
        ex = cfg.get("exhaust") or {}
        if ex.get("installed"):
            extras.append("排气 %s%s" % (str(ex.get("color", "")).upper(), "（冗余）" if ex.get("redundant") else ""))
        st = cfg.get("steer") or {}
        if abs(float(st.get("angle") or 0)) > 0.05:
            extras.append("前轮转向 %+.0f°" % float(st.get("angle") or 0))
        at = cfg.get("alphaTile") or {}
        on_at = [k for k, v in at.items() if v.get("enabled")]
        if on_at:
            extras.append("Alpha 预平铺 %d 项" % len(on_at))
    except Exception:
        pass
    accessories = scanner.build_accessories(m, cfg)
    return "；".join(labels + [a["label"] for a in accessories] + extras + [wheels])


# ---------------------------------------------------------------------------
# Export plan
# ---------------------------------------------------------------------------
def _fixture_plan(m, cfg, front_opt, rear_opt, scene):
    """Resolve light / underglow / exhaust fixture world matrices for preview & export."""
    fx = m.get("fixtures") or {}
    socks = {}
    socks.update((front_opt or {}).get("sockets") or {})
    socks.update((rear_opt or {}).get("sockets") or {})
    lists, src = {}, {}
    for k, names in scanner.FIXTURE_SOCKETS.items():
        live = scanner._fixture_list(socks, names)
        src[k] = "socket" if live else ((fx.get("source") or {}).get(k, "missing"))
        lists[k] = live or list(fx.get(k) or [])
    if not lists["backfire"]:
        lists["backfire"] = list(lists["exhaust"])
    lc = cfg.get("lights") or {}
    head_red = bool((lc.get("head") or {}).get("redundant"))
    tail_red = bool((lc.get("tail") or {}).get("redundant"))
    ug = cfg.get("underglow") or {}
    ex = cfg.get("exhaust") or {}
    ug_red = bool(ug.get("redundant"))
    ex_red = bool(ex.get("redundant"))

    def _copy(lst):
        return [{"name": e.get("name"), "matrix": list(e["matrix"])} for e in lst if e.get("matrix")]

    def _adj(lst, adj, pos_limit, indep=False):
        out = []
        for e in lst:
            if not e.get("matrix"):
                continue
            mt = scanner.transform3_matrix(e["matrix"], adj, pos_limit) if indep else scanner.adjust_mount_matrix(e["matrix"], adj, pos_limit)
            out.append({"name": e.get("name"), "matrix": mt})
        return out

    head_items = scanner.apply_light_spread(_adj(lists["head"], lc.get("head"), 1500.0), (lc.get("head") or {}).get("spread")) if head_red else _copy(lists["head"])
    tail_items = scanner.apply_light_spread(_adj(lists["tail"], lc.get("tail"), 1500.0), (lc.get("tail") or {}).get("spread")) if tail_red else _copy(lists["tail"])
    ug_items = _adj(lists["underglow"], ug, 2000.0, True) if ug_red else _copy(lists["underglow"])
    custom_ports = ex.get("ports") if isinstance(ex.get("ports"), list) else []
    custom_ports = [p for p in custom_ports[:64] if isinstance(p, dict)]
    if ex_red and custom_ports:
        bb = fx.get("bodyBbox") or {"min": [-2.2, 0, -0.9], "max": [2.2, 1.2, 0.9]}
        _mn, _mx = bb["min"], bb["max"]
        _sx, _sy = _mx[0] - _mn[0], _mx[1] - _mn[1]
        _base = [_mn[0] + _sx * 0.015, _mn[1] + _sy * 0.22, (_mn[2] + _mx[2]) * 0.5]
        ex_items = []
        for _pi, _pt in enumerate(custom_ports):
            _a = scanner.normalize_transform3(_pt, None, 2000.0)
            _pos = [_base[0] + _a["dx"] * 0.001, _base[1] + _a["dy"] * 0.001, _base[2] + _a["dz"] * 0.001]
            _anchor = scanner._anchor_cols(_pos, scale=(_a["sx"], _a["sy"], _a["sz"]),
                                           quat=scanner._euler_xyz_quat(_a["rx"], _a["ry"], _a["rz"]))
            _mt = scanner.transform3_matrix(_anchor, ex, 2000.0)
            ex_items.append({"name": "CustomExhaust_%d" % (_pi + 1), "matrix": _mt})
        bf_items = [{"name": e["name"], "matrix": list(e["matrix"])} for e in ex_items]
    else:
        ex_items = _adj(lists["exhaust"], ex, 2000.0, True) if ex_red else _copy(lists["exhaust"])
        bf_items = _adj(lists["backfire"], ex, 2000.0, True) if ex_red else _copy(lists["backfire"])
    sl = (scene or {}).get("lights") if isinstance(scene, dict) else {}
    sl = sl if isinstance(sl, dict) else {}
    return {
        "head": head_items, "tail": tail_items, "reverse": _copy(lists["tail"]),
        "underglow": ug_items, "exhaust": ex_items, "backfire": bf_items,
        "sources": {"head": src["head"], "tail": src["tail"], "reverse": src["tail"],
                    "underglow": src["underglow"], "exhaust": src["exhaust"]},
        "steeringBone": fx.get("steeringBone"),
        "bodyBbox": fx.get("bodyBbox"),
        "lightState": {k: bool(sl.get(k)) for k in ("head", "tail", "reverse", "interior", "underglow")},
        "lightColors": {"head": (lc.get("head") or {}).get("color", "#f4f7ff"),
                        "tail": (lc.get("tail") or {}).get("color", "#ff2a1a"),
                        "reverse": (lc.get("reverse") or {}).get("color", "#ffffff"),
                        "interior": (lc.get("interior") or {}).get("color", "#ffd8a8")},
        "underglowInfo": {"installed": bool(ug.get("installed")), "zones": ug.get("zones") or {},
                          "zoneAdj": ug.get("zoneAdj") or {},
                          "color": ug.get("color", "#19e3ff"), "brightness": float(ug.get("brightness", 1.0)),
                          "redundant": ug_red, "source": src["underglow"]},
        "exhaustInfo": {"installed": bool(ex.get("installed")), "color": ex.get("color", "#ff7a1a"),
                        "redundant": ex_red, "source": src["exhaust"],
                        "customPorts": len(custom_ports) if ex_red else 0},
        "steerInfo": {"angle": float((cfg.get("steer") or {}).get("angle") or 0.0)},
    }


def build_plan(m, cfg, options, job_id, label):
    cfg = sanitize_config(m, cfg)
    ws = WORKSPACE
    parts = []
    slot_map = {s["id"]: s for s in m["slots"]}

    def _sel(sid):
        slot = slot_map.get(sid)
        if not slot:
            return None
        oid = cfg["parts"].get(sid)
        return next((o for o in slot["options"] if o["id"] == oid), None)

    rear_sock = (_sel("rear_kit") or {}).get("sockets") or {}
    spoiler_opt = _sel("spoiler")
    scene = (options or {}).get("scene") if isinstance((options or {}).get("scene"), dict) else {}
    if scene.get("env") == "custom":
        scene = dict(scene)
        hp = _resolve_hdri_file(scene.get("envPath"))
        if hp is None:
            ef = os.path.basename(_clean_user_path(scene.get("envFile")))
            if ef:
                hp = _resolve_hdri_file(HDRI_DIR / ef)
        if hp is not None:
            scene["envPath"] = str(hp)
            scene["envFile"] = hp.name
    scene_lights = scene.get("lights") if isinstance(scene.get("lights"), dict) else {}
    fixture_plan = _fixture_plan(m, cfg, _sel("front_kit"), _sel("rear_kit"), scene)
    for sid, oid in cfg["parts"].items():
        if oid == "__none__" or sid == "common_spoiler":
            continue  # universal spoiler is emitted via plan["accessories"] with its mount matrix
        slot = slot_map.get(sid)
        if not slot:
            continue
        opt = next((o for o in slot["options"] if o["id"] == oid), None)
        if not opt or opt.get("embedded"):
            continue
        pe = {"slot": sid, "slotLabel": slot["label"], "id": opt["id"], "label": opt["label"],
              "kind": opt["kind"], "code": opt["code"], "stock": bool(opt.get("stock")),
              "glassCat": ("front" if sid == "front_kit" else "rear" if sid == "rear_kit" else "window")}
        if sid == "spoiler" and opt.get("mount"):
            # Series / Tuning spoilers are authored around the origin and ride on the *current*
            # rear kit's Spoiler socket (position + rotation + scale), like universal wings.
            # The redundant/manual spoiler adjustment also applies here (same as universal wings).
            sock = rear_sock.get("Spoiler") or {}
            sm = sock.get("matrix")
            sp_src = sock.get("source") or ("socket" if sm else "missing")
            sp_raw = cfg.get("spoilerAdj") or {}
            sp_on = bool(sp_raw.get("enabled"))
            if not sm or (sp_src == "missing" and not sp_on):
                continue  # no usable wing mount -> wing is not installed
            use_m = scanner.adjust_mount_matrix(sm, sp_raw, 1500.0) if sp_on else list(sm)
            pe["mount"] = {"type": "bone", "bone": sock.get("bone") or opt["mount"].get("bone"),
                           "matrix": use_m}
        elif opt.get("mount"):
            pe["mount"] = {"type": opt["mount"].get("type", "bone"), "bone": opt["mount"].get("bone"),
                           "matrix": list(opt["mount"]["matrix"])}
        if sid == "rear_kit" and opt.get("wingPrune") and not (spoiler_opt and spoiler_opt.get("embedded")):
            pe["pruneWing"] = dict(opt["wingPrune"])
        parts.append(pe)
    accessories = scanner.build_accessories(m, cfg)
    # Selected plate face texture -> emit ``<mat>__pt`` variants using that diffuse map.
    plate_tex_sel = None
    plate_base_mats = set()
    for a in accessories:
        pt = a.get("plateTexture")
        if not pt:
            continue
        plate_tex_sel = pt
        mats = list(a.get("materials") or [])
        plate_base_mats.update(mats)
        a["materialMap"] = {mn: mn + "__pt" for mn in mats}
        a["materials"] = [mn + "__pt" for mn in mats]

    w = m["wheels"]
    cw = cfg["wheels"]
    hub = next((o for o in w["hubs"] if o["id"] == cw["hub"]), None)
    tyre = next((o for o in w["tyres"] if o["id"] == cw["tyre"]), None)
    brake = next((o for o in w["brakes"] if o["id"] == cw["brake"]), None)
    disk = w["disk"]
    wheel_plan = None
    car_pose = {"quat": [0.0, 0.0, 0.0, 1.0], "translation": [0.0, 0.0, 0.0]}
    _manual = cw.get("manual") or {}
    _manual_on = bool(_manual.get("enabled"))
    _centers = scanner.manual_wheel_centers(_manual) if _manual_on else w.get("centers")
    if (w["available"] or _manual_on) and _centers and hub and tyre:
        corners = {}
        centers = _centers
        ground_place = bool(cw.get("groundPlace", True))
        ride_f = float(cw.get("rideHeightFront", 0.0)) / 1000.0   # + raises the body relative to the wheels
        ride_r = float(cw.get("rideHeightRear", 0.0)) / 1000.0
        kit_track = {"front": 0.0, "rear": 0.0} if _manual_on else kit_track_offsets(m, cfg["parts"])
        hub_off = {"front": float(cw.get("hubOffsetFront", 0)) / 1000.0,
                   "rear": float(cw.get("hubOffsetRear", 0)) / 1000.0}
        brake_off = {"front": float(cw.get("brakeOffsetFront", 0)) / 1000.0,
                     "rear": float(cw.get("brakeOffsetRear", 0)) / 1000.0}
        dw_def = (m.get("defaultConfig") or {}).get("wheels") or {}
        def stock_radius(axle):
            d = (dw_def.get("rear") if (axle == "rear" and dw_def.get("staggered")) else dw_def.get("front")) or {}
            return max(0.08, float(d.get("outer") or 29.0)) * 0.0254 * 0.5
        # Per-axle tyre contact line: both sides of an axle share one height (the lower of the
        # two rest hub heights so no tyre ever sinks) -> front/rear differences pitch the car,
        # while left/right skeleton rest jitter never introduces an artificial roll.
        axle_info = {"front": {"min_bottom": 1e9, "sum_x": 0.0, "n": 0, "zs": []},
                     "rear": {"min_bottom": 1e9, "sum_x": 0.0, "n": 0, "zs": []}}
        for corner in ("FL", "FR", "RL", "RR"):
            axle = "front" if corner in ("FL", "FR") else "rear"
            dims = cw[axle]
            c = list(centers[corner])
            h_met = (hub.get("metrics") or {}).get(axle) or (hub.get("metrics") or {}).get("front") or {}
            t_met = (tyre.get("metrics") or {}).get(axle) or (tyre.get("metrics") or {}).get("front") or {}
            h_outer = max(0.08, float(h_met.get("outerRadius") or (float(h_met.get("diameter") or 0.483) * 0.5)))
            t_outer = max(0.08, float(t_met.get("outerRadius") or (float(t_met.get("diameter") or 0.744) * 0.5)))
            t_inner = float(t_met.get("innerRadius") or 0.2415)
            if t_inner >= t_outer - 0.01:
                t_inner = t_outer * 0.65
            tw = max(0.08, float(t_met.get("width") or 0.338))
            rim_r = dims["rim"] * 0.0254 * 0.5          # target bead-seat radius (m)
            outer_r = dims["outer"] * 0.0254 * 0.5      # target tread radius (m)
            width_m = dims["width"] / 1000.0
            hub_radial = rim_r / h_outer
            w_scale = width_m / tw
            brake_scale = hub_radial * float(cw.get("brakeCaliperScale", cw.get("brakeScale", 1.0)) or 1.0)
            disc_scale = hub_radial * float(cw.get("brakeDiscScale", cw.get("brakeScale", 1.0)) or 1.0)
            ride_m = ride_f if axle == "front" else ride_r
            # Stock hub bone position + suspension (vertical) + body-kit track + user hub offset.
            # Lateral + = outward; hub+tyre and brake+disk get independent lateral offsets.
            side_sign = 1.0 if c[2] >= 0 else -1.0
            koff = kit_track.get(axle, 0.0)
            hub_z = c[2] + side_sign * (koff + hub_off[axle])
            brake_z = c[2] + side_sign * (koff + brake_off[axle])
            new_center = [c[0], c[1] - ride_m, hub_z]
            brake_center = [c[0], c[1] - ride_m, brake_z]
            # Tyre-bottom contact point used for the natural resting pose: with auto ground on
            # the actual tyre size decides; off keeps the stock tyre size (scaled tyres then
            # simply dip below / float above the ground).
            r_pose = outer_r if ground_place else stock_radius(axle)
            ai = axle_info[axle]
            bottom = c[1] - ride_m - r_pose
            if bottom < ai["min_bottom"]:
                ai["min_bottom"] = bottom
            ai["sum_x"] += c[0]
            ai["n"] += 1
            ai["zs"].append(hub_z)
            disk_d = float((disk or {}).get("metrics", {}).get("diameter") or 0.34)
            corners[corner] = {
                "center": new_center,
                "brakeCenter": brake_center,
                "trackOffset": round(koff, 4),
                "hubOffset": round(hub_off[axle], 4),
                "brakeOffset": round(brake_off[axle], 4),
                "hub": {"path": hub["paths"].get(corner), "scale": [hub_radial, hub_radial, w_scale], "name": hub["label"]},
                # tyres are remapped vertex-by-vertex: bead -> target rim radius, tread -> target outer radius
                "tyre": {"path": tyre["paths"].get(corner), "scale": [1.0, 1.0, 1.0], "name": tyre["label"],
                         "remap": {"innerNatural": t_inner, "outerNatural": t_outer,
                                   "innerTarget": rim_r, "outerTarget": outer_r, "widthScale": w_scale}},
                "disk": {"path": (disk["L"] if corner.endswith("L") else disk["R"]) if disk else None,
                         "scale": [disc_scale, disc_scale, 1.0], "radial": disc_scale},
                "brake": {"path": brake["paths"].get(corner) if brake else None,
                          "scale": [brake_scale, brake_scale, brake_scale]},
                "tyreOuterRadius": outer_r, "rimRadius": rim_r, "hubOuterRadius": h_outer,
                "tyreInnerRadius": t_inner, "tyreOuterNatural": t_outer, "widthScale": w_scale,
            }
        contacts = []
        for axle in ("front", "rear"):
            ai = axle_info[axle]
            if not ai["n"]:
                continue
            xa = ai["sum_x"] / ai["n"]
            for z in ai["zs"]:
                contacts.append((xa, ai["min_bottom"], z))
        # Natural resting pose of the rigid car on its tyre contact lines: bigger rear tyres or a
        # lower front ride height lift that axle and pitch the body like a real car (same in preview).
        car_pose = solve_ground_pose(contacts)
        wheel_plan = {"corners": corners, "front": cw["front"], "rear": cw["rear"], "staggered": cw["staggered"],
                      "groundPlace": ground_place, "pose": car_pose, "manual": _manual_on,
                      "rideHeightFront": int(cw.get("rideHeightFront") or 0),
                      "rideHeightRear": int(cw.get("rideHeightRear") or 0),
                      "kitTrack": {k: round(v, 4) for k, v in kit_track.items()},
                      "hubOffsetFront": int(cw.get("hubOffsetFront") or 0),
                      "hubOffsetRear": int(cw.get("hubOffsetRear") or 0),
                      "brakeOffsetFront": int(cw.get("brakeOffsetFront") or 0),
                      "brakeOffsetRear": int(cw.get("brakeOffsetRear") or 0)}

    # Materials referenced by selected parts + wheels
    used_mats = []
    used_set = set()

    def add_mat(name):
        base = name[:-4] if name.endswith("__pt") and name[:-4] in m["materials"] else name
        if base not in used_set and base in m["materials"]:
            used_set.add(base); used_mats.append(base)

    for p in parts:
        opt = None
        for s in m["slots"]:
            if s["id"] == p["slot"]:
                opt = next((o for o in s["options"] if o["id"] == p["id"]), None)
                break
        for mn in (opt or {}).get("materials", []):
            add_mat(mn)
    for acc in accessories:
        for mn in acc.get("materials", []):
            add_mat(mn)
    wheel_paths = set()
    if wheel_plan:
        for c in wheel_plan["corners"].values():
            for k in ("hub", "tyre", "disk", "brake"):
                if c[k].get("path"):
                    wheel_paths.add(c[k]["path"])
        # find material names via small glTF scan
        path_to_mats = {}
        for s in m["slots"]:
            for o in s["options"]:
                path_to_mats[o["id"]] = o["materials"]
        for pth in wheel_paths:
            mats = path_to_mats.get(pth)
            if not mats:
                j = scanner.load_gltf(ws / pth)
                mats = scanner._gltf_materials(j)
            for mn in mats:
                add_mat(mn)

    materials = {}
    paint_cfg = cfg.get("paints") or {}
    alpha_cfg = cfg.get("alphaTile") or {}
    carbon_cfg = cfg.get("carbonTile") or {}
    light_cols = fixture_plan["lightColors"]
    for mn in used_mats:
        spec = copy.deepcopy(m["materials"][mn])
        kind = spec.get("kind")
        src_files = spec.get("files", {})
        tex_files = {}
        if kind == "paint":
            pz = paint_cfg.get(mn)
            if pz:
                spec["paintColor"] = pz.get("color")
                spec["paintColor2"] = pz.get("color2")
                spec["paintType"] = pz.get("type") or "metallic"
                spec["metallic"] = pz.get("metallic", spec.get("metallic", 0.72))
                spec["roughness"] = pz.get("roughness", spec.get("roughness", 0.27))
                spec["clearcoat"] = pz.get("clearcoat", spec.get("clearcoat", 0.85))
                spec["clearcoatRoughness"] = pz.get("clearcoatRoughness", spec.get("clearcoatRoughness", 0.06))
                spec["paintFlake"] = pz.get("flake", spec.get("defaultFlake", 0.0))
                spec["paintFlakeSize"] = spec.get("defaultFlakeSize", 6.0)
        alpha_tile = alpha_cfg.get(mn) if kind == "alpha" else None
        for slot_name in ("diffuse", "normal", "arm", "emissive", "mask"):
            rel = src_files.get(slot_name)
            if not rel:
                continue
            if slot_name == "emissive" and kind == "light":
                continue  # composed below from On_D * enabled mask channels
            if slot_name == "mask" and kind == "light":
                continue
            if slot_name == "mask" and kind == "glass":
                gf = derive_glass(str(ws), str(TEX_CACHE), rel, spec.get("glassParams") or {}, maxsize=2048)
                tex_files["glassTint"] = gf["tint"]
                tex_files["glassAlpha"] = gf["alpha"]
                continue
            if kind == "alpha" and alpha_tile and alpha_tile.get("enabled") and slot_name in ("diffuse", "normal"):
                tex_files[slot_name] = derive_alpha_tile(
                    str(ws), str(TEX_CACHE), rel, alpha_tile.get("tiles", 4), alpha_tile.get("size", 1024),
                    want_alpha=(slot_name == "diffuse"))
                continue
            want_alpha = bool(kind == "alpha" and slot_name == "diffuse")
            p, _mime = convert_texture(str(ws), str(TEX_CACHE), rel, maxsize=2048, want_alpha=want_alpha, quality=92)
            tex_files[slot_name] = p
        if kind == "alpha" and alpha_tile:
            if alpha_tile.get("enabled"):
                spec["alphaTile"] = alpha_tile
            # UV channel selection applies to the alpha texture whether or not pre-tiling is on:
            # some sheets are not tiled but still sample a different UV set (e.g. Zonda Cinque Alpha_02).
            try:
                uvc = int(alpha_tile.get("uv", 0))
                spec.setdefault("uv", {})["diffuse"] = uvc
                spec.setdefault("uv", {})["normal"] = uvc
            except Exception:
                pass
        if kind == "light":
            st = {"head": bool(scene_lights.get("head")), "tail": bool(scene_lights.get("tail")),
                  "reverse": bool(scene_lights.get("reverse"))}
            on_rel, mask_rel = src_files.get("emissive"), src_files.get("mask")
            if any(st.values()) and on_rel and mask_rel:
                try:
                    tex_files["emissive"] = derive_light_emit(str(ws), str(TEX_CACHE), on_rel, mask_rel, st,
                                                              light_cols, maxsize=1024)
                    spec["emissiveStrength"] = 2.4
                except Exception:
                    spec["emissiveStrength"] = 0.0
            else:
                spec["emissiveStrength"] = 0.0
        if kind == "detail" and spec.get("interiorEmissive"):
            if scene_lights.get("interior"):
                ie = spec["interiorEmissive"]
                try:
                    tex_files["emissive"] = derive_interior_emit(
                        str(ws), str(TEX_CACHE), ie.get("diffuse"), ie.get("arm"), maxsize=1024,
                        invert=bool(((cfg.get("lights") or {}).get("interior") or {}).get("invert")))
                    spec["emissiveStrength"] = 2.4
                except Exception:
                    spec["emissiveStrength"] = 0.0
            else:
                spec["emissiveStrength"] = 0.0
        if kind == "carbon":
            ct = carbon_cfg.get(mn) if isinstance(carbon_cfg.get(mn), dict) else {}
            cd = spec.get("carbonDefaults") or {}
            fin = ct.get("finish") if ct.get("finish") in CARBON_FINISHES else (cd.get("finish") if cd.get("finish") in CARBON_FINISHES else "gloss")
            wv = ct.get("weave") if ct.get("weave") in CARBON_WEAVES else (cd.get("weave") if cd.get("weave") in CARBON_WEAVES else "carbon1")
            fd = CARBON_FINISH_DEFAULTS[fin]
            spec["carbonFinish"] = fin
            spec["carbonWeave"] = wv
            cuv = max(0, min(3, int(ct.get("uv", cd.get("uv", 2)))))
            spec["carbonUv"] = cuv
            uvs = spec.setdefault("uv", {})
            for _uk in ("diffuse", "normal", "arm", "emissive", "mask", "carbonBase", "carbonRough", "carbonMetal", "carbon"):
                if _uk in uvs or _uk.startswith("carbon"):
                    uvs[_uk] = cuv
            spec["roughness"] = round(float(fd["roughness"]), 3)
            spec["clearcoat"] = round(float(fd["clearcoat"]), 3)
            spec["clearcoatRoughness"] = round(float(fd["clearcoatRoughness"]), 3)
            spec["metallic"] = round(float(spec.get("metallic") if spec.get("metallic") is not None else 0.8), 3)
            if ct.get("enabled", True):
                try:
                    cc1 = ct.get("color1") or cd.get("color1", "#575757")
                    cc2 = ct.get("color2") or cd.get("color2", "#424242")
                    ctile = max(1, min(128, int(ct.get("tiles", cd.get("tiles", 11)))))
                    csz = max(256, min(4096, int(ct.get("texSize", cd.get("texSize", 1024)))))
                    tex_files["carbon"] = derive_carbon_texture(
                        str(TEX_CACHE), cc1, cc2, ctile, csz, fin, wv, "diffuse")
                    tex_files["carbonNormal"] = derive_carbon_texture(
                        str(TEX_CACHE), cc1, cc2, ctile, csz, fin, wv, "normal")
                    spec["carbonTile"] = [float(ctile), float(ctile)]
                    spec["carbonGenerated"] = {"tiles": ctile, "texSize": csz, "color1": cc1, "color2": cc2,
                                               "finish": fin, "weave": wv}
                    spec["carbonTextures"] = False
                except Exception:
                    tex_files["carbon"] = ensure_carbon_texture(str(TEX_CACHE))
            else:
                spec["carbonTextures"] = False
        spec["blenderFiles"] = tex_files
        materials[mn] = spec

    # Plate face texture variant: same model/material with diffuse swapped to the chosen artwork;
    # its companion normal / ARM maps (when the artwork ships them) swap in too.
    if plate_tex_sel:
        for mn in sorted(plate_base_mats):
            base_spec = materials.get(mn)
            if not isinstance(base_spec, dict):
                continue
            vs = copy.deepcopy(base_spec)
            vs["name"] = "%s__pt" % mn
            vs["plateTexture"] = plate_tex_sel.get("id")
            vs.setdefault("files", {})["diffuse"] = plate_tex_sel["file"]
            vs.setdefault("maps", {})["diffuse"] = plate_tex_sel.get("url") or ("/api/tex?p=" + urllib.parse.quote(plate_tex_sel["file"]))
            p_img, _mime = convert_texture(str(ws), str(TEX_CACHE), plate_tex_sel["file"], maxsize=2048,
                                           want_alpha=False, quality=92)
            vs.setdefault("blenderFiles", {})["diffuse"] = p_img
            for _slot, _uk in (("normal", "normal"), ("arm", "arm")):
                _rel = plate_tex_sel.get(_slot)
                if not _rel:
                    continue
                vs.setdefault("files", {})[_slot] = _rel
                vs.setdefault("maps", {})[_slot] = plate_tex_sel.get(_uk + "Url") or ("/api/tex?p=" + urllib.parse.quote(_rel))
                try:
                    _img, _m = convert_texture(str(ws), str(TEX_CACHE), _rel, maxsize=2048,
                                               want_alpha=False, quality=92)
                    vs.setdefault("blenderFiles", {})[_slot] = _img
                except Exception:
                    pass
            materials["%s__pt" % mn] = vs

    # Custom glass colours are baked per mask channel (G=front lamp glass, B=rear lamp glass,
    # R+clear=remaining windows/frames) into a single tint map with the original alpha map kept.
    # Every glass mesh uses this ``<mat>__custom`` variant, so one mesh can carry several regions.
    glass_colors = normalize_glass_colors(cfg.get("glassColors") or {})
    if any(glass_colors.values()):
        for mn in used_mats:
            base_spec = materials.get(mn)
            if not isinstance(base_spec, dict) or base_spec.get("kind") != "glass":
                continue
            mask_rel = (base_spec.get("files") or {}).get("mask")
            if not mask_rel:
                continue
            gf = derive_glass(str(ws), str(TEX_CACHE), mask_rel, base_spec.get("glassParams") or {},
                              maxsize=2048, colors=glass_colors)
            vs = copy.deepcopy(base_spec)
            vs["name"] = "%s__custom" % mn
            vs["glassColors"] = {k: v for k, v in glass_colors.items() if v}
            vs.setdefault("blenderFiles", {})["glassTint"] = gf["tint"]
            vs["blenderFiles"]["glassAlpha"] = gf["alpha"]
            materials["%s__custom" % mn] = vs

    # Animations
    anim_scope = (options or {}).get("animations", "all")
    if anim_scope == "none":
        anims = []
    else:
        want_ids = set() if anim_scope == "all" else set(anim_scope or [])
        include_common = bool((options or {}).get("includeCommonAnims", False))
        anims = []
        for a in m["animations"]:
            if not a.get("compatible"):
                continue
            if a["group"] == "common":
                if not include_common:
                    continue
                if want_ids and a["id"] not in want_ids:
                    continue
            elif want_ids and anim_scope != "all" and a["id"] not in want_ids:
                continue
            anims.append({"id": a["id"], "file": a["file"], "label": a["label"], "group": a["group"],
                          "frames": a["frames"], "fps": a["fps"], "activeBones": a["activeBones"],
                          "flipRotation": bool(a.get("flipRotation", False)),
                          "absoluteBones": list(a.get("absoluteBones", [])),
                          "rotPerm": list(a.get("rotPerm") or [0, 2, 1]),
                          "rotSigns": list(a.get("rotSigns") or ([1, 1, 1] if a.get("flipRotation") else [-1, -1, -1]))})

    lods = int((options or {}).get("lods", 4))
    lods = max(1, min(5, lods))

    slug = scanner.slugify(label or "tuned")[:32] or "tuned"
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    out_dir = EXPORT_DIR / m["car"]["id"]
    out_dir.mkdir(parents=True, exist_ok=True)
    blend_path = out_dir / ("%s-%s.blend" % (slug, stamp))
    geom_dir = out_dir / ("%s-%s_geo" % (slug, stamp))
    return {
        "schema": 1, "jobId": job_id, "createdAt": datetime.datetime.now().isoformat(timespec="seconds"),
        "workspace": str(ws), "car": m["car"], "config": cfg, "parts": parts, "accessories": accessories,
        "wheels": wheel_plan, "rootGltf": m["skeleton"]["rootGltf"], "glassColors": glass_colors,
        # rigid whole-car resting pose (glTF frame: quat + translation) standing on the tyres
        "carPose": car_pose, "carLift": round(float(car_pose["translation"][1]), 5),
        "hasWheelData": bool(wheel_plan),
        "wheelsMissingReason": None if wheel_plan else "该车未导出根骨架/轮位；可开启轮组冗余兼容模式手动指定轮位",
        "skeletonBones": m["skeleton"]["bones"],
        "materials": materials, "animations": anims,
        "fixtures": fixture_plan,
        "lights": {"colors": fixture_plan["lightColors"], "state": fixture_plan["lightState"]},
        "underglow": fixture_plan["underglowInfo"],
        "exhaust": fixture_plan["exhaustInfo"],
        "steer": fixture_plan["steerInfo"],
        "scene": scene,
        "options": {"lods": lods, "openBlender": bool((options or {}).get("openBlender", True)),
                    "label": label or "", "includeLodMeta": True,
                    "includeScene": bool((options or {}).get("includeScene", True)),
                    "includeSteer": bool((options or {}).get("includeSteer", True))},
        "output": {"blend": str(blend_path), "geomDir": str(geom_dir), "dir": str(out_dir)},
        "summary": describe_config(m, cfg),
    }


# ---------------------------------------------------------------------------
# Blender launcher
# ---------------------------------------------------------------------------
HDRI_DIR = Path(os.environ.get("NFS_HDRI_DIR") or (Path.home() / "Downloads"))
HDRI_EXTS = (".exr", ".hdr")


def _clean_user_path(raw):
    t = str(raw or "").strip()
    if len(t) >= 2 and t[0] == t[-1] and t[0] in ("'", '"'):
        t = t[1:-1].strip()
    return t


def _resolve_hdri_file(raw):
    """Resolve a user-supplied EXR/HDR path (absolute / ~ / env vars) or return None."""
    t = _clean_user_path(raw)
    if not t:
        return None
    try:
        q = Path(os.path.expandvars(os.path.expanduser(t)))
        if q.suffix.lower() not in HDRI_EXTS:
            return None
        q = q.resolve()
        return q if q.is_file() else None
    except Exception:
        return None


def list_hdri_dir(dir_path=None):
    """List EXR/HDR files in an arbitrary folder (defaults to the Downloads folder)."""
    raw = _clean_user_path(dir_path)
    d = Path(os.path.expandvars(os.path.expanduser(raw))) if raw else HDRI_DIR
    try:
        d = d.resolve()
    except Exception:
        d = d.absolute()
    if not d.is_dir():
        raise FileNotFoundError("文件夹不存在：%s" % d)
    out = []
    try:
        for p in sorted(d.iterdir(), key=lambda x: x.name.lower()):
            if p.is_file() and p.suffix.lower() in HDRI_EXTS:
                try:
                    sz = p.stat().st_size
                except Exception:
                    sz = 0
                out.append({"name": p.name, "size": sz, "path": str(p)})
    except Exception as e:
        raise RuntimeError("无法读取文件夹：%s（%s）" % (d, e))
    try:
        parent = str(d.parent) if d.parent != d else ""
    except Exception:
        parent = ""
    return {"dir": str(d), "parent": parent, "files": out}


def list_hdri_files(dir_path=None):
    try:
        return list_hdri_dir(dir_path)["files"]
    except Exception:
        return []


_HDRI_LOCK = threading.Lock()


def hdri_preview_path(name=None, path=None):
    src = _resolve_hdri_file(path) if path else None
    if src is None and name:
        nm = os.path.basename(_clean_user_path(name))
        if nm:
            src = _resolve_hdri_file(HDRI_DIR / nm)
    if src is None:
        raise FileNotFoundError("未找到环境贴图（支持 .exr / .hdr）：%s" % (path or name or ""))
    cache_dir = TEX_CACHE / "hdri"
    cache_dir.mkdir(parents=True, exist_ok=True)
    key = hashlib.sha1(("%s|%d|%d" % (str(src).lower(), src.stat().st_size, int(src.stat().st_mtime))).encode("utf-8")).hexdigest()[:16]
    out = cache_dir / (key + ".hdr")
    if out.is_file() and out.stat().st_size > 2048:
        return out
    with _HDRI_LOCK:
        if out.is_file() and out.stat().st_size > 2048:
            return out
        blender = find_blender()
        if not blender:
            raise RuntimeError("未找到 Blender，无法转换环境贴图预览")
        code = (
            "import bpy, sys\n"
            "a = sys.argv[sys.argv.index('--') + 1:]\n"
            "src, dst = a[0], a[1]\n"
            "img = bpy.data.images.load(src)\n"
            "w, h = img.size\n"
            "if w > 2048:\n"
            "    img.scale(2048, max(1, int(2048 * h / float(w))))\n"
            "sc = bpy.context.scene\n"
            "sc.view_settings.view_transform = 'Raw'\n"
            "sc.view_settings.look = 'None'\n"
            "sc.view_settings.exposure = 0\n"
            "sc.view_settings.gamma = 1\n"
            "sc.render.image_settings.file_format = 'HDR'\n"
            "sc.render.image_settings.color_depth = '32'\n"
            "sc.render.image_settings.color_mode = 'RGB'\n"
            "img.save_render(dst, scene=sc)\n"
        )
        tmp = out.with_suffix(".tmp.hdr")
        r = subprocess.run([blender, "-b", "--factory-startup", "--python-expr", code, "--", str(src), str(tmp)],
                           capture_output=True, timeout=120)
        if r.returncode != 0 or not tmp.is_file():
            raise RuntimeError("环境贴图转换失败")
        os.replace(tmp, out)
        return out


_HDRI_PICK_LOCK = threading.Lock()


def _pick_hdri_win32(init_dir, initial_file=None):
    """Native Windows open-file dialog through comdlg32 (ctypes, no tkinter needed)."""
    import ctypes
    from ctypes import wintypes

    class OPENFILENAMEW(ctypes.Structure):
        _fields_ = [
            ("lStructSize", wintypes.DWORD),
            ("hwndOwner", wintypes.HWND),
            ("hInstance", wintypes.HINSTANCE),
            ("lpstrFilter", wintypes.LPCWSTR),
            ("lpstrCustomFilter", wintypes.LPWSTR),
            ("nMaxCustFilter", wintypes.DWORD),
            ("nFilterIndex", wintypes.DWORD),
            ("lpstrFile", wintypes.LPWSTR),
            ("nMaxFile", wintypes.DWORD),
            ("lpstrFileTitle", wintypes.LPWSTR),
            ("nMaxFileTitle", wintypes.DWORD),
            ("lpstrInitialDir", wintypes.LPCWSTR),
            ("lpstrTitle", wintypes.LPCWSTR),
            ("Flags", wintypes.DWORD),
            ("nFileOffset", wintypes.WORD),
            ("nFileExtension", wintypes.WORD),
            ("lpstrDefExt", wintypes.LPCWSTR),
            ("lCustData", wintypes.LPARAM),
            ("lpfnHook", ctypes.c_void_p),
            ("lpTemplateName", wintypes.LPCWSTR),
            ("pvReserved", ctypes.c_void_p),
            ("dwReserved", wintypes.DWORD),
            ("FlagsEx", wintypes.DWORD),
        ]

    filt = ("EXR / HDR 环境贴图 (*.exr;*.hdr)\0*.exr;*.hdr\0"
            "OpenEXR (*.exr)\0*.exr\0"
            "Radiance HDR (*.hdr)\0*.hdr\0"
            "所有文件 (*.*)\0*.*\0\0")
    buf = ctypes.create_unicode_buffer(32768)
    if initial_file and os.path.isfile(initial_file):
        buf.value = str(initial_file)
    ofn = OPENFILENAMEW()
    ofn.lStructSize = ctypes.sizeof(OPENFILENAMEW)
    try:
        ofn.hwndOwner = ctypes.windll.user32.GetForegroundWindow() or None
    except Exception:
        ofn.hwndOwner = None
    ofn.hInstance = None
    ofn.lpstrFilter = filt
    ofn.nFilterIndex = 1
    ofn.lpstrFile = ctypes.cast(buf, wintypes.LPWSTR)
    ofn.nMaxFile = 32768
    ofn.lpstrInitialDir = init_dir or None
    ofn.lpstrTitle = "选择环境贴图（EXR / HDR）"
    # OFN_EXPLORER | OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR | OFN_ENABLESIZING
    ofn.Flags = 0x00080000 | 0x00001000 | 0x00000800 | 0x00000008 | 0x00800000
    ofn.lpstrDefExt = "exr"
    try:
        fn = ctypes.windll.comdlg32.GetOpenFileNameW
        fn.argtypes = [ctypes.POINTER(OPENFILENAMEW)]
        fn.restype = wintypes.BOOL
        ok = fn(ctypes.byref(ofn))
    except Exception as e:
        raise RuntimeError("调用系统文件选择窗口失败：%s" % e)
    out = buf.value.strip()
    # GetOpenFileName returns 0 both on cancel and on error; only trust non-empty result.
    if not ok or not out:
        return None
    return out


def _pick_hdri_tk(init_dir):
    import tkinter
    from tkinter import filedialog
    root = tkinter.Tk()
    try:
        root.withdraw()
        try:
            root.attributes("-topmost", True)
        except Exception:
            pass
        root.update()
        return filedialog.askopenfilename(
            parent=root, title="选择环境贴图（EXR / HDR）", initialdir=init_dir,
            filetypes=[("EXR / HDR 环境贴图", "*.exr *.hdr"), ("OpenEXR", "*.exr"),
                       ("Radiance HDR", "*.hdr"), ("所有文件", "*.*")]) or None
    finally:
        try:
            root.destroy()
        except Exception:
            pass


def hdri_pick_dialog(initial=None):
    """Open the OS file picker (server machine) for an arbitrary EXR/HDR file."""
    init_dir = None
    init_file = _resolve_hdri_file(initial)
    if init_file is not None:
        init_dir = str(init_file.parent)
    else:
        t = _clean_user_path(initial)
        if t:
            try:
                q = Path(os.path.expandvars(os.path.expanduser(t)))
                if q.is_dir():
                    init_dir = str(q)
            except Exception:
                pass
    if not init_dir:
        init_dir = str(HDRI_DIR) if HDRI_DIR.is_dir() else str(Path.home())
    with _HDRI_PICK_LOCK:
        errors = []
        if sys.platform == "win32":
            try:
                return _pick_hdri_win32(init_dir, init_file)
            except Exception as e:
                errors.append(str(e))
            try:
                return _pick_hdri_tk(init_dir)
            except Exception as e:
                errors.append(str(e))
        else:
            try:
                return _pick_hdri_tk(init_dir)
            except Exception as e:
                errors.append(str(e))
        raise RuntimeError("；".join([x for x in errors if x])[:400] or "无法打开文件选择窗口")


def find_blender(preferred=None):
    candidates = []
    preferred = preferred or PREFERRED_BLENDER
    if preferred:
        candidates.append(preferred)
    env = os.environ.get("NFS_BLENDER")
    if env:
        candidates.append(env)
    for ver in ("5.0", "4.5", "4.4", "4.3", "4.2", "4.1"):
        candidates.append(r"C:\Program Files\Blender Foundation\Blender %s\blender.exe" % ver)
        pf = os.environ.get("ProgramFiles", r"C://Program Files")
        candidates.append(os.path.join(pf, "Blender Foundation", "Blender %s" % ver, "blender.exe"))
    for c in candidates:
        if c and os.path.isfile(c):
            return c
    w = shutil.which("blender")
    return w


def _run_export_job(job_id, plan, plan_path, blender_exe, open_blender):
    job = JOBS[job_id]
    script = str(BLENDER_SCRIPT)
    cmd = [blender_exe, "-b", "--factory-startup", "--python", script, "--",
           "--plan", str(plan_path)] + (["--open"] if open_blender else [])
    job.update(status="running", stage="正在启动 Blender 并组装车辆…", progress=8)
    try:
        env = dict(os.environ)
        env["PYTHONIOENCODING"] = "utf-8"
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                encoding="utf-8", errors="replace", env=env, cwd=str(PROGRAM_DIR))
        log_lines = []
        # Blender's Python stdout isn't always flushed line-buffered; read char blocks safely
        for line in iter(proc.stdout.readline, ""):
            line = line.rstrip("\r\n")
            if not line:
                continue
            log_lines.append(line)
            if len(log_lines) > 300:
                log_lines = log_lines[-300:]
            m = re.search(r"\[garage:(\d+)\]\s*(.*)", line)
            if m:
                job["progress"] = max(job.get("progress", 0), min(97, int(m.group(1))))
                job["stage"] = m.group(2).strip()
            job["logTail"] = "\n".join(log_lines[-40:])
        proc.stdout.close()
        rc = proc.wait()
        job["logTail"] = "\n".join(log_lines[-80:])
        blend = plan["output"]["blend"]
        if rc != 0 or not os.path.exists(blend):
            job.update(status="error", stage="Blender 导出失败", error="Blender 进程退出码 %s" % rc,
                       progress=100)
            return
        opened = False
        if open_blender:
            try:
                flags = 0
                if os.name == "nt":
                    flags = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS
                subprocess.Popen([blender_exe, blend], cwd=str(WORKSPACE), creationflags=flags if os.name == "nt" else 0,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                opened = True
            except Exception:
                opened = False
        stats = {}
        for line in reversed(log_lines):
            if line.startswith("[garage-result] "):
                try:
                    stats = json.loads(line[len("[garage-result] "):])
                except Exception:
                    pass
                break
        job.update(status="done", stage="已生成 Blender 工程" + ("，并已启动 Blender" if opened else ""),
                   progress=100, blend=blend, opened=opened, stats=stats)
    except Exception as e:
        job.update(status="error", stage="导出异常", error=str(e), progress=100,
                   logTail=(job.get("logTail", "") + "\n" + traceback.format_exc())[-4000:])


# ---------------------------------------------------------------------------
# HTTP handler
# ---------------------------------------------------------------------------
class Handler(BaseHTTPRequestHandler):
    server_version = "NFSGarage/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        # Keep console readable: only API errors are printed by handlers.
        pass

    # ---- helpers
    def _send(self, code, body=b"", ctype="application/json; charset=utf-8", headers=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store" if ctype.startswith("application/json") else "no-cache")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False))

    def _read_json(self):
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n) if n else b"{}"
        return json.loads(raw.decode("utf-8"))

    def _safe_ws_path(self, rel):
        rel = urllib.parse.unquote(rel).replace("\\", "/")
        p = (WORKSPACE / rel).resolve()
        ws = WORKSPACE.resolve()
        try:
            p.relative_to(ws)
        except ValueError:
            return None
        return p

    # ---- GET
    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)
        try:
            if path == "/" or path == "/index.html":
                return self._serve_file(APP_DIR / "index.html")
            if path.startswith("/static/"):
                rel = path[len("/static/"):]
                p = (APP_DIR / rel).resolve()
                try:
                    p.relative_to(APP_DIR.resolve())
                except ValueError:
                    return self._send(404, "not found", "text/plain")
                return self._serve_file(p)
            if path.startswith("/files/"):
                rel = path[len("/files/"):]
                p = self._safe_ws_path(rel)
                if not p or not p.is_file():
                    return self._send(404, "file not found", "text/plain; charset=utf-8")
                return self._serve_file(p, allow_range=True)
            if path == "/api/health":
                return self._json({"ok": True, "cars": len(STATE["cars"]), "workspace": str(WORKSPACE),
                                   "blender": find_blender()})
            if path == "/api/cars":
                if qs.get("refresh"):
                    reindex()
                with STATE_LOCK:
                    return self._json({"cars": STATE["cars"], "indexedAt": STATE["indexedAt"]})
            if path.startswith("/api/manifest/"):
                car_id = urllib.parse.unquote(path[len("/api/manifest/"):])
                if qs.get("refresh"):
                    reindex()
                m = get_manifest(car_id)
                if not m:
                    return self._json({"error": "未知车辆"}, 404)
                return self._json(m)
            if path == "/api/anim-overrides":
                return self._json({"overrides": load_anim_overrides()})
            if path == "/api/presets":
                car_id = qs.get("car", [""])[0]
                if not get_manifest(car_id):
                    return self._json({"error": "未知车辆"}, 404)
                return self._json({"presets": list_presets(car_id), "defaultId": get_default_preset(car_id)})
            if path == "/api/carbon-tex":
                c1 = _hex_or(qs.get("c1", ["#575757"])[0], "#575757")
                c2 = _hex_or(qs.get("c2", ["#424242"])[0], "#424242")
                try:
                    t = int(float(qs.get("t", ["11"])[0]))
                    sz = int(float(qs.get("s", ["1024"])[0]))
                except Exception:
                    t, sz = 11, 1024
                t = max(1, min(128, t)); sz = max(256, min(4096, sz))
                fin = qs.get("f", ["gloss"])[0]
                wv = qs.get("w", ["twill"])[0]
                kd = qs.get("k", ["diffuse"])[0]
                out = derive_carbon_texture(str(TEX_CACHE), c1, c2, t, sz, fin, wv, kd)
                return self._serve_file(Path(out), ctype="image/png", cache=True)
            if path == "/api/hdri/list":
                try:
                    info = list_hdri_dir(qs.get("dir", [""])[0])
                    return self._json(info)
                except Exception as e:
                    return self._json({"error": str(e), "dir": qs.get("dir", [""])[0], "parent": "", "files": []}, 400)
            if path == "/api/hdri/preview":
                nm = qs.get("name", [""])[0]
                pp = qs.get("path", [""])[0]
                try:
                    out = hdri_preview_path(name=nm, path=pp)
                except Exception as e:
                    return self._json({"error": str(e)}, 404)
                return self._serve_file(Path(out), ctype="application/octet-stream", cache=True)
            if path == "/api/export/status":
                jid = qs.get("job", [""])[0]
                with JOBS_LOCK:
                    job = JOBS.get(jid)
                if not job:
                    return self._json({"error": "任务不存在"}, 404)
                return self._json(job)
            if path == "/api/tex":
                rel = qs.get("p", [""])[0]
                if not rel:
                    return self._send(400, "missing p", "text/plain")
                p = self._safe_ws_path(rel)
                if not p or not p.is_file():
                    return self._send(404, "not found", "text/plain")
                try:
                    maxsize = int(qs.get("size", ["1024"])[0])
                except ValueError:
                    maxsize = 1024
                maxsize = max(128, min(2048, maxsize))
                want_alpha = qs.get("a", ["0"])[0] in ("1", "true")
                mode = qs.get("mode", [""])[0]
                if mode in ("glassTint", "glassAlpha"):
                    gp_raw = qs.get("gp", [""])[0]
                    try:
                        pad = "=" * (-len(gp_raw) % 4)
                        gparams = json.loads(base64.urlsafe_b64decode((gp_raw + pad).encode("ascii")).decode("utf-8"))
                    except Exception:
                        gparams = {}
                    gcolors = None
                    if mode == "glassTint":
                        gc_raw = qs.get("gc", [""])[0]
                        if gc_raw:
                            try:
                                pad = "=" * (-len(gc_raw) % 4)
                                gcolors = normalize_glass_colors(json.loads(
                                    base64.urlsafe_b64decode((gc_raw + pad).encode("ascii")).decode("utf-8")))
                            except Exception:
                                gcolors = None
                    gf = derive_glass(str(WORKSPACE), str(TEX_CACHE), rel, gparams, maxsize=maxsize, colors=gcolors)
                    return self._serve_file(Path(gf["tint" if mode == "glassTint" else "alpha"]), ctype="image/png", cache=True)
                if mode in ("r2g", "lightmask"):
                    mask_rel = qs.get("m", [""])[0]
                    mp = self._safe_ws_path(mask_rel) if mask_rel else None
                    if mode == "lightmask" and (not mp or not mp.is_file()):
                        mode = ""
                    else:
                        out, mime = convert_derived(str(WORKSPACE), str(TEX_CACHE), rel, mode,
                                                    mask_rel if mask_rel else None, maxsize=maxsize)
                        return self._serve_file(Path(out), ctype=mime, cache=True)
                if mode == "lightEmit":
                    mask_rel = qs.get("m", [""])[0]
                    mp = self._safe_ws_path(mask_rel) if mask_rel else None
                    if not mp or not mp.is_file():
                        return self._send(404, "mask not found", "text/plain")
                    st_raw = qs.get("st", ["0,0,0"])[0].split(",")
                    st = {"head": st_raw[0:1] == ["1"], "tail": st_raw[1:2] == ["1"], "reverse": st_raw[2:3] == ["1"]}
                    cols = {}
                    c_raw = qs.get("c", [""])[0]
                    if c_raw:
                        try:
                            pad = "=" * (-len(c_raw) % 4)
                            cols = json.loads(base64.urlsafe_b64decode((c_raw + pad).encode("ascii")).decode("utf-8"))
                        except Exception:
                            cols = {}
                    out = derive_light_emit(str(WORKSPACE), str(TEX_CACHE), rel, mask_rel, st, cols,
                                            maxsize=min(2048, max(256, maxsize)))
                    if not out or not Path(out).is_file():
                        return self._send(404, "no emit", "text/plain")
                    return self._serve_file(Path(out), ctype="image/png", cache=True)
                if mode == "intEmit":
                    arm_rel = qs.get("m", [""])[0]
                    mp = self._safe_ws_path(arm_rel) if arm_rel else None
                    if not mp or not mp.is_file():
                        return self._send(404, "arm not found", "text/plain")
                    inv = qs.get("inv", [""])[0] in ("1", "true", "True")
                    out = derive_interior_emit(str(WORKSPACE), str(TEX_CACHE), rel, arm_rel,
                                               maxsize=min(2048, max(256, maxsize)), invert=inv)
                    return self._serve_file(Path(out), ctype="image/png", cache=True)
                if mode == "alphaTile":
                    try:
                        tiles = int(float(qs.get("t", ["4"])[0]))
                        tsize = int(float(qs.get("s", ["1024"])[0]))
                    except Exception:
                        tiles, tsize = 4, 1024
                    out = derive_alpha_tile(str(WORKSPACE), str(TEX_CACHE), rel, tiles, tsize, want_alpha=want_alpha)
                    return self._serve_file(Path(out), ctype="image/png", cache=True)
                out, mime = convert_texture(str(WORKSPACE), str(TEX_CACHE), rel, maxsize=maxsize,
                                            want_alpha=want_alpha, quality=88)
                return self._serve_file(Path(out), ctype=mime, cache=True)
            if path == "/api/file":
                # open containing folder or file in Explorer (POST is safer, but allow GET for simplicity)
                target = qs.get("open", [""])[0]
                return self._json({"error": "use POST"}, 405)
            return self._send(404, "not found", "text/plain; charset=utf-8")
        except BrokenPipeError:
            return
        except Exception as e:
            traceback.print_exc()
            if path.startswith("/api/"):
                return self._json({"error": str(e)}, 500)
            return self._send(500, "internal error", "text/plain; charset=utf-8")

    def do_HEAD(self):
        self.do_GET()

    # ---- POST
    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        try:
            body = self._read_json()
            if path == "/api/hdri/pick":
                try:
                    chosen = hdri_pick_dialog(initial=body.get("path") or body.get("dir") or "")
                except Exception as e:
                    return self._json({"error": "无法打开文件选择窗口：%s" % e}, 500)
                if not chosen:
                    return self._json({"cancelled": True})
                try:
                    q = Path(chosen).resolve()
                    return self._json({"path": str(q), "name": q.name, "dir": str(q.parent)})
                except Exception as e:
                    return self._json({"error": str(e)}, 500)
            if path == "/api/anim-overrides":
                car_id = body.get("carId", "")
                anim_id = body.get("animId", "")
                m = get_manifest(car_id)
                if not m:
                    return self._json({"error": "未知车辆"}, 404)
                if not any(a.get("id") == anim_id for a in m.get("animations", [])):
                    return self._json({"error": "未知动画"}, 404)
                data = load_anim_overrides()
                per = data.setdefault(car_id, {}) if isinstance(data.get(car_id), dict) else data.setdefault(car_id, {})
                side = body.get("side") if body.get("side") in ("L", "R") else None
                if body.get("reset"):
                    if side:
                        ent = per.get(anim_id) if isinstance(per.get(anim_id), dict) else None
                        if ent and isinstance(ent.get("sides"), dict):
                            ent["sides"].pop(side, None)
                            if not ent["sides"]:
                                ent.pop("sides", None)
                            if not ent:
                                per.pop(anim_id, None)
                    else:
                        per.pop(anim_id, None)
                    if not per:
                        data.pop(car_id, None)
                    save_anim_overrides(data)
                    apply_anim_overrides(car_id, m)
                    return self._json({"ok": True, "override": None})
                valid = _valid_rot_override(body.get("perm"), body.get("signs"))
                if not valid:
                    return self._json({"error": "轴映射参数无效"}, 400)
                if side:
                    ent = per.get(anim_id) if isinstance(per.get(anim_id), dict) else {}
                    ent.setdefault("sides", {})[side] = valid
                    per[anim_id] = ent
                else:
                    old_ent = per.get(anim_id) if isinstance(per.get(anim_id), dict) else {}
                    keep_sides = old_ent.get("sides") if isinstance(old_ent.get("sides"), dict) else {}
                    ent = dict(valid)
                    if keep_sides:
                        ent["sides"] = keep_sides
                    per[anim_id] = ent
                save_anim_overrides(data)
                apply_anim_overrides(car_id, m)
                return self._json({"ok": True, "override": valid})
            if path == "/api/presets":
                car_id = body.get("carId", "")
                data = save_preset(car_id, body.get("name"), body.get("config"), body.get("id"))
                return self._json({"ok": True, "preset": data})
            if path == "/api/presets/default":
                car_id = body.get("carId", "")
                if not get_manifest(car_id):
                    return self._json({"error": "未知车辆"}, 404)
                try:
                    did = set_default_preset(car_id, body.get("id") or None)
                except ValueError as e:
                    return self._json({"error": str(e)}, 404)
                return self._json({"ok": True, "defaultId": did})
            if path == "/api/export":
                car_id = body.get("carId", "")
                m = get_manifest(car_id)
                if not m:
                    return self._json({"error": "未知车辆"}, 404)
                cfg = sanitize_config(m, body.get("config") if isinstance(body.get("config"), dict) else m["defaultConfig"])
                options = body.get("options") if isinstance(body.get("options"), dict) else {}
                label = (body.get("label") or body.get("name") or "tuned").strip()
                jid = uuid.uuid4().hex[:12]
                plan = build_plan(m, cfg, options, jid, label)
                os.makedirs(plan["output"]["geomDir"], exist_ok=True)
                plan_path = Path(plan["output"]["dir"]) / ("plan-%s.json" % jid)
                plan_path.write_text(json.dumps(plan, ensure_ascii=False, indent=1), encoding="utf-8")
                blender = find_blender(body.get("blenderPath"))
                if not blender:
                    return self._json({"error": "未找到 Blender，可设置环境变量 NFS_BLENDER 或在请求中传入 blenderPath"}, 400)
                job = {"id": jid, "status": "queued", "progress": 0, "stage": "准备导出…", "carId": car_id,
                       "createdAt": datetime.datetime.now().isoformat(timespec="seconds"),
                       "plan": str(plan_path), "blend": plan["output"]["blend"], "opened": False,
                       "error": None, "logTail": "", "stats": {}, "summary": plan["summary"],
                       "openRequested": bool(options.get("openBlender", True))}
                with JOBS_LOCK:
                    JOBS[jid] = job
                t = threading.Thread(target=_run_export_job, args=(jid, plan, plan_path, blender, job["openRequested"]), daemon=True)
                t.start()
                return self._json({"ok": True, "job": job})
            if path == "/api/export/plan":
                # Dry run: returns the plan without touching Blender (useful for debugging / CLI).
                car_id = body.get("carId", "")
                m = get_manifest(car_id)
                if not m:
                    return self._json({"error": "未知车辆"}, 404)
                cfg = sanitize_config(m, body.get("config") or m["defaultConfig"])
                plan = build_plan(m, cfg, body.get("options") or {}, "dryrun", body.get("label") or "tuned")
                plan = {k: v for k, v in plan.items() if k != "materials"}
                return self._json(plan)
            if path == "/api/reveal":
                target = body.get("path", "")
                p = Path(target)
                if not p.exists():
                    return self._json({"error": "文件不存在"}, 404)
                try:
                    if os.name == "nt":
                        subprocess.Popen(["explorer", "/select,", str(p)])
                    elif sys.platform == "darwin":
                        subprocess.Popen(["open", "-R", str(p)])
                    else:
                        subprocess.Popen(["xdg-open", str(p.parent)])
                    return self._json({"ok": True})
                except Exception as e:
                    return self._json({"error": str(e)}, 500)
            if path == "/api/open_blend":
                blend = body.get("blend", "")
                p = Path(blend)
                if not p.is_file():
                    return self._json({"error": "工程文件不存在"}, 404)
                exe = find_blender(body.get("blenderPath"))
                if not exe:
                    return self._json({"error": "未找到 Blender"}, 400)
                flags = (subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS) if os.name == "nt" else 0
                subprocess.Popen([exe, str(p)], cwd=str(WORKSPACE), creationflags=flags,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                return self._json({"ok": True})
            return self._json({"error": "not found"}, 404)
        except BrokenPipeError:
            return
        except Exception as e:
            traceback.print_exc()
            return self._json({"error": str(e)}, 500)

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        try:
            m = re.match(r"^/api/presets/([^/]+)/([^/]+)$", path)
            if m:
                car_id, pid = urllib.parse.unquote(m.group(1)), urllib.parse.unquote(m.group(2))
                ok = delete_preset(car_id, pid)
                return self._json({"ok": ok})
            return self._json({"error": "not found"}, 404)
        except Exception as e:
            return self._json({"error": str(e)}, 500)

    # ---- static files
    def _serve_file(self, p, ctype=None, cache=False, allow_range=False):
        p = Path(p)
        if not p.is_file():
            return self._send(404, "not found", "text/plain")
        data = p.read_bytes()
        if ctype is None:
            ctype = mimetypes.guess_type(str(p))[0] or "application/octet-stream"
            if p.suffix.lower() == ".js":
                ctype = "application/javascript; charset=utf-8"
            elif p.suffix.lower() == ".css":
                ctype = "text/css; charset=utf-8"
            elif p.suffix.lower() in (".gltf",):
                ctype = "model/gltf+json"
            elif p.suffix.lower() in (".html",):
                ctype = "text/html; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "public, max-age=86400" if cache else "no-cache")
        if p.suffix.lower() == ".gltf":
            self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    global WORKSPACE, PREFERRED_BLENDER
    ap = argparse.ArgumentParser(description="NFS Garage - 车辆资源预览与改装工具（便携，无固定绝对路径）")
    ap.add_argument("--port", type=int, default=47800, help="监听端口（默认 47800）")
    ap.add_argument("--no-browser", action="store_true", help="启动后不自动打开浏览器")
    ap.add_argument("--workspace", default=None,
                    help="车辆资源目录（默认读取同目录 workspace.txt；首次启动会弹窗选择并保存）")
    ap.add_argument("--pick-workspace", action="store_true", help="重新弹窗选择资源目录并保存")
    ap.add_argument("--blender", default=None, help="Blender 可执行文件路径（默认自动探测，也可用环境变量 NFS_BLENDER）")
    args = ap.parse_args()
    explicit = (args.workspace or "").strip() or (os.environ.get("NFS_WORKSPACE") or "").strip()
    if args.pick_workspace and not explicit:
        cur, _ = _read_saved_workspace()
        picked = choose_workspace(cur if (cur and cur.is_dir()) else PROGRAM_DIR.parent,
                                  "请选择 NFS 资源目录（包含 Common 与各车辆文件夹）。", allow_gui=True)
        if picked is None:
            print("[garage] 未选择资源目录，继续使用已保存/默认目录。")
            WORKSPACE = resolve_workspace(None)
        else:
            WORKSPACE = picked
    elif explicit:
        WORKSPACE = _resolve_rel(explicit)
    else:
        saved, raw = _read_saved_workspace()
        if saved is not None and saved.is_dir():
            WORKSPACE = saved
        else:
            if raw and saved is not None:
                reason = "上次保存的资源目录不存在：\n%s\n\n请重新选择 NFS 资源目录（包含 Common 与各车辆文件夹）。" % saved
            else:
                reason = "欢迎使用 NFS Garage！\n\n首次启动请选择 NFS 资源目录（解压后的资源根目录，里面包含 Common 文件夹与各车辆文件夹）。\n选择后会自动保存，下次启动不再询问。"
            picked = choose_workspace(saved if (saved and saved.is_dir()) else PROGRAM_DIR.parent,
                                      reason, allow_gui=True)
            if picked is not None and picked.is_dir():
                WORKSPACE = picked
            else:
                WORKSPACE = resolve_workspace(None)
                print("[garage] 未选择资源目录，暂用:", WORKSPACE)
    scanner.WORKSPACE = WORKSPACE
    PREFERRED_BLENDER = args.blender
    con = CONFIG_DIR
    print("=" * 62)
    print("  NFS GARAGE · 极品飞车集结 车辆预览与改装工坊")
    print("=" * 62)
    print("资源目录:", WORKSPACE)
    print("程序目录:", PROGRAM_DIR)
    print("存档/导出/缓存:", con, "|", EXPORT_DIR, "|", CACHE_DIR)
    if not WORKSPACE.is_dir():
        print("⚠ 资源目录不存在，请检查 --workspace / NFS_WORKSPACE / workspace.txt")
    reindex()
    for c in STATE["cars"]:
        st = c.get("stats") or {}
        print("  - %-38s %2d 项改装 · 套件 %d · 动画 %d" % (c["name"][:36], st.get("tuningOptions", 0), st.get("kits", 0), st.get("carAnimations", 0)))
    blender = find_blender()
    print("Blender:", blender or "未找到（仍可预览，导出前请安装或设置 NFS_BLENDER）")
    port = args.port
    httpd = None
    for attempt in range(12):
        try:
            httpd = Server(("127.0.0.1", port), Handler)
            break
        except OSError:
            port += 1
    url = "http://127.0.0.1:%d/" % port
    print("打开浏览器访问:", url)
    print("按 Ctrl+C 结束服务\n")
    if not args.no_browser:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")


if __name__ == "__main__":
    main()

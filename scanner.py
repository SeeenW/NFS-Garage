# -*- coding: utf-8 -*-
"""Scans the NFS Mobile asset library and produces a complete car manifest.

Nothing in here is hard-coded to specific cars: new car folders with a ``FullStock``
directory (plus optional ``Tuning`` / ``Animation`` folders) are discovered automatically.
"""
from __future__ import annotations

import json
import math
import os
import re
import struct
import urllib.parse
from pathlib import Path

from materials import (CAR_DEFAULT_PAINTS, TextureIndex, _tex_ref, hex_to_rgb, make_material_resolver,
                       parse_matfile)

PROGRAM_DIR = Path(__file__).resolve().parent
WORKSPACE = PROGRAM_DIR.parent
SKIP_TOP = {"NFS_Garage", "_inspect", ".workbuddy", ".git", "node_modules", "Common"}

CAR_NAME_OVERRIDES = {
    "AgeraR": "Koenigsegg Agera R",
    "BYD_YangWang_U9": "仰望 U9 · Yangwang U9",
    "Lamborghini Centenario_LP770-4 2016": "Lamborghini Centenario LP770-4 2016",
    "Lamborghini Revuelto 2023": "Lamborghini Revuelto 2023",
    "Lamborghini Sesto_Elemento 2011": "Lamborghini Sesto Elemento 2011",
    "MC20_2021": "Maserati MC20 2021",
    "Mercedes Benz AMG_One": "Mercedes-AMG ONE",
    "Nissan_GT-R Premium 2017": "Nissan GT-R Premium 2017",
    "Pagani_Zonda_Cinque_Coupe_2009": "Pagani Zonda Cinque Coupé 2009",
    "SU7": "Xiaomi SU7",
}

# Cars whose stock wing is part of the rear-kit mesh (not a separate FullStock spoiler part):
# Zonda Cinque.  The wing shells baked into the rear kit mesh are detected by
# detect_embedded_wing(); the spoiler slot gets an explicit "原厂（自带尾翼）" stock option and
# 不安装 / Tuning wings hide those shells instead of layering a second wing.
STOCK_SPOILER_IN_KIT = ("zonda-cinque-coupe-2009",)
# Box (glTF car frame, metres) around the rear wing that is baked into the Zonda rear kits:
# every shell lying completely inside this box belongs to the stock wing assembly.
WING_BOX = {"xMax": -1.55, "yMin": 0.62, "yMax": 0.85}
EMBEDDED_SPOILER_ID = "__embedded__"

# License plate face textures available under Common/License/Textures (*_D.png).  Every plate
# model can be paired with any of these 2:1 face textures (defaults per model come from the
# model's own material).  Unknown names fall back to "个性贴图 <number>".
PLATE_TEXTURE_LABELS = {
    "TEX_CN_License": "中国蓝牌",
    "TEX_CN_G_License": "中国新能源绿牌",
    "TEX_EU_License": "欧盟白牌",
    "TEX_EU_Y_License": "欧盟黄牌",
    "TEX_JP_License": "日本白牌",
    "TEX_License_Base": "通用深色牌",
    "TEX_License_NFSM": "NFS 纪念牌",
}
PLATE_TEXTURE_ORDER = ["TEX_CN_License", "TEX_CN_G_License", "TEX_EU_License", "TEX_EU_Y_License",
                       "TEX_JP_License", "TEX_License_Base", "TEX_License_NFSM"]

SLOT_LABELS = {
    "base": "车身 / 宽体",
    "front_kit": "前包围",
    "rear_kit": "后包围",
    "hood": "引擎盖",
    "spoiler": "尾翼",
    "common_spoiler": "通用尾翼",
    "engine": "发动机舱",
    "interior": "内饰",
    "misc": "其他部件",
}
BODY_ORDER = ["base", "front_kit", "rear_kit", "hood", "spoiler", "engine", "interior", "misc"]
OPTIONAL_SLOTS = {"spoiler", "hood", "engine", "interior", "misc"}


def slugify(name):
    s = re.sub(r"[^a-zA-Z0-9]+", "-", name.lower()).strip("-")
    return s or "car"


def ws_rel(path, workspace=None):
    workspace = Path(workspace) if workspace else WORKSPACE
    return os.path.relpath(str(path), str(workspace)).replace("\\", "/")


def file_url(rel):
    return "/files/" + urllib.parse.quote(rel, safe="/")


# ---------------------------------------------------------------------------
# glTF helpers
# ---------------------------------------------------------------------------
def load_gltf(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def gltf_mesh_stats(j):
    tris = 0
    vtx = 0
    mn = [1e9, 1e9, 1e9]
    mx = [-1e9, -1e9, -1e9]
    for mesh in j.get("meshes", []):
        for prim in mesh.get("primitives", []):
            acc_i = prim.get("indices")
            if acc_i is not None:
                tris += j["accessors"][acc_i].get("count", 0) // 3
            pos = prim.get("attributes", {}).get("POSITION")
            if pos is not None:
                a = j["accessors"][pos]
                vtx += a.get("count", 0)
                if "min" in a and "max" in a:
                    for i in range(3):
                        mn[i] = min(mn[i], a["min"][i])
                        mx[i] = max(mx[i], a["max"][i])
    size = [round(mx[i] - mn[i], 5) for i in range(3)] if mx[0] > -1e8 else [0, 0, 0]
    return {"tris": tris, "verts": vtx, "size": size}


_RADIAL_CACHE = {}


def gltf_radial_metrics(path):
    """Measure wheel geometry in its local XY plane (axis = Z): inner/outer radius and width.

    Tyre meshes are authored around a fixed bead seat (e.g. inner radius 0.2413 m = 19 inch rim),
    while rims peak at almost the same radius.  These measurements are what lets us remap every
    tyre between its bead seat and outer tread so it always stays mounted on the selected rim.
    """
    key = str(Path(path).resolve())
    if key in _RADIAL_CACHE:
        return _RADIAL_CACHE[key]
    j = load_gltf(path)
    base = Path(path).parent
    rmin, rmax, zmin, zmax = 1e9, -1e9, 1e9, -1e9
    bufs = {}
    for mesh in j.get("meshes", []):
        for prim in mesh.get("primitives", []):
            pi = prim.get("attributes", {}).get("POSITION")
            if pi is None:
                continue
            a = j["accessors"][pi]
            if a.get("componentType", 5126) != 5126 or "bufferView" not in a:
                continue
            bv = j["bufferViews"][a["bufferView"]]
            buf = j.get("buffers", [])[bv.get("buffer", 0)]
            uri = buf.get("uri")
            if not uri:
                continue
            if uri not in bufs:
                try:
                    bufs[uri] = (base / urllib.parse.unquote(uri)).read_bytes()
                except OSError:
                    bufs[uri] = b""
            data = bufs[uri]
            stride = bv.get("byteStride") or 12
            off = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
            cnt = a.get("count", 0)
            if not data:
                continue
            if stride == 12:
                vals = struct.unpack_from("<%df" % (cnt * 3), data, off)
                for i in range(0, len(vals), 3):
                    x, y, z = vals[i], vals[i + 1], vals[i + 2]
                    r = math.hypot(x, y)
                    if r < rmin: rmin = r
                    if r > rmax: rmax = r
                    if z < zmin: zmin = z
                    if z > zmax: zmax = z
            else:
                for i in range(cnt):
                    x, y, z = struct.unpack_from("<3f", data, off + i * stride)
                    r = math.hypot(x, y)
                    if r < rmin: rmin = r
                    if r > rmax: rmax = r
                    if z < zmin: zmin = z
                    if z > zmax: zmax = z
    if rmax < -1e8:
        out = {"innerRadius": 0.0, "outerRadius": 0.24, "width": 0.33, "centerZ": 0.0}
    else:
        out = {"innerRadius": round(rmin, 5), "outerRadius": round(rmax, 5),
               "width": round(zmax - zmin, 5), "centerZ": round((zmax + zmin) * 0.5, 5)}
    _RADIAL_CACHE[key] = out
    return out


def derive_outer(rim, width_mm, aspect_pct):
    """Tyre overall diameter in inches from real-world tyre sizing: width/aspect R rim."""
    return round(rim + 2.0 * width_mm * aspect_pct / 100.0 / 25.4, 2)


def stock_ground_ref(centers, default_wheels):
    """Lowest stock tyre contact height in the model frame (glTF y-up metres).

    Wheel hubs sit on the skeleton's D_Brake_* rest bones; with the stock tyre radii their
    bottoms lie a little below y = 0 (the model origin is not on the floor).  This is the
    fixed ground line used when the auto-ground option is off.
    """
    if not centers:
        return 0.0
    dw = default_wheels or {}
    bottoms = []
    for corner in ("FL", "FR", "RL", "RR"):
        c = centers.get(corner)
        if not c:
            continue
        axle = "rear" if (corner[0] == "R" and dw.get("staggered")) else "front"
        d = dw.get(axle) or dw.get("front") or {}
        try:
            outer = float(d.get("outer", 29.0))
        except Exception:
            outer = 29.0
        bottoms.append(float(c[1]) - outer * 0.0254 * 0.5)
    return min(bottoms) if bottoms else 0.0


def mat4_mul(a, b):
    return [[sum(a[i][k] * b[k][j] for k in range(4)) for j in range(4)] for i in range(4)]


def node_local_matrix(n):
    if "matrix" in n:
        m = n["matrix"]
        return [[m[c * 4 + r] for c in range(4)] for r in range(4)]
    t = n.get("translation", [0, 0, 0])
    q = n.get("rotation", [0, 0, 0, 1])
    s = n.get("scale", [1, 1, 1])
    x, y, z, w = q
    r = [
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ]
    m = [[r[i][j] * s[j] for j in range(3)] + [t[i]] for i in range(3)]
    m.append([0, 0, 0, 1])
    return m


def gltf_nodes_world(j):
    nodes = j.get("nodes", [])
    worlds = {}
    scenes = j.get("scenes", [])
    roots = scenes[j.get("scene", 0)].get("nodes", []) if scenes else []
    if not roots:
        children = {c for n in nodes for c in n.get("children", [])}
        roots = [i for i in range(len(nodes)) if i not in children]

    def walk(idx, parent):
        if idx >= len(nodes) or idx in worlds:
            return
        w = mat4_mul(parent, node_local_matrix(nodes[idx]))
        worlds[idx] = w
        for c in nodes[idx].get("children", []):
            walk(c, w)

    ident = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]
    for r in roots:
        walk(r, ident)
    return nodes, worlds


def skeleton_info(root_gltf):
    """Return bone names and default world positions, plus the four wheel centres."""
    j = load_gltf(root_gltf)
    nodes, worlds = gltf_nodes_world(j)
    bones = []
    wheel_bones = {}  # idx -> {"L": [x,y,z], "R": [x,y,z]}
    for i, n in enumerate(nodes):
        name = n.get("name", "")
        if not name:
            continue
        bones.append(name)
        m = re.search(r"^D_Brake_(L|R)_(\d+)$", name)
        if m and i in worlds:
            side, idx = m.group(1), m.group(2)
            w = worlds[i]
            wheel_bones.setdefault(idx, {})[side] = [w[0][3], w[1][3], w[2][3]]
    pairs = {k: v for k, v in wheel_bones.items() if "L" in v and "R" in v}
    centers = None
    if pairs:
        def avgx(v):
            return (v["L"][0] + v["R"][0]) * 0.5
        positives = [k for k, v in pairs.items() if avgx(v) > 0]
        negatives = [k for k, v in pairs.items() if avgx(v) <= 0]
        front_k = max(positives, key=lambda k: avgx(pairs[k])) if positives else max(pairs, key=lambda k: avgx(pairs[k]))
        rear_k = max(negatives, key=lambda k: avgx(pairs[k])) if negatives else min(pairs, key=lambda k: avgx(pairs[k]))
        if front_k == rear_k:
            others = [k for k in pairs if k != front_k]
            if others:
                rear_k = max(others, key=lambda k: avgx(pairs[k]))
        f, r = pairs[front_k], pairs[rear_k]
        centers = {"FL": f["L"], "FR": f["R"], "RL": r["L"], "RR": r["R"]}
    return {"bones": bones, "centers": centers, "nodeCount": len(nodes)}


# ---------------------------------------------------------------------------
# Part classification
# ---------------------------------------------------------------------------
SIDE_CANON = {"FL": "FL", "FR": "FR", "RL": "RL", "RR": "RR", "L": "L", "R": "R"}


def classify_part(stem, dir_rel=""):
    """Classify a glTF basename into a semantic part kind."""
    s = stem
    if "_COL_" in s or "ConvertedStaticMesh" in s or re.search(r"(^|/)Collision(/|$)", dir_rel):
        return None
    if re.match(r"^(SM_Root_|Root_)", s) or re.search(r"_Root_(Common|Base)", s, re.I):
        kind, code, side, extra = "root", (re.findall(r"(\d{4})$", s) or [""])[0], None, None
        return (kind, code, side, extra)
    patterns = [
        ("base", r"^SM_Base_"),
        ("front_kit", r"^SM_FrontKit_"),
        ("rear_kit", r"^SM_Rear[Kk]it_"),
        ("hood", r"^SM_Hood_"),
        ("spoiler", r"^SM_(Spoiler|RearWing|Wing)_"),
        ("engine", r"^SM_Engine_"),
        ("interior", r"^SM_Interior_"),
    ]
    for kind, pat in patterns:
        if re.search(pat, s):
            code = (re.findall(r"(\d{4})$", s) or [""])[0]
            return (kind, code, None, None)
    # Hubs: optional Front_/Rear_ prefix and optional axle style suffix (`..._2100_01/02`,
    # Countach kit 1001 uses 01 = front axle hub, 02 = rear axle hub for the same design).
    m = re.match(r"^SM_Hub_(Front_|Rear_)?(FL|FR|RL|RR|L|R)_(\d{3,4})(?:_(\d{2}))?$", s)
    if m:
        pre, side, code, suf = m.group(1) or "", m.group(2), m.group(3), m.group(4)
        left = side in ("L", "FL", "RL")
        if suf == "01":
            side = "FL" if left else "FR"
        elif suf == "02":
            side = "RL" if left else "RR"
        if pre.startswith("Front"):
            side = "FL" if left else "FR"
        elif pre.startswith("Rear"):
            side = "RL" if left else "RR"
        return ("hub", code, side, "")
    m = re.match(r"^SM_Tyre_(?:.*_)?(FL|FR|RL|RR|L|R)_(\d{3,4})$", s)
    if m:
        return ("tyre", m.group(2), m.group(1), None)
    m = re.match(r"^SM_Disk_(L|R)_(\d{3,4})$", s)
    if m:
        return ("disk", m.group(2), m.group(1), None)
    m = re.match(r"^SM_Brake_(FL|FR|RL|RR)_(\d{3,4})$", s)
    if m:
        return ("brake", m.group(2), m.group(1), None)
    return ("misc", (re.findall(r"(\d{4})$", s) or [""])[0], None, None)


def is_fullstock_dir(dir_rel):
    return dir_rel.lower().split("/")[-1] == "fullstock"


# ---------------------------------------------------------------------------
# PSA animation scan
# ---------------------------------------------------------------------------
def _is_aux_anim_bone(name):
    """IK / helper tracks that never correspond to an exportable skeleton bone."""
    n = str(name or "").strip().lower()
    return n.startswith(("ik-", "ik_", "ik.", "fk-", "fk_", "fk."))


def read_psa_info(path, root_bones=None):
    try:
        b = Path(path).read_bytes()
    except OSError:
        return None
    p = 0
    bones, keys, info = [], b"", {}
    while p + 32 <= len(b):
        name = b[p:p + 20].split(b"\0")[0].decode("latin1", "ignore")
        size, cnt = struct.unpack("<ii", b[p + 24:p + 32])
        if size < 0 or cnt < 0 or p + 32 + size * cnt > len(b):
            break
        data = b[p + 32:p + 32 + size * cnt]
        if name == "BONENAMES":
            bones = [data[i * 120:i * 120 + 64].split(b"\0")[0].decode("latin1", "ignore") for i in range(cnt)]
        elif name == "ANIMINFO" and len(data) >= 168:
            ints = struct.unpack("<26i", data[64:168])
            info = {"nb": ints[16], "nkeys": ints[19], "frames": ints[25]}
        elif name == "ANIMKEYS":
            keys = data
        p += 32 + size * cnt
    nb = len(bones) or info.get("nb", 0)
    frames = info.get("frames", 0) or (info.get("nkeys", 0) // nb if nb else 0)
    if not nb or frames < 1:
        return None
    active = []
    for bi in range(nb):
        moved = False
        for fi in range(frames):
            off = (fi * nb + bi) * 32
            k = keys[off:off + 32]
            if len(k) < 32:
                break
            pos = struct.unpack("<3f", k[:12])
            q = struct.unpack("<4f", k[12:28])
            if abs(pos[0]) + abs(pos[1]) + abs(pos[2]) > 0.05 or abs(q[3] + 1) > 0.002 or abs(q[0]) + abs(q[1]) + abs(q[2]) > 0.002:
                moved = True
                break
        if moved:
            active.append(bones[bi])
    compatible = True
    if root_bones:
        bs = set(root_bones)
        # Only bones that actually move need to exist on the car's skeleton; the generic
        # 56-bone list always contains extra wheel bones that many cars do not export.
        # IK / helper tracks that are not exportable bones are ignored when checking.
        check = [b for b in (active or bones) if not _is_aux_anim_bone(b)]
        if not check:
            check = active or bones
        compatible = all(b in bs for b in check)
    return {
        "bones": bones, "boneCount": nb, "frames": frames, "fps": 30,
        "activeBones": active, "compatible": compatible,
    }


# Known exporter quirks (visualised and verified against the car geometry).  Each entry maps
# (car id substring, animation filename substring) -> raw-component permutation/signs:
#   q_gltf = (signs[0]*raw[perm[0]], signs[1]*raw[perm[1]], signs[2]*raw[perm[2]], w)
# Users can still adjust any animation live in the preview's 动画修正 panel; overrides are stored
# in configs/anim_overrides.json and used by both the preview and the Blender exporter.
KNOWN_ANIM_FIXES = [
    # scissor doors: flip the lateral axis so they swing outward instead of inward over the roof
    ("lamborghini-centenario-lp770-4-2016", "ANC_LP770-4_Door", [0, 2, 1], [1, -1, 1], "百年牛车门：Y 轴翻转"),
    ("lamborghini-revuelto-2023", "Base_0000_Anim", [0, 2, 1], [1, -1, 1], "Revuelto 车门：Y 轴翻转"),
    # MC20 butterfly doors: flip X/Y signs -> up & outward
    ("mc20-2021", "ANC_Maserati_MC20", [0, 2, 1], [-1, -1, 1], "MC20 车门：X/Y 翻转"),
    # U9 butterfly doors: use the inverse direction (outward/up)
    ("byd-yangwang-u9", "ANC_U9_Door", [0, 2, 1], [-1, -1, -1], "U9 车门：整体反向"),
    # AMG One dihedral doors: swap raw X/Z rotation components (X<->Z mapping)
    ("mercedes-benz-amg-one", "ANC_AMG_ONE_door", [2, 0, 1], [1, 1, 1], "AMG One 车门：X/Z 轴对调"),
]


# ---------------------------------------------------------------------------
# Animation conventions: absolute vs delta keys, and rotation handedness
# ---------------------------------------------------------------------------
# The shipped PSA files are not 100% uniform:
#  * Some bones store absolute local transforms (e.g. SU7 rear wing, U9 front
#    lights) while most store offsets relative to the rest pose.  We detect this
#    per bone by comparing frame 0 with the skeleton rest translation.
#  * Quaternion handedness differs between a few animation files (e.g. the
#    Centenario / Revuelto wings and doors need the conjugate rotation, while
#    AMG / SU7 / GT-R doors use the direct one).  We resolve it per file by
#    rigidly posing the bone-weighted sample vertices with both conventions and
#    picking the physically plausible one: doors should swing outward/up instead
#    of into the body or below the ground, and wing flaps should raise their
#    trailing edge.  The chosen flag is stored in the manifest so that the web
#    preview and the Blender exporter use exactly the same transform.
# ---------------------------------------------------------------------------
def _acc_floats(j, bufs, ai, ncomp):
    a = j["accessors"][ai]
    bv = j["bufferViews"][a["bufferView"]]
    data = bufs[bv.get("buffer", 0)]
    off = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
    cnt = a.get("count", 0)
    stride = bv.get("byteStride") or 12 * ncomp
    if stride == 12 * ncomp:
        vals = struct.unpack_from("<%df" % (cnt * ncomp), data, off)
        return [tuple(vals[i:i + ncomp]) for i in range(0, len(vals), ncomp)]
    return [struct.unpack_from("<%df" % ncomp, data, off + i * stride) for i in range(cnt)]


def _acc_indices(j, bufs, ai, ncomp):
    a = j["accessors"][ai]
    bv = j["bufferViews"][a["bufferView"]]
    data = bufs[bv.get("buffer", 0)]
    off = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
    cnt = a.get("count", 0)
    ct = a.get("componentType", 5121)
    fmt = {5121: "B", 5123: "H", 5125: "I"}[ct]
    sz = struct.calcsize(fmt) * ncomp
    stride = bv.get("byteStride") or sz
    if stride == sz:
        vals = struct.unpack_from("<%d%s" % (cnt * ncomp, fmt), data, off)
        return [tuple(vals[i:i + ncomp]) for i in range(0, len(vals), ncomp)]
    return [struct.unpack_from("<%d%s" % (ncomp, fmt), data, off + i * stride) for i in range(cnt)]


def _acc_weights(j, bufs, ai, ncomp):
    a = j["accessors"][ai]
    bv = j["bufferViews"][a["bufferView"]]
    data = bufs[bv.get("buffer", 0)]
    off = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
    cnt = a.get("count", 0)
    ct = a.get("componentType", 5121)
    fmt = {5126: "f", 5121: "B", 5123: "H"}[ct]
    sz = struct.calcsize(fmt) * ncomp
    stride = bv.get("byteStride") or sz
    norm = 255.0 if ct == 5121 else (65535.0 if ct == 5123 else 1.0)
    out = []
    for i in range(cnt):
        v = struct.unpack_from("<%d%s" % (ncomp, fmt), data, off + i * stride)
        out.append(tuple(round(x / norm, 4) for x in v))
    return out


def _mat4_inv_rigid(m):
    r = [[m[j][i] for j in range(3)] for i in range(3)]  # transpose rotation
    t = [m[i][3] for i in range(3)]
    inv = [[r[i][0], r[i][1], r[i][2], -(r[i][0] * t[0] + r[i][1] * t[1] + r[i][2] * t[2])] for i in range(3)]
    inv.append([0.0, 0.0, 0.0, 1.0])
    return inv


def _mat4_apply(m, p):
    return (m[0][0] * p[0] + m[0][1] * p[1] + m[0][2] * p[2] + m[0][3],
            m[1][0] * p[0] + m[1][1] * p[1] + m[1][2] * p[2] + m[1][3],
            m[2][0] * p[0] + m[2][1] * p[1] + m[2][2] * p[2] + m[2][3])


def _local_from_trs(t, q):
    x, y, z, w = q
    n = math.sqrt(x * x + y * y + z * z + w * w) or 1.0
    x, y, z, w = x / n, y / n, z / n, w / n
    r = [
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ]
    return [[r[i][0], r[i][1], r[i][2], t[i]] for i in range(3)] + [[0.0, 0.0, 0.0, 1.0]]


def _qmul(a, b):
    ax, ay, az, aw = a; bx, by, bz, bw = b
    return (aw * bx + ax * bw + ay * bz - az * by,
            aw * by - ax * bz + ay * bw + az * bx,
            aw * bz + ax * by - ay * bx + az * bw,
            aw * bw - ax * bx - ay * by - az * bz)


def _read_psa_keys(path):
    b = Path(path).read_bytes()
    p = 0
    bones, keys, nb, frames = [], b"", 0, 0
    while p + 32 <= len(b):
        name = b[p:p + 20].split(b"\0")[0].decode("latin1", "ignore")
        size, cnt = struct.unpack("<ii", b[p + 24:p + 32])
        if size < 0 or cnt < 0 or p + 32 + size * cnt > len(b):
            break
        data = b[p + 32:p + 32 + size * cnt]
        if name == "BONENAMES":
            bones = [data[i * 120:i * 120 + 64].split(b"\0")[0].decode("latin1", "ignore") for i in range(cnt)]
        elif name == "ANIMINFO" and len(data) >= 168:
            ints = struct.unpack("<26i", data[64:168])
            nb, frames = ints[16], ints[25]
        elif name == "ANIMKEYS":
            keys = data
        p += 32 + size * cnt
    nb = nb or len(bones)
    frames = frames or (len(keys) // 32 // max(1, nb))
    return bones, keys, nb, frames


def _key_at(keys, nb, bones, bone, frame):
    if bone not in bones:
        return None
    bi = bones.index(bone)
    off = (frame * nb + bi) * 32
    if off + 32 > len(keys):
        return None
    return struct.unpack("<3f4ff", keys[off:off + 32])


def _part_bone_samples(path, cache):
    """Return {jointName: [rest world positions]} for skinned vertices of a part glTF."""
    if path in cache:
        return cache[path]
    out = {}
    try:
        j = load_gltf(path)
        base = Path(path).parent
        bufs = []
        for b in j.get("buffers", []):
            uri = b.get("uri")
            bufs.append((base / urllib.parse.unquote(uri)).read_bytes() if uri else b"")
        nodes, worlds = gltf_nodes_world(j)
        mesh_world = [[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0]]
        for ni in list(worlds.keys()):
            node = nodes[ni]
            if "skin" not in node or "mesh" not in node or not j.get("skins"):
                continue
            mw = worlds[ni]
            if any(abs(mw[r][c] - (1.0 if r == c else 0.0)) > 1e-4 for r in range(3) for c in range(4)):
                mesh_world = mw
            sk = j["skins"][node["skin"]]
            jnames = [nodes[ji].get("name") for ji in sk["joints"]]
            for prim in j["meshes"][node["mesh"]].get("primitives", []):
                at = prim.get("attributes", {})
                if "JOINTS_0" not in at or "WEIGHTS_0" not in at or "POSITION" not in at:
                    continue
                pos = _acc_floats(j, bufs, at["POSITION"], 3)
                jn = _acc_indices(j, bufs, at["JOINTS_0"], 4)
                wt = _acc_weights(j, bufs, at["WEIGHTS_0"], 4)
                for vi in range(len(pos)):
                    w = wt[vi]; k = max(range(4), key=lambda t: w[t])
                    if w[k] < 0.55:
                        continue
                    ji = jn[vi][k]
                    if ji >= len(jnames) or not jnames[ji]:
                        continue
                    p = _mat4_apply(mesh_world, pos[vi])
                    out.setdefault(jnames[ji], []).append(p)
    except Exception:
        out = {}
    for k, pts in list(out.items()):
        if len(pts) > 72:
            step = len(pts) / 72.0
            out[k] = [pts[int(i * step)] for i in range(72)]
        else:
            out[k] = pts
    cache[path] = out
    return out


def _bone_pose_delta_local(rest_node, kf, absolute, flip):
    """Desired local TRS relative to the parent, in glTF axes, for a keyframe."""
    pos, quat = kf[:3], kf[3:7]
    # Delta translations negate the lateral (UE Y) component when mapped to glTF z: with +Y every
    # left/right door pair moved toward the car centre (U9 / Centenario / MC20 / Revuelto / AMG);
    # flipped, all doors translate outward while lifting (the PSK->PSA delta space is Y-mirrored).
    dp = (pos[0] * 0.01, pos[2] * 0.01, -pos[1] * 0.01)
    x, y, z, w = quat
    if flip:
        dq = (x, z, y, w)              # conjugate of the S-conjugated rotation
    else:
        dq = (-x, -z, -y, w)
    rt = rest_node.get("translation", [0.0, 0.0, 0.0])
    rq = rest_node.get("rotation", [0.0, 0.0, 0.0, 1.0])
    if absolute:
        return _local_from_trs(dp, dq)
    t = (rt[0] + dp[0], rt[1] + dp[1], rt[2] + dp[2])
    return _local_from_trs(t, _qmul(dq, rq))


def detect_anim_transform(workspace, anim_id, info, part_paths, root_gltf, cache):
    """Detect absolute coordinate tracks and rotation handedness for one PSA animation."""
    anim_cache = cache.setdefault("anims", {})
    if anim_id in anim_cache:
        return anim_cache[anim_id]
    workspace = Path(workspace)
    result = {"flipRotation": False, "absoluteBones": []}
    try:
        bones, keys, nb, frames = _read_psa_keys(workspace / anim_id)
    except Exception:
        anim_cache[anim_id] = result
        return result
    if not bones or frames < 2:
        anim_cache[anim_id] = result
        return result
    root_path = workspace / root_gltf if root_gltf else None
    rj = None
    if root_path and root_path.exists():
        try:
            rj = load_gltf(root_path)
        except Exception:
            rj = None
    if rj is None:
        anim_cache[anim_id] = result
        return result
    rnodes, rworlds = gltf_nodes_world(rj)
    idx_by_name = {}
    for i, n in enumerate(rnodes):
        nm = n.get("name")
        if nm and nm not in idx_by_name:
            idx_by_name[nm] = i
    parent_of = {}
    for i, n in enumerate(rnodes):
        for c in n.get("children", []):
            parent_of[c] = i
    active = info.get("activeBones") or []
    # --- absolute-vs-delta detection --------------------------------------
    for bn in active:
        ni = idx_by_name.get(bn)
        k0 = _key_at(keys, nb, bones, bn, 0)
        if ni is None or k0 is None:
            continue
        rt = rnodes[ni].get("translation", [0.0, 0.0, 0.0])
        kp = (k0[0] * 0.01, k0[2] * 0.01, -k0[1] * 0.01)
        dist_rest = math.sqrt(rt[0] ** 2 + rt[1] ** 2 + rt[2] ** 2)
        dist_key = math.sqrt(kp[0] ** 2 + kp[1] ** 2 + kp[2] ** 2)
        if dist_rest > 0.25 and dist_key > 0.25:
            d = math.sqrt((kp[0] - rt[0]) ** 2 + (kp[1] - rt[1]) ** 2 + (kp[2] - rt[2]) ** 2)
            if d < 0.03:
                result["absoluteBones"].append(bn)
    absolute = set(result["absoluteBones"])
    # --- rotation handedness vote ----------------------------------------
    last = frames - 1
    votes = []
    part_cache = cache.setdefault("parts", {})
    for bn in active:
        low = bn.lower()
        is_wing = ("rearwing" in low) or ("spoiler" in low) or ("wing" in low) or ("drs" in low)
        is_door = ("door" in low) or ("hood" in low) or ("trunk" in low) or ("tailgate" in low)
        if not (is_wing or is_door):
            continue
        ni = idx_by_name.get(bn)
        kf = _key_at(keys, nb, bones, bn, last)
        if ni is None or kf is None:
            continue
        ang = 2.0 * math.degrees(math.acos(min(1.0, abs(kf[6]))))
        if ang < 2.0:
            continue
        # pick the part that carries the most vertices weighted to this bone
        best_pts = []
        for pth in part_paths:
            samples = _part_bone_samples(workspace / pth, part_cache)
            pts = samples.get(bn) or []
            if len(pts) > len(best_pts):
                best_pts = pts
        if len(best_pts) < 12:
            continue
        rest_node = rnodes[ni]
        pi = parent_of.get(ni)
        parent_world = rworlds.get(pi) if pi is not None and pi in rworlds else [[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0]]
        rest_local = node_local_matrix(rest_node)
        rest_inv = _mat4_inv_rigid(rest_local)
        inv_parent = _mat4_inv_rigid(parent_world)
        # only need a rigid transform relative to rest: v' = P * D * inv(L) * inv(P) * v
        scores = {}
        for flip in (False, True):
            try:
                desired = _bone_pose_delta_local(rest_node, kf, bn in absolute, flip)
            except Exception:
                scores[flip] = None
                continue
            pre = mat4_mul(parent_world, desired)
            tmp = mat4_mul(pre, mat4_mul(rest_inv, inv_parent))
            disp = []
            for p in best_pts:
                q = _mat4_apply(tmp, p)
                disp.append((q[0] - p[0], q[1] - p[1], q[2] - p[2]))
            n = float(len(best_pts))
            cy = sum(d[1] for d in disp) / n
            if is_wing:
                pts_sorted = sorted(range(len(best_pts)), key=lambda i: best_pts[i][0])
                m = max(1, len(pts_sorted) // 4)
                front = pts_sorted[-m:]
                rear = pts_sorted[:m]
                fy = sum(disp[i][1] for i in front) / len(front)
                ry = sum(disp[i][1] for i in rear) / len(rear)
                scores[flip] = ry - fy
            else:
                cz = 0.0
                ys = []
                for i, d in enumerate(disp):
                    side = 1.0 if best_pts[i][2] >= 0 else -1.0
                    cz += side * d[2]
                    ys.append(best_pts[i][1] + d[1])
                cz /= n
                ground = max(0.0, -min(min(ys), 0.0))
                scores[flip] = cy + 0.2 * cz - 0.8 * ground
        if scores.get(False) is None or scores.get(True) is None:
            continue
        if scores[True] > scores[False] + 0.005:
            votes.append(True)
        elif scores[False] > scores[True] + 0.005:
            votes.append(False)
    result["flipRotation"] = (votes.count(True) > votes.count(False)) if votes else False
    anim_cache[anim_id] = result
    return result


ANIM_KEYWORDS = [
    ("drs", "DRS 尾翼开合"),
    ("softtop_door", "敞篷 · 车窗开合"),
    ("softtop", "敞篷开合"),
    ("convertible", "敞篷开合"),
    ("soft", "敞篷开合"),
    ("door", "车门开合"),
    ("rearkit", "后舱盖动作"),
    ("rearwing", "尾翼升降"),
    ("rrarwing", "尾翼升降"),
    ("spoiler", "尾翼升降"),
    ("wing", "尾翼升降"),
    ("light", "灯光序列"),
    ("base", "车身动作"),
    ("body", "车身动作"),
]


def anim_label(filename, group):
    low = filename.lower()
    for key, label in ANIM_KEYWORDS:
        if key in low:
            if group == "common":
                return "通用 · " + filename.replace("ANC_", "").replace(".psa", "")
            return label
    clean = filename.replace("ANC_", "").replace("_Anim", "").replace(".psa", "")
    return clean


# ---------------------------------------------------------------------------
# Car discovery
# ---------------------------------------------------------------------------
def discover_cars(workspace=None):
    workspace = Path(workspace) if workspace else WORKSPACE
    cars = []
    used_ids = set()
    for entry in sorted(os.listdir(workspace)):
        if entry in SKIP_TOP or entry.startswith(".") or entry.startswith("_"):
            continue
        top = workspace / entry
        if not top.is_dir():
            continue
        candidates = []
        if (top / "FullStock").is_dir():
            candidates.append(top / "FullStock")
        for sub in sorted(top.iterdir()):
            if sub.is_dir() and (sub / "FullStock").is_dir():
                candidates.append(sub / "FullStock")
        if not candidates:
            continue
        fs = candidates[0]
        if not any(p.suffix.lower() == ".gltf" for p in fs.iterdir()):
            continue
        name = CAR_NAME_OVERRIDES.get(entry, entry.replace("_", " "))
        cid = slugify(entry)
        base_id, n = cid, 2
        while cid in used_ids:
            cid = "%s-%d" % (base_id, n)
            n += 1
        used_ids.add(cid)
        main = fs.parent
        preview = None
        for root, dirs, files in os.walk(main):
            dirs[:] = [d for d in dirs if d.lower() not in ("textures", "materials", "animation", "tuning", "collision")]
            for f in sorted(files):
                if f.lower().startswith("preview") and f.lower().endswith((".png", ".jpg", ".jpeg", ".webp")):
                    preview = ws_rel(Path(root) / f, workspace)
                    break
            if preview:
                break
        cars.append({
            "id": cid, "name": name, "folder": entry,
            "rootRel": ws_rel(top, workspace), "mainRel": ws_rel(main, workspace),
            "fullStockRel": ws_rel(fs, workspace), "preview": preview,
            "paintHint": _paint_hint(cid),
        })
    return cars


def _paint_hint(car_id):
    for key, color in CAR_DEFAULT_PAINTS.items():
        if key in car_id:
            return color
    return "#d9482b"


def _part_record(path, stem, stat, kind, code, side, extra, group, dir_rel, workspace):
    rel = ws_rel(path, workspace)
    socks = {}
    try:
        pp = Path(path).with_name(Path(path).stem + ".props.txt")
        if pp.exists():
            raw = parse_sockets_props(pp)
            socks = {k: raw[k] for k in SOCKET_KEEP if k in raw}
    except Exception:
        socks = {}
    return {
        "id": rel, "name": stem, "code": code, "kind": kind, "side": side, "extra": extra,
        "dir": dir_rel, "group": group, "tris": stat["tris"], "verts": stat["verts"],
        "size": stat["size"], "materials": stat.get("materials", []), "url": file_url(rel),
        "label": "", "sockets": socks,
    }


# ---------------------------------------------------------------------------
# Sockets & accessory mounts (wing / license plate / front lip attachment)
# ---------------------------------------------------------------------------
# Part .props.txt files carry a Sockets[] table: SocketName, BoneName, RelativeLocation (cm),
# RelativeRotation (yaw/pitch/roll in degrees; some exports store the raw float bits as ints),
# RelativeScale.  Vehicle axes: UE (X fwd, Y right, Z up) -> glTF (x fwd, y up, z lateral).
SOCKET_KEEP = (
    "Spoiler", "License", "FrontLip", "HeadCenter", "Adornment_Front_Mid", "TailCenter", "RoofLight",
    "PS_FrontLight_L_01", "PS_FrontLight_R_01", "PS_RearLight_L_01", "PS_RearLight_R_01",
    "PS_NitrogenLight_L", "PS_NitrogenLight_R", "TailPipe",
    "PS_Jet_L_01", "PS_Jet_R_01", "PS_Jet_L_02", "PS_Jet_R_02",
    "PS_Fire_L_01", "PS_Fire_R_01", "PS_Fire_L_02", "PS_Fire_R_02",
    "PS_Flre_L_01", "PS_Flre_R_01", "PS_Flre_L_02", "PS_Flre_R_02",
)
_IDENT4 = [[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0]]


def mat4_to_cols(m):
    """Row-major nested 4x4 -> flat column-major (Three.js Matrix4.fromArray / plan JSON)."""
    return [float(m[r][c]) for c in range(4) for r in range(4)]


def cols_to_mat4(c):
    return [[float(c[col * 4 + r]) for col in range(4)] for r in range(4)]


def compose_trs(pos, quat_xyzw, scale):
    """Row-major 4x4 for T * R * S (glTF axes, metres)."""
    x, y, z, w = quat_xyzw
    r = [
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ]
    return [[r[i][j] * scale[j] for j in range(3)] + [pos[i]] for i in range(3)] + [[0.0, 0.0, 0.0, 1.0]]


def _qmul(a, b):
    ax, ay, az, aw = a
    bx, by, bz, bw = b
    return (aw * bx + ax * bw + ay * bz - az * by,
            aw * by - ax * bz + ay * bw + az * bx,
            aw * bz + ax * by - ay * bx + az * bw,
            aw * bw - ax * bx - ay * by - az * bz)


def _props_num(tok):
    tok = (tok or "").strip()
    if not tok:
        return 0.0
    if re.match(r"^[+-]?\d+$", tok) and abs(int(tok)) >= 1000000:
        # Exporter wrote a float32 bit pattern as a signed int (e.g. -1049624576 -> -15.0)
        return struct.unpack("<f", struct.pack("<I", int(tok) & 0xFFFFFFFF))[0]
    try:
        return float(tok)
    except ValueError:
        return 0.0


def _sock_vec(blk, keys):
    out = []
    for k in keys:
        m = re.search(r"(?:^|[\s{,])" + k + r"\s*=\s*([^\s,}]+)", blk or "")
        out.append(_props_num(m.group(1)) if m else 0.0)
    return out


def parse_sockets_props(path):
    """Read Sockets[] from a .props.txt -> {name: {bone, loc:[X,Y,Z] cm, rot:[Yaw,Pitch,Roll] deg, scale:[sx,sy,sz]}}."""
    try:
        t = Path(path).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return {}
    m = re.search(r"Sockets\[\d+\]\s*=\s*\{", t)
    if not m:
        return {}
    i = m.end() - 1
    depth = 0
    end = None
    for k in range(i, len(t)):
        c = t[k]
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                end = k
                break
    if end is None:
        return {}
    blk = t[i:end]
    out = {}
    for sm in re.finditer(r"Sockets\[\d+\]\s*=\s*\{", blk):
        st = sm.end() - 1
        d = 0
        en = None
        for k in range(st, len(blk)):
            c = blk[k]
            if c == "{":
                d += 1
            elif c == "}":
                d -= 1
                if d == 0:
                    en = k
                    break
        if en is None:
            continue
        b = blk[st + 1:en]

        def field(name):
            fm = re.search(name + r"\s*=\s*\{([^}]*)\}", b, re.S)
            return fm.group(1) if fm else ""

        nm = re.search(r"SocketName\s*=\s*(\S+)", b)
        if not nm:
            continue
        bone = re.search(r"BoneName\s*=\s*(\S+)", b)
        sc = _sock_vec(field("RelativeScale"), ("X", "Y", "Z"))
        out[nm.group(1).strip()] = {
            "bone": bone.group(1).strip() if bone else "",
            "loc": _sock_vec(field("RelativeLocation"), ("X", "Y", "Z")),
            "rot": _sock_vec(field("RelativeRotation"), ("Yaw", "Pitch", "Roll")),
            "scale": [v if v else 1.0 for v in sc],
        }
    return out


def socket_local_matrix(sock):
    """UE socket (cm, Rotator deg, left-handed) -> glTF-local row-major 4x4.

    Rotation: q_gltf = Ry(Yaw) * Rz(Pitch) * Rx(Roll) with the stored angle signs
    (negating Pitch/Roll tilts license plates and spoilers the wrong way — verified visually
    and consistent with the GT-R wing bone rest pose which is pitched rear-up).
    """
    loc = sock.get("loc") or [0, 0, 0]
    rot = sock.get("rot") or [0, 0, 0]
    sc = sock.get("scale") or [1, 1, 1]
    yaw, pitch, roll = [math.radians(float(v or 0.0)) for v in rot]

    def aq(ax, ay, az, a):
        s = math.sin(a * 0.5)
        return (ax * s, ay * s, az * s, math.cos(a * 0.5))

    q = _qmul(_qmul(aq(0.0, 1.0, 0.0, yaw), aq(0.0, 0.0, 1.0, pitch)), aq(1.0, 0.0, 0.0, roll))
    pos = [float(loc[0]) * 0.01, float(loc[2]) * 0.01, float(loc[1]) * 0.01]
    return compose_trs(pos, q, [float(v) for v in sc])


def resolve_socket_matrix(sock, bone_worlds):
    bw = (bone_worlds or {}).get(sock.get("bone") or "") or _IDENT4
    return {"bone": sock.get("bone") or "", "matrix": mat4_to_cols(mat4_mul(bw, socket_local_matrix(sock)))}


# ---------------------------------------------------------------------------
# Lights / underglow / exhaust fixtures & customisation defaults
# ---------------------------------------------------------------------------
FIXTURE_SOCKETS = {
    "head": ("PS_FrontLight_L_01", "PS_FrontLight_R_01", "HeadCenter"),
    "tail": ("PS_RearLight_L_01", "PS_RearLight_R_01", "TailCenter"),
    "underglow": ("PS_NitrogenLight_L", "PS_NitrogenLight_R"),
    "exhaust": ("TailPipe",),
    "backfire": ("PS_Fire_L_01", "PS_Fire_R_01", "PS_Flre_L_01", "PS_Flre_R_01", "PS_Fire_L_02", "PS_Flre_R_02",
                 "PS_Jet_L_01", "PS_Jet_R_01", "PS_Jet_L_02", "PS_Jet_R_02"),
}


def _anchor_cols(pos, scale=(1.0, 1.0, 1.0), quat=(0.0, 0.0, 0.0, 1.0)):
    return mat4_to_cols(compose_trs([float(x) for x in pos], quat, [float(x) for x in scale]))


def _fixture_list(sockets, names):
    out = []
    for nm in names:
        e = (sockets or {}).get(nm)
        if e and e.get("matrix"):
            out.append({"name": nm, "bone": e.get("bone") or "", "matrix": list(e["matrix"])})
    return out


def geo_fixture_fallbacks(bbox):
    """Geometry-derived anchors used when a car ships no light / exhaust sockets."""
    mn, mx = bbox
    cx, cy, cz = [(mn[i] + mx[i]) * 0.5 for i in range(3)]
    sx, sy, sz = [mx[i] - mn[i] for i in range(3)]
    hy = mn[1] + sy * 0.54
    hz = max(0.42, sz * 0.31)
    head = [
        {"name": "FallbackFrontLight_L", "matrix": _anchor_cols([mx[0] - sx * 0.02, hy, -hz])},
        {"name": "FallbackFrontLight_R", "matrix": _anchor_cols([mx[0] - sx * 0.02, hy, hz])},
    ]
    tail = [
        {"name": "FallbackRearLight_L", "matrix": _anchor_cols([mn[0] + sx * 0.02, mn[1] + sy * 0.58, -hz])},
        {"name": "FallbackRearLight_R", "matrix": _anchor_cols([mn[0] + sx * 0.02, mn[1] + sy * 0.58, hz])},
    ]
    under = [{"name": "FallbackUnderglow", "matrix": _anchor_cols([cx, mn[1] + sy * 0.08, cz])}]
    exh = [
        {"name": "FallbackExhaust_L", "matrix": _anchor_cols([mn[0] + sx * 0.015, mn[1] + sy * 0.22, -max(0.22, sz * 0.16)])},
        {"name": "FallbackExhaust_R", "matrix": _anchor_cols([mn[0] + sx * 0.015, mn[1] + sy * 0.22, max(0.22, sz * 0.16)])},
    ]
    return {"head": head, "tail": tail, "underglow": under, "exhaust": exh}


def _gltf_node_names(path):
    try:
        j = load_gltf(path)
        return {n.get("name") for n in j.get("nodes", []) if n.get("name")}
    except Exception:
        return set()


def normalize_transform3(src, default=None, pos_limit=2000.0, scale_lim=(0.2, 5.0)):
    """Normalise manual transform with independent XYZ scale (lights / underglow / exhaust)."""
    src = src if isinstance(src, dict) else {}
    fb = default if isinstance(default, dict) else {}
    out = {}
    for k in ("dx", "dy", "dz"):
        v = _safe_float(src.get(k), _safe_float(fb.get(k), 0.0))
        out[k] = round(max(-pos_limit, min(pos_limit, v)), 1)
    for k in ("rx", "ry", "rz"):
        v = _safe_float(src.get(k), _safe_float(fb.get(k), 0.0))
        out[k] = round(max(-180.0, min(180.0, v)), 2)
    for k in ("sx", "sy", "sz", "scale"):
        v = _safe_float(src.get(k), _safe_float(fb.get(k), 1.0))
        out[k] = round(max(scale_lim[0], min(scale_lim[1], v)), 3)
    return out


def transform3_matrix(base_cols, adj, pos_limit=2000.0):
    """Manual transform with independent XYZ scaling on top of a fixture matrix."""
    t = normalize_transform3(adj, None, pos_limit)
    pos, quat, sc = mat4_decompose_cols(base_cols)
    dq = _euler_xyz_quat(t["rx"], t["ry"], t["rz"])
    q = _qmul(dq, quat)
    pos = [pos[0] + t["dx"] * 0.001, pos[1] + t["dy"] * 0.001, pos[2] + t["dz"] * 0.001]
    sc = [sc[0] * t["sx"], sc[1] * t["sy"], sc[2] * t["sz"]]
    return mat4_to_cols(compose_trs(pos, q, sc))


def _gltf_buffers(j, path):
    base = os.path.dirname(str(path))
    bufs = []
    for b in j.get("buffers", []):
        uri = b.get("uri")
        if not uri:
            bufs.append(b"")
            continue
        try:
            bufs.append(open(os.path.join(base, urllib.parse.unquote(uri)), "rb").read())
        except OSError:
            bufs.append(b"")
    return bufs


_ARCH_CACHE = {}


def gltf_arch_extent(path, axle_x, x_window=0.22, y_lo=0.25, y_hi=0.95):
    """Lateral fender/arch extent around one axle, as (left, right) 97th-percentile |z|.

    Used to derive how far a body kit (widebody front/rear kit) pushes the wheel arches
    outward relative to the stock kit.  Returns None when geometry cannot be sampled.
    """
    p = Path(path)
    try:
        key = (str(p.resolve()), p.stat().st_mtime_ns, round(float(axle_x), 3), round(x_window, 3), y_lo, y_hi)
    except OSError:
        return None
    if key in _ARCH_CACHE:
        return _ARCH_CACHE[key]
    try:
        j = load_gltf(p)
        bufs = _gltf_buffers(j, p)
        nodes, worlds = gltf_nodes_world(j)
    except Exception:
        _ARCH_CACHE[key] = None
        return None
    left, right = [], []
    for i, n in enumerate(nodes):
        if "mesh" not in n:
            continue
        w = worlds.get(i)
        if w is None:
            continue
        for pr in j["meshes"][n["mesh"]].get("primitives", []):
            ai = pr.get("attributes", {}).get("POSITION")
            if ai is None or "bufferView" not in j["accessors"][ai]:
                continue
            try:
                pts = _acc_floats(j, bufs, ai, 3)
            except Exception:
                continue
            for x, y, z in pts:
                wx = w[0][0] * x + w[0][1] * y + w[0][2] * z + w[0][3]
                if abs(wx - axle_x) > x_window:
                    continue
                wy = w[1][0] * x + w[1][1] * y + w[1][2] * z + w[1][3]
                if wy < y_lo or wy > y_hi:
                    continue
                wz = w[2][0] * x + w[2][1] * y + w[2][2] * z + w[2][3]
                if wz < 0:
                    left.append(-wz)
                else:
                    right.append(wz)

    def q97(a):
        if not a:
            return None
        a.sort()
        return a[min(len(a) - 1, int(len(a) * 0.97))]

    res = (q97(left), q97(right))
    if res[0] is None or res[1] is None:
        res = None
    _ARCH_CACHE[key] = res
    return res


def gltf_world_bbox(path):
    """Approximate world-space bbox (glTF frame) from accessor bounds + node matrices -> (mn, mx)."""
    j = load_gltf(path)
    nodes, worlds = gltf_nodes_world(j)
    mn = [1e9, 1e9, 1e9]
    mx = [-1e9, -1e9, -1e9]
    for i, n in enumerate(nodes):
        if "mesh" not in n:
            continue
        w = worlds.get(i)
        if w is None:
            continue
        for pr in j["meshes"][n["mesh"]].get("primitives", []):
            ai = pr.get("attributes", {}).get("POSITION")
            if ai is None:
                continue
            acc = j["accessors"][ai]
            lo, hi = acc.get("min"), acc.get("max")
            if not lo or not hi:
                continue
            for x in (lo[0], hi[0]):
                for y in (lo[1], hi[1]):
                    for z in (lo[2], hi[2]):
                        for r in range(3):
                            v = w[r][0] * x + w[r][1] * y + w[r][2] * z + w[r][3]
                            if v < mn[r]:
                                mn[r] = v
                            if v > mx[r]:
                                mx[r] = v
    if mn[0] > 1e8:
        return None
    return mn, mx


def detect_embedded_wing(path):
    """Detect wing shells baked into a body/rear-kit glTF (returns a prune rule or None).

    Vertices are welded by position and grouped into connected shells.  Shells lying entirely
    inside WING_BOX (rear of the car, above the rear deck) belong to the stock wing assembly;
    when they span a real wing width (> 1.2 m) the rule is returned so the preview / Blender
    importer can drop those shells (spoiler set to 不安装 or replaced by a mounted wing).
    """
    p = Path(path)
    j = load_gltf(p)
    bufs = _gltf_buffers(j, p)
    weld = {}
    par = []

    def wid(q):
        k = (round(q[0], 4), round(q[1], 4), round(q[2], 4))
        i = weld.get(k)
        if i is None:
            i = len(par)
            weld[k] = i
            par.append(i)
        return i

    def find(x):
        while par[x] != x:
            par[x] = par[par[x]]
            x = par[x]
        return x

    pts_per_prim = []
    for me in j.get("meshes", []):
        for pr in me.get("primitives", []):
            at = pr.get("attributes") or {}
            if "POSITION" not in at:
                continue
            P = _acc_floats(j, bufs, at["POSITION"], 3)
            ids = [wid(q) for q in P]
            if "indices" in pr:
                idx = [t[0] for t in _acc_indices(j, bufs, pr["indices"], 1)]
            else:
                idx = list(range(len(P)))
            for t in range(0, len(idx) - 2, 3):
                ra, rb, rc = find(ids[idx[t]]), find(ids[idx[t + 1]]), find(ids[idx[t + 2]])
                if ra != rb:
                    par[ra] = rb
                rb2, rc2 = find(rb), find(rc)
                if rb2 != rc2:
                    par[rb2] = rc2
            pts_per_prim.append((P, ids))
    if not par:
        return None
    bb = {}
    for P, ids in pts_per_prim:
        for q, i in zip(P, ids):
            r = find(i)
            b = bb.get(r)
            if b is None:
                bb[r] = [q[0], q[0], q[1], q[1], q[2], q[2]]
            else:
                if q[0] < b[0]: b[0] = q[0]
                if q[0] > b[1]: b[1] = q[0]
                if q[1] < b[2]: b[2] = q[1]
                if q[1] > b[3]: b[3] = q[1]
                if q[2] < b[4]: b[4] = q[2]
                if q[2] > b[5]: b[5] = q[2]
    xmax, ymin, ymax = WING_BOX["xMax"], WING_BOX["yMin"], WING_BOX["yMax"]
    wing_roots = [r for r, b in bb.items() if b[1] < xmax and b[2] > ymin and b[3] > ymax]
    if not wing_roots:
        return None
    zmin = min(bb[r][4] for r in wing_roots)
    zmax = max(bb[r][5] for r in wing_roots)
    if zmax - zmin < 1.2:
        return None
    wing_set = set(wing_roots)
    nverts = sum(1 for P, ids in pts_per_prim for i in ids if find(i) in wing_set)
    return {"xMax": xmax, "yMin": ymin, "yMax": ymax, "zSpan": round(zmax - zmin, 3),
            "shells": len(wing_roots), "verts": nverts}


def front_plate_mount(path, plate_height=0.32, clearance=0.004):
    """Derive a front license plate anchor from a front-kit mesh (no front License socket exists).

    Picks the front-most bumper surface near the centre line around ``plate_height`` and places the
    plate model (whose textured face looks toward local -X) rotated 180 deg about Y so it faces +X.
    """
    j = load_gltf(path)
    nodes, worlds = gltf_nodes_world(j)
    bufs = _gltf_buffers(j, path)
    pts = []
    for i, n in enumerate(nodes):
        if "mesh" not in n:
            continue
        w = worlds.get(i)
        if w is None:
            continue
        for pr in j["meshes"][n["mesh"]].get("primitives", []):
            ai = pr.get("attributes", {}).get("POSITION")
            if ai is None:
                continue
            try:
                pos = _acc_floats(j, bufs, ai, 3)
            except Exception:
                continue
            r00, r01, r02, tx = w[0]
            r10, r11, r12, ty = w[1]
            r20, r21, r22, tz = w[2]
            for (x, y, z) in pos:
                wy = r10 * x + r11 * y + r12 * z + ty
                if abs(wy - plate_height) > 0.17:
                    continue
                wz = r20 * x + r21 * y + r22 * z + tz
                if abs(wz) > 0.30:
                    continue
                pts.append((r00 * x + r01 * y + r02 * z + tx, wy, wz))
    if not pts:
        return None
    xs = []
    for bz, by in ((0.11, 0.04), (0.16, 0.06), (0.22, 0.09), (0.30, 0.14)):
        xs = sorted((p[0] for p in pts if abs(p[2]) <= bz and abs(p[1] - plate_height) <= by), reverse=True)
        if len(xs) >= 6:
            break
    if not xs:
        xs = sorted((p[0] for p in pts), reverse=True)
    k = min(8, max(4, len(xs) // 25))
    x_surface = sum(xs[:k]) / float(k)
    q = (0.0, 1.0, 0.0, 0.0)  # 180 deg about Y: local -X face -> +X (forward)
    pos = [x_surface + clearance, plate_height, 0.0]
    return {"matrix": mat4_to_cols(compose_trs(pos, q, [1.0, 1.0, 1.0])), "surfaceX": round(x_surface, 4)}


# ---------------------------------------------------------------------------
# Redundant / manual mounts (license plate, spoiler, wheels)
# ---------------------------------------------------------------------------
MOUNT_ADJ_KEYS = ("dx", "dy", "dz", "rx", "ry", "rz", "scale")
WHEEL_MANUAL_KEYS = ("frontX", "frontY", "frontZ", "rearX", "rearY", "rearZ")
WHEEL_MANUAL_BOUNDS = {
    "frontX": (-3000.0, 3000.0), "frontY": (-200.0, 1500.0), "frontZ": (50.0, 1500.0),
    "rearX": (-3000.0, 3000.0), "rearY": (-200.0, 1500.0), "rearZ": (50.0, 1500.0),
}


def _safe_float(v, default=0.0):
    try:
        x = float(v)
        if math.isnan(x) or math.isinf(x):
            return default
        return x
    except Exception:
        return default


def normalize_mount_adj(src, limit_pos=1500.0):
    """Normalise a manual mount adjustment: offsets mm, rotations deg (Euler XYZ), scale factor."""
    src = src if isinstance(src, dict) else {}
    out = {}
    for k in ("dx", "dy", "dz"):
        out[k] = round(max(-limit_pos, min(limit_pos, _safe_float(src.get(k), 0.0))), 1)
    for k in ("rx", "ry", "rz"):
        out[k] = round(max(-180.0, min(180.0, _safe_float(src.get(k), 0.0))), 2)
    out["scale"] = round(max(0.4, min(3.0, _safe_float(src.get("scale"), 1.0))), 3)
    return out


LIGHT_SPREAD_LIMIT = 1000.0


def normalize_light_adj(src, limit_pos=1500.0):
    """Manual light mount adjustment + ``spread`` (left/right lamp spacing change, mm).

    ``spread`` is the change of the distance between the left and right lamps: positive
    pushes them apart, negative pulls them together (each lamp moves half of ``spread``).
    """
    out = normalize_mount_adj(src, limit_pos)
    s = src if isinstance(src, dict) else {}
    out["spread"] = round(max(-LIGHT_SPREAD_LIMIT, min(LIGHT_SPREAD_LIMIT, _safe_float(s.get("spread"), 0.0))), 1)
    return out


def apply_light_spread(items, spread):
    """Shift left/right lamps along world Z (lateral) around their midpoint by ``spread`` mm total."""
    try:
        sp = float(spread or 0.0)
    except Exception:
        sp = 0.0
    sp = max(-LIGHT_SPREAD_LIMIT, min(LIGHT_SPREAD_LIMIT, sp))
    if not items or len(items) < 2 or abs(sp) < 0.01:
        return items
    keys = ("name", "dir") if isinstance(items[0], dict) else ()
    zs = []
    for e in items:
        try:
            zs.append(float(e["matrix"][14]))
        except Exception:
            pass
    if len(zs) < 2:
        return items
    cz = (min(zs) + max(zs)) * 0.5
    half = sp * 0.0005  # each lamp moves half of the spacing change
    out = []
    for e in items:
        try:
            d = float(e["matrix"][14]) - cz
        except Exception:
            out.append(e)
            continue
        if abs(d) < 1e-6:
            out.append(e)
            continue
        ne = dict(e)
        mt = list(e["matrix"])
        mt[14] = mt[14] + (half if d > 0 else -half)
        ne["matrix"] = mt
        out.append(ne)
    return out


def normalize_wheel_manual(src, fallback=None):
    """Normalise manual wheel layout config (mm; left/right mirrored around z=0)."""
    src = src if isinstance(src, dict) else {}
    fb = fallback if isinstance(fallback, dict) else {}
    enabled = src.get("enabled") if isinstance(src.get("enabled"), bool) else bool(fb.get("enabled", False))
    out = {"enabled": enabled}
    for k in WHEEL_MANUAL_KEYS:
        lo, hi = WHEEL_MANUAL_BOUNDS[k]
        val = _safe_float(src.get(k), _safe_float(fb.get(k), 0.0))
        out[k] = int(round(max(lo, min(hi, val))))
    return out


def manual_wheel_centers(manual):
    """Manual config (mm) -> glTF-frame wheel centers in metres (FL/FR/RL/RR)."""
    m = normalize_wheel_manual(manual)
    fx, fy, fz = m["frontX"] / 1000.0, m["frontY"] / 1000.0, abs(m["frontZ"]) / 1000.0
    rx, ry, rz = m["rearX"] / 1000.0, m["rearY"] / 1000.0, abs(m["rearZ"]) / 1000.0
    return {"FL": [fx, fy, -fz], "FR": [fx, fy, fz], "RL": [rx, ry, -rz], "RR": [rx, ry, rz]}


def _mat_scale(c):
    return math.sqrt(float(c[0]) ** 2 + float(c[1]) ** 2 + float(c[2]) ** 2)


def _quat_from_rotmat(r):
    tr = r[0][0] + r[1][1] + r[2][2]
    if tr > 0.0:
        s = math.sqrt(tr + 1.0) * 2.0
        w = 0.25 * s
        x = (r[2][1] - r[1][2]) / s
        y = (r[0][2] - r[2][0]) / s
        z = (r[1][0] - r[0][1]) / s
    elif r[0][0] > r[1][1] and r[0][0] > r[2][2]:
        s = math.sqrt(1.0 + r[0][0] - r[1][1] - r[2][2]) * 2.0
        w = (r[2][1] - r[1][2]) / s
        x = 0.25 * s
        y = (r[0][1] + r[1][0]) / s
        z = (r[0][2] + r[2][0]) / s
    elif r[1][1] > r[2][2]:
        s = math.sqrt(1.0 + r[1][1] - r[0][0] - r[2][2]) * 2.0
        w = (r[0][2] - r[2][0]) / s
        x = (r[0][1] + r[1][0]) / s
        y = 0.25 * s
        z = (r[1][2] + r[2][1]) / s
    else:
        s = math.sqrt(1.0 + r[2][2] - r[0][0] - r[1][1]) * 2.0
        w = (r[1][0] - r[0][1]) / s
        x = (r[0][2] + r[2][0]) / s
        y = (r[1][2] + r[2][1]) / s
        z = 0.25 * s
    n = math.sqrt(x * x + y * y + z * z + w * w) or 1.0
    return (x / n, y / n, z / n, w / n)


def mat4_decompose_cols(c):
    """Column-major 4x4 -> (translation, quaternion xyzw, scale xyz)."""
    m = cols_to_mat4(c)
    pos = [m[0][3], m[1][3], m[2][3]]
    cols = [[m[r][j] for r in range(3)] for j in range(3)]
    sc = [math.sqrt(sum(v * v for v in col)) for col in cols]
    if sc[0] <= 1e-9 or sc[1] <= 1e-9 or sc[2] <= 1e-9:
        sc = [1.0, 1.0, 1.0]
        r = [[m[i][j] for j in range(3)] for i in range(3)]
    else:
        r = [[cols[j][i] / sc[j] for j in range(3)] for i in range(3)]
    return pos, _quat_from_rotmat(r), sc


def _euler_xyz_quat(rx, ry, rz):
    """Quaternion for THREE.Euler(rx, ry, rz, 'XYZ') = qx * qy * qz (degrees input)."""
    hx, hy, hz = [math.radians(v) * 0.5 for v in (rx, ry, rz)]
    qx = (math.sin(hx), 0.0, 0.0, math.cos(hx))
    qy = (0.0, math.sin(hy), 0.0, math.cos(hy))
    qz = (0.0, 0.0, math.sin(hz), math.cos(hz))
    return _qmul(_qmul(qx, qy), qz)


def adjust_mount_matrix(base_cols, adj, limit_pos=1500.0):
    """Apply manual offsets/rotation/scale to a mount matrix (world-space TRS adjustment).

    Offsets are added to the mount's world position, rotation is premultiplied (world axes,
    Euler XYZ degrees) and scale multiplies the mount's own scale so the model scales around
    its mount origin without moving its position.
    """
    a = normalize_mount_adj(adj, limit_pos)
    pos, quat, sc = mat4_decompose_cols(base_cols)
    dq = _euler_xyz_quat(a["rx"], a["ry"], a["rz"])
    q = _qmul(dq, quat)
    pos = [pos[0] + a["dx"] * 0.001, pos[1] + a["dy"] * 0.001, pos[2] + a["dz"] * 0.001]
    sc = [v * a["scale"] for v in sc]
    return mat4_to_cols(compose_trs(pos, q, sc))


_POINTS_CACHE = {}


def gltf_world_points(path):
    """Cached world-space vertex list (glTF frame, metres) for a part glTF."""
    p = Path(path)
    try:
        key = (str(p.resolve()), p.stat().st_mtime_ns)
    except OSError:
        return []
    if key in _POINTS_CACHE:
        return _POINTS_CACHE[key]
    pts = []
    try:
        j = load_gltf(p)
        nodes, worlds = gltf_nodes_world(j)
        bufs = _gltf_buffers(j, p)
        for i, n in enumerate(nodes):
            if "mesh" not in n:
                continue
            w = worlds.get(i)
            if w is None:
                continue
            for pr in j["meshes"][n["mesh"]].get("primitives", []):
                ai = pr.get("attributes", {}).get("POSITION")
                if ai is None:
                    continue
                try:
                    pos = _acc_floats(j, bufs, ai, 3)
                except Exception:
                    continue
                r00, r01, r02, tx = w[0]
                r10, r11, r12, ty = w[1]
                r20, r21, r22, tz = w[2]
                for x, y, z in pos:
                    pts.append((r00 * x + r01 * y + r02 * z + tx,
                                r10 * x + r11 * y + r12 * z + ty,
                                r20 * x + r21 * y + r22 * z + tz))
    except Exception:
        pts = []
    _POINTS_CACHE[key] = pts
    return pts


def rear_plate_mount(path, plate_height=0.40, clearance=0.008):
    """Geometry-derived rear plate anchor (used when the License socket is missing or inside body).

    Picks the rear-most bumper surface near the centre line around ``plate_height`` and orients
    the plate with its textured face toward local -X (identity rotation = facing backwards).
    """
    pts = gltf_world_points(path)
    if not pts:
        return None

    def pick(h):
        cand = sorted(p[0] for p in pts if abs(p[2]) <= 0.18 and abs(p[1] - h) <= 0.10)
        if len(cand) < 4:
            return None
        k = min(8, max(4, len(cand) // 25))
        return sum(cand[:k]) / float(k)

    x_surface = pick(plate_height)
    if x_surface is None:
        for dh in (0.06, -0.06, 0.12, -0.12):
            x_surface = pick(plate_height + dh)
            if x_surface is not None:
                break
    if x_surface is None:
        x_surface = min(p[0] for p in pts)
    pos = [x_surface - clearance, plate_height, 0.0]
    mat = mat4_to_cols(compose_trs(pos, (0.0, 0.0, 0.0, 1.0), [1.0, 1.0, 1.0]))
    return {"matrix": mat, "surfaceX": round(x_surface, 4)}


def rear_spoiler_anchor(path, x_from_rear=0.16, clearance=0.015, scale=1.0):
    """Geometry-derived rear deck anchor for universal spoilers (bottom-centre origin)."""
    pts = gltf_world_points(path)
    if not pts:
        return None
    xmin = min(p[0] for p in pts)
    x0 = xmin + x_from_rear
    ys = [p[1] for p in pts if abs(p[0] - x0) <= 0.05 and abs(p[2]) <= 0.45]
    if not ys:
        ys = [p[1] for p in pts if abs(p[0] - x0) <= 0.10]
    top_y = max(ys) if ys else max(p[1] for p in pts)
    pos = [x0, top_y + clearance, 0.0]
    mat = mat4_to_cols(compose_trs(pos, (0.0, 0.0, 0.0, 1.0), [scale, scale, scale]))
    return {"matrix": mat, "x": round(x0, 4), "topY": round(top_y, 4), "xmin": round(xmin, 4)}


def estimate_wheel_manual_defaults(workspace, records, front_dims, rear_dims):
    """Estimate manual wheel positions from stock body geometry when the car has no skeleton hubs."""
    pts = []
    for r in records:
        if r.get("group") == "stock" and r.get("kind") in ("base", "front_kit", "rear_kit"):
            pts.extend(gltf_world_points(workspace / r["id"]))
    if not pts:
        return {"frontX": 1350, "frontY": 340, "frontZ": 820, "rearX": -1350, "rearY": 340, "rearZ": 820}
    xmin = min(p[0] for p in pts)
    xmax = max(p[0] for p in pts)
    ymin = min(p[1] for p in pts)
    halfw = max(abs(p[2]) for p in pts)
    fr = float(front_dims.get("outer") or 29.0) * 0.0254 * 0.5
    rr = float(rear_dims.get("outer") or 29.0) * 0.0254 * 0.5
    fw = float(front_dims.get("width") or 338) / 1000.0
    rw = float(rear_dims.get("width") or 338) / 1000.0
    out = {
        "frontX": int(round((xmax - 0.86) * 1000.0)),
        "frontY": int(round((ymin + fr) * 1000.0)),
        "frontZ": int(round(max(0.45, halfw - fw * 0.5 - 0.015) * 1000.0)),
        "rearX": int(round((xmin + 0.80) * 1000.0)),
        "rearY": int(round((ymin + rr) * 1000.0)),
        "rearZ": int(round(max(0.45, halfw - rw * 0.5 - 0.015) * 1000.0)),
    }
    return normalize_wheel_manual(out)


def slot_option(m, slot_id, opt_id):
    for s in m.get("slots", []):
        if s["id"] == slot_id:
            for o in s.get("options", []):
                if o["id"] == opt_id:
                    return o
    return None


def build_accessories(m, cfg):
    """Resolve mounted accessories (universal spoiler + license plates) for a config.

    Returns a list of {role, id, label, matrix (column-major glTF world), materials}.
    Mounts come from the currently selected rear/front kit sockets.  ``source == 'missing'``
    mounts carry a geometry-estimated matrix and are only installed when the corresponding
    redundant/manual switch is enabled; ``fixed`` mounts are already auto-corrected geometry
    anchors.  Enabled manual adjustments (offset mm / rotation deg / scale) are applied to the
    final world matrix so preview and Blender export stay identical.
    """
    out = []
    parts = cfg.get("parts") or {}
    rear = slot_option(m, "rear_kit", parts.get("rear_kit")) or {}
    rsock = rear.get("sockets") or {}
    copt = slot_option(m, "common_spoiler", parts.get("common_spoiler"))
    sa_raw = cfg.get("spoilerAdj") if isinstance(cfg.get("spoilerAdj"), dict) else {}
    sadj = normalize_mount_adj(sa_raw, 1500.0)
    s_enabled = bool(sa_raw.get("enabled"))
    sp_e = rsock.get("Spoiler") or {}
    sp_m = sp_e.get("matrix")
    sp_src = sp_e.get("source") or ("socket" if sp_m else "missing")
    if copt and copt.get("id") != "__none__" and sp_m and (sp_src != "missing" or s_enabled):
        mtx = adjust_mount_matrix(sp_m, sadj, 1500.0) if s_enabled else list(sp_m)
        out.append({"role": "spoiler", "slot": "common_spoiler", "id": copt["id"], "label": copt["label"],
                    "matrix": mtx, "materials": copt.get("materials", []),
                    "mountSource": sp_src, "manual": s_enabled})
    pl = cfg.get("plates") or {}
    plate = next((p for p in (m.get("plates") or []) if p["id"] == pl.get("model")), None)
    plate_red = bool(pl.get("redundant"))
    if plate:
        ptex = None
        pid = pl.get("texture")
        if pid:
            ptex = next((t for t in (m.get("plateTextures") or []) if t.get("id") == pid), None)

        def _plabel(side):
            return "%s%s（%s）" % (plate["label"], (" · " + ptex["label"]) if ptex else "", side)

        def _add_plate(role, side, entry, adj):
            m0 = entry.get("matrix")
            src = entry.get("source") or ("socket" if m0 else "missing")
            if not m0 or (src == "missing" and not plate_red):
                return
            mtx = adjust_mount_matrix(m0, adj, 500.0) if plate_red else list(m0)
            it = {"role": role, "id": plate["id"], "label": _plabel(side),
                  "matrix": mtx, "materials": plate.get("materials", []),
                  "mountSource": src, "manual": plate_red}
            if ptex:
                it["plateTexture"] = ptex
            out.append(it)

        if pl.get("rear"):
            _add_plate("plate_rear", "后", rsock.get("License") or {}, pl.get("rearAdj") or {})
        fopt = slot_option(m, "front_kit", parts.get("front_kit")) or {}
        if pl.get("front"):
            _add_plate("plate_front", "前", fopt.get("frontPlate") or {}, pl.get("frontAdj") or {})
    return out

def _gltf_materials(j):
    return [m.get("name", "MAT_Unknown") for m in j.get("materials", [])]


def _option_label(kind, code, name, group, is_stock, slot_code_set=None, code_repeat=False):
    klabel = SLOT_LABELS.get(kind, kind)
    if is_stock:
        return "原厂 · %s" % (code or klabel)
    if group not in ("Tuning", "stock") and not re.match(r"^\d{4}$", str(code or "")) is None and not code.startswith("2"):
        pass
    if group not in ("Tuning", "stock") and code and not code.startswith("2"):
        if kind in ("base", "front_kit", "rear_kit", "hood", "spoiler", "engine", "interior"):
            return "套件 %s" % group
    if kind == "spoiler" and "wing" in name.lower():
        return "主动尾翼 %s" % code
    return "%s %s" % (klabel, code) if code else klabel


def _door_sides_of(active_bones):
    """Which door sides an animation drives -> {"L": [bones], "R": [bones]} (empty if none)."""
    sides = {}
    for bn in (active_bones or []):
        low = (bn or "").lower()
        if "door" not in low:
            continue
        if re.search(r"(?:^|_)l(?:_|\d|$)|left", low):
            sides.setdefault("L", []).append(bn)
        elif re.search(r"(?:^|_)r(?:_|\d|$)|right", low):
            sides.setdefault("R", []).append(bn)
    return sides


def build_manifest(car, workspace=None):
    workspace = Path(workspace) if workspace else WORKSPACE
    car_id = car["id"]
    top = workspace / car["rootRel"]
    main = workspace / car["mainRel"]
    fs = workspace / car["fullStockRel"]

    # Collect every glTF in the car and its materials
    records = []
    for root, dirs, files in os.walk(top):
        dirs[:] = [d for d in dirs if not d.startswith(".") and d.lower() not in ("materials", "textures", "animation", "collision")]
        for f in sorted(files):
            if not f.lower().endswith(".gltf"):
                continue
            p = Path(root) / f
            stem = p.stem
            dir_rel = ws_rel(root, top)
            dir_low = dir_rel.lower()
            j = load_gltf(p)
            stat = gltf_mesh_stats(j)
            stat["materials"] = _gltf_materials(j)
            cls = classify_part(stem, dir_rel)
            if cls is None:
                continue
            kind, code, side, extra = cls
            in_fs = (Path(root).resolve() == fs.resolve())
            rel_main = os.path.relpath(root, main).replace("\\", "/")
            rel_main_low = rel_main.lower()
            if in_fs:
                group = "stock"
            elif rel_main_low.startswith("tuning/"):
                parts = rel_main.split("/")
                sub = parts[1] if len(parts) > 1 else "Tuning"
                group = sub if re.match(r"^\d+", sub) else "Tuning"
            elif "/fullstock" in rel_main_low:
                # e.g. 1001/FullStock -> kit 1001
                group = rel_main.split("/")[0]
            elif rel_main not in (".", "") and not rel_main_low.startswith("tuning"):
                group = rel_main.split("/")[0]
            else:
                group = "Tuning"
            if group.lower() in ("fullstock", ""):
                group = "stock"
            rec = _part_record(p, stem, stat, kind, code, side, extra, group, dir_rel, workspace)
            records.append(rec)

    # Root skeleton
    root_recs = [r for r in records if r["kind"] == "root" and r["group"] == "stock"]
    root_recs.sort(key=lambda r: (0 if "Root_" in r["name"] or r["name"].startswith("Root") else 1, r["tris"]))
    root_rec = root_recs[0] if root_recs else None
    skel = skeleton_info(workspace / root_rec["id"]) if root_rec else {"bones": [], "centers": None}
    root_bones = skel["bones"]

    # Root-skeleton rest world matrices (used to resolve socket bones & mount local-origin wings)
    bone_worlds = {}
    if root_rec:
        try:
            _rj = load_gltf(workspace / root_rec["id"])
            _rn, _rw = gltf_nodes_world(_rj)
            for _i, _n in enumerate(_rn):
                if _n.get("name") and _i in _rw:
                    bone_worlds[_n["name"]] = _rw[_i]
        except Exception:
            bone_worlds = {}

    # Resolve part sockets -> glTF world matrices; mark local-origin wings & derive front-plate anchors.
    # Local-origin wings: tuning spoilers authored around (0,0,0) and meant to be attached to the
    # root-skeleton wing bone (GT-R / Zonda: ANC_RearWing_00).
    for r in records:
        raw_socks = r.pop("sockets", None) or {}
        r["sockets"] = {k: resolve_socket_matrix(s, bone_worlds) for k, s in raw_socks.items() if k in SOCKET_KEEP}
        if r["kind"] == "spoiler":
            try:
                bb = gltf_world_bbox(workspace / r["id"])
            except Exception:
                bb = None
            if bb:
                mn, mx = bb
                cx, cy, cz = [(mn[i] + mx[i]) * 0.5 for i in range(3)]
                sz = [mx[i] - mn[i] for i in range(3)]
                if abs(cx) < 0.9 and abs(cz) < 0.6 and cy < 0.55 and sz[2] < 2.3 and "ANC_RearWing_00" in bone_worlds:
                    # Car-specific / kit spoiler parts are authored flat and only need the wing
                    # bone's *position* (the bone's rest pitch, e.g. GT-R -16.2 deg, must NOT be
                    # applied).  Only universal spoilers mounted via the rear kit's Spoiler socket
                    # take the socket rotation/scale.
                    bw = bone_worlds["ANC_RearWing_00"]
                    tm = [[1.0, 0.0, 0.0, bw[0][3]],
                          [0.0, 1.0, 0.0, bw[1][3]],
                          [0.0, 0.0, 1.0, bw[2][3]],
                          [0.0, 0.0, 0.0, 1.0]]
                    r["mount"] = {"type": "bone", "bone": "ANC_RearWing_00", "matrix": mat4_to_cols(tm)}
        if r["kind"] == "rear_kit" and any(k in car_id for k in STOCK_SPOILER_IN_KIT):
            try:
                pr = detect_embedded_wing(workspace / r["id"])
            except Exception:
                pr = None
            if pr:
                r["wingPrune"] = pr
        if r["kind"] == "front_kit":
            try:
                fm = front_plate_mount(workspace / r["id"])
            except Exception:
                fm = None
            if fm:
                fm["source"] = "geometry"
                r["frontPlate"] = fm
            else:
                r["frontPlate"] = {"matrix": None, "source": "missing"}
        if r["kind"] == "rear_kit":
            # Validate the preset rear sockets against the actual rear-kit geometry:
            #  * License socket far inside the bumper (SU7 resource has stale scaled socket data)
            #    -> replace with a geometry-derived anchor on the rear surface and mark ``fixed``.
            #  * License socket absent (Agera R) -> keep a geometry fallback marked ``missing``
            #    so the redundant/manual mode can install the plate.
            #  * Spoiler socket far forward of the tail (SU7) -> derive deck-top anchor (``fixed``).
            #  * Spoiler socket absent -> deck-top fallback marked ``missing``.
            try:
                rp = rear_plate_mount(workspace / r["id"])
            except Exception:
                rp = None
            lic = r["sockets"].get("License")
            if rp:
                if lic and lic.get("matrix"):
                    lx = float(lic["matrix"][12])
                    if lx > float(rp["surfaceX"]) + 0.20:
                        raw_s = _mat_scale(lic["matrix"])
                        mtx = rp["matrix"]
                        if abs(raw_s - 1.0) > 0.02:
                            mtx = adjust_mount_matrix(mtx, {"scale": raw_s}, limit_pos=0.0)
                        r["sockets"]["License"] = {"bone": lic.get("bone") or "", "matrix": mtx,
                                                   "source": "fixed", "original": lic["matrix"]}
                    else:
                        lic["source"] = "socket"
                elif not lic:
                    r["sockets"]["License"] = {"bone": "", "matrix": rp["matrix"], "source": "missing"}
            elif lic is not None:
                lic["source"] = "socket"
            try:
                sa = rear_spoiler_anchor(workspace / r["id"])
            except Exception:
                sa = None
            sp = r["sockets"].get("Spoiler")
            if sa:
                if sp and sp.get("matrix"):
                    sx = float(sp["matrix"][12])
                    if (sx - float(sa["xmin"])) > 0.50:
                        raw_s = _mat_scale(sp["matrix"])
                        anchor = rear_spoiler_anchor(workspace / r["id"], scale=raw_s)
                        r["sockets"]["Spoiler"] = {"bone": sp.get("bone") or "", "matrix": anchor["matrix"],
                                                   "source": "fixed", "original": sp["matrix"]}
                    else:
                        sp["source"] = "socket"
                elif not sp:
                    r["sockets"]["Spoiler"] = {"bone": "", "matrix": sa["matrix"], "source": "missing"}
            elif sp is not None:
                sp["source"] = "socket"

    stock_body = {}
    stock_hub, stock_tyre, stock_brake, stock_disk = [], [], [], []
    for r in records:
        if r["group"] != "stock":
            continue
        k = r["kind"]
        if k in BODY_ORDER:
            stock_body.setdefault(k, []).append(r)
        elif k == "hub":
            stock_hub.append(r)
        elif k == "tyre":
            stock_tyre.append(r)
        elif k == "brake":
            stock_brake.append(r)
        elif k == "disk":
            stock_disk.append(r)

    # ---- body slots ---------------------------------------------------------
    slots = []
    stock_pick = {}
    for kind in BODY_ORDER:
        stocks = sorted(stock_body.get(kind, []), key=lambda r: r["name"])
        # spoiler stock: prefer exact spoiler 0000 only inside FullStock
        options = []
        seen = set()
        stock_id = None
        for r in stocks:
            r2 = dict(r)
            r2["label"] = _option_label(kind, r["code"], r["name"], "stock", True)
            r2["stock"] = True
            if r2["id"] not in seen:
                options.append(r2); seen.add(r2["id"])
            if stock_id is None:
                stock_id = r2["id"]
        tuning = [r for r in records if r["kind"] == kind and r["group"] != "stock"]
        # Deduplicate tuning options by (code, group): stock code 0000 wins over tuning 0000
        used_keys = {(r["code"], "stock") for r in stocks}
        for r in sorted(tuning, key=lambda x: (x["group"], x["code"], x["name"])):
            key = (r["code"], r["group"])
            if key in used_keys:
                continue
            # If stock option with same mesh code exists, skip (e.g. duplicate 0000 spoilers)
            if r["code"] in {s["code"] for s in stocks} and r["code"] == "0000":
                continue
            used_keys.add(key)
            r2 = dict(r)
            # if mesh name differs from stock, show meaningful label
            r2["label"] = _option_label(kind, r["code"], r["name"], r["group"], False)
            r2["stock"] = False
            options.append(r2)
        if not options and kind in ("spoiler",):
            # No stock & no tuning spoiler -> skip slot entirely.
            continue
        if not options:
            continue
        if stock_id is None:
            if kind == "spoiler" and not any(k in car_id for k in STOCK_SPOILER_IN_KIT) and not any(o.get("code") == "0000" for o in options):
                # No FullStock spoiler and no stock-coded 0000 mesh: the tuning wings are optional
                # accessories (e.g. Dodge Viper rear wing).  Add an explicit "not installed" stock
                # option instead of forcing the first tuning wing onto the car.
                for o in options:
                    o["stock"] = False
                none_opt = {"id": "__none__", "name": "", "code": "", "kind": kind, "group": "none", "stock": True,
                            "side": None, "extra": None, "tris": 0, "verts": 0, "materials": [], "url": "",
                            "label": "不安装（原厂无尾翼）"}
                options.insert(0, none_opt)
                stock_id = "__none__"
            else:
                stock_id = options[0]["id"]
                # A slot without a FullStock part (e.g. GT-R spoiler: Tuning/Spoiler/SM_Spoiler_0000)
                # promotes its 0000 option to "原厂".
                for o in options:
                    if o["id"] == stock_id:
                        o["label"] = _option_label(kind, o["code"], o["name"], "stock", True)
                        o["stock"] = True
        if kind == "spoiler" and any(k in car_id for k in STOCK_SPOILER_IN_KIT):
            # This car's rear kit mesh already contains the stock wing (Zonda Cinque).  Give the
            # slot an explicit stock option that keeps the embedded wing; 不安装 hides it and the
            # Tuning wings replace it (mounted on the rear kit's Spoiler socket).  Tuning 0000 is
            # the same wing as the embedded one -> dropped to avoid a duplicate option.
            for o in options:
                o["stock"] = False
                o["label"] = _option_label(kind, o["code"], o["name"], o["group"], False)
            options = [o for o in options if o["code"] != "0000"]
            emb = {
                "id": EMBEDDED_SPOILER_ID, "name": "EmbeddedStockWing", "code": "原厂自带", "kind": kind,
                "side": None, "extra": None, "tris": 0, "verts": 0, "materials": [], "url": "",
                "label": "原厂（后包围自带尾翼）", "stock": True, "embedded": True,
            }
            options.insert(0, emb)
            stock_id = EMBEDDED_SPOILER_ID
        stock_pick[kind] = stock_id
        slots.append({
            "id": kind, "label": SLOT_LABELS.get(kind, kind), "required": kind not in OPTIONAL_SLOTS,
            "stock": stock_id, "options": options,
        })

    # ---- wheel track offsets implied by body kits ----------------------------
    # Widebody front/rear kits widen the fenders; the hub mount follows the arch outward by
    # the same amount (there are no per-kit wheel bones in the assets).  Measure the fender
    # extent around each axle for every kit option against the stock option of that slot.
    if skel.get("centers"):
        axle_x = {"front": skel["centers"]["FL"][0], "rear": skel["centers"]["RL"][0]}
        for slot in slots:
            sid = slot["id"]
            if sid not in ("base", "front_kit", "rear_kit") or len(slot["options"]) < 2:
                continue
            axles = ("front", "rear") if sid == "base" else (("front",) if sid == "front_kit" else ("rear",))
            stock_opt = next((o for o in slot["options"] if o.get("stock")), slot["options"][0])
            base_ext = {}
            for ax in axles:
                try:
                    base_ext[ax] = gltf_arch_extent(workspace / stock_opt["id"], axle_x[ax])
                except Exception:
                    base_ext[ax] = None
            if not any(base_ext.values()):
                continue
            for o in slot["options"]:
                if o is stock_opt or not o.get("id"):
                    continue
                offs = {}
                for ax in axles:
                    e0 = base_ext.get(ax)
                    if not e0:
                        continue
                    try:
                        e = gltf_arch_extent(workspace / o["id"], axle_x[ax])
                    except Exception:
                        e = None
                    if not e:
                        continue
                    d = ((e[0] - e0[0]) + (e[1] - e0[1])) * 0.5
                    if d > 0.004:
                        offs[ax] = round(min(d, 0.20), 4)
                if offs:
                    o["trackOffset"] = offs

    # ---- common accessories: universal spoilers & license plates ------------
    def _scan_common_assets(subdir, defs, kind):
        out = []
        base = workspace / "Common" / subdir
        if not base.exists():
            return out
        for stem, code, lbl in defs:
            p = base / (stem + ".gltf")
            if not p.exists():
                continue
            j = load_gltf(p)
            st = gltf_mesh_stats(j)
            rel = ws_rel(p, workspace)
            out.append({"id": rel, "name": stem, "code": code, "kind": kind, "group": "Common",
                        "label": lbl, "tris": st["tris"], "verts": st["verts"], "size": st["size"],
                        "materials": _gltf_materials(j), "url": file_url(rel), "dir": "Common/" + subdir})
        return out

    sp_defs = []
    sp_dir = workspace / "Common" / "Spoiler"
    if sp_dir.exists():
        for f in sorted(os.listdir(sp_dir)):
            mm = re.match(r"^SM_Common_Spoiler_(\d{4})\.gltf$", f)
            if mm:
                sp_defs.append((os.path.splitext(f)[0], mm.group(1), "通用尾翼 %s" % mm.group(1)))
    common_spoilers = _scan_common_assets("Spoiler", sp_defs, "common_spoiler")
    license_defs = [
        ("SM_CN_License_0000", "CN", "中国蓝牌"),
        ("SM_CN_G_License_0000", "CN_G", "中国新能源绿牌"),
        ("SM_EU_Y_License_0000", "EU_Y", "欧盟黄牌"),
        ("SM_JP_License_0000", "JP", "日本白牌"),
        ("SM_License_0000", "GEN", "通用白牌"),
    ]
    common_licenses = _scan_common_assets("License", license_defs, "license")

    # Universal spoilers only exist for cars whose rear kits expose a Spoiler mount socket.
    has_rear_spoiler_socket = any(
        "Spoiler" in (o.get("sockets") or {})
        for s in slots if s["id"] == "rear_kit" for o in s.get("options", []))
    if common_spoilers:
        none_opt = {"id": "__none__", "name": "", "code": "", "kind": "common_spoiler", "group": "none",
                    "label": "不安装", "tris": 0, "verts": 0, "size": [0, 0, 0], "materials": [], "stock": False}
        opts = [none_opt] + [dict(o, stock=False) for o in common_spoilers]
        cslot = {"id": "common_spoiler", "label": "通用尾翼", "required": False, "stock": "__none__",
                 "mountFrom": "rear_kit", "mountSocket": "Spoiler", "options": opts}
        ins = next((i + 1 for i, s in enumerate(slots) if s["id"] == "spoiler"), None)
        if ins is None:
            ins = next((i + 1 for i, s in enumerate(slots) if s["id"] == "rear_kit"), len(slots))
        slots.insert(ins, cslot)

    # ---- wheels -------------------------------------------------------------
    # natural metrics
    def metric_of(rec):
        rm = gltf_radial_metrics(workspace / rec["id"])
        return {"diameter": round(2 * rm["outerRadius"], 5), "width": rm["width"],
                "innerRadius": rm["innerRadius"], "outerRadius": rm["outerRadius"]}

    def hub_paths(recs, sides_available="LR"):
        by_side = {}
        for r in recs:
            by_side[r["side"]] = r["id"]
        out = {}
        if "FL" in by_side or "FR" in by_side:
            out["FL"], out["FR"] = by_side.get("FL"), by_side.get("FR")
        elif "L" in by_side or "R" in by_side:
            out["FL"], out["FR"] = by_side.get("L"), by_side.get("R")
        if "RL" in by_side or "RR" in by_side:
            out["RL"], out["RR"] = by_side.get("RL"), by_side.get("RR")
        elif "L" in by_side or "R" in by_side:
            out["RL"], out["RR"] = by_side.get("L"), by_side.get("R")
        # 3-wheel / partial fallbacks
        fill = out.get("FL") or out.get("FR") or out.get("L") or out.get("R")
        for k in ("FL", "FR", "RL", "RR"):
            if not out.get(k):
                out[k] = fill
        return out

    def pair_metrics(recs):
        by_side = {r["side"]: r for r in recs}
        f = by_side.get("FL") or by_side.get("L") or by_side.get("FR") or by_side.get("R")
        r = by_side.get("RL") or by_side.get("RR") or by_side.get("L") or by_side.get("R")
        mf = metric_of(f) if f else {"diameter": 0.483, "width": 0.33, "innerRadius": 0.2415, "outerRadius": 0.2415}
        mr = metric_of(r) if r else mf
        return {"front": mf, "rear": mr}

    hubs, tyres, brakes = [], [], []
    hub_seen = set()

    def add_wheel_option(lst, kind, opt_id, recs, label, group, natural=True):
        if opt_id in hub_seen:
            return None
        hub_seen.add(opt_id)
        paths = hub_paths(recs)
        sample = recs[0]
        opt = {
            "id": opt_id, "label": label, "kind": kind, "group": group,
            "paths": paths, "metrics": pair_metrics(recs) if natural else None,
            "tris": sample["tris"], "names": [r["name"] for r in recs],
        }
        lst.append(opt)
        return opt

    if stock_hub:
        # only choose the primary 0000 stock set; ignore extra variants such as _1001 etc. in stock
        stock_hub.sort(key=lambda r: (r["code"], r["name"]))
        recs = [r for r in stock_hub if r["code"] == stock_hub[0]["code"]]
        add_wheel_option(hubs, "hub", recs[0]["id"], recs, "原厂轮毂 %s" % (recs[0]["code"] or ""), "stock")
    # kit hubs (numeric groups)
    hub_groups = {}
    for r in records:
        if r["kind"] == "hub" and r["group"] not in ("stock", "Tuning"):
            hub_groups.setdefault(r["group"], []).append(r)
    kit_hub_map = {}
    for g, recs in sorted(hub_groups.items()):
        opt = add_wheel_option(hubs, "hub", recs[0]["id"], recs, "套件轮毂 %s" % g, g)
        if opt:
            kit_hub_map[g] = opt["id"]
    # tuning-folder hubs (if any) as generic options
    other_hubs = {}
    for r in records:
        if r["kind"] == "hub" and r["group"] == "Tuning":
            other_hubs.setdefault(r["code"], []).append(r)
    for code, recs in sorted(other_hubs.items()):
        add_wheel_option(hubs, "hub", recs[0]["id"], recs, "改装轮毂 %s" % code, "Tuning")
    # Common hubs
    common_hubs = _common_pairs(workspace, "Hub", "hub", "SM_Hub_L_", "SM_Hub_R_", directory="")
    for code, recs, met in common_hubs:
        add_wheel_option(hubs, "hub", recs[0]["id"], recs, "通用轮毂 %s" % code, "Common")
        hubs[-1]["metrics"] = met

    # tyres
    tyre_seen = set()

    def add_tyre(opt_id, recs, label, group, metrics=None):
        if opt_id in tyre_seen:
            return None
        tyre_seen.add(opt_id)
        paths = hub_paths(recs)
        opt = {"id": opt_id, "label": label, "kind": group, "group": group, "paths": paths,
               "metrics": metrics or pair_metrics(recs), "tris": recs[0]["tris"],
               "names": [r["name"] for r in recs]}
        tyres.append(opt)
        return opt

    default_tyre_id = None
    if stock_tyre:
        recs = [r for r in stock_tyre if r["code"] == stock_tyre[0]["code"]]
        opt = add_tyre(recs[0]["id"], recs, "原厂轮胎 %s" % (recs[0]["code"] or ""), "stock")
        default_tyre_id = opt["id"]
    tyre_groups = {}
    for r in records:
        if r["kind"] == "tyre" and r["group"] not in ("stock", "Tuning"):
            tyre_groups.setdefault(r["group"], []).append(r)
    kit_tyre_map = {}
    for g, recs in sorted(tyre_groups.items()):
        opt = add_tyre(recs[0]["id"], recs, "套件轮胎 %s" % g, g)
        if opt:
            kit_tyre_map[g] = opt["id"]
        if not stock_tyre and default_tyre_id == opt["id"]:
            default_tyre_id = None
    common_tyres = _common_pairs(workspace, "Tyre", "tyre", "SM_Tyre_L_", "SM_Tyre_R_", directory="")
    for code, recs, met in common_tyres:
        opt = add_tyre(recs[0]["id"], recs, "通用轮胎 %s" % code, "Common", metrics=met)
        if default_tyre_id is None and opt:
            default_tyre_id = opt["id"]
            tyres[-1]["label"] = "通用轮胎 %s · 原厂位" % code

    # brakes
    brake_seen = set()

    def add_brake(opt_id, recs, label, group):
        if opt_id in brake_seen:
            return None
        brake_seen.add(opt_id)
        by = {r["side"]: r["id"] for r in recs}
        # support L/R pair -> FL/FR/RL/RR
        for a, b in (("FL", "L"), ("FR", "R")):
            if a not in by and b in by:
                by[a] = by[b]
            if b not in by and a in by:
                by[b] = by[a]
        if "FL" in by and "RL" not in by:
            by.setdefault("RL", by["L"]); by.setdefault("RR", by["R"])
        if "RL" in by and "FL" not in by:
            by.setdefault("FL", by["L"]); by.setdefault("FR", by["R"]); by.setdefault("L", by["RL"]); by.setdefault("R", by["RR"])
        if any(not by.get(k) for k in ("FL", "FR", "RL", "RR")):
            return None
        opt = {"id": opt_id, "label": label, "kind": group, "group": group, "paths": by, "tris": recs[0]["tris"]}
        brakes.append(opt)
        return opt

    if stock_brake:
        recs = [r for r in stock_brake if r["code"] == stock_brake[0]["code"]]
        add_brake(recs[0]["id"], recs, "原厂刹车 %s" % (recs[0]["code"] or ""), "stock")
    brake_groups = {}
    for r in records:
        if r["kind"] == "brake" and r["group"] not in ("stock", "Tuning"):
            brake_groups.setdefault(r["group"], []).append(r)
    kit_brake_map = {}
    for g, recs in sorted(brake_groups.items()):
        opt = add_brake(recs[0]["id"], recs, "套件刹车 %s" % g, g)
        if opt:
            kit_brake_map[g] = opt["id"]

    disk_opt = None
    if stock_disk:
        dl = next((r["id"] for r in stock_disk if r["side"] == "L"), None)
        dr = next((r["id"] for r in stock_disk if r["side"] == "R"), None)
        if dl and dr:
            sample = next(r for r in stock_disk if r["side"] == "L")
            disk_opt = {"L": dl, "R": dr, "metrics": metric_of(sample)}

    # ---- kits ---------------------------------------------------------------
    kits = []
    kit_groups = sorted({r["group"] for r in records if r["group"] not in ("stock", "Tuning") and re.match(r"^\d+$", str(r["group"]))})
    for g in kit_groups:
        parts_map = {}
        for kind in BODY_ORDER:
            cand = [r for r in records if r["group"] == g and r["kind"] == kind]
            if cand:
                parts_map[kind] = sorted(cand, key=lambda r: r["name"])[0]["id"]
        wheels_map = {}
        if g in kit_hub_map:
            wheels_map["hub"] = kit_hub_map[g]
        if g in kit_tyre_map:
            wheels_map["tyre"] = kit_tyre_map[g]
        if g in kit_brake_map:
            wheels_map["brake"] = kit_brake_map[g]
        kits.append({"id": g, "label": "套件包 %s" % g, "parts": parts_map, "wheels": wheels_map})

    # ---- animations ---------------------------------------------------------
    # Animations may drive bones that live on separate skinned accessories rather than on the
    # car's root skeleton (e.g. BMW i8 Roadster soft-top mesh has its own ANC_Softtop_* skeleton).
    # Collect bones from every stock body part glTF so such animations are recognised.
    anim_bone_universe = list(root_bones)
    _seen_ub = set(anim_bone_universe)
    for r in records:
        if r.get("group") != "stock":
            continue
        if r.get("kind") not in ("base", "front_kit", "rear_kit", "hood", "spoiler", "interior", "misc", "engine", "root"):
            continue
        relp = r.get("id")
        if not relp or not str(relp).lower().endswith(".gltf"):
            continue
        try:
            gj = load_gltf(workspace / relp)
        except Exception:
            continue
        if not isinstance(gj, dict):
            continue
        _nodes = gj.get("nodes") or []
        for _sk in (gj.get("skins") or []):
            for _ji in (_sk.get("joints") or []):
                if isinstance(_ji, int) and 0 <= _ji < len(_nodes):
                    _nm = _nodes[_ji].get("name")
                    if _nm and _nm not in _seen_ub:
                        _seen_ub.add(_nm)
                        anim_bone_universe.append(_nm)

    animations = []

    def _car_anim_meta(filename, active):
        """Label + door sides for a car animation.  Composite actions (e.g. a convertible roof or
        rear-deck sequence that also nudges a door trim bone) are not classified as door-only."""
        lbl = anim_label(filename, "car")
        ds = _door_sides_of(active)
        act = active or []
        lowf = filename.lower()
        door_n = sum(1 for b in act if "door" in b.lower())
        if ds and "door" not in lowf and door_n * 2 < max(1, len(act)):
            ds = {}
        clean = filename.replace("ANC_", "").replace("_Anim", "").replace(".psa", "")
        generic = lbl in ("车身动作", clean)
        if generic and act:
            glass_n = sum(1 for b in act if "glass" in b.lower())
            if ds:
                lbl = "车门开合"
            elif glass_n * 2 >= len(act):
                lbl = "车窗开合"
        return lbl, ds

    def collect_anims(base, group, prefix="", recursive=False):
        if not base.exists():
            return
        walker = os.walk(base) if recursive else [(str(base), [], [f for f in os.listdir(base) if os.path.isfile(base / f)])]
        for root, dirs, files in walker:
            for f in sorted(files):
                if not f.lower().endswith(".psa"):
                    continue
                info = read_psa_info(Path(root) / f, anim_bone_universe)
                if not info:
                    continue
                rel = ws_rel(Path(root) / f, workspace)
                if group == "car":
                    lbl_, ds_ = _car_anim_meta(f, info["activeBones"])
                else:
                    lbl_, ds_ = anim_label(f, group), _door_sides_of(info["activeBones"])
                animations.append({
                    "id": rel, "file": rel, "name": f, "label": lbl_,
                    "group": group, "frames": info["frames"], "fps": info["fps"],
                    "activeBones": info["activeBones"], "boneCount": info["boneCount"],
                    "compatible": info["compatible"],
                    "doorSides": ds_,
                })

    collect_anims(main / "Animation", "car")
    if (top / "Animation").exists() and (top / "Animation").resolve() != (main / "Animation").resolve():
        collect_anims(top / "Animation", "car")
    # common animations live next to the Common folder (workspace/Common/Animation)
    common_dir = workspace / "Common" / "Animation"
    seen_common = set()
    if common_dir.exists():
        for f in sorted(os.listdir(common_dir)):
            if not f.lower().endswith(".psa"):
                continue
            if f in seen_common:
                continue
            seen_common.add(f)
            info = read_psa_info(common_dir / f, anim_bone_universe)
            if not info or not info["compatible"] or not info["activeBones"]:
                continue
            rel = ws_rel(common_dir / f, workspace)
            animations.append({
                "id": rel, "file": rel, "name": f, "label": anim_label(f, "common"),
                "group": "common", "frames": info["frames"], "fps": info["fps"],
                "activeBones": info["activeBones"], "boneCount": info["boneCount"],
                "compatible": True,
                "doorSides": _door_sides_of(info["activeBones"]),
            })

    # ---- synchronized animation groups (multi-part actions such as a convertible roof) ----
    # Several PSA files can be designed to play together: identical frame count, disjoint bones,
    # neither being an independent left/right door animation.  Mark them as sync twins so the
    # preview plays the companion tracks automatically at the same timeline position.
    for a_ in animations:
        a_["syncWith"] = []
    for a_ in animations:
        if a_.get("group") != "car" or not a_.get("compatible"):
            continue
        ds_a = a_.get("doorSides") or {}
        if ds_a.get("L") or ds_a.get("R"):
            continue
        if int(a_.get("frames") or 0) < 8:
            continue
        sa = {b for b in (a_.get("activeBones") or []) if not _is_aux_anim_bone(b)}
        if not sa:
            continue
        for b_ in animations:
            if b_ is a_ or b_.get("group") != "car" or not b_.get("compatible"):
                continue
            ds_b = b_.get("doorSides") or {}
            if ds_b.get("L") or ds_b.get("R"):
                continue
            if int(b_.get("frames") or 0) != int(a_.get("frames") or 0) or b_.get("fps") != a_.get("fps"):
                continue
            sb = {x for x in (b_.get("activeBones") or []) if not _is_aux_anim_bone(x)}
            if sb and not (sa & sb):
                a_["syncWith"].append(b_["id"])

    # Resolve animation conventions (absolute tracks / rotation handedness) once per car
    anim_part_paths = []
    seen_ap = set()
    for s_ in slots:
        for o_ in s_.get("options", []):
            pid = o_.get("id")
            if pid and pid not in seen_ap:
                seen_ap.add(pid); anim_part_paths.append(pid)
    det_cache = {}
    for a_ in animations:
        if a_["group"] == "car" and a_.get("compatible"):
            det = detect_anim_transform(workspace, a_["id"], a_, anim_part_paths,
                                        (root_rec["id"] if root_rec else None), det_cache)
            a_["flipRotation"] = det["flipRotation"]
            a_["absoluteBones"] = det["absoluteBones"]
        else:
            a_.setdefault("flipRotation", False)
            a_.setdefault("absoluteBones", [])
        # Absolute rotation transform in raw quaternion components:
        #   q_gltf = (signs[0]*raw[perm[0]], signs[1]*raw[perm[1]], signs[2]*raw[perm[2]], w)
        # Default = canonical UE->glTF axis swap (x, z, y) with direction flip if needed.
        flip = bool(a_.get("flipRotation"))
        a_["rotPerm"] = [0, 2, 1]
        a_["rotSigns"] = [1, 1, 1] if flip else [-1, -1, -1]
        a_["rotFix"] = ""
        if a_["group"] == "car":
            for car_key, file_key, perm, signs, note in KNOWN_ANIM_FIXES:
                if car_key in car_id and file_key.lower() in (a_.get("name") or a_["id"]).lower():
                    a_["rotPerm"] = list(perm)
                    a_["rotSigns"] = list(signs)
                    a_["rotFix"] = note
                    break

    # ---- materials ----------------------------------------------------------
    used_names = []
    used_set = set()
    for r in records:
        for mn in r["materials"]:
            if mn not in used_set:
                used_set.add(mn); used_names.append(mn)
    # materials of selectable Common wheels (tyres, rims, brakes) are not car records
    wheel_paths_all = set()
    for opt in hubs + tyres + brakes:
        for pth in (opt.get("paths") or {}).values():
            if pth:
                wheel_paths_all.add(pth)
    if disk_opt:
        wheel_paths_all.update([disk_opt["L"], disk_opt["R"]])
    for acc in common_spoilers + common_licenses:
        for mn in acc.get("materials", []):
            if mn not in used_set:
                used_set.add(mn)
                used_names.append(mn)
    for pth in sorted(wheel_paths_all):
        for mn in _gltf_materials(load_gltf(workspace / pth)):
            if mn not in used_set:
                used_set.add(mn); used_names.append(mn)
    resolve_mat, tex_index = make_material_resolver(workspace, top, car_id)
    materials = {}
    for mn in used_names:
        materials[mn] = resolve_mat(mn)

    # ---- license plate face texture variants (Common/License/Textures/*_D.png) ----
    # Plate geometry uses a full 0..1 2:1 UV layout, so any face texture can be swapped onto
    # any plate model.  ``defaultTexture`` records the artwork each model ships with.
    plate_textures = []
    lic_tex_dir = workspace / "Common" / "License" / "Textures"
    if lic_tex_dir.is_dir():
        found = []
        # companion _N (normal) / _ARM files live next to the _D diffuse artwork
        by_stem = {}
        for f in lic_tex_dir.iterdir():
            if f.is_file():
                by_stem.setdefault(f.stem.lower(), f)
        for f in sorted(lic_tex_dir.iterdir()):
            if not f.is_file():
                continue
            mm = re.match(r"^(TEX_.+)_D\.png$", f.name, re.I)
            if not mm:
                continue
            tid = mm.group(1)
            lbl = PLATE_TEXTURE_LABELS.get(tid)
            if not lbl:
                num = re.search(r"(\d{4})$", tid)
                lbl = "个性贴图 %s" % num.group(1) if num else tid
            rel = ws_rel(f, workspace)
            entry = {"id": tid, "label": lbl, "name": f.stem, "file": rel,
                     "url": _tex_ref(workspace, rel)}
            # Normal map: exact own _N first; series variants without their own normal
            # (CN_G / EU_Y) reuse the base plate normal (CN / EU) they were derived from.
            nf = by_stem.get((tid + "_N").lower())
            if nf is None:
                # CN_G_License / EU_Y_License borrow the CN / EU normal they were derived from
                _base = re.sub(r"_(G|Y)_License$", "_License", tid)
                if _base != tid:
                    nf = by_stem.get((_base + "_N").lower())
            af = by_stem.get((tid + "_ARM").lower())
            if nf is not None:
                nrel = ws_rel(nf, workspace)
                entry["normal"] = nrel
                entry["normalUrl"] = _tex_ref(workspace, nrel)
            if af is not None:
                arel = ws_rel(af, workspace)
                entry["arm"] = arel
                entry["armUrl"] = _tex_ref(workspace, arel)
            found.append(entry)
        def _pt_key(t):
            oid = t["id"]
            return (PLATE_TEXTURE_ORDER.index(oid) if oid in PLATE_TEXTURE_ORDER else len(PLATE_TEXTURE_ORDER), oid)
        found.sort(key=_pt_key)
        plate_textures = found
    for p in common_licenses:
        own = None
        for mn in p.get("materials", []):
            rel = ((materials.get(mn) or {}).get("files") or {}).get("diffuse")
            if rel:
                own = rel
                break
        p["defaultTexture"] = next((t["id"] for t in plate_textures if t["file"] == own), None)

    # default paint: first paint material used by stock base/front/rear kits
    paint_mats = []
    for r in sorted([r for r in records if r["group"] == "stock"], key=lambda r: 0 if r["kind"] in ("base", "front_kit", "rear_kit") else 1):
        for mn in r["materials"]:
            sp = materials.get(mn)
            if sp and sp["kind"] == "paint" and mn not in [p[0] for p in paint_mats]:
                paint_mats.append((mn, sp.get("defaultPaintColor") or car["paintHint"]))
    # Paint colours are assigned by the game at runtime, so the raw .props files mostly only
    # carry flake masks. Use curated per-car showroom colours as the initial paint instead.
    default_paint = car["paintHint"]

    # ---- default config -----------------------------------------------------
    wheel_available = bool(hubs) and skel["centers"] is not None
    default_wheel_metrics = {
        "hub": hubs[0]["metrics"] if hubs else None,
        "tyre": tyres[0]["metrics"] if tyres else None,
    }

    def dims_from_metrics(hub_axle, tyre_axle):
        """Natural, unmodified wheel spec: rim = rim outer radius, width = tyre width,
        aspect = sidewall height / tyre width (measured against the fitted rim)."""
        hub_axle = hub_axle or {"diameter": 0.483}
        tyre_axle = tyre_axle or {"diameter": 0.744, "width": 0.338}
        hub_r = hub_axle.get("outerRadius") or (hub_axle.get("diameter", 0.483) * 0.5)
        tyre_r = tyre_axle.get("outerRadius") or (tyre_axle.get("diameter", 0.744) * 0.5)
        tw = tyre_axle.get("width", 0.338)
        rim = round(2.0 * hub_r / 0.0254, 2)
        width = int(round(tw * 1000.0))
        aspect = round(max(15.0, min(80.0, (tyre_r - hub_r) / max(tw, 0.05) * 100.0)), 2)
        return {"rim": rim, "width": width, "aspect": aspect, "outer": derive_outer(rim, width, aspect)}

    hub0 = hubs[0] if hubs else None
    tyre0 = next((t for t in tyres if t["id"] == default_tyre_id), tyres[0] if tyres else None)
    hm_all = (hub0 or {}).get("metrics") or {}
    tm_all = (tyre0 or {}).get("metrics") or {}
    front_dims = dims_from_metrics(hm_all.get("front"), tm_all.get("front"))
    rear_dims = dims_from_metrics(hm_all.get("rear") or hm_all.get("front"),
                                  tm_all.get("rear") or tm_all.get("front"))
    staggered = any(abs(rear_dims[k] - front_dims[k]) > th for k, th in (("rim", 0.06), ("width", 0.6), ("aspect", 0.06)))
    if not staggered:
        rear_dims = dict(front_dims)

    parts_default = {s["id"]: s["stock"] for s in slots}
    default_plate = next((p["id"] for p in common_licenses if p["code"] == "CN"),
                         common_licenses[0]["id"] if common_licenses else None)

    # mount status from the stock rear/front kits (socket / fixed / missing / geometry)
    def _slot_stock(slot):
        if not slot or not slot.get("options"):
            return None
        return next((o for o in slot["options"] if o.get("stock")), slot["options"][0])

    _rear_stock = _slot_stock(next((x for x in slots if x["id"] == "rear_kit"), None))
    _front_stock = _slot_stock(next((x for x in slots if x["id"] == "front_kit"), None))
    _rsock = (_rear_stock or {}).get("sockets") or {}
    _lic_e = _rsock.get("License") or {}
    _sp_e = _rsock.get("Spoiler") or {}
    _fp_e = (_front_stock or {}).get("frontPlate") or {}
    _lic_src = _lic_e.get("source") or ("socket" if _lic_e.get("matrix") else "missing")
    _sp_src = _sp_e.get("source") or ("socket" if _sp_e.get("matrix") else "missing")
    _fp_src = _fp_e.get("source") or ("geometry" if _fp_e.get("matrix") else "missing")
    mount_status = {"frontPlate": _fp_src, "rearPlate": _lic_src, "spoiler": _sp_src,
                    "wheels": wheel_available}

    # manual wheel layout defaults: stock skeleton centers when present, otherwise geometry guess
    if skel.get("centers"):
        _c = skel["centers"]
        manual_defaults = {
            "enabled": not wheel_available,
            "frontX": int(round((_c["FL"][0] + _c["FR"][0]) * 0.5 * 1000.0)),
            "frontY": int(round((_c["FL"][1] + _c["FR"][1]) * 0.5 * 1000.0)),
            "frontZ": int(round((abs(_c["FL"][2]) + abs(_c["FR"][2])) * 0.5 * 1000.0)),
            "rearX": int(round((_c["RL"][0] + _c["RR"][0]) * 0.5 * 1000.0)),
            "rearY": int(round((_c["RL"][1] + _c["RR"][1]) * 0.5 * 1000.0)),
            "rearZ": int(round((abs(_c["RL"][2]) + abs(_c["RR"][2])) * 0.5 * 1000.0)),
        }
    else:
        manual_defaults = estimate_wheel_manual_defaults(workspace, records, front_dims, rear_dims)
        manual_defaults["enabled"] = not wheel_available
    manual_defaults = normalize_wheel_manual(manual_defaults)

    # ---- fixtures: light / underglow / exhaust sockets + geometry fallbacks -----
    _mats = materials
    _paint_used_by = {}
    for _r in records:
        for _mn in _r.get("materials", []):
            _sp = _mats.get(_mn) or {}
            if _sp.get("kind") != "paint":
                continue
            _paint_used_by.setdefault(_mn, [])
            _k = {"base": "车身", "front_kit": "前包围", "rear_kit": "后包围", "hood": "引擎盖"}.get(_r.get("kind"), _r.get("kind"))
            if _k and _k not in _paint_used_by[_mn]:
                _paint_used_by[_mn].append(_k)
    _paint_all = [_mn for _mn in used_names if _mn in _paint_used_by]
    _paint_zones = []
    for _i, _mn in enumerate(_paint_all):
        _sp = _mats.get(_mn) or {}
        _col = _sp.get("defaultPaintColor") or default_paint
        _type = _sp.get("paintType") or "metallic"
        _paint_zones.append({
            "name": _mn, "label": ("主车漆" if _i == 0 else "分区车漆 %d" % (_i + 1)),
            "usedBy": _paint_used_by.get(_mn, []),
            "defaultColor": _col.lower() if isinstance(_col, str) else default_paint,
            "defaultColor2": (_sp.get("defaultPaintColor2") or "#ffffff").lower(),
            "type": _type,
            "metallic": round(float(_sp.get("metallic", 0.72)), 3),
            "roughness": round(float(_sp.get("roughness", 0.27)), 3),
            "clearcoat": round(float(_sp.get("clearcoat", 0.85)), 3),
            "clearcoatRoughness": round(float(_sp.get("clearcoatRoughness", 0.06)), 3),
            "defaultFlake": round(float(_sp.get("defaultFlake", 0.55 if _type == "metallic" else 0.0)), 3),
            "defaultFlakeSize": round(float(_sp.get("defaultFlakeSize", 6.0)), 2),
        })
    if not _paint_zones:
        _paint_zones = [{"name": "paint", "label": "车漆", "usedBy": [], "defaultColor": default_paint,
                         "defaultColor2": "#ffffff", "type": "metallic", "metallic": 0.72, "roughness": 0.27,
                         "clearcoat": 0.85, "clearcoatRoughness": 0.06, "defaultFlake": 0.55, "defaultFlakeSize": 6.0}]
    if _paint_zones:
        default_paint = _paint_zones[0]["defaultColor"]

    # alpha-tile candidates: small repeating alpha textures (TEX_Alpha_01 / TEX_Details_Alpha_01 ...)
    alpha_tile = []
    for _mn in used_names:
        _sp = _mats.get(_mn) or {}
        if _sp.get("kind") != "alpha":
            continue
        _d = ((_sp.get("files") or {}).get("diffuse") or "").replace("\\", "/")
        _base = os.path.basename(_d)
        if re.search(r"(?:^|_)Alpha_\d+_D\.(png|tga|dds|jpg)$", _base, re.I):
            alpha_tile.append({"mat": _mn, "diffuse": _d, "normal": ((_sp.get("files") or {}).get("normal") or ""),
                               "uv": int(((_sp.get("uv") or {}).get("diffuse", 0)) or 0)})
    _alpha_default = {t["mat"]: {"enabled": True, "tiles": 16, "size": 1024, "uv": int(t.get("uv", 0) or 0)} for t in alpha_tile}

    # carbon-fibre materials: procedural weave defaults parsed from each material's props.txt
    carbon_tile = []
    for _mn in used_names:
        _sp = _mats.get(_mn) or {}
        if _sp.get("kind") != "carbon":
            continue
        _cd = _sp.get("carbonDefaults") or {}
        _ctiles = max(1, min(128, int(round(float(_cd.get("tiles", 11)) * 2.0))))
        carbon_tile.append({
            "mat": _mn,
            "tiles": _ctiles,
            "texSize": 1024,
            "uv": int(((_sp.get("uv") or {}).get("carbonBase", 2)) if (_sp.get("uv") or {}).get("carbonBase") is not None else 2),
            "color1": _cd.get("color1", "#575757"),
            "color2": _cd.get("color2", "#424242"),
            "metallic": round(float(_sp.get("metallic", 0.8)), 3),
            "roughness": round(float(_sp.get("roughness", 0.6)), 3),
            "clearcoat": round(float(_sp.get("clearcoat", 0.85)), 3),
            "clearcoatRoughness": round(float(_sp.get("clearcoatRoughness", 0.06)), 3),
            "finish": _cd.get("finish", "gloss"),
            "weave": _cd.get("weave", "carbon1"),
        })
    _carbon_default = {t["mat"]: {"enabled": True, "tiles": int(t.get("tiles", 11)),
                                  "texSize": int(t.get("texSize", 1024)), "uv": int(t.get("uv", 2)),
                                  "color1": t.get("color1", "#575757"), "color2": t.get("color2", "#424242"),
                                  "finish": t.get("finish", "gloss"), "weave": t.get("weave", "carbon1")}
                       for t in carbon_tile}

    # body bbox from stock base/front/rear for geometry fallbacks
    _body_pts = []
    for _r in records:
        if _r.get("group") == "stock" and _r.get("kind") in ("base", "front_kit", "rear_kit"):
            _body_pts.extend(gltf_world_points(workspace / _r["id"]))
    if _body_pts:
        _bb = [[min(p[i] for p in _body_pts) for i in range(3)], [max(p[i] for p in _body_pts) for i in range(3)]]
    else:
        _bb = [[-2.2, 0.0, -0.9], [2.2, 1.2, 0.9]]
    _bb = [[round(v, 4) for v in _bb[0]], [round(v, 4) for v in _bb[1]]]
    _geom_fb = geo_fixture_fallbacks(_bb)

    _fsocks = (_front_stock or {}).get("sockets") or {}
    _rsocks = (_rear_stock or {}).get("sockets") or {}
    _all_socks = {}
    _all_socks.update(_fsocks); _all_socks.update(_rsocks)
    _fx_lists = {}
    for _k, _names in FIXTURE_SOCKETS.items():
        _fx_lists[_k] = _fixture_list(_all_socks, _names)
    _fx_source = {
        "head": "socket" if _fx_lists["head"] else "missing",
        "tail": "socket" if _fx_lists["tail"] else "missing",
        "reverse": "socket" if _fx_lists["tail"] else "missing",
        "underglow": "socket" if _fx_lists["underglow"] else "missing",
        "exhaust": "socket" if _fx_lists["exhaust"] else "missing",
    }
    # steering bone lives on the root / base skeleton (skinned meshes carry it too)
    _steer_bone = None
    for _r in records:
        if _r.get("group") == "stock" and _r.get("kind") in ("root", "base", "interior"):
            if "ANC_SteeringWheel_00" in _gltf_node_names(workspace / _r["id"]):
                _steer_bone = "ANC_SteeringWheel_00"
                break
    fixtures = {
        "steeringBone": _steer_bone,
        "source": _fx_source,
        "head": _fx_lists["head"] or _geom_fb["head"],
        "tail": _fx_lists["tail"] or _geom_fb["tail"],
        "reverse": _fx_lists["tail"] or _geom_fb["tail"],
        "underglow": _fx_lists["underglow"] or _geom_fb["underglow"],
        "exhaust": _fx_lists["exhaust"] or _geom_fb["exhaust"],
        "backfire": _fx_lists["backfire"] or [],
        "socketLists": _fx_lists,
        "fallback": _geom_fb,
        "bodyBbox": {"min": _bb[0], "max": _bb[1]},
    }
    mount_status.update({
        "head": _fx_source["head"], "tail": _fx_source["tail"], "reverse": _fx_source["reverse"],
        "underglow": _fx_source["underglow"], "exhaust": _fx_source["exhaust"],
        "steering": bool(_steer_bone),
    })

    _light_adj = normalize_light_adj({}, 1500.0)
    _default_paints = {}
    for _z in _paint_zones:
        _default_paints[_z["name"]] = {
            "color": _z["defaultColor"], "color2": _z["defaultColor2"], "type": _z["type"],
            "metallic": _z["metallic"], "roughness": _z["roughness"],
            "clearcoat": _z["clearcoat"], "clearcoatRoughness": _z["clearcoatRoughness"],
            "flake": _z.get("defaultFlake", 0.0), "flakeSize": _z.get("defaultFlakeSize", 6.0),
        }

    default_config = {
        "parts": parts_default,
        "paint": default_paint,
        "paints": _default_paints,
        "lights": {
            "head": {"color": "#f4f7ff", "redundant": _fx_source["head"] == "missing", **_light_adj},
            "tail": {"color": "#ff2a1a", "redundant": _fx_source["tail"] == "missing", **_light_adj},
            "reverse": {"color": "#ffffff"},
            "interior": {"color": "#ffd8a8", "invert": True},
            "beam": {"source": 160.0, "ratio": 0.70, "angle": 25.0},
        },
        "underglow": {
            "installed": False, "zones": {"front": True, "rear": True, "left": True, "right": True},
            "color": "#19e3ff", "brightness": 1.0, "redundant": _fx_source["underglow"] == "missing",
            "dx": 0.0, "dy": 0.0, "dz": 0.0, "rx": 0.0, "ry": 0.0, "rz": 0.0,
            "sx": 1.0, "sy": 1.0, "sz": 1.0,
            "zoneAdj": {z: {"dx": 0.0, "dy": 0.0, "dz": 0.0, "rx": 0.0, "ry": 0.0, "rz": 0.0,
                            "sx": 1.0, "sy": 1.0, "sz": 1.0} for z in ("front", "rear", "left", "right")},
        },
        "exhaust": {
            "installed": _fx_source["exhaust"] == "socket",
            "color": "#ff7a1a", "redundant": _fx_source["exhaust"] == "missing",
            "dx": 0.0, "dy": 0.0, "dz": 0.0, "rx": 0.0, "ry": 0.0, "rz": 0.0,
            "sx": 1.0, "sy": 1.0, "sz": 1.0,
            "ports": [],
        },
        "steer": {"angle": 0.0},
        "alphaTile": _alpha_default,
        "carbonTile": _carbon_default,
        "plates": {"model": default_plate, "texture": None, "front": False, "rear": False,
                   "redundant": bool(_lic_src == "missing" or _fp_src == "missing"),
                   "frontAdj": normalize_mount_adj({}, 500.0),
                   "rearAdj": normalize_mount_adj({}, 500.0)},
        "spoilerAdj": dict(enabled=bool(_sp_src == "missing"), **normalize_mount_adj({}, 1500.0)),
        "wheels": {
            "hub": hub0["id"] if hub0 else None,
            "tyre": default_tyre_id,
            "brake": brakes[0]["id"] if brakes else None,
            "front": front_dims,
            "staggered": staggered,
            "rear": rear_dims,
            "brakeScale": 1.0,
            "brakeDiscScale": 1.0,
            "brakeCaliperScale": 1.0,
            "rideHeightFront": 0,
            "rideHeightRear": 0,
            "groundPlace": True,
            "hubOffsetFront": 0,
            "hubOffsetRear": 0,
            "brakeOffsetFront": 0,
            "brakeOffsetRear": 0,
            "manual": manual_defaults,
        },
        # per-category glass colours (hex or null = original baked Frame/Line/Back/Front colours)
        "glassColors": {"front": None, "rear": None, "window": None},
    }

    # ---- manifest -----------------------------------------------------------
    manifest = {
        "schema": 3,
        "generatedAt": __import__("datetime").datetime.now().isoformat(timespec="seconds"),
        "car": {
            "id": car_id, "name": car["name"], "folder": car["folder"], "rootRel": car["rootRel"],
            "mainRel": car["mainRel"], "fullStockRel": car["fullStockRel"], "preview": file_url(car["preview"]) if car["preview"] else None,
            "defaultPaintColor": default_paint, "paintMaterials": [z["name"] for z in _paint_zones],
            "icon": car["folder"][:1].upper(), "paintHint": car["paintHint"],
        },
        "paintZones": _paint_zones,
        "alphaTileMats": alpha_tile,
        "carbonTileMats": carbon_tile,
        "fixtures": fixtures,
        "slots": slots,
        "kits": kits,
        "wheels": {
            "available": wheel_available,
            "centers": skel["centers"],
            "groundRef": round(stock_ground_ref(skel["centers"], default_config["wheels"]), 5),
            "hubs": hubs, "tyres": tyres, "brakes": brakes, "disk": disk_opt,
            "stockTyreIsFallback": not bool(stock_tyre),
        },
        "animations": animations,
        "materials": materials,
        "spoilers": common_spoilers,
        "plates": common_licenses,
        "plateTextures": plate_textures,
        "mountStatus": mount_status,
        "skeleton": {"rootGltf": root_rec["id"] if root_rec else None, "bones": root_bones},
        "defaultConfig": default_config,
        "stats": {
            "stockTris": sum(r["tris"] for r in records if r["group"] == "stock"),
            "tuningOptions": sum(1 for r in records if r["group"] != "stock"),
            "slots": len(slots), "kits": len(kits),
            "carAnimations": sum(1 for a in animations if a["group"] == "car" and a["compatible"]),
            "commonAnimations": sum(1 for a in animations if a["group"] == "common"),
        },
    }
    return manifest


def _common_pairs(workspace, category, kind, left_pat, right_pat, directory=""):
    """Find L/R pairs of Common hubs or tyres (e.g. Hub/SM_Hub_L_0011 + R_0011)."""
    base = workspace / "Common" / category
    out = []
    if directory:
        base = base / directory
    if not base.exists():
        return out
    by_code = {}
    for f in sorted(os.listdir(base)):
        if not f.lower().endswith(".gltf"):
            continue
        stem = os.path.splitext(f)[0]
        m = re.match(re.escape(left_pat) + r"(\d+)$", stem)
        if m:
            by_code.setdefault(m.group(1), {})["L"] = (stem, base / f)
            continue
        m = re.match(re.escape(right_pat) + r"(\d+)$", stem)
        if m:
            by_code.setdefault(m.group(1), {})["R"] = (stem, base / f)
    for code in sorted(by_code):
        pair = by_code[code]
        if "L" not in pair or "R" not in pair:
            continue
        recs = []
        for side, tok in (("L", "L"), ("R", "R")):
            stem, p = pair[side]
            j = load_gltf(p)
            st = gltf_mesh_stats(j)
            st["materials"] = _gltf_materials(j)
            rel = ws_rel(p, workspace)
            recs.append({
                "id": rel, "name": stem, "code": code, "kind": kind, "side": side,
                "group": "Common", "tris": st["tris"], "size": st["size"],
                "materials": st["materials"], "url": file_url(rel), "dir": ws_rel(base, workspace),
            })
        rm = gltf_radial_metrics(base / (recs[0]["name"] + ".gltf"))
        m = {"diameter": round(2 * rm["outerRadius"], 5), "width": rm["width"],
             "innerRadius": rm["innerRadius"], "outerRadius": rm["outerRadius"]}
        out.append((code, recs, {"front": m, "rear": m}))
    return out


if __name__ == "__main__":
    import sys
    cars = discover_cars()
    print(json.dumps(cars, ensure_ascii=False, indent=2))
    if len(sys.argv) > 1:
        m = build_manifest(cars[0])
        print(json.dumps({k: (v if k not in ("materials",) else list(v)) for k, v in m.items()}, ensure_ascii=False, indent=2)[:3000])

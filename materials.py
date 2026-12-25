# -*- coding: utf-8 -*-
"""Material / texture resolution for NFS Mobile assets (v2).

What the raw archive actually gives us
--------------------------------------
* ``<Name>.mat``       UE Viewer texture dump: ``Diffuse``, ``Normal``, ``Other[0..N]`` (slot order only)
* ``<Name>.props.txt`` Unreal material instance, including **named** ``TextureParameterValues`` such as
  ``BaseTex``, ``BaseNormal``, ``EmissiveMetalRoughness`` (= packed ARM), ``ExtraColor`` (emissive),
  ``LightMask(Main/Break/Reserve)``, ``BaseColorAlpha``, ``AlphaTex``, ``CarMask``, ``DecalTex`` ...
* loose texture files with duplicated names across cars and many sub folders.

Key rules implemented here
--------------------------
1. Texture lookup is scoped: material's own folder -> its Textures folder -> car folder -> Common.
   (Earlier versions accidentally used absolute paths, which broke the scoping and pulled textures
   from unrelated cars such as ``zonda_cinque``.)
2. Named Unreal texture parameters win over the positional ``.mat`` list.  This is how packed masks,
   emissive sheets and AO/Roughness/Metallic maps are bound correctly.
3. Packed ``ARM`` textures are R=AO, G=Roughness, B=Metallic (verified from channel statistics of
   the shipped files).  ``EmissiveMetalRoughness`` in the template is the same ARM map.
4. Every map carries a UV channel (``uv`` dict).  Main PBR maps use UV0; procedural carbon uses UV2
   (its UV0 is degenerate in the source meshes, while UV2 carries the tiling coordinates).
"""
from __future__ import annotations

import base64
import hashlib
import json
import math
import os
import re
import sys
import threading
from pathlib import Path

from PIL import Image, ImageChops, ImageFilter
import urllib.parse

IMAGE_EXT_RANK = {".png": 0, ".webp": 1, ".jpg": 2, ".jpeg": 3, ".dds": 4, ".tga": 5}
NOISY_SEGMENTS = {"livery", "sp", "render", "exp", "illum", "pack", "tm2", "tuned", "temp", "backup", "old"}
CARBON_SRC = {
    "carbonBase": "Common/carbon-fiber-smooth-bl/8x.png",
    "carbonRough": "Common/carbon-fiber-smooth-bl/carbon-fiber_smooth_roughness.png",
    "carbonMetal": "Common/carbon-fiber-smooth-bl/carbon-fiber_smooth_metallic8x.png",
}

DEFAULT_NAMES = {"", "none", "default_transparent", "default_normal", "default_black", "default_black_2",
                 "default_white", "default_white_2", "default_texture"}

# Default showroom paint colours. Real paint colour is assigned at runtime by the game and is not
# present in the raw material files (those only hold flake masks / clear-coat parameters).
CAR_DEFAULT_PAINTS = {
    "nissan-gt-r": "#e8560f",
    "amg-one": "#cfd3d8",
    "byd-yangwang-u9": "#f2c21b",
    "lamborghini-centenario": "#f4b512",
    "lamborghini-revuelto": "#ff5a1f",
    "lamborghini-sesto": "#33363c",
    "mc20": "#c8d0d8",
    "pagani-zonda": "#f26a1b",
    "su7": "#4f8fd6",
    "agerar": "#e4e7eb",
}

_cache_lock = threading.Lock()


def clamp(v, lo=0.0, hi=1.0):
    return max(lo, min(hi, v))


def hex_to_rgb(h):
    h = h.lstrip("#")
    return [int(h[i:i + 2], 16) / 255.0 for i in (0, 2, 4)]


def rgb_to_hex(rgb):
    return "#%02x%02x%02x" % tuple(int(round(clamp(c) * 255)) for c in rgb[:3])


def lin_to_hex(rgb):
    """Linear-light RGB (Unreal vector params) -> sRGB hex."""
    def _c(v):
        v = clamp(float(v))
        s = 12.92 * v if v <= 0.0031308 else 1.055 * (v ** (1.0 / 2.4)) - 0.055
        return int(round(clamp(s) * 255))
    return "#%02x%02x%02x" % tuple(_c(x) for x in rgb[:3])


def _vec_get(props, *names):
    vecs = props.get("vectors") if isinstance(props.get("vectors"), dict) else {}
    low = {str(k).strip().lower(): v for k, v in vecs.items()}
    for n in names:
        v = low.get(n.strip().lower())
        if isinstance(v, (list, tuple)) and len(v) >= 3:
            return [float(v[0]), float(v[1]), float(v[2])]
    return None


def _scalar_get(props, *names):
    scal = props.get("scalars") if isinstance(props.get("scalars"), dict) else {}
    low = {str(k).strip().lower(): v for k, v in scal.items()}
    for n in names:
        if n.strip().lower() in low:
            try:
                return float(low[n.strip().lower()])
            except Exception:
                pass
    return None


CARBON_FINISH_DEFAULTS = {
    # finish -> Principled / Three.js surface response (texture itself is shared)
    "gloss": {"label": "亮光碳纤（清漆）", "clearcoat": 1.0, "clearcoatRoughness": 0.035, "roughness": 0.30},
    "satin": {"label": "缎面碳纤", "clearcoat": 0.70, "clearcoatRoughness": 0.16, "roughness": 0.46},
    "matte": {"label": "哑光碳纤", "clearcoat": 0.03, "clearcoatRoughness": 0.62, "roughness": 0.76},
}
CARBON_FINISHES = ("gloss", "satin", "matte")
# Bundled ready-made carbon / kevlar texture sets (from the CSR2 global texture pack the user
# provided). Each ships a diffuse weave plus a "Material / MaterialOpacity" mask whose green
# channel is a woven relief/masking pattern; that channel is converted into a tangent-space
# normal map at load time (the masks are not true normal maps themselves).
CARBON_PATTERNS = {
    "carbon1": {"label": "随附 · 碳纤斜纹 1（经典）", "diffuse": "carbon1_d.png", "mask": "carbon1_m.png", "gain": 1.45, "relief": 0.95},
    "carbon2": {"label": "随附 · 碳纤斜纹 2（细密）", "diffuse": "carbon2_d.png", "mask": "carbon2_m.png", "gain": 1.38, "relief": 0.90},
    "kevlar1": {"label": "随附 · 凯夫拉 1（橄榄金）", "diffuse": "kevlar1_d.png", "mask": "kevlar1_m.png", "gain": 1.12, "relief": 0.95},
    "matte": {"label": "随附 · 哑光碳纤", "diffuse": "matte_d.png", "mask": "matte_m.png", "gain": 1.50, "relief": 0.62},
    "polished": {"label": "随附 · 亮光碳纤", "diffuse": "polished_d.png", "mask": "polished_m.png", "gain": 1.35, "relief": 1.0},
    "twill": {"label": "程序 · 2×2 斜纹", "procedural": True},
    "plain": {"label": "程序 · 1×1 平纹", "procedural": True},
}
CARBON_WEAVES = tuple(CARBON_PATTERNS.keys())
CARBON_PROCEDURAL = ("twill", "plain")


def carbon_default_pattern(finish):
    if finish == "matte":
        return "matte"
    if finish == "satin":
        return "carbon2"
    return "carbon1"


def _carbon_asset_dir():
    bases = []
    try:
        bases.append(Path(__file__).resolve().parent)
    except Exception:
        pass
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        bases.append(Path(meipass))
    for b in bases:
        d = b / "assets" / "carbon"
        if d.is_dir():
            return d
    return bases[0] / "assets" / "carbon" if bases else Path("assets/carbon")


def infer_carbon_finish(clearcoat=None, cc_rough=None, rmin=None, rmax=None):
    """Infer a sensible carbon finish (gloss / satin / matte) from the material's props."""
    if clearcoat is not None and clearcoat <= 0.25:
        return "matte"
    if cc_rough is not None:
        if cc_rough >= 0.42:
            # high lacquer roughness: dry matte unless the material explicitly claims full clearcoat
            if clearcoat is not None and clearcoat >= 0.9:
                return "satin"
            return "matte"
        if cc_rough >= 0.14:
            return "satin"
    if rmin is not None and rmax is not None and (rmin + rmax) * 0.5 >= 0.62 and (clearcoat is None or clearcoat < 0.85):
        return "matte"
    return "gloss"


PAINT_TYPE_DEFAULTS = {
    "solid": {"metallic": 0.06, "roughness": 0.42, "clearcoat": 0.60, "clearcoatRoughness": 0.07, "flake": 0.0},
    "metallic": {"metallic": 0.75, "roughness": 0.28, "clearcoat": 0.85, "clearcoatRoughness": 0.05, "flake": 0.55},
    "pearl": {"metallic": 0.55, "roughness": 0.24, "clearcoat": 0.95, "clearcoatRoughness": 0.04, "flake": 0.35},
    "matte": {"metallic": 0.04, "roughness": 0.68, "clearcoat": 0.08, "clearcoatRoughness": 0.35, "flake": 0.0},
    "chameleon": {"metallic": 0.80, "roughness": 0.22, "clearcoat": 0.95, "clearcoatRoughness": 0.04, "flake": 0.45},
}


# ---------------------------------------------------------------------------
# Unreal text parsers
# ---------------------------------------------------------------------------
def parse_props(path):
    """Parse .props.txt -> parent, vectors, scalars, textures (named!), switches."""
    out = {"parent": "", "vectors": {}, "scalars": {}, "textures": {}, "switches": {}, "uv_channels": {}}
    if not path or not os.path.exists(path):
        return out
    text = Path(path).read_text(encoding="utf-8", errors="ignore")
    # TextureStreamingData blocks declare the UV set each texture samples, e.g.
    #   UVChannelIndex = 0 / TextureName = TEX_Glass_N  ->  glass normal actually samples UV0.
    for _m in re.finditer(r"UVChannelIndex\s*=\s*(\d+)\s+TextureName\s*=\s*([^\s}]+)", text):
        _tn = os.path.splitext(os.path.basename(_m.group(2)))[0].lower()
        out["uv_channels"][_tn] = int(_m.group(1))
    m = re.search(r"Parent\s*=\s*\w+'(.*?)'", text)
    if m:
        out["parent"] = m.group(1).split(".")[-1].split("/")[-1]

    section = None
    pending = None
    for raw in text.splitlines():
        line = raw.strip()
        if re.match(r"^(ScalarParameterValues|VectorParameterValues|TextureParameterValues|StaticSwitchParameters|StaticComponentMaskParameters)\b", line):
            section = line.split("[")[0].split("=")[0].strip()
        if line.startswith("ParameterInfo"):
            m = re.search(r"Name=([^}]+)", line)
            pending = m.group(1).strip() if m else None
            if "}" not in line:
                continue
        if pending and line.startswith("ParameterValue"):
            val = line.split("=", 1)[1].strip()
            if val.startswith("{"):
                m = re.search(r"R=([-\d.eE]+),\s*G=([-\d.eE]+),\s*B=([-\d.eE]+)", val)
                if m and section == "VectorParameterValues":
                    out["vectors"][pending] = [float(m.group(i)) for i in (1, 2, 3)]
            elif val.startswith("Texture2D") or val.startswith("Texture'"):
                m = re.search(r"Texture2D'([^']+)'", val) or re.search(r"Texture'([^']+)'", val)
                if m:
                    out["textures"][pending] = m.group(1).split(".")[-1].split("/")[-1]
            elif val.startswith("None"):
                out["textures"][pending] = ""
            else:
                try:
                    v = float(val.split()[0])
                    if section == "StaticSwitchParameters":
                        out["switches"][pending] = bool(v)
                    else:
                        out["scalars"][pending] = v
                except ValueError:
                    pass
            pending = None
    return out


def parse_matfile(path):
    out = {}
    if not path or not os.path.exists(path):
        return out
    for raw in Path(path).read_text(encoding="utf-8", errors="ignore").splitlines():
        if "=" in raw:
            k, v = raw.split("=", 1)
            out[k.strip()] = v.strip()
    return out


# ---------------------------------------------------------------------------
# Texture index with directory-aware scoping
# ---------------------------------------------------------------------------
def _normalize_texture_name(name):
    raw = str(name or "").strip().strip('"').replace("\\", "/")
    return os.path.splitext(os.path.basename(raw))[0].lower()


def _texture_variants(base):
    cands = [base]
    if base.startswith("tex_"):
        cands.append(base[4:])
    if base.startswith("t_"):
        cands.append(base[2:])
    for c in list(cands):
        cands.append(c.replace("tire", "tyre"))
        cands.append(c.replace("tyre", "tire"))
    out = []
    for c in cands:
        if c not in out:
            out.append(c)
    return out


def _is_aux_decal_mask(rel):
    """TEX_Glass_ForDecal_Mask: livery/decal-projection helper, never the glass frame/opacity mask."""
    base = os.path.splitext(os.path.basename(str(rel or "")))[0].lower()
    return ("fordecal" in base) or ("for_decal" in base)


class TextureIndex:
    """Index of loose texture files, preferring the material's own folders."""

    def __init__(self, workspace, car_root):
        self.workspace = Path(workspace).resolve()
        self.car_rel = os.path.relpath(str(Path(car_root).resolve()), str(self.workspace)).replace("\\", "/").lower()
        self.by_stem = {}
        self._scan()

    def _scan(self):
        skip_top = {"nfs_garage", "_inspect", ".workbuddy", ".git", "node_modules"}
        ws = str(self.workspace)
        for root, dirs, files in os.walk(ws):
            rel_root = os.path.relpath(root, ws).replace("\\", "/")
            top = rel_root.split("/")[0].lower()
            if rel_root != "." and (top in skip_top or top.startswith(".")):
                dirs[:] = []
                continue
            dirs[:] = [d for d in dirs if not d.startswith(".") and d not in ("node_modules", "__pycache__")]
            for f in files:
                ext = os.path.splitext(f)[1].lower()
                if ext not in IMAGE_EXT_RANK:
                    continue
                rel = (rel_root + "/" + f) if rel_root != "." else f
                stem = os.path.splitext(f)[0].lower()
                self.by_stem.setdefault(stem, []).append(rel)

    def hints_for_material(self, mat_rel):
        """Candidate directories (workspace-relative) where a material's textures should live."""
        if not mat_rel:
            return []
        rel = str(mat_rel).replace("\\", "/")
        ws_abs = str(self.workspace).replace("\\", "/").lower()
        if rel.lower().startswith(ws_abs + "/"):
            rel = rel[len(ws_abs) + 1:]
        d = os.path.dirname(rel)
        parts = d.split("/")
        hints = []
        if parts and parts[-1].lower() == "materials":
            base = parts[:-1]
            hints.append("/".join(parts))
            hints.append("/".join(base + ["Textures"]))
            hints.append("/".join(base))
        else:
            hints.append(d)
            hints.append(d + "/Textures")
        hints.append(self.car_rel + "/Textures")
        out = []
        for h in hints:
            h = h.strip("/")
            if h and h not in out:
                out.append(h)
        return out

    def _score(self, rel, hints):
        low = rel.lower()
        score = 0.0
        matched = -1
        for h in hints:
            hl = h.lower().strip("/")
            if low.startswith(hl + "/"):
                matched = max(matched, len(hl))
        if matched >= 0:
            score -= 1000 + matched * 2
        elif low.startswith(self.car_rel + "/"):
            score -= 500
        elif low.startswith("common/"):
            score -= 200
        else:
            # textures belonging to other top-level folders (other cars, misc packs) must never win
            score += 1000
        ext = os.path.splitext(low)[1]
        score += IMAGE_EXT_RANK.get(ext, 9) * 2
        for seg in low.split("/"):
            if seg in NOISY_SEGMENTS:
                score += 12
        score += low.count("/") * 0.2
        if "/tuning/" in low or "/1001/" in low:
            score += 1.5
        return score

    def find(self, name, hints=None, allow_aux_decal=False):
        if not name:
            return None
        raw = str(name).strip().strip('"')
        if raw.lower() in DEFAULT_NAMES:
            return None
        base = _normalize_texture_name(raw)
        if base in DEFAULT_NAMES:
            return None
        hints = hints or []
        for cand in _texture_variants(base):
            hits = self.by_stem.get(cand)
            if hits:
                if not allow_aux_decal:
                    hits = [h for h in hits if not _is_aux_decal_mask(h)]
                if hits:
                    best = sorted(hits, key=lambda r: self._score(r, hints))[0]
                    # Never borrow a texture from another car folder: some materials carry stale
                    # references (e.g. SU7 MAT_Lights points at Nissan 370Z TEX_Light_N) and pulling
                    # those in gives lamps a normal map that does not belong to this car.
                    if self._score(best, hints) >= 0:
                        continue
                    return best
        return None

    def find_glass_decal_mask(self, hints=None):
        """Find the auxiliary TEX_Glass_ForDecal_Mask (AddDecal / livery projection only)."""
        hints = hints or []
        hits = []
        for stem, rels in self.by_stem.items():
            if "glass" in stem and _is_aux_decal_mask(stem + ".png"):
                hits.extend(rels)
        if not hits:
            return None
        ranked = sorted(hits, key=lambda r: self._score(r, hints))
        # only accept a mask belonging to this car / its material dirs / Common
        return ranked[0] if self._score(ranked[0], hints) < 0 else None


# ---------------------------------------------------------------------------
# Material classification + resolution
# ---------------------------------------------------------------------------
def _kind_of(name, parent, mat, props):
    ln = (name or "").lower()
    pn = (parent or "").lower()
    tp = {k.lower(): v for k, v in props.get("textures", {}).items()}
    if "glass" in ln or "glass" in pn:
        return "glass"
    if "light" in ln or pn in ("mat_lights", "car_light", "car_light_sequence") or "lamp" in ln or "extracolor" in tp:
        return "light"
    if "paint" in ln or "carpaint" in pn or "carpaint" in ln or "base color" in {k.lower() for k in props.get("vectors", {})}:
        return "paint"
    if "carbon" in ln or "carbon" in pn:
        return "carbon"
    if "alpha" in ln or "decal" in ln or "logo" in ln or "mask" in ln or pn.startswith("decal") or "basecoloralpha" in tp or "alphatex" in tp:
        return "alpha"
    if any(t in ln for t in ("tire", "tyre", "brake", "disk", "hub")):
        return "wheel"
    return "detail"


def _guess_default_paint(name, props, car_id):
    c = _vec_get(props, "Base Color", "BaseColor", "PaintColor", "Paint Color", "Color1", "Color")
    if c and max(abs(x) for x in c) > 0.001:
        return lin_to_hex(c)
    for key, color in CAR_DEFAULT_PAINTS.items():
        if key in (car_id or ""):
            return color
    return "#c0392b"


def _infer_paint_type(name, parent, props, metallic=None, roughness=None):
    t = ((name or "") + " " + (parent or "")).lower()
    if any(x in t for x in ("matte", "satin")):
        return "matte"
    if any(x in t for x in ("chameleon", "colorchange", "color_change", "colorshift")):
        return "chameleon"
    if any(x in t for x in ("pearl", "crystal", "diamond")):
        return "pearl"
    if metallic is None:
        return "metallic"
    cc = _scalar_get(props, "ClearCoat")
    if metallic <= 0.12 and (roughness is not None and roughness >= 0.4) and (cc is None or cc <= 0.25):
        return "matte"
    if metallic <= 0.15 and (roughness is None or roughness >= 0.35):
        return "solid"
    return "metallic"


def _tex_ref(workspace, rel):
    if not rel:
        return None
    rel = rel.replace("\\", "/")
    try:
        mtime = int(os.path.getmtime(os.path.join(workspace, rel)))
    except OSError:
        mtime = 0
    return "/api/tex?p=%s&v=%d" % (rel, mtime)


def _derived_ref(workspace, rel, mode, mask_rel=None, size=1024, params=None):
    rel = rel.replace("\\", "/")
    try:
        mt = int(os.path.getmtime(os.path.join(workspace, rel)))
    except OSError:
        mt = 0
    q = "/api/tex?p=%s&mode=%s&v=%d&size=%d" % (urllib.parse.quote(rel), mode, mt, size)
    if mask_rel:
        q += "&m=" + urllib.parse.quote(mask_rel.replace("\\", "/"))
    if params is not None:
        raw = json.dumps(params, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
        q += "&gp=" + base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    return q


# Named Unreal texture parameters (case-insensitive). Order matters.
PARAM_GROUPS = {
    "diffuse": ["basetex", "basecolor", "base color", "basecolour", "base colour", "color", "diffuse", "texbase"],
    "normal": ["basenormal", "normal", "basenormalalpha", "glassnormal"],
    "arm": ["emissivemetalroughness", "arm", "arme", "detailnormalmetalroughnessemissive"],
    "emissive": ["extracolor"],
    "alpha": ["basecoloralpha", "alphatex"],
    "mask": ["lightmask(main/break/reserve)", "framefrontbacklinemask", "mask"],
    "decal": ["decaltex", "nrb", "carmask"],
}


def _tp_find(tp, group, index, hints):
    tp_low = {k.lower(): v for k, v in tp.items()}
    for key in PARAM_GROUPS[group]:
        if key in tp_low and tp_low[key]:
            rel = index.find(tp_low[key], hints)
            if rel:
                return rel, tp_low[key]
    return None, None


def _mat_find(mat, slot, index, hints):
    v = mat.get(slot)
    return index.find(v, hints) if v else None


def resolve_material(name, index, mat_path, props_path, car_id):
    """Build the engine-agnostic material description for one Unreal material."""
    mat = parse_matfile(mat_path)
    props = parse_props(props_path)
    parent = props.get("parent", "")
    kind = _kind_of(name, parent, mat, props)
    tp = props.get("textures", {})

    hints = []
    if index is not None:
        try:
            mp_rel = mat_path
            if mp_rel and Path(mp_rel).is_absolute():
                mp_rel = os.path.relpath(str(Path(mp_rel)), str(index.workspace))
            hints = index.hints_for_material(mp_rel) if mp_rel else []
        except Exception:
            hints = []

    def find_named(group):
        return _tp_find(tp, group, index, hints) if index is not None else (None, None)

    def find_mat(slot):
        return _mat_find(mat, slot, index, hints) if index is not None else None

    # Positional fallback slots from .mat (only when named params are unavailable)
    other_arm = None
    other_emissive = None
    for k, v in mat.items():
        if k.startswith("Other") and v:
            low = v.lower()
            if "arm" in low and not low.startswith("default") and other_arm is None:
                other_arm = find_mat(k)
            if any(t in low for t in ("_on", "emissive", "light_on")) and other_emissive is None:
                other_emissive = find_mat(k)

    # ---- semantic texture binding -----------------------------------------
    diffuse, _ = find_named("diffuse")
    normal, _ = find_named("normal")
    arm, _ = find_named("arm")
    emissive, _ = find_named("emissive")
    alpha_tex, _ = find_named("alpha")
    mask_tex, _ = find_named("mask")
    decal_tex, _ = find_named("decal")

    # fallbacks when props lacks TextureParameterValues (some Common/Tuning materials)
    if not diffuse:
        diffuse = find_mat("Diffuse")
    if not normal:
        normal = find_mat("Normal")
    if not arm:
        arm = other_arm
    if kind == "light" and not emissive:
        emissive = other_emissive or diffuse
    if kind == "alpha":
        alpha_tex = alpha_tex or diffuse or find_mat("Other[0]") or find_mat("Other[1]")
        if alpha_tex:
            diffuse = alpha_tex

    scalars = props.get("scalars", {})
    vectors = props.get("vectors", {})

    maps, files = {}, {}

    def put(slot, rel):
        if not rel:
            return
        files[slot] = rel
        maps[slot] = _tex_ref(index.workspace, rel)

    uv = {"diffuse": 0, "normal": 0, "arm": 0, "emissive": 0, "mask": 0}
    spec = {"name": name, "parent": parent, "kind": kind, "maps": maps, "files": files, "uv": uv,
            "source": {"mat": mat_path, "props": props_path, "diffuse": diffuse, "normal": normal, "arm": arm},
            "textureParams": tp}

    if kind == "paint":
        put("decal", decal_tex)  # kept for reference; paint is rendered as a user-selectable colour
        put("mask", mask_tex)
        sm = _scalar_get(props, "Metallic")
        sr = _scalar_get(props, "Roughness")
        sc_cc = _scalar_get(props, "ClearCoat")
        sc_ccr = _scalar_get(props, "ClearCoatRoughness")
        ptype = _infer_paint_type(name, parent, props, sm, sr)
        td = PAINT_TYPE_DEFAULTS[ptype]
        metallic = clamp(float(sm), 0.0, 1.0) if sm is not None else float(td["metallic"])
        roughness = clamp(float(sr), 0.04, 1.0) if sr is not None else float(td["roughness"])
        clearcoat = clamp(float(sc_cc), 0.0, 1.0) if sc_cc is not None else float(td["clearcoat"])
        clearcoat_r = clamp(float(sc_ccr), 0.01, 1.0) if sc_ccr is not None else float(td["clearcoatRoughness"])
        color = _guess_default_paint(name, props, car_id)
        c2v = _vec_get(props, "Fresnel Color", "FresnelColor", "Color2", "StarColor2")
        color2 = lin_to_hex(c2v) if (c2v and max(abs(x) for x in c2v) > 0.001) else "#ffffff"
        flake = float(td["flake"])
        fn = _scalar_get(props, "FlakeNormal", "Flake Normal")
        if fn is not None and ptype in ("metallic", "pearl", "chameleon"):
            flake = clamp(max(0.12, fn * 1.35), 0.08, 1.0)
        fsz = _scalar_get(props, "FlakeUVSize", "FlakeSize", "Flake UV Size")
        flake_size = clamp(fsz if fsz is not None else 6.0, 1.0, 24.0)
        spec.update({
            "baseColor": hex_to_rgb(color), "defaultPaintColor": color,
            "defaultPaintColor2": color2, "paintType": ptype,
            "defaultFlake": round(flake, 3), "defaultFlakeSize": round(flake_size, 2),
            "metallic": round(metallic, 3), "roughness": round(roughness, 3),
            "clearcoat": round(clearcoat, 3), "clearcoatRoughness": round(clearcoat_r, 3),
            "paint": True, "alphaMode": "OPAQUE", "doubleSided": False, "opacity": 1.0,
        })
    elif kind == "glass":
        ws_ = index.workspace if index is not None else None
        if not normal and index is not None:
            try:
                gn = index.find("TEX_Glass_N", hints) or index.find("Glass_N", hints)
                # Reject matches belonging to other car folders / outside this car + Common
                if gn and index._score(gn, hints) >= 0:
                    gn = None
            except Exception:
                gn = None
            if gn:
                normal = gn
        put("normal", normal)
        put("mask", mask_tex)
        c = vectors.get("FrontColor") or vectors.get("Front Color") or [0.02, 0.024, 0.03]
        # Glass parameters from MAT_Common_Glass / per-car MAT_Glass.props.txt:
        #   TEX_Glass_Mask channels @ UV1 (2nd UV set / TEXCOORD_1) ->
        #   R=Frame, G=Line, B=Back, no mask=Front (clear glass)
        #   colors: FrameColor / LineColor / BackColor / FrontColor(FrontColor2,GlassColor)
        #   opacities: OpacityFrame / OpacityLine / OpacityBack / OpacityFront(OpacityFront2)
        # The server bakes tint (sRGB) + alpha maps from these values for preview & Blender.
        # Glass mask / baked tint / alpha sample the SECOND UV set (MAT_Common_Glass
        # TextureStreamingData: TEX_Glass_Mask -> UVChannelIndex 1).  The glass normal texture is
        # independent: its UV set comes from the per-texture TextureStreamingData entry (TEX_Glass_N
        # is UV0 on Corvette C6 / Ferrari 812, matching the texture layout); only fall back to the
        # mask channel when the props file does not declare it.
        _uvch = props.get("uv_channels") or {}
        def _tex_uv(rel, default_ch):
            if rel:
                _stem = os.path.splitext(os.path.basename(rel))[0].lower()
                if _stem in _uvch:
                    return int(_uvch[_stem])
            return int(default_ch)
        _mask_ch = _tex_uv(mask_tex, 1)
        uv["mask"] = _mask_ch
        uv["glassTint"] = _mask_ch
        uv["glassAlpha"] = _mask_ch
        uv["normal"] = _tex_uv(normal, 0)
        def _c(vec, key, default):
            v = vectors.get(key)
            if isinstance(v, (list, tuple)) and len(v) >= 3:
                return [clamp(float(x), 0.0, 1.0) for x in v[:3]]
            return list(default)

        front = vectors.get("FrontColor")
        if not isinstance(front, (list, tuple)) or len(front) < 3 or max(front) <= 0.0001:
            front = vectors.get("FrontColor2") or vectors.get("GlassColor")
        clear_c = [clamp(float(x), 0.0, 1.0) for x in (front[:3] if isinstance(front, (list, tuple)) and len(front) >= 3 else [0.109, 0.141, 0.162])]
        clear_o = scalars.get("OpacityFront")
        if clear_o is None:
            clear_o = scalars.get("OpacityFront2", 0.30)
        gp = {
            "frameColor": _c(vectors, "FrameColor", [0.0556, 0.0556, 0.061]),
            "lineColor": _c(vectors, "LineColor", [0.238, 0.082, 0.004]),
            "backColor": _c(vectors, "BackColor", [0.030, 0.012, 0.012]),
            "clearColor": clear_c,
            "frameOpacity": round(clamp(float(scalars.get("OpacityFrame", 1.0)), 0.0, 1.0), 3),
            "lineOpacity": round(clamp(float(scalars.get("OpacityLine", 0.5)), 0.0, 1.0), 3),
            "backOpacity": round(clamp(float(scalars.get("OpacityBack", 0.7)), 0.0, 1.0), 3),
            "clearOpacity": round(clamp(float(clear_o), 0.0, 1.0), 3),
        }
        spec["glassParams"] = gp
        ws_ = index.workspace if index is not None else None
        if mask_tex and _is_aux_decal_mask(mask_tex):
            # Never feed the decal-projection helper mask into the glass tint/alpha bake.
            alt = None
            if index is not None:
                try:
                    alt = index.find("TEX_Glass_Mask", hints)
                except Exception:
                    alt = None
            mask_tex = alt if (alt and not _is_aux_decal_mask(alt)) else None
        # TEX_Glass_ForDecal_Mask: standalone grayscale mask used only when the in-game
        # livery/decal projection (StaticSwitch AddDecal) paints decals onto glass.  It is not
        # referenced by MAT_Glass props and is NOT part of the Frame/Line/Back/Front opacity map;
        # keep it as auxiliary metadata so future preview/export features can recognize it and
        # never confuse it with the main TEX_Glass_Mask.
        decal_mask = None
        if index is not None:
            try:
                decal_mask = index.find_glass_decal_mask(hints)
            except Exception:
                decal_mask = None
        if decal_mask:
            spec["glassDecalMaskPath"] = decal_mask
            if ws_:
                spec["glassDecalMask"] = _tex_ref(ws_, decal_mask)
            spec["glassDecalMaskRole"] = "decal_projection_mask"
        if mask_tex and ws_:
            maps["glassTint"] = _derived_ref(ws_, mask_tex, "glassTint", size=1024, params=gp)
            maps["glassAlpha"] = _derived_ref(ws_, mask_tex, "glassAlpha", size=512, params=gp)
        spec.update({
            "baseColor": clear_c,
            "metallic": 0.0, "roughness": 0.065 if normal else 0.04, "opacity": gp["clearOpacity"],
            "alphaMode": "BLEND", "doubleSided": True, "clearcoat": 1.0, "transmission": 0.0,
            "glassNormal": bool(normal),
        })
    elif kind == "light":
        put("diffuse", diffuse)
        put("normal", normal)
        put("arm", arm)
        put("emissive", emissive)
        put("mask", mask_tex)
        # The baked light emission sheet samples the same UV channel as the light diffuse map.
        uv["emissive"] = int((uv.get("diffuse") or 0))
        ws_ = index.workspace if index is not None else None
        if emissive and mask_tex and ws_:
            # Combined emissive = ExtraColor (On_D) * LightMask.R, cached as a small helper texture
            maps["emissive"] = _derived_ref(ws_, emissive, "lightmask", mask_tex, size=1024)
            # Raw channel inputs for per-region light control (head=R, tail=G, reverse=B)
            maps["lightOn"] = _tex_ref(ws_, emissive)
            maps["lightMask"] = _tex_ref(ws_, mask_tex)
            spec["lightChannels"] = {"head": "R", "tail": "G", "reverse": "B"}
        spec.update({
            "baseColor": [0.85, 0.86, 0.9], "metallic": 0.0, "roughness": 0.2,
            "emissive": [1.0, 0.95, 0.86], "emissiveStrength": 1.6, "alphaMode": "OPAQUE",
            "doubleSided": True, "useArm": bool(arm),
        })
    elif kind == "carbon":
        # Carbon-fibre weave: generated procedurally (no dependency on downloaded Common textures).
        # Defaults come from this material's .props.txt (CarbonUV Tile U/V, Carbon1/2Color, Metallic,
        # ClearCoat...), inheriting Common MAT_Carbon_0001 values when a field is absent.
        ws_ = index.workspace if index is not None else None
        spec["uv"] = {"diffuse": 2, "normal": 2, "arm": 2, "emissive": 2, "mask": 2,
                      "carbonBase": 2, "carbonRough": 2, "carbonMetal": 2}
        tu = _scalar_get(props, "CarbonUV Tile U", "CarbonUVTileU")
        tv = _scalar_get(props, "CarbonUV Tile V", "CarbonUVTileV")
        if tu is None and tv is None:
            tiles = 11.0
        else:
            tiles = max(tu if tu is not None else 0.0, tv if tv is not None else 0.0, 1.0)
        tiles = int(max(1, min(64, int(round(tiles)))))
        c1v = _vec_get(props, "Carbon1Color", "Carbon1 Color", "Carbon Color1") or [0.0955, 0.0955, 0.0955]
        c2v = _vec_get(props, "Carbon2Color", "Carbon2 Color", "Carbon Color2") or [0.0538, 0.0538, 0.0538]
        color1 = lin_to_hex(c1v) if max(abs(x) for x in c1v) > 0.001 else "#575757"
        color2 = lin_to_hex(c2v) if max(abs(x) for x in c2v) > 0.001 else "#424242"
        cm = _scalar_get(props, "Metallic")
        metallic = clamp(float(cm), 0.0, 1.0) if cm is not None else 0.8
        rmin = _scalar_get(props, "Roughness Min")
        rmax = _scalar_get(props, "Roughness Max")
        roughness = clamp(((rmin if rmin is not None else 0.4) + (rmax if rmax is not None else 0.8)) * 0.5, 0.04, 1.0)
        ccoat = _scalar_get(props, "ClearCoat")
        clearcoat = clamp(float(ccoat), 0.0, 1.0) if ccoat is not None else 0.85
        ccr = _scalar_get(props, "ClearCoatRoughness")
        clearcoat_r = clamp(float(ccr), 0.01, 1.0) if ccr is not None else 0.06
        finish = infer_carbon_finish(ccoat, ccr, rmin, rmax)
        spec.update({
            "baseColor": hex_to_rgb(color2), "metallic": round(metallic, 3), "roughness": round(roughness, 3),
            "clearcoat": round(clearcoat, 3), "clearcoatRoughness": round(clearcoat_r, 3),
            "alphaMode": "OPAQUE", "doubleSided": False,
            "carbonTextures": False,
            "carbonDefaults": {"tiles": tiles, "color1": color1, "color2": color2,
                               "finish": finish, "weave": carbon_default_pattern(finish)},
        })
    elif kind == "alpha":
        put("diffuse", diffuse)
        put("normal", normal)
        metallic = clamp(float(scalars.get("Metallic Insity", scalars.get("Metallic Intensity", 0.5))), 0.0, 1.0)
        roughness = clamp(float(scalars.get("Roughness Insity", scalars.get("Roughness Intensity", 0.55))), 0.04, 1.0)
        spec.update({
            "baseColor": [1.0, 1.0, 1.0], "metallic": round(metallic, 3), "roughness": round(roughness, 3),
            "alphaMode": "MASK", "alphaTest": 0.35, "doubleSided": True, "opacity": 1.0,
        })
        _bd = os.path.basename(diffuse or "")
        if re.search(r"(?:^|_)Alpha_\d+_D\.(png|tga|dds|jpg)$", _bd, re.I):
            spec["alphaTileCandidate"] = True
    elif kind == "wheel":
        ln = name.lower()
        is_tyre = any(t in ln for t in ("tyre", "tire")) and not any(t in ln for t in ("hub", "brake", "disk"))
        put("diffuse", diffuse)
        put("normal", normal)
        put("arm", arm)
        spec.update({
            "baseColor": [0.86, 0.86, 0.86] if diffuse else ([0.72, 0.72, 0.72] if is_tyre else [0.8, 0.8, 0.82]),
            "metallic": 1.0 if arm else (0.05 if is_tyre else 0.65),
            "roughness": 1.0 if arm else (0.82 if is_tyre else 0.32),
            "alphaMode": "OPAQUE", "doubleSided": False, "useArm": bool(arm),
        })
    else:  # detail
        put("diffuse", diffuse)
        put("normal", normal)
        put("arm", arm)
        spec.update({
            "baseColor": [1.0, 1.0, 1.0] if diffuse else [0.2, 0.21, 0.23],
            "metallic": 1.0 if arm else 0.25, "roughness": 1.0 if arm else 0.55,
            "alphaMode": "OPAQUE", "doubleSided": False, "useArm": bool(arm),
        })
        # Interior ambient light: reuses TEX_Details_INT_D as emissive colour with the R channel
        # of TEX_Details_INT_ARM as the lit mask (no extra light fixtures needed).
        if diffuse and arm and index is not None:
            b_d = os.path.basename(diffuse).lower()
            b_a = os.path.basename(arm).lower()
            if "details_int_d" in b_d or "details_int_arm" in b_a or ("interior" in (name or "").lower() and "int" in b_d):
                spec["interiorEmissive"] = {"diffuse": diffuse, "arm": arm}
                spec.setdefault("uv", {})["emissive"] = int((spec.get("uv") or {}).get("diffuse", 0) or 0)
    spec["source"]["diffuse"] = diffuse
    spec["source"]["normal"] = normal
    spec["source"]["arm"] = arm
    return spec


def make_material_resolver(workspace, car_root, car_id):
    """Returns (resolve_fn, texture_index). resolve_fn caches by material name."""
    workspace = Path(workspace).resolve()
    index = TextureIndex(workspace, car_root)
    mat_index = {}
    ws = workspace
    for r in (Path(car_root), ws / "Common"):
        if not r.exists():
            continue
        for root, dirs, files in os.walk(r):
            dirs[:] = [d for d in dirs if not d.startswith(".")]
            for f in files:
                if f.lower().endswith(".mat"):
                    rel = os.path.relpath(os.path.join(root, f), str(ws)).replace("\\", "/")
                    mat_index.setdefault(os.path.splitext(f)[0].lower(), rel)
    cache = {}

    def resolve(name):
        key = (name or "").lower()
        if key in cache:
            return cache[key]
        mp = mat_index.get(key)
        if not mp and name:
            for cand in (key.replace("__", "_"), key.replace("tire", "tyre"), key.replace("tyre", "tire")):
                if cand in mat_index:
                    mp = mat_index[cand]
                    break
        if mp and (ws / mp).exists():
            mat_abs = str(ws / mp)
            pp_rel = os.path.splitext(mp)[0] + ".props.txt"
            pp_abs = str(ws / pp_rel) if (ws / pp_rel).exists() else None
            spec = resolve_material(name, index, mat_abs, pp_abs, car_id)
        else:
            spec = resolve_material(name, index, None, None, car_id)
        cache[key] = spec
        return spec

    return resolve, index


# ---------------------------------------------------------------------------
# Generated carbon-fibre weave (used by Blender export; Three.js draws its own canvas version)
# ---------------------------------------------------------------------------
def ensure_carbon_texture(cache_dir, size=256):
    os.makedirs(cache_dir, exist_ok=True)
    p = os.path.join(cache_dir, "carbon_twill_%d.png" % size)
    if os.path.exists(p):
        return p
    with _cache_lock:
        if os.path.exists(p):
            return p
        cells = 8
        cell = size / float(cells)
        img = Image.new("RGB", (size, size), (16, 17, 20))
        px = img.load()
        for y in range(size):
            v = y / cell
            iv = int(v)
            fv = v - iv
            for x in range(size):
                u = x / cell
                iu = int(u)
                fu = u - iu
                over = ((iu + iv) % 4) < 2  # 2x2 twill
                if over:
                    bulge = math.sin(math.pi * fu) ** 0.7
                    streak = 0.72 + 0.28 * math.sin((fu * 0.35 + 0.08) * math.pi)
                    g = 0.075 + 0.095 * bulge * streak
                else:
                    bulge = math.sin(math.pi * fv) ** 0.7
                    streak = 0.72 + 0.28 * math.sin((fv * 0.35 + 0.08) * math.pi)
                    g = 0.05 + 0.07 * bulge * streak
                edge = min(fu, 1 - fu, fv, 1 - fv)
                if edge < 0.06:
                    g *= 0.72
                c = int(max(0, min(255, g * 255)))
                px[x, y] = (c, int(c * 1.03), int(c * 1.1))
        img = img.filter(ImageFilter.SMOOTH)
        tmp = p + ".tmp.png"
        img.save(tmp, "PNG")
        os.replace(tmp, p)
    return p


# ---------------------------------------------------------------------------
# Texture conversion (browser friendly PNG/JPEG cache, also used for Blender)
# ---------------------------------------------------------------------------
def _cache_key(rel, mtime, maxsize, alpha):
    raw = "%s|%d|%d|%d" % (rel, mtime, maxsize, 1 if alpha else 0)
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:20]


def convert_texture(workspace, cache_dir, rel, maxsize=1024, want_alpha=False, quality=88):
    """Convert any supported source texture to a web/Blender friendly file."""
    rel = rel.replace("\\", "/")
    src = os.path.join(workspace, rel)
    try:
        mtime = int(os.path.getmtime(src))
    except OSError:
        mtime = 0
    key = _cache_key(rel, mtime, maxsize, want_alpha)
    os.makedirs(cache_dir, exist_ok=True)
    for ext, mime in ((".png", "image/png"), (".jpg", "image/jpeg")):
        p = os.path.join(cache_dir, key + ext)
        if os.path.exists(p):
            return p, mime
    with _cache_lock:
        for ext, mime in ((".png", "image/png"), (".jpg", "image/jpeg")):
            p = os.path.join(cache_dir, key + ext)
            if os.path.exists(p):
                return p, mime
        out_png = os.path.join(cache_dir, key + ".png")
        out_jpg = os.path.join(cache_dir, key + ".jpg")
        try:
            im = Image.open(src)
            im.load()
            im = im.convert("RGBA" if want_alpha else "RGB")
            if max(im.size) > maxsize:
                scale = maxsize / float(max(im.size))
                im = im.resize((max(1, int(im.width * scale)), max(1, int(im.height * scale))), Image.LANCZOS)
            use_png = False
            if want_alpha:
                alpha = im.getchannel("A")
                lo, hi = alpha.getextrema()
                use_png = lo < 245
            if use_png:
                im.save(out_png, "PNG", optimize=True)
                return out_png, "image/png"
            if im.mode == "RGBA":
                bg = Image.new("RGB", im.size, (18, 18, 20))
                bg.paste(im, mask=im.getchannel("A"))
                im = bg
            im.save(out_jpg, "JPEG", quality=quality, optimize=True)
            return out_jpg, "image/jpeg"
        except Exception:
            im = Image.new("RGB", (64, 64), (96, 100, 108))
            im.save(out_jpg, "JPEG", quality=80)
            return out_jpg, "image/jpeg"


def convert_derived(workspace, cache_dir, rel, mode, mask_rel=None, maxsize=1024):
    """Derived helper textures: r2g (red channel -> grey) and lightmask (emissive * mask.R)."""
    rel = rel.replace("\\", "/")
    src = os.path.join(workspace, rel)
    mrel = (mask_rel or "").replace("\\", "/")
    msrc = os.path.join(workspace, mrel) if mrel else ""
    try:
        mt = int(os.path.getmtime(src))
    except OSError:
        mt = 0
    try:
        mmt = int(os.path.getmtime(msrc)) if mrel else 0
    except OSError:
        mmt = 0
    key = hashlib.sha1(("derived|%s|%d|%s|%s|%d|%d|%d" % (rel, mt, mode, mrel, mmt, maxsize, 1)).encode("utf-8")).hexdigest()[:20]
    os.makedirs(cache_dir, exist_ok=True)
    out_png = os.path.join(cache_dir, key + "_" + mode + ".png")
    if os.path.exists(out_png):
        return out_png, "image/png"
    with _cache_lock:
        if os.path.exists(out_png):
            return out_png, "image/png"
        try:
            if mode == "r2g":
                im = Image.open(src).convert("RGB")
                r = im.split()[0]
                im = Image.merge("RGB", (r, r, r))
            elif mode == "lightmask":
                im = Image.open(src).convert("RGB")
                mk = Image.open(msrc).convert("RGB").split()[0]
                if mk.size != im.size:
                    mk = mk.resize(im.size, Image.LANCZOS)
                mrgb = Image.merge("RGB", (mk, mk, mk))
                im = ImageChops.multiply(im, mrgb)
            else:
                im = Image.open(src).convert("RGB")
            if max(im.size) > maxsize:
                sc = maxsize / float(max(im.size))
                im = im.resize((max(1, int(im.width * sc)), max(1, int(im.height * sc))), Image.LANCZOS)
            tmp = out_png + ".tmp.png"
            im.save(tmp, "PNG", optimize=True)
            os.replace(tmp, out_png)
            return out_png, "image/png"
        except Exception:
            im = Image.new("RGB", (64, 64), (80, 80, 86))
            im.save(out_png, "PNG")
            return out_png, "image/png"


def _srgb_byte(x):
    x = clamp(float(x))
    e = 12.92 * x if x <= 0.0031308 else 1.055 * (x ** (1.0 / 2.4)) - 0.055
    return int(round(clamp(e) * 255))


_GLASS_HEX_RE = re.compile(r"^#[0-9a-fA-F]{6}$")


def normalize_glass_colors(colors):
    """Validate per-region glass colour overrides -> {front, rear, window} of lowercase hex / None."""
    src = colors if isinstance(colors, dict) else {}
    out = {}
    for k in ("front", "rear", "window"):
        v = src.get(k)
        out[k] = v.strip().lower() if isinstance(v, str) and _GLASS_HEX_RE.match(v.strip()) else None
    return out


def _glass_base_files(workspace, cache_dir, mask_rel, params, maxsize):
    """Bake (once) the mask-driven tint + alpha maps using MAT_Glass params.

    Channel semantics (UV1, second UV set):
      R = whole-car glass / window frame, G = front lamp glass, B = rear lamp glass,
      no mask = clear front glass (FrontColor2).
    """
    src = os.path.join(workspace, mask_rel)
    try:
        mt = int(os.path.getmtime(src))
    except OSError:
        mt = 0
    raw = json.dumps(params or {}, sort_keys=True, separators=(",", ":"))
    key = hashlib.sha1(("glass4|%s|%d|%s|%d" % (mask_rel, mt, raw, maxsize)).encode("utf-8")).hexdigest()[:20]
    os.makedirs(cache_dir, exist_ok=True)
    tp = os.path.join(cache_dir, key + "_tint.png")
    ap = os.path.join(cache_dir, key + "_alpha.png")
    if os.path.exists(tp) and os.path.exists(ap):
        return tp, ap
    try:
        im = Image.open(src).convert("RGB")
        if max(im.size) > maxsize:
            sc = maxsize / float(max(im.size))
            im = im.resize((max(1, int(im.width * sc)), max(1, int(im.height * sc))), Image.LANCZOS)
        w, h = im.size
        px = im.load()
        tint = Image.new("RGB", (w, h), (0, 0, 0))
        alpha = Image.new("RGB", (w, h), (0, 0, 0))
        tpx, apx = tint.load(), alpha.load()
        p = params or {}
        fc = [clamp(float(x)) for x in p.get("frameColor", [0.0556, 0.0556, 0.061])[:3]]
        lc = [clamp(float(x)) for x in p.get("lineColor", [0.238, 0.082, 0.004])[:3]]
        bc = [clamp(float(x)) for x in p.get("backColor", [0.030, 0.012, 0.012])[:3]]
        cc = [clamp(float(x)) for x in p.get("clearColor", [0.109, 0.141, 0.162])[:3]]
        fo = clamp(float(p.get("frameOpacity", 1.0)))
        lo = clamp(float(p.get("lineOpacity", 0.5)))
        bo = clamp(float(p.get("backOpacity", 0.7)))
        co = clamp(float(p.get("clearOpacity", 0.30)))
        for y in range(h):
            for x in range(w):
                r, g, b = px[x, y]
                wr, wg, wb = r / 255.0, g / 255.0, b / 255.0
                ssum = wr + wg + wb
                if ssum > 1.0:
                    wr, wg, wb, wc = wr / ssum, wg / ssum, wb / ssum, 0.0
                else:
                    wc = 1.0 - ssum
                cr = wr * fc[0] + wg * lc[0] + wb * bc[0] + wc * cc[0]
                cg = wr * fc[1] + wg * lc[1] + wb * bc[1] + wc * cc[1]
                cb = wr * fc[2] + wg * lc[2] + wb * bc[2] + wc * cc[2]
                al = wr * fo + wg * lo + wb * bo + wc * co
                tpx[x, y] = (_srgb_byte(cr), _srgb_byte(cg), _srgb_byte(cb))
                gv = int(round(clamp(al) * 255))
                apx[x, y] = (gv, gv, gv)
        tmp = tp + ".tmp.png"; tint.save(tmp, "PNG", optimize=True); os.replace(tmp, tp)
        tmp = ap + ".tmp.png"; alpha.save(tmp, "PNG", optimize=True); os.replace(tmp, ap)
    except Exception:
        Image.new("RGB", (64, 64), (16, 18, 22)).save(tp, "PNG")
        Image.new("RGB", (64, 64), (64, 64, 64)).save(ap, "PNG")
    return tp, ap


def derive_glass(workspace, cache_dir, mask_rel, params, maxsize=1024, colors=None):
    """Bake glass tint (sRGB PNG) and opacity (grey PNG) from TEX_Glass_Mask channels + material params.

    Channel semantics (UV1, second UV set):
      R = whole-car glass / window frame, G = front lamp glass, B = rear lamp glass,
      no mask = clear front glass (FrontColor2).
    ``colors`` optionally overrides the baked tint *per mask region*:
      front  -> only texels with G weight (front lamp glass)
      rear   -> only texels with B weight (rear lamp glass)
      window -> all remaining glass texels (R channel + unmasked clear glass)
    Custom colours are composited over the cached base tint with Pillow's C-level mask paste
    (fast, a few ms), so interactive colour picking stays responsive.  Opacity is never changed.
    """
    mask_rel = (mask_rel or "").replace("\\", "/")
    os.makedirs(cache_dir, exist_ok=True)
    col_hex = normalize_glass_colors(colors)
    want = {k: v for k, v in col_hex.items() if v}
    with _cache_lock:
        tp, ap = _glass_base_files(workspace, cache_dir, mask_rel, params, maxsize)
        if not want:
            return {"tint": tp, "alpha": ap}
        raw_c = json.dumps(want, sort_keys=True, separators=(",", ":"))
        ckey = hashlib.sha1((os.path.basename(tp) + "|" + raw_c).encode("utf-8")).hexdigest()[:20]
        ct = os.path.join(cache_dir, ckey + "_tint.png")
        if os.path.exists(ct):
            return {"tint": ct, "alpha": ap}
        try:
            tint = Image.open(tp).convert("RGB")
            w, h = tint.size
            msk = Image.open(os.path.join(workspace, mask_rel)).convert("RGB")
            if msk.size != (w, h):
                msk = msk.resize((w, h), Image.LANCZOS)
            g = msk.getchannel("G")   # front lamp glass mask
            b = msk.getchannel("B")   # rear lamp glass mask
            if "window" in want:
                win_mask = ImageChops.invert(ImageChops.lighter(g, b))
                tint.paste(_hex_rgb255(want["window"]), mask=win_mask)
            if "front" in want:
                tint.paste(_hex_rgb255(want["front"]), mask=g)
            if "rear" in want:
                tint.paste(_hex_rgb255(want["rear"]), mask=b)
            tmp = ct + ".tmp.png"; tint.save(tmp, "PNG", optimize=True); os.replace(tmp, ct)
            return {"tint": ct, "alpha": ap}
        except Exception:
            Image.new("RGB", (64, 64), (16, 18, 22)).save(ct, "PNG")
            return {"tint": ct, "alpha": ap}


def _hex_rgb255(h):
    h = str(h).strip().lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


# ---------------------------------------------------------------------------
# Light / interior emissive compositing and alpha pre-tiling
# ---------------------------------------------------------------------------
def _solid_rgb(size, rgb):
    return Image.new("RGB", size, tuple(int(max(0, min(255, round(v)))) for v in rgb))


def derive_light_emit(workspace, cache_dir, on_rel, mask_rel, state, colors=None, maxsize=1024):
    """Compose a single emissive map from TEX_Light_On_D * TEX_Light_Mask channels.

    state: dict/3-tuple with weights/booleans for head(R) / tail(G) / reverse(B).
    colors: sRGB hex per channel (e.g. {"head": "#ffffff", "tail": "#ff2a1a", "reverse": "#ffffff"}).
    """
    on_rel = (on_rel or "").replace("\\", "/")
    mask_rel = (mask_rel or "").replace("\\", "/")
    st = state if isinstance(state, dict) else {}
    sh = 1.0 if st.get("head") else 0.0
    st_ = 1.0 if st.get("tail") else 0.0
    sr = 1.0 if st.get("reverse") else 0.0
    cols = {}
    for k, fb in (("head", "#ffffff"), ("tail", "#ff2a1a"), ("reverse", "#ffffff")):
        v = (colors or {}).get(k) if isinstance(colors, dict) else None
        cols[k] = _hex_rgb255(v) if isinstance(v, str) and _GLASS_HEX_RE.match(v.strip()) else _hex_rgb255(fb)
    if not (sh or st_ or sr):
        return None
    try:
        mt_on = int(os.path.getmtime(os.path.join(workspace, on_rel)))
    except OSError:
        mt_on = 0
    try:
        mt_mk = int(os.path.getmtime(os.path.join(workspace, mask_rel)))
    except OSError:
        mt_mk = 0
    raw = json.dumps({"h": sh, "t": st_, "r": sr, "c": cols}, sort_keys=True, separators=(",", ":"))
    key = hashlib.sha1(("lightemit3|%s|%d|%s|%d|%d|%s" % (on_rel, mt_on, mask_rel, mt_mk, maxsize, raw)).encode("utf-8")).hexdigest()[:20]
    os.makedirs(cache_dir, exist_ok=True)
    out_png = os.path.join(cache_dir, key + "_emit.png")
    if os.path.exists(out_png):
        return out_png
    with _cache_lock:
        if os.path.exists(out_png):
            return out_png
        try:
            on = Image.open(os.path.join(workspace, on_rel)).convert("RGB")
            mk = Image.open(os.path.join(workspace, mask_rel)).convert("RGB")
            if on.size != mk.size:
                mk = mk.resize(on.size, Image.LANCZOS)
            if max(on.size) > maxsize:
                sc = maxsize / float(max(on.size))
                sz = (max(1, int(on.width * sc)), max(1, int(on.height * sc)))
                on = on.resize(sz, Image.LANCZOS)
                mk = mk.resize(sz, Image.LANCZOS)
            out = Image.new("RGB", on.size, (0, 0, 0))
            for idx, (weight, cn) in enumerate(((sh, "head"), (st_, "tail"), (sr, "reverse"))):
                if not weight:
                    continue
                chan = mk.split()[idx]
                m_rgb = Image.merge("RGB", (chan, chan, chan))
                part = ImageChops.multiply(on, m_rgb)
                # Source light sheets are dark linear-ish masks; normalise each active channel's
                # pattern to full brightness so lamps read clearly when switched on.
                mx = max(e[1] for e in part.getextrema())
                if mx > 0:
                    sc = 255.0 / float(mx)
                    part = part.point(lambda v, sc=sc: min(255, int(v * sc + 0.5)))
                else:
                    continue
                part = ImageChops.multiply(part, _solid_rgb(on.size, cols[cn]))
                out = ImageChops.add(out, part)
            tmp = out_png + ".tmp.png"
            out.save(tmp, "PNG", optimize=True)
            os.replace(tmp, out_png)
            return out_png
        except Exception:
            Image.new("RGB", (64, 64), (0, 0, 0)).save(out_png, "PNG")
            return out_png


def derive_interior_emit(workspace, cache_dir, diffuse_rel, arm_rel, color=None, strength=1.0, maxsize=1024, invert=False):
    """Interior ambient light: TEX_Details_INT_D (own colours) * ARM.R intensity mask.

    The tint colour / strength arguments are kept for signature compatibility but are ignored:
    the R channel of the packed ARM texture is the glow intensity mask (white = emit, black = off,
    grey = brightness detail). Some cars (e.g. Zonda Cinque) author that channel inverted
    (dark = emit), so ``invert=True`` flips R (255 - r) before masking.
    """
    invert = bool(invert)
    diffuse_rel = (diffuse_rel or "").replace("\\", "/")
    arm_rel = (arm_rel or "").replace("\\", "/")
    try:
        mt_d = int(os.path.getmtime(os.path.join(workspace, diffuse_rel)))
    except OSError:
        mt_d = 0
    try:
        mt_a = int(os.path.getmtime(os.path.join(workspace, arm_rel)))
    except OSError:
        mt_a = 0
    key = hashlib.sha1(("intemit3|%s|%d|%s|%d|%d|%d" % (diffuse_rel, mt_d, arm_rel, mt_a, maxsize, 1 if invert else 0)).encode("utf-8")).hexdigest()[:20]
    os.makedirs(cache_dir, exist_ok=True)
    out_png = os.path.join(cache_dir, key + "_int.png")
    if os.path.exists(out_png):
        return out_png
    with _cache_lock:
        if os.path.exists(out_png):
            return out_png
        try:
            diff = Image.open(os.path.join(workspace, diffuse_rel)).convert("RGB")
            arm = Image.open(os.path.join(workspace, arm_rel)).convert("RGB")
            if arm.size != diff.size:
                arm = arm.resize(diff.size, Image.LANCZOS)
            if max(diff.size) > maxsize:
                sc = maxsize / float(max(diff.size))
                sz = (max(1, int(diff.width * sc)), max(1, int(diff.height * sc)))
                diff = diff.resize(sz, Image.LANCZOS)
                arm = arm.resize(sz, Image.LANCZOS)
            r = arm.split()[0]
            if invert:
                r = r.point(lambda v: 255 - v)
            out = ImageChops.multiply(diff, Image.merge("RGB", (r, r, r)))
            tmp = out_png + ".tmp.png"
            out.save(tmp, "PNG", optimize=True)
            os.replace(tmp, out_png)
            return out_png
        except Exception:
            Image.new("RGB", (64, 64), (0, 0, 0)).save(out_png, "PNG")
            return out_png


def derive_alpha_tile(workspace, cache_dir, rel, tiles=16, size=1024, want_alpha=False):
    """Pre-tile a small repeating alpha texture (diffuse RGBA or normal RGB) into one sheet.

    The output is ``tiles x tiles`` repetitions resized to ``size`` px, so UV 0..1 maps the
    whole tiled sheet (preview + Blender export use the same baked file).
    """
    rel = (rel or "").replace("\\", "/")
    try:
        tiles = max(1, min(64, int(round(float(tiles or 1)))))
    except Exception:
        tiles = 1
    try:
        size = max(64, min(4096, int(round(float(size or 1024)))))
    except Exception:
        size = 1024
    try:
        mt = int(os.path.getmtime(os.path.join(workspace, rel)))
    except OSError:
        mt = 0
    key = hashlib.sha1(("alphatile4|%s|%d|%d|%d|%d" % (rel, mt, tiles, size, 1 if want_alpha else 0)).encode("utf-8")).hexdigest()[:20]
    os.makedirs(cache_dir, exist_ok=True)
    out_png = os.path.join(cache_dir, key + "_tile.png")
    if os.path.exists(out_png):
        return out_png
    with _cache_lock:
        if os.path.exists(out_png):
            return out_png
        try:
            im = Image.open(os.path.join(workspace, rel))
            im.load()
            im = im.convert("RGBA" if want_alpha else "RGB")
            # square sheet; each cell gets one tile (preserve aspect if source is non-square)
            cell = max(1, size // tiles)
            tw, th = max(1, int(round(cell * im.width / float(max(1, im.height))))), cell
            tile = im.resize((tw, th), Image.LANCZOS)
            out = Image.new("RGBA" if want_alpha else "RGB", (size, size), (0, 0, 0, 0) if want_alpha else (128, 128, 255))
            for ty in range(tiles):
                for tx in range(tiles):
                    ox = int(round(tx * size / float(tiles)))
                    oy = int(round(ty * size / float(tiles)))
                    if want_alpha:
                        out.paste(tile, (ox, oy))
                    else:
                        out.paste(tile, (ox, oy))
            tmp = out_png + ".tmp.png"
            out.save(tmp, "PNG", optimize=True)
            os.replace(tmp, out_png)
            return out_png
        except Exception:
            Image.new("RGBA" if want_alpha else "RGB", (64, 64), (120, 120, 120, 255) if want_alpha else (128, 128, 255)).save(out_png, "PNG")
            return out_png


def _carbon_period_assets(weave="twill"):
    """Render one seamless weave period at high supersampling.

    Returns (diffuse_period_img, normal_period_img) covering P x P tow cells.
    The physical model is a woven surface: each warp / weft tow is a rounded ribbon
    travelling up and down in a sinusoidal over/under run; the visible surface is the
    upper envelope max(H_weft, H_warp), which gives smooth crests, realistic diagonal
    twill bands and natural contact creases where tows dive under each other.
    """
    twill = (weave != "plain")
    P = 4 if twill else 2          # tow cells per pattern period
    res = 512 if twill else 256    # period resolution (128 px per tow)
    twopi = 2.0 * math.pi
    heights = [0.0] * (res * res)
    colors = [None] * (res * res)
    # orientation shading: tows lying across the light read lighter => classic diagonal bands
    for py in range(res):
        y = (py + 0.5) / res * P
        j = int(y); fy = y - j
        prof_y = 0.16 + 0.84 * (math.sin(math.pi * fy) ** 0.30)
        for px in range(res):
            x = (px + 0.5) / res * P
            i = int(x); fx = x - i
            prof_x = 0.16 + 0.84 * (math.sin(math.pi * fx) ** 0.30)
            # weft (horizontal tow in row j) is over when (i + j) mod P < P/2.
            # Pure sinusoidal over/under travel keeps the tow surface a smooth cascade
            # (no flat-topped blocks): crests glide over each other like real twill.
            s_w = (x + j) % P
            gw = math.cos(twopi * (s_w - 0.25 * P) / P)
            fw = 0.5 + 0.5 * gw
            # warp (vertical tow in column i) is up in the complementary half
            t_p = (y + i) % P
            gv = math.cos(twopi * (t_p - 0.75 * P) / P)
            fv = 0.5 + 0.5 * gv
            # shallow ribbons: crests barely clear the under tow, so the weave reads as
            # woven cloth (flatter, fine seams) rather than puffy basket blocks
            hw = prof_y * (0.74 + 0.26 * fw)
            hv = prof_x * (0.74 + 0.26 * fv)
            if hw >= hv:
                h = hw; cross = fy; along = x; weft_on = True
            else:
                h = hv; cross = fx; along = y; weft_on = False
            # fine fibre-bundle striations running along the visible tow (very subtle:
            # real carbon tows are near-black filaments, the sheen comes from gloss & normals)
            fib = (0.50 * math.sin(cross * twopi * 17.0 + 1.4 * math.sin(along * twopi * 2.0 / P + cross * 6.0))
                   + 0.34 * math.sin(cross * twopi * 37.0 + 0.9 * math.sin(along * twopi / P + 2.0) + 1.1)
                   + 0.16 * math.sin(cross * twopi * 7.0 + 0.8))
            hs = h if h < 1.0 else 1.0
            # nearly uniform charcoal base: the weave reads through the normal map / clearcoat
            # reflections, just like real carbon — only a whisper of orientation sheen
            # anisotropic satin sheen: soft highlight running along the visible tow, with
            # alternating light/dark glides along its length (the signature carbon look)
            crown = max(0.0, min(1.0, (prof_y if weft_on else prof_x) - 0.2) / 0.8)
            glide = 0.5 + 0.5 * math.cos(twopi * (2.0 * along / P) + (0.9 if weft_on else 2.4))
            orient = 1.045 if weft_on else 0.965
            crest = max(0.0, min(1.0, (hs - 0.20) / 0.74))
            lum = (0.74 + 0.26 * (crest ** 0.92)) * orient
            lum *= 1.0 + (0.12 * fib + 0.19 * (glide - 0.5) * crown) * crest
            # subtle resin seams at tow edges + contact shadow where a tow dives under
            seam = max(0.0, min(1.0, (hs - 0.10) / 0.26))
            ao = 0.76 + 0.24 * seam
            lum = min(1.10, max(0.0, lum)) * ao
            heights[py * res + px] = h
            colors[py * res + px] = lum
    return res, P, heights, colors


def _carbon_sheet(cache_dir, color1, color2, tiles, size, weave, kind):
    """Build (and cache) a pre-tiled carbon-fibre diffuse or normal map sheet."""
    weave = weave if weave in CARBON_WEAVES else "twill"
    c1 = tuple(int(color1[i:i + 2], 16) for i in (1, 3, 5))
    c2 = tuple(int(color2[i:i + 2], 16) for i in (1, 3, 5))
    key = hashlib.sha1(("carbon8|%s|%s|%d|%s" % (color1.lower(), color2.lower(), size, weave)).encode("utf-8")).hexdigest()[:20]
    os.makedirs(cache_dir, exist_ok=True)
    out_d = os.path.join(cache_dir, key + "_carbon_d.png")
    out_n = os.path.join(cache_dir, key + "_carbon_n.png")
    want = out_n if kind == "normal" else out_d
    if os.path.exists(want):
        return want
    with _cache_lock:
        if os.path.exists(want):
            return want
        res, P, heights, lums = _carbon_period_assets(weave)
        # ---- diffuse period ----
        dimg = Image.new("RGB", (res, res))
        dpix = dimg.load()
        for idx in range(res * res):
            lr = lums[idx]
            # extrapolate a touch above 1.0 for crisp crest highlights, dark floor in valleys
            a = max(0.0, min(1.12, lr))
            r = c2[0] + (c1[0] - c2[0]) * a
            g = c2[1] + (c1[1] - c2[1]) * a
            b = c2[2] + (c1[2] - c2[2]) * a
            dpix[idx % res, idx // res] = (
                max(0, min(255, int(r + 0.5))),
                max(0, min(255, int(g + 0.5))),
                max(0, min(255, int(b + 0.5))),
            )
        # ---- normal period from the height field (OpenGL +Y) ----
        nimg = Image.new("RGB", (res, res))
        npix = nimg.load()
        k = 0.24 * res / (2.0 * P)
        # crease sharpening: slightly sharpen valleys so normal catches resin gaps
        hs = [max(0.0, min(1.0, h)) ** 0.88 for h in heights]
        for py in range(res):
            r0 = ((py - 1) % res) * res; r1 = ((py + 1) % res) * res; rc = py * res
            for px in range(res):
                xm = (px - 1) % res; xp = (px + 1) % res
                dx = (hs[rc + xp] - hs[rc + xm]) * k
                dy = (hs[r1 + px] - hs[r0 + px]) * k
                nx = -dx; ny = dy; nz = 1.0
                inv = 1.0 / math.sqrt(nx * nx + ny * ny + nz * nz)
                npix[px, py] = (
                    int(127.5 + 127.5 * nx * inv + 0.5),
                    int(127.5 + 127.5 * ny * inv + 0.5),
                    int(127.5 + 127.5 * nz * inv + 0.5),
                )
        # ---- assemble a dense cloth tile: 16x16 weave repeats (64x64 tows twill / 32x32 plain)
        # per generated sheet; the "预平铺次数" slider then repeats this dense tile on UV2 ----
        repn = 16
        if repn > 1:
            def _repeat(im):
                u = Image.new("RGB", (res * repn, res * repn))
                for ry in range(repn):
                    for rx in range(repn):
                        u.paste(im, (rx * res, ry * res))
                return u
            dimg = _repeat(dimg); nimg = _repeat(nimg)
        # ---- final sheet: a single seamless cloth tile (the repeat count is applied by the
        # preview's texture.repeat and Blender's UV mapping node, keeping full crisp detail) ----
        outs = {}
        for kd, src, rs in (("diffuse", dimg, Image.LANCZOS), ("normal", nimg, Image.BICUBIC)):
            out = src.resize((size, size), rs)
            dst = out_d if kd == "diffuse" else out_n
            tmp = dst + ".tmp.png"
            out.save(tmp, "PNG", optimize=True)
            os.replace(tmp, dst)
            outs[kd] = dst
    return outs[kind]


def _csr2_carbon_sheet(cache_dir, pattern, size, kind):
    """Build (and cache) diffuse + normal maps from a bundled carbon/kevlar texture set."""
    info = CARBON_PATTERNS.get(pattern)
    if not info or info.get("procedural"):
        raise ValueError("unknown bundled carbon pattern: %r" % (pattern,))
    try:
        size = max(128, min(4096, int(round(float(size or 1024)))))
    except Exception:
        size = 1024
    kind = "normal" if str(kind).lower().startswith("n") else "diffuse"
    key = hashlib.sha1(("csr2v1|%s|%d" % (pattern, size)).encode("utf-8")).hexdigest()[:20]
    os.makedirs(cache_dir, exist_ok=True)
    out_d = os.path.join(cache_dir, key + "_csr_d.png")
    out_n = os.path.join(cache_dir, key + "_csr_n.png")
    want = out_n if kind == "normal" else out_d
    if os.path.exists(want):
        return want
    with _cache_lock:
        if os.path.exists(want):
            return want
        adir = _carbon_asset_dir()
        dpath = adir / info["diffuse"]
        mpath = adir / info["mask"]
        if not dpath.is_file() or not mpath.is_file():
            raise FileNotFoundError("missing bundled carbon texture: %s" % dpath)
        # ---- diffuse: official weave colour (slight gain so dark charcoal reads under studio light) ----
        dim = Image.open(dpath).convert("RGB")
        gain = float(info.get("gain", 1.0))
        if abs(gain - 1.0) > 1e-3:
            dim = dim.point(lambda v: max(0, min(255, int(v * gain + 0.5))))
        dimg = dim.resize((size, size), Image.LANCZOS)
        # ---- relief mask -> tangent-space normal map ----
        # The "Material / MaterialOpacity" PNG is not a normal map: R is a constant material id,
        # B is constant 1 and G carries the woven relief / masking pattern. We normalise G and
        # convert its gradient into a wrap-around normal map (OpenGL +Y), auto-scaled so the
        # weave slopes read crisp without blowing out.
        mim = Image.open(mpath).convert("RGB").split()[1]
        lo, hi = mim.getextrema()
        rng = max(1, hi - lo)
        mim = mim.point(lambda v: int(max(0, min(255, (v - lo) * 255.0 / rng + 0.5))))
        NR = 256
        h = mim.resize((NR, NR), Image.BICUBIC)
        hp = h.load()
        # first pass: gradients, collect slope magnitudes for auto-scaling
        slopes = []
        raw = [[[0.0, 0.0] for _ in range(NR)] for _ in range(NR)]
        for y in range(NR):
            ym = (y - 1) % NR; yp = (y + 1) % NR
            for x in range(NR):
                xm = (x - 1) % NR; xp = (x + 1) % NR
                dx = (hp[xp, y] - hp[xm, y]) / 255.0
                dy = (hp[x, yp] - hp[x, ym]) / 255.0
                raw[y][x][0] = dx; raw[y][x][1] = dy
                if (x & 3) == 0 and (y & 3) == 0:
                    slopes.append(math.hypot(dx, dy))
        slopes.sort()
        p90 = slopes[int(len(slopes) * 0.90)] if slopes else 0.1
        kk = float(info.get("relief", 1.0)) * 0.85 / max(p90, 0.02)
        nimg = Image.new("RGB", (NR, NR))
        npix = nimg.load()
        for y in range(NR):
            for x in range(NR):
                nx = -raw[y][x][0] * kk
                ny = raw[y][x][1] * kk
                nz = 1.0
                inv = 1.0 / math.sqrt(nx * nx + ny * ny + nz * nz)
                npix[x, y] = (
                    int(127.5 + 127.5 * nx * inv + 0.5),
                    int(127.5 + 127.5 * ny * inv + 0.5),
                    int(127.5 + 127.5 * nz * inv + 0.5),
                )
        nout = nimg.resize((size, size), Image.BICUBIC)
        # write both maps (normal first so sibling exists too)
        for dst, img, rs in ((out_d, dimg, None), (out_n, nout, None)):
            tmp = dst + ".tmp.png"
            img.save(tmp, "PNG", optimize=True)
            os.replace(tmp, dst)
        return want


def derive_carbon_texture(cache_dir, color1="#575757", color2="#424242", tiles=16, size=1024, finish="gloss", weave="twill", kind="diffuse"):
    """Procedural carbon-fibre material maps.

    Generates a physically-inspired woven surface at high supersampling as one seamless
    cloth tile (``size x size``, UV2). ``tiles`` is accepted for API compatibility but the
    repeat count is applied at sampling time (preview texture.repeat / Blender mapping scale)
    so detail stays crisp at any repeat count. ``finish`` selects the material response
    (gloss / satin / matte, applied by preview & Blender); ``weave`` picks 2x2 twill or
    1x1 plain. ``kind`` is ``diffuse`` or ``normal``.
    """
    def _hex(h, fb):
        if isinstance(h, str) and re.match(r"^#[0-9a-fA-F]{6}$", h.strip()):
            return h.strip().lower()
        return fb
    color1 = _hex(color1, "#575757"); color2 = _hex(color2, "#424242")
    try: tiles = max(1, min(128, int(round(float(tiles or 1)))))
    except Exception: tiles = 16
    try: size = max(128, min(4096, int(round(float(size or 1024)))))
    except Exception: size = 1024
    taste = finish if finish in CARBON_FINISHES else "gloss"
    w = weave if weave in CARBON_WEAVES else "carbon1"
    kind = "normal" if str(kind).lower().startswith("n") else "diffuse"
    pinfo = CARBON_PATTERNS.get(w) or {}
    if not pinfo.get("procedural"):
        try:
            return _csr2_carbon_sheet(cache_dir, w, size, kind)
        except Exception as e:
            print("[garage] bundled carbon texture warning:", e, flush=True)
            # fall back to the procedural weave if assets are unavailable
            w = "twill"
    try:
        return _carbon_sheet(cache_dir, color1, color2, tiles, size, w, kind)
    except Exception as e:
        print("[garage] carbon generation warning:", e, flush=True)
        os.makedirs(cache_dir, exist_ok=True)
        fb = os.path.join(cache_dir, "carbon_fallback_%s_%d.png" % (kind, size))
        if not os.path.exists(fb):
            Image.new("RGB", (size, size), (52, 52, 54) if kind == "diffuse" else (128, 128, 255)).save(fb, "PNG")
        return fb

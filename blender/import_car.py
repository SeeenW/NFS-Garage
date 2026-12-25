# -*- coding: utf-8 -*-
"""Blender-side importer for NFS Garage export plans.

Usage (normally launched by server.py):
    blender -b --factory-startup --python import_car.py -- --plan /abs/plan.json

Builds a complete, ready-to-shade .blend:
  * selected body-kit parts, wheels/tyres/brakes placed on the car's wheel bones
  * wheel scaling (rim diameter / tyre diameter / width / staggered / brake scale)
  * PBR materials rebuilt from the Unreal .mat + .props + loose textures
  * CAR_Rig armature with all PSA animations (game car animations + optional common ones)
  * auto-generated LOD1..N (the archive only ships LOD0 meshes; props LODInfo has DisplayFactor=0
    and material maps only, so LOD ratios here are decimation heuristics, not props-driven)
"""
from __future__ import annotations

import json
import math
import os
import re
import struct
import sys
import traceback
from pathlib import Path

import bpy
import bmesh
from mathutils import Matrix, Quaternion, Vector

# glTF (x forward, y up, z right) -> Blender vehicle convention (front -Y, left +X, up +Z)
C_GLTF2BL = Matrix(((0, 0, -1, 0), (-1, 0, 0, 0), (0, 1, 0, 0), (0, 0, 0, 1)))
C3 = C_GLTF2BL.to_3x3()
R_BAKE = Matrix.Rotation(math.radians(-90.0), 4, "Z")  # Blender glTF mesh-local axes -> vehicle axes
S_UE2GLTF = Matrix(((1, 0, 0), (0, 0, 1), (0, 1, 0)))  # UE (x fwd, y right, z up) -> glTF axes
C_CONV = Matrix(((1, 0, 0, 0), (0, 0, -1, 0), (0, 1, 0, 0), (0, 0, 0, 1)))  # glTF Y-up -> Blender Z-up (what the glTF importer applies)


def gltf_mount_matrix(cols):
    """Column-major glTF-frame 4x4 -> matrix acting on importer-created Blender objects.

    The glTF importer converts glTF Y-up coordinates into Blender Z-up space (p_b0 = C_CONV @ p_g)
    and import_gltf_meshes() then left-multiplies R_BAKE to reach vehicle axes.  For the final
    vehicle-space point C_GLTF2BL @ M_gltf @ p_g we must apply C_CONV @ M_gltf @ C_CONV^-1 before
    R_BAKE:  R_BAKE @ (C_CONV @ M @ C_CONV^-1) @ p_b0 = C_GLTF2BL @ M @ p_g.
    """
    m = Matrix([[float(cols[col * 4 + r]) for col in range(4)] for r in range(4)])
    return C_CONV @ m @ C_CONV.inverted()

LOD_RATIOS = {1: 0.55, 2: 0.28, 3: 0.12, 4: 0.055}

PART_SLOT_PREFIX = {
    "base": "车身", "front_kit": "前包围", "rear_kit": "后包围", "hood": "引擎盖",
    "spoiler": "尾翼", "common_spoiler": "通用尾翼", "engine": "发动机", "interior": "内饰", "misc": "部件",
}


def log(progress, msg):
    print("[garage:%d] %s" % (int(progress), msg), flush=True)


def gl(m):
    return m  # readability helper


def clampf(v, lo, hi):
    return max(lo, min(hi, v))


def hex_to_linear(h):
    h = h.lstrip("#")
    out = []
    for i in (0, 2, 4):
        c = int(h[i:i + 2], 16) / 255.0
        out.append(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4)
    return out + [1.0]


# ---------------------------------------------------------------------------
# glTF skeleton parsing
# ---------------------------------------------------------------------------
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


def gltf_worlds(j):
    nodes = j.get("nodes", [])
    scenes = j.get("scenes", [])
    roots = scenes[j.get("scene", 0)].get("nodes", []) if scenes else []
    if not roots:
        children = {c for n in nodes for c in n.get("children", [])}
        roots = [i for i in range(len(nodes)) if i not in children]
    worlds = {}
    order = []

    def walk(idx, parent):
        if idx >= len(nodes) or idx in worlds:
            return
        w = mat4_mul(parent, node_local_matrix(nodes[idx]))
        worlds[idx] = w
        order.append(idx)
        for c in nodes[idx].get("children", []):
            walk(c, w)

    ident = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]
    for r in roots:
        walk(r, ident)
    return nodes, worlds, order


def to_bl_matrix(g):
    """Convert a glTF-space 4x4 into Blender vehicle coordinates."""
    gm = Matrix(g)
    return C_GLTF2BL @ gm @ C_GLTF2BL.inverted()


def gltf_point_to_bl(p):
    return C_GLTF2BL @ Vector(p)


def plan_pose_matrix(plan):
    """Rigid resting pose applied to the exported car (lift / tyre-based pitch), in Blender frame.

    Mirrors the ``carPose`` block used when placing parts and wheels in build(); fixture anchors
    and car light objects must be transformed by the same matrix or they end up below the body.
    """
    cp = (plan or {}).get("carPose") or {}
    qv = cp.get("quat") or [0.0, 0.0, 0.0, 1.0]
    tv = cp.get("translation") or [0.0, 0.0, 0.0]
    q_g = Quaternion((float(qv[3]), float(qv[0]), float(qv[1]), float(qv[2])))
    M_g = Matrix.Translation((float(tv[0]), float(tv[1]), float(tv[2]))) @ q_g.to_matrix().to_4x4()
    return C_GLTF2BL @ M_g @ C_GLTF2BL.inverted()


def build_armature(root_gltf_path, extra_gltf_paths=None):
    with open(root_gltf_path, "r", encoding="utf-8") as f:
        j = json.load(f)
    nodes, worlds, order = gltf_worlds(j)
    arm_data = bpy.data.armatures.new("CAR_Rig")
    arm = bpy.data.objects.new("CAR_Rig", arm_data)
    rig_coll = ensure_collection("04_骨架与动画")
    rig_coll.objects.link(arm)
    arm.show_in_front = True
    arm.display_type = "WIRE"
    bpy.context.view_layer.objects.active = arm
    arm.select_set(True)
    bpy.ops.object.mode_set(mode="EDIT")
    ebs = arm_data.edit_bones
    node_to_bone = {}
    for idx in order:
        n = nodes[idx]
        if "mesh" in n:
            continue
        name = n.get("name") or ("Node_%d" % idx)
        if name in ebs:
            continue
        eb = ebs.new(name)
        node_to_bone[idx] = name
        # parent bone (walk up until a bone ancestor)
        parent_idx = None
        # build parent lookup lazily
        par = j.get("_parents")
        if par is None:
            par = {}
            for i, nn in enumerate(nodes):
                for c in nn.get("children", []):
                    par[c] = i
            j["_parents"] = par
        p = par.get(idx)
        while p is not None and p not in node_to_bone:
            p = par.get(p)
        if p is not None:
            eb.parent = ebs[node_to_bone[p]]
            eb.use_connect = False
        M = to_bl_matrix(worlds[idx])
        try:
            eb.matrix = M
        except Exception:
            t = M.translation
            eb.head = t
            eb.tail = t + Vector((0, 0, 0.15))
    # ---- accessory skin skeletons -----------------------------------------------------------
    # Some parts carry their own skin skeleton instead of reusing the root bones: a convertible
    # soft-top mesh ships Soft_Body + ANC_Softtop_* joints, and its PSA animation only drives
    # those bones.  Without them in CAR_Rig the mesh cannot deform and the action is skipped.
    for ep in (extra_gltf_paths or []):
        try:
            with open(ep, "r", encoding="utf-8") as f:
                ej = json.load(f)
        except Exception:
            continue
        enodes, eworlds, eorder = gltf_worlds(ej)
        joints = set()
        for sk in (ej.get("skins") or []):
            for ji in (sk.get("joints") or []):
                if isinstance(ji, int) and 0 <= ji < len(enodes):
                    joints.add(ji)
        if not joints:
            continue
        epar = {}
        for i, nn in enumerate(enodes):
            for c in nn.get("children", []):
                epar[c] = i
        needed = set(joints)
        for ji in list(joints):
            q_ = epar.get(ji)
            while q_ is not None and q_ not in needed:
                needed.add(q_)
                q_ = epar.get(q_)
        e_bone = {}   # local extra-glTF node index -> armature bone name (avoid index clashes with the root file)
        for idx in eorder:
            if idx not in needed:
                continue
            n = enodes[idx]
            if "mesh" in n:
                continue
            name = n.get("name") or ("Node_%d" % idx)
            if name in ebs:
                e_bone[idx] = name
                continue
            eb = ebs.new(name)
            e_bone[idx] = name
            q_ = epar.get(idx)
            while q_ is not None and q_ not in e_bone:
                q_ = epar.get(q_)
            if q_ is not None:
                eb.parent = ebs[e_bone[q_]]
                eb.use_connect = False
            M = to_bl_matrix(eworlds[idx])
            try:
                eb.matrix = M
            except Exception:
                t = M.translation
                eb.head = t
                eb.tail = t + Vector((0, 0, 0.15))
    bpy.ops.object.mode_set(mode="OBJECT")
    arm.select_set(False)
    bone_names = [b.name for b in arm_data.bones]
    print("[garage] armature bones: %d" % len(bone_names), flush=True)
    return arm, bone_names


# ---------------------------------------------------------------------------
# Collections
# ---------------------------------------------------------------------------
_colls = {}


def ensure_collection(name, parent=None):
    if name in _colls and _colls[name].name in bpy.data.collections:
        return _colls[name]
    c = bpy.data.collections.get(name)
    if c is None:
        c = bpy.data.collections.new(name)
        (parent or bpy.context.scene.collection).children.link(c)
    _colls[name] = c
    return c


def move_to_collection(obj, coll):
    for c in list(obj.users_collection):
        c.objects.unlink(obj)
    coll.objects.link(obj)


# ---------------------------------------------------------------------------
# Materials
# ---------------------------------------------------------------------------
MATS = {}
IMAGES = {}
TEX_FILES = {}
PAINT_COLOR = "#ffffff"
MISSING_MAT_COUNT = 0


def get_image(path, non_color=False):
    key = (path, non_color)
    if key in IMAGES:
        return IMAGES[key]
    img = None
    try:
        if os.path.exists(path):
            img = bpy.data.images.load(path, check_existing=False)
            img.colorspace_settings.name = "Non-Color" if non_color else "sRGB"
            try:
                img.pack()
            except Exception:
                pass
    except Exception as e:
        print("[garage] image load failed", path, e, flush=True)
    IMAGES[key] = img
    return img


def set_in(node, names, value):
    if isinstance(names, str):
        names = [names]
    for n in names:
        if n in node.inputs:
            try:
                node.inputs[n].default_value = value
                return True
            except Exception:
                pass
    return False


def build_material(name, spec):
    global MISSING_MAT_COUNT
    if spec is None:
        # Unknown material referenced by geometry -> simple dark metal
        MISSING_MAT_COUNT += 1
        mat = bpy.data.materials.new(name or "MAT_Unknown")
        mat.use_nodes = True
        b = mat.node_tree.nodes.get("Principled BSDF")
        set_in(b, "Base Color", (0.12, 0.13, 0.15, 1))
        set_in(b, "Metallic", 0.35)
        set_in(b, "Roughness", 0.45)
        mat.diffuse_color = (0.12, 0.13, 0.15, 1)
        return mat
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nodes, links = nt.nodes, nt.links
    b = nodes.get("Principled BSDF")
    out = nodes.get("Material Output")
    kind = spec.get("kind", "detail")
    files = spec.get("blenderFiles") or {}

    uv_map_spec = spec.get("uv") or {}

    def uv_name(channel):
        channel = int(channel or 0)
        return "UVMap" if channel == 0 else "UVMap.%03d" % channel

    def tex_node(slot, non_color=False, label=None, uv_channel=None, mapping_scale=None, fixed_file=None):
        path = fixed_file or files.get(slot)
        if not path:
            return None
        img = get_image(path, non_color=non_color)
        if img is None:
            return None
        n = nodes.new("ShaderNodeTexImage")
        n.image = img
        n.label = label or slot
        n.location = (-720, 240 - 280 * len([x for x in nodes if x.type == "TEX_IMAGE"]))
        ch = int(uv_channel if uv_channel is not None else uv_map_spec.get(slot, 0))
        if ch > 0 or mapping_scale:
            uvn = nodes.new("ShaderNodeUVMap")
            uvn.uv_map = uv_name(ch)
            uvn.label = "%s (UV%d)" % (label or slot, ch)
            uvn.location = (n.location.x - 420, n.location.y)
            src = uvn.outputs["UV"]
            if mapping_scale:
                mp = nodes.new("ShaderNodeMapping")
                mp.vector_type = "POINT"
                mp.inputs["Scale"].default_value = (float(mapping_scale[0]), float(mapping_scale[1]), 1.0)
                mp.location = (n.location.x - 220, n.location.y)
                links.new(src, mp.inputs["Vector"])
                src = mp.outputs["Vector"]
            links.new(src, n.inputs["Vector"])
        return n

    def wire_arm(arm_node, base_color_src=None):
        """Packed ARM: R=AO, G=Roughness, B=Metallic (matches the reference LamSE.blend wiring)."""
        if not arm_node:
            return False
        sep = nodes.new("ShaderNodeSeparateColor")
        sep.label = "ARM -> AO / Rough / Metal"
        sep.location = (-220, -120)
        links.new(arm_node.outputs["Color"], sep.inputs["Color"])
        links.new(sep.outputs["Green"], b.inputs["Roughness"])
        links.new(sep.outputs["Blue"], b.inputs["Metallic"])
        return True

    base = spec.get("baseColor") or [0.5, 0.5, 0.5]
    base4 = (base[0], base[1], base[2], 1.0)

    if kind == "paint":
        # Multi-zone paints: every paint material carries its own colour, paint type, secondary
        # colour (pearl / chameleon) and clearcoat strength from the config.
        pcolor = spec.get("paintColor") or PAINT_COLOR
        ptype = spec.get("paintType") or "metallic"
        lin = hex_to_linear(pcolor)
        lin2 = hex_to_linear(spec.get("paintColor2") or "#ffffff")
        metallic = float(spec.get("metallic", 0.72))
        roughness = float(spec.get("roughness", 0.27))
        clearcoat = float(spec.get("clearcoat", 0.85))
        if ptype == "solid":
            metallic = min(metallic, 0.12); roughness = max(roughness, 0.38); clearcoat = min(clearcoat, 0.5)
        elif ptype == "pearl":
            metallic = min(1.0, min(metallic, 0.5) + 0.04); roughness = 0.24 * 0.86
        elif ptype == "matte":
            metallic = 0.04; roughness = max(0.62, roughness); clearcoat = 0.0
        elif ptype == "chameleon":
            metallic = min(1.0, max(0.75, metallic) + 0.07); roughness = 0.2 * 0.86
        elif ptype == "metallic":
            # match preview wet-look paint: slightly denser metallic flake layer, sharper base
            metallic = min(1.0, metallic + 0.07); roughness = roughness * 0.86
        if ptype in ("pearl", "chameleon"):
            lw = nodes.new("ShaderNodeLayerWeight")
            lw.inputs["Blend"].default_value = 0.35 if ptype == "pearl" else 0.5
            mix = nodes.new("ShaderNodeMix")
            mix.data_type = "RGBA"
            try:
                mix.inputs[0].default_value = 0.55 if ptype == "pearl" else 0.75
                # RGBA sockets A=6, B=7 (Factor is input 0)
                mix.inputs[6].default_value = (lin[0], lin[1], lin[2], 1.0)
                mix.inputs[7].default_value = (lin2[0], lin2[1], lin2[2], 1.0)
                try:
                    links.new(lw.outputs["Fresnel"], mix.inputs[0])
                except Exception:
                    pass
                links.new(mix.outputs[2], b.inputs["Base Color"])
            except Exception:
                set_in(b, "Base Color", (lin[0], lin[1], lin[2], 1.0))
            # subtle sheen to reinforce the second colour at grazing angles
            for cand in ("Sheen Weight", "Sheen"):
                try:
                    b.inputs[cand].default_value = 1.0 if ptype == "pearl" else 0.4
                    break
                except Exception:
                    pass
            for cand in ("Sheen Tint",):
                try:
                    b.inputs[cand].default_value = (lin2[0], lin2[1], lin2[2], 1.0)
                except Exception:
                    pass
        else:
            set_in(b, "Base Color", (lin[0], lin[1], lin[2], 1.0))
        set_in(b, "Metallic", metallic)
        set_in(b, "Roughness", roughness)
        set_in(b, ["Coat Weight", "Clearcoat"], clearcoat)
        # sharp glossy coat (preview uses ~0.016 min roughness) + stronger coat Fresnel (F0 ~0.07)
        set_in(b, ["Coat Roughness", "Clearcoat Roughness"], max(0.012, float(spec.get("clearcoatRoughness", 0.06)) * 0.45))
        set_in(b, "IOR", 1.55)
        for _cand in ("Coat IOR", "Clearcoat IOR"):
            try:
                b.inputs[_cand].default_value = 1.72
                break
            except Exception:
                pass
        mat.diffuse_color = (lin[0], lin[1], lin[2], 1.0)
        mat.metallic = metallic
        mat.roughness = roughness
        flake = float(spec.get("paintFlake") or 0.0)
        if flake > 0.01 and ptype in ("metallic", "pearl", "chameleon"):
            try:
                tc = nodes.new("ShaderNodeTexCoord")
                vor = nodes.new("ShaderNodeTexVoronoi")
                vor.inputs["Scale"].default_value = 78.0 + float(spec.get("paintFlakeSize") or 6.0) * 7.0
                links.new(tc.outputs["Object"], vor.inputs["Vector"])
                bump = nodes.new("ShaderNodeBump")
                bump.inputs["Strength"].default_value = min(0.34, 0.06 + flake * 0.2)
                bump.inputs["Distance"].default_value = 0.0015
                links.new(vor.outputs["Distance"], bump.inputs["Height"])
                links.new(bump.outputs["Normal"], b.inputs["Normal"])
            except Exception as e:
                print("[garage] paint flake nodes warning:", e, flush=True)
        mat["paint_color"] = str(pcolor)
        mat["paint_type"] = str(ptype)
        if ptype in ("pearl", "chameleon"):
            mat["paint_color2"] = str(spec.get("paintColor2") or "#ffffff")
        return mat

    if kind == "glass":
        # Tint/opacity are baked by the server from TEX_Glass_Mask channels (UV1) +
        # MAT_Glass props (Frame / Line / Back / Front colors and opacities).
        # Custom glass colours are baked *per mask channel* into glassTint (G = front lamp glass,
        # B = rear lamp glass, R + clear = windows/frames) with the glassAlpha map untouched, so
        # the tint texture is always used; a flat colour is only a fallback if no bake exists.
        # Glass textures sample the second UV set (UVMap.001) — spec.uv maps them to channel 1.
        custom_hex = spec.get("glassColor")
        ga = tex_node("glassAlpha", non_color=True, label="Glass opacity (UV1)")
        c = spec.get("baseColor", [0.109, 0.141, 0.162])
        tint = tex_node("glassTint", label="Glass tint (UV1)")
        if tint:
            links.new(tint.outputs["Color"], b.inputs["Base Color"])
            if custom_hex:
                mat["glass_custom_color"] = str(custom_hex)
        elif custom_hex:
            lin = hex_to_linear(custom_hex)
            set_in(b, "Base Color", (float(lin[0]), float(lin[1]), float(lin[2]), 1.0))
            mat["glass_custom_color"] = str(custom_hex)
            c = [float(lin[0]), float(lin[1]), float(lin[2])]
        else:
            set_in(b, "Base Color", (c[0], c[1], c[2], 1.0))
        if ga:
            links.new(ga.outputs["Color"], b.inputs["Alpha"])
        else:
            set_in(b, "Alpha", float(spec.get("opacity", 0.30)))
        set_in(b, "Metallic", 0.0)
        set_in(b, "Roughness", float(spec.get("roughness", 0.04)))
        set_in(b, "IOR", 1.5)
        set_in(b, ["Coat Weight", "Clearcoat"], 1.0)
        set_in(b, ["Coat Roughness", "Clearcoat Roughness"], 0.03)
        gtop = tex_node("normal", non_color=True, label="Glass normal (UV1)")
        if gtop:
            nm = nodes.new("ShaderNodeNormalMap")
            nm.inputs["Strength"].default_value = 0.8
            links.new(gtop.outputs["Color"], nm.inputs["Color"])
            links.new(nm.outputs["Normal"], b.inputs["Normal"])
        mat.use_backface_culling = False
        try:
            mat.surface_render_method = "BLENDED"
        except Exception:
            pass
        try:
            mat.blend_method = "BLEND"
        except Exception:
            pass
        mat.diffuse_color = (c[0], c[1], c[2], 0.35)
        mat.metallic = 0.0
        mat.roughness = float(spec.get("roughness", 0.04))
        return mat

    if kind == "light":
        d = tex_node("diffuse", label="Light base (D)")
        if d:
            links.new(d.outputs["Color"], b.inputs["Base Color"])
            links.new(d.outputs["Alpha"], b.inputs["Alpha"])
        else:
            c = spec.get("baseColor", [0.9, 0.92, 0.96])
            set_in(b, "Base Color", (c[0], c[1], c[2], 1.0))
        ln = tex_node("normal", non_color=True, label="Light normal")
        if ln:
            nm = nodes.new("ShaderNodeNormalMap")
            nm.inputs["Strength"].default_value = 0.85
            links.new(ln.outputs["Color"], nm.inputs["Color"])
            links.new(nm.outputs["Normal"], b.inputs["Normal"])
        if not (wire_arm(tex_node("arm", non_color=True, label="Light ARM")) if spec.get("useArm", True) else False):
            set_in(b, "Metallic", float(spec.get("metallic", 0.0)))
            set_in(b, "Roughness", float(spec.get("roughness", 0.2)))
        # Combined emissive = ExtraColor * LightMask.R (built by the server); only lit LED areas glow
        e = tex_node("emissive", label="Light emission (On_D x Mask.R)")
        if e:
            links.new(e.outputs["Color"], b.inputs["Emission Color"])
        set_in(b, "Emission Strength", float(spec.get("emissiveStrength", 1.6)))
        mat.use_backface_culling = False
        try:
            mat.surface_render_method = "DITHERED"
        except Exception:
            pass
        mat.diffuse_color = (0.95, 0.95, 0.9, 1)
        return mat

    if kind == "alpha":
        d = tex_node("diffuse")
        if d:
            links.new(d.outputs["Color"], b.inputs["Base Color"])
            gt = nodes.new("ShaderNodeMath")
            gt.operation = "GREATER_THAN"
            gt.inputs[1].default_value = 0.35
            links.new(d.outputs["Alpha"], gt.inputs[0])
            links.new(gt.outputs[0], b.inputs["Alpha"])
        else:
            set_in(b, "Alpha", 0.0)
        set_in(b, "Metallic", float(spec.get("metallic", 0.1)))
        set_in(b, "Roughness", float(spec.get("roughness", 0.55)))
        # Alpha sheets can also carry a pre-tiled normal map (TEX_Alpha_xx_N etc.)
        an = tex_node("normal", non_color=True, label="Alpha normal (pre-tiled)")
        if an:
            nm = nodes.new("ShaderNodeNormalMap")
            nm.inputs["Strength"].default_value = 0.85
            links.new(an.outputs["Color"], nm.inputs["Color"])
            links.new(nm.outputs["Normal"], b.inputs["Normal"])
        if spec.get("alphaTile"):
            mat["alpha_tile"] = "%sx%s @%spx" % (spec["alphaTile"].get("tiles"), spec["alphaTile"].get("tiles"), spec["alphaTile"].get("size"))
        mat.use_backface_culling = False
        try:
            mat.surface_render_method = "DITHERED"
        except Exception:
            pass
        try:
            mat.blend_method = "CLIP"
            mat.alpha_threshold = 0.35
        except Exception:
            pass
        mat.diffuse_color = (0.3, 0.3, 0.32, 1)
        return mat

    # ---- detail / wheel / carbon (base PBR) --------------------------------
    if kind == "carbon":
        cuv = int(uv_map_spec.get("carbonBase", 2) or 0)
        cb = tex_node("carbonBase", non_color=False, label="Carbon base (UV%d)" % cuv, uv_channel=cuv, fixed_file=files.get("carbonBase"))
        if not cb and files.get("carbon"):
            tile = spec.get("carbonTile") or [1.0, 1.0]
            cb = tex_node("carbon", label="Carbon weave (UV%d)" % cuv, uv_channel=cuv, mapping_scale=tile, fixed_file=files.get("carbon"))
        if cb:
            links.new(cb.outputs["Color"], b.inputs["Base Color"])
        else:
            set_in(b, "Base Color", base4)
        cn = tex_node("carbonNormal", non_color=True, label="Carbon weave normal (UV%d)" % cuv, uv_channel=cuv,
                      mapping_scale=(spec.get("carbonTile") or [1.0, 1.0]), fixed_file=files.get("carbonNormal"))
        if cn:
            try:
                nmc = nodes.new("ShaderNodeNormalMap")
                nmc.inputs["Strength"].default_value = 0.85
                links.new(cn.outputs["Color"], nmc.inputs["Color"])
                links.new(nmc.outputs["Normal"], b.inputs["Normal"])
            except Exception as e:
                print("[garage] carbon normal warning:", e, flush=True)
        cr = tex_node("carbonRough", non_color=True, label="Carbon roughness (UV2)")
        if cr:
            links.new(cr.outputs["Color"], b.inputs["Roughness"])
        else:
            set_in(b, "Roughness", float(spec.get("roughness", 0.32)))
        cm = tex_node("carbonMetal", non_color=True, label="Carbon metallic (UV2)")
        if cm:
            links.new(cm.outputs["Color"], b.inputs["Metallic"])
        else:
            set_in(b, "Metallic", float(spec.get("metallic", 0.5)))
        set_in(b, ["Coat Weight", "Clearcoat"], float(spec.get("clearcoat", 0.55)))
        set_in(b, ["Coat Roughness", "Clearcoat Roughness"], float(spec.get("clearcoatRoughness", 0.22)))
        mat.diffuse_color = (0.085, 0.09, 0.1, 1.0)
        mat.metallic = float(spec.get("metallic", 0.5))
        mat.roughness = float(spec.get("roughness", 0.32))
        return mat

    d = tex_node("diffuse")
    if d:
        links.new(d.outputs["Color"], b.inputs["Base Color"])
    else:
        set_in(b, "Base Color", base4)
    n = tex_node("normal", non_color=True)
    if n:
        nm = nodes.new("ShaderNodeNormalMap")
        nm.inputs["Strength"].default_value = 0.85
        links.new(n.outputs["Color"], nm.inputs["Color"])
        links.new(nm.outputs["Normal"], b.inputs["Normal"])
    arm = tex_node("arm", non_color=True)
    if not (arm and spec.get("useArm", True) and wire_arm(arm)):
        set_in(b, "Metallic", float(spec.get("metallic", 0.3)))
        set_in(b, "Roughness", float(spec.get("roughness", 0.5)))
    if files.get("emissive"):
        ie = tex_node("emissive", label="Interior emission (Details_D x ARM.R)")
        if ie:
            links.new(ie.outputs["Color"], b.inputs["Emission Color"])
            set_in(b, "Emission Strength", float(spec.get("emissiveStrength", 2.4)))
    mat.diffuse_color = (base[0], base[1], base[2], 1.0)
    mat.metallic = float(spec.get("metallic", 0.3))
    mat.roughness = float(spec.get("roughness", 0.5))
    return mat


MISSING_MAT_NAMES = set()


def get_material(orig_name, plan_materials):
    key = orig_name or "MAT_Unknown"
    base = re.sub(r"\.\d{3}$", "", key)
    if base in MATS:
        return MATS[base]
    # glTF importer suffixes can be .001 / .002 ...; strip repeatedly and also try raw key
    spec = plan_materials.get(base) or plan_materials.get(key)
    if spec is None:
        alt = re.sub(r"\.\d+$", "", key)
        spec = plan_materials.get(alt)
        base = alt
    if spec is None:
        MISSING_MAT_NAMES.add(base)
    mat = build_material(base, spec)
    MATS[base] = mat
    return mat


# ---------------------------------------------------------------------------
# glTF part importing
# ---------------------------------------------------------------------------
_import_counter = 0


def prune_wing_components(me, rule):
    """Delete connected shells lying completely inside the embedded-wing box (glTF car frame).

    Mesh local coordinates after Blender's glTF import are C_CONV * glTF: x stays x (forward),
    glTF y (up) becomes local z, glTF z becomes local -y.  Vertices are welded by rounded
    position so duplicated seam corners still form one shell.
    """
    if not rule:
        return
    xmax = float(rule.get("xMax", -1.55))
    ymin = float(rule.get("yMin", 0.62))   # glTF y (up)  -> local z
    ymax = float(rule.get("yMax", 0.85))
    bm = bmesh.new()
    bm.from_mesh(me)
    bm.verts.ensure_lookup_table()
    weld = {}
    vid = {}
    for v in bm.verts:
        c = v.co
        k = (round(c.x, 4), round(c.y, 4), round(c.z, 4))
        i = weld.get(k)
        if i is None:
            i = len(weld)
            weld[k] = i
        vid[v.index] = i
    par = list(range(len(weld)))

    def find(x):
        while par[x] != x:
            par[x] = par[par[x]]
            x = par[x]
        return x

    for e in bm.edges:
        a, b = find(vid[e.verts[0].index]), find(vid[e.verts[1].index])
        if a != b:
            par[a] = b
    x1 = {}
    z0 = {}
    z1 = {}
    for v in bm.verts:
        r = find(vid[v.index])
        c = v.co
        x1[r] = max(x1.get(r, -1e9), c.x)
        z0[r] = min(z0.get(r, 1e9), c.z)
        z1[r] = max(z1.get(r, -1e9), c.z)
    wing = {r for r in x1 if x1[r] < xmax and z0[r] > ymin and z1[r] > ymax}
    if wing:
        kill = [v for v in bm.verts if find(vid[v.index]) in wing]
        bmesh.ops.delete(bm, geom=kill, context="VERTS")
        bm.to_mesh(me)
        me.update()
    bm.free()


def import_gltf_meshes(path, plan_materials, extra_matrix=None, bind_bone=None, prune_wing=None,
                      glass_cat=None, mat_map=None):
    """Import a part glTF, bake world transforms into clean, armature-free mesh objects.

    ``extra_matrix`` (Blender-space, see gltf_mount_matrix) is applied on top of the node
    transform before baking — used to mount local-origin wings and common accessories.
    ``bind_bone`` replaces the skin weights with 100% weight on that CAR_Rig bone (rigid mount).
    ``prune_wing`` drops shells baked inside the rear kit mesh that belong to the stock wing
    (Zonda Cinque) when the spoiler slot hides / replaces it.
    Glass materials automatically switch to the ``<mat>__custom`` variant when the plan carries
    one (mask-channel baked tint), and ``mat_map`` remaps material names for accessory variants
    such as license plates with a selected ``<mat>__pt`` face texture.
    """
    global _import_counter
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=str(path))
    bpy.context.view_layer.update()
    new = [o for o in bpy.data.objects if o not in before]
    meshes = [o for o in new if o.type == "MESH"]
    out = []
    for o in meshes:
        # Blender's glTF importer may add helper/bone-shape meshes with no material slots.
        if len(o.data.materials) == 0 and not o.data.polygons:
            continue
        if len(o.data.materials) == 0:
            continue
        mw = R_BAKE @ ((extra_matrix @ o.matrix_world.copy()) if extra_matrix is not None else o.matrix_world.copy())
        mat_names = [m.name if m else None for m in o.data.materials]
        # capture skin vertex groups before detaching
        vgroups = [g.name for g in o.vertex_groups]
        for m in list(o.modifiers):
            o.modifiers.remove(m)
        o.parent = None
        me = o.data.copy()
        o.data = me
        if prune_wing:
            try:
                prune_wing_components(me, prune_wing)
            except Exception:
                traceback.print_exc()
        me.transform(mw)
        o.matrix_world = Matrix.Identity(4)
        if bind_bone:
            # rigid mount: ignore the stub skin and weight everything to the mount bone
            for g_ in list(o.vertex_groups):
                o.vertex_groups.remove(g_)
            vg_ = o.vertex_groups.new(name=bind_bone)
            vg_.add(list(range(len(me.vertices))), 1.0, "REPLACE")
        # canonical UV layer names so shared materials can address UV0/UV1/UV2 via UV Map nodes
        for li, layer in enumerate(me.uv_layers):
            layer.name = "UVMap" if li == 0 else "UVMap.%03d" % li
        # replace material slots IN PLACE to preserve polygon material_index values
        for i, mn in enumerate(mat_names):
            base_mn = re.sub(r"\.\d{3}$", "", mn or "")
            if mat_map and base_mn in mat_map:
                base_mn = mat_map[base_mn]
            newmat = None
            vkey = "%s__custom" % base_mn
            if (plan_materials.get(vkey) or {}).get("glassColors"):
                newmat = get_material(vkey, plan_materials)
            if newmat is None:
                newmat = get_material(base_mn or mn, plan_materials)
            if i < len(me.materials):
                me.materials[i] = newmat
            else:
                me.materials.append(newmat)
        out.append({"obj": o, "mats": mat_names, "vgroups": vgroups})
    kept = {item["obj"] for item in out}
    for o in new:
        if o not in kept:
            try:
                bpy.data.objects.remove(o, do_unlink=True)
            except Exception:
                pass
    _import_counter += 1
    return out


def clear_vgroups(obj):
    for g in list(obj.vertex_groups):
        obj.vertex_groups.remove(g)


def fit_tyre_mesh(obj, remap):
    """Remap tyre vertices so bead radius -> target rim radius and tread -> target outer radius.

    Mesh local axes in our Blender vehicle frame: X = wheel width, Y/Z = wheel radial plane.
    Mapping is linear in radius between the natural bead seat (b0) and natural tread (R0):
        rho' = r1 + (rho - b0) * (R1 - r1) / (R0 - b0)
    This keeps the inner bead locked to the rim for *any* rim diameter / aspect ratio combo.
    """
    b0 = float(remap["innerNatural"])
    R0 = float(remap["outerNatural"])
    r1 = float(remap["innerTarget"])
    R1 = float(remap["outerTarget"])
    ws = float(remap.get("widthScale", 1.0))
    if R0 - b0 < 1e-5:
        return
    a = (R1 - r1) / (R0 - b0)
    b = r1 - a * b0
    me = obj.data
    for v in me.vertices:
        x, y, z = v.co
        rho = math.hypot(y, z)
        if rho > 1e-7:
            k = (a * rho + b) / rho
        else:
            k = a
        v.co = (x * ws, y * k, z * k)
    me.update()


# ---------------------------------------------------------------------------
# PSA animations
# ---------------------------------------------------------------------------
def read_psa_full(path):
    b = Path(path).read_bytes()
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
    return bones, keys, nb, frames


def psa_desired_local(rest_node, pos, quat, absolute, perm, signs):
    """PSA keyframe -> desired glTF local transform (relative to the parent node, glTF axes).

    Keys are local transforms relative to the parent in glTF/UE axes (cm).  A track is either a
    delta from the rest pose or an absolute local transform (e.g. SU7 rear wing / U9 lights).
    Rotation mapping from raw quaternion components:
        q_gltf = (signs[0]*raw[perm[0]], signs[1]*raw[perm[1]], signs[2]*raw[perm[2]], w)
    ``perm`` / ``signs`` come from the manifest (auto default + optional user override in the
    preview's animation correction panel).
    """
    # PSA delta space is Y-mirrored vs glTF: lateral = -UE Y (doors then translate outward).
    dp = Vector((pos[0] * 0.01, pos[2] * 0.01, -pos[1] * 0.01))
    x, y, z, w = quat
    rv = (x, y, z)
    v = (signs[0] * rv[perm[0]], signs[1] * rv[perm[1]], signs[2] * rv[perm[2]])
    dq = Quaternion((w, v[0], v[1], v[2]))
    if dq.magnitude > 1e-9:
        dq.normalize()
    else:
        dq = Quaternion((1.0, 0.0, 0.0, 0.0))
    if absolute:
        return Matrix.Translation(dp) @ dq.to_matrix().to_4x4()
    rt = rest_node.get("translation", [0.0, 0.0, 0.0])
    rq_raw = rest_node.get("rotation", [0.0, 0.0, 0.0, 1.0])
    rest_q = Quaternion((rq_raw[3], rq_raw[0], rq_raw[1], rq_raw[2]))
    if rest_q.magnitude > 1e-9:
        rest_q.normalize()
    q_total = dq @ rest_q
    q_total.normalize()
    return Matrix.Translation(Vector(rt) + dp) @ q_total.to_matrix().to_4x4()


def collect_anim_skeletons(plan, workspace, rig):
    """Rest-pose glTF hierarchies for every skeleton the rig drives.

    The root skeleton is scanned first, then each selected part glTF adds the skin joints that are
    not in the root skeleton yet (convertible soft-top meshes carry their own Soft_Body +
    ANC_Softtop_* skeleton).  Each hierarchy keeps its glTF parent/child structure, rest locals
    and rest world matrices so animation poses can be propagated exactly like the preview.
    """
    files, seen = [], set()
    root_rel = plan.get("rootGltf")
    if root_rel:
        files.append(root_rel)
        seen.add(root_rel)
    for p in (plan.get("parts") or []):
        rel = p.get("id")
        if rel and rel not in seen:
            seen.add(rel)
            files.append(rel)
    uncovered = set(b.name for b in rig.data.bones)
    out = []
    for rel in files:
        try:
            with open(workspace / rel, "r", encoding="utf-8") as f:
                j = json.load(f)
        except Exception:
            continue
        nodes, worlds, order = gltf_worlds(j)
        names = [n.get("name") or ("Node_%d" % i) for i, n in enumerate(nodes)]
        joints = [i for i in order if "mesh" not in nodes[i] and names[i] in uncovered]
        if not joints:
            continue
        par = {}
        for i, n in enumerate(nodes):
            for c in n.get("children", []):
                par[c] = i
        needed = set(joints)
        for ji in joints:
            q = par.get(ji)
            while q is not None and q not in needed:
                needed.add(q)
                q = par.get(q)
        ident = [[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0]]
        by_name = {}
        for ji in joints:
            if names[ji] not in by_name:
                by_name[names[ji]] = ji
        rec = {
            "rel": rel,
            "nodes": nodes,
            "names": names,
            "order": [i for i in order if i in needed],
            "par": [par.get(i) for i in range(len(nodes))],
            "local": [Matrix(node_local_matrix(n)) for n in nodes],
            "world": [Matrix(worlds.get(i, ident)) for i in range(len(nodes))],
            "by_name": by_name,
        }
        out.append(rec)
        uncovered -= set(by_name.keys())
    return out


def iter_fcurves(action):
    try:
        for layer in action.layers:
            for strip in layer.strips:
                for bag in strip.channelbags:
                    for fc in bag.fcurves:
                        yield fc
    except Exception:
        pass


def build_actions(rig, plan, workspace):
    anims = [a for a in plan.get("animations", []) if a.get("compatible", True)]
    if not anims:
        return []
    rig.animation_data_create()
    for pb in rig.pose.bones:
        pb.rotation_mode = "QUATERNION"
    sources = collect_anim_skeletons(plan, workspace, rig)
    bone_src = {}
    for rec in sources:
        for nm, idx in rec["by_name"].items():
            bone_src.setdefault(nm, (rec, idx))
    C = C_GLTF2BL
    Cinv = C_GLTF2BL.inverted()
    ident = Matrix.Identity(4)
    actions = []
    used_names = set()
    total = len(anims)
    for ai, a in enumerate(anims):
        psa = workspace / a["file"]
        if not psa.exists():
            continue
        bones, keys, nb, frames = read_psa_full(str(psa))
        if not nb or frames < 2:
            continue
        flip_rot = bool(a.get("flipRotation", False))
        rot_perm = list(a.get("rotPerm") or [0, 2, 1])
        rot_signs = list(a.get("rotSigns") or ([1, 1, 1] if flip_rot else [-1, -1, -1]))
        if sorted(rot_perm) != [0, 1, 2] or len(rot_signs) != 3:
            rot_perm, rot_signs = [0, 2, 1], ([1, 1, 1] if flip_rot else [-1, -1, -1])
        abs_bones = set(a.get("absoluteBones", []) or [])
        # per-side door axis fixes (same data as preview): doorSides + sideFixes
        side_fixes = a.get("sideFixes") if isinstance(a.get("sideFixes"), dict) else {}
        door_sides = a.get("doorSides") if isinstance(a.get("doorSides"), dict) else {}
        side_of_bone = {}
        for sk in ("L", "R"):
            for bn_ in (door_sides.get(sk) or []):
                side_of_bone[bn_] = sk
        # tracks per active bone (raw keys -> desired glTF local transforms)
        tracks = []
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
            bn = bones[bi]
            if not moved or bn not in rig.pose.bones or bn not in bone_src:
                continue
            rec, ni = bone_src[bn]
            node = rec["nodes"][ni]
            bn_perm, bn_signs = rot_perm, rot_signs
            sf = side_fixes.get(side_of_bone.get(bn, "")) if side_of_bone.get(bn) else None
            if isinstance(sf, dict) and sorted(sf.get("perm") or []) == [0, 1, 2] and len(sf.get("signs") or []) == 3:
                bn_perm, bn_signs = list(sf["perm"]), list(sf["signs"])
            is_abs = bn in abs_bones
            mats = []
            for fi in range(frames):
                off = (fi * nb + bi) * 32
                k = keys[off:off + 32]
                if len(k) < 32:
                    break
                pos = struct.unpack("<3f", k[:12])
                quat = struct.unpack("<4f", k[12:28])
                mats.append(psa_desired_local(node, pos, quat, is_abs, bn_perm, bn_signs))
            tracks.append({"bn": bn, "rec": rec, "idx": ni, "mats": mats})
        if not tracks:
            continue
        # per-bone rest frames (Blender bone rest matrices + skinning hierarchy records)
        infos = []
        for tr in tracks:
            bn = tr["bn"]
            db = rig.data.bones[bn]
            pb = rig.pose.bones[bn]
            rb = db.matrix_local.copy()
            pdb = db.parent
            rp = pdb.matrix_local.copy() if pdb is not None else ident
            if pdb is not None and pdb.name in bone_src:
                p_rec, p_idx = bone_src[pdb.name]
            else:
                p_rec, p_idx = None, None
            infos.append({
                "pb": pb, "bn": bn, "rec": tr["rec"], "idx": tr["idx"], "mats": tr["mats"],
                "rb": rb, "rb_inv": rb.inverted(), "rp": rp, "p_rec": p_rec, "p_idx": p_idx,
            })
        # reset pose
        for pb in rig.pose.bones:
            pb.location = (0.0, 0.0, 0.0)
            pb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
            pb.scale = (1.0, 1.0, 1.0)
            pb.matrix_basis = Matrix.Identity(4)
        aname = "ANIM_%s" % a["label"]
        base = aname
        n = 2
        while aname in used_names:
            aname = "%s_%d" % (base, n); n += 1
        used_names.add(aname)
        act = bpy.data.actions.new(aname)
        act.use_fake_user = True
        rig.animation_data.action = act
        prev_q = {}
        for fi in range(frames):
            # desired local transform for the bones this animation drives
            want = {}
            for info in infos:
                if fi < len(info["mats"]):
                    want[info["bn"]] = (info["rec"], info["mats"][fi])
            # propagate glTF world pose per skeleton (bones without a track keep their rest local)
            Wp = {}
            for rec in sources:
                wmap = {}
                for idx in rec["order"]:
                    nm = rec["names"][idx]
                    L = rec["local"][idx]
                    w = want.get(nm)
                    if w is not None and w[0] is rec:
                        L = w[1]
                    p = rec["par"][idx]
                    wmap[idx] = (wmap.get(p, ident) if p is not None else ident) @ L
                Wp[id(rec)] = wmap
            E_cache = {}

            def deform_of(rec, idx):
                key = (id(rec), idx)
                e = E_cache.get(key)
                if e is None:
                    # skinning-space deformation D = C * W' * W_rest^-1 * C^-1
                    e = C @ Wp[id(rec)][idx] @ rec["world"][idx].inverted() @ Cinv
                    E_cache[key] = e
                return e

            for info in infos:
                eb = deform_of(info["rec"], info["idx"])
                ep = deform_of(info["p_rec"], info["p_idx"]) if info["p_rec"] is not None else ident
                # pose matrix target = D_b * R_b ; Blender: P_b = P_p * R_p^-1 * R_b * basis
                basis = info["rb_inv"] @ ep.inverted() @ eb @ info["rb"]
                loc, q, _sca = basis.decompose()
                pq = prev_q.get(info["bn"])
                if pq is not None and q.dot(pq) < 0.0:
                    q.negate()
                prev_q[info["bn"]] = q.copy()
                pb = info["pb"]
                pb.location = loc
                pb.rotation_quaternion = q
                pb.keyframe_insert(data_path="location", frame=fi, group=pb.name)
                pb.keyframe_insert(data_path="rotation_quaternion", frame=fi, group=pb.name)
        for fc in iter_fcurves(act):
            for kp in fc.keyframe_points:
                kp.interpolation = "LINEAR"
        try:
            act.use_frame_range = True
            act.frame_start = 0
            act.frame_end = frames - 1
        except Exception:
            pass
        act["nfs_frames"] = frames
        act["nfs_fps"] = 30
        act["nfs_source"] = a["file"]
        act["nfs_label"] = a["label"]
        actions.append(act)
        log(64 + int(18 * (ai + 1) / max(1, total)), "烘焙动画 %s（%d 帧）" % (a["label"], frames))
    # choose a friendly default action: prefer door / base over big rear-wing cycle
    def score(act):
        lab = act.get("nfs_label", "")
        if "车门" in lab:
            return 0
        if "车身" in lab:
            return 1
        if "DRS" in lab:
            return 2
        if "尾翼" in lab:
            return 3
        return 4
    actions.sort(key=score)
    if actions:
        rig.animation_data.action = actions[0]
        for pb in rig.pose.bones:
            pb.matrix_basis = Matrix.Identity(4)
        bpy.context.scene.frame_set(0)
    return actions


# ---------------------------------------------------------------------------
# LOD generation
# ---------------------------------------------------------------------------
def make_lod(src_objs, level, ratio, coll):
    deps = bpy.context.evaluated_depsgraph_get()
    tmp_objs = []
    for src in src_objs:
        try:
            ev = src.evaluated_get(deps)
            me = bpy.data.meshes.new_from_object(ev, preserve_all_data_layers=True, depsgraph=deps)
            me.transform(src.matrix_world)
            ob = bpy.data.objects.new("_lodtmp_%d" % level, me)
            bpy.context.scene.collection.objects.link(ob)
            tmp_objs.append(ob)
        except Exception as e:
            print("[garage] lod copy failed for", src.name, e, flush=True)
    if not tmp_objs:
        return None
    target = tmp_objs[0]
    if len(tmp_objs) > 1:
        try:
            with bpy.context.temp_override(active_object=target, object=target,
                                           selected_objects=tmp_objs, selected_editable_objects=tmp_objs):
                bpy.ops.object.join()
        except Exception as e:
            print("[garage] join failed:", e, flush=True)
    target.name = "LOD%d" % level
    target.data.name = "LOD%d_Mesh" % level
    for c in list(target.users_collection):
        c.objects.unlink(target)
    coll.objects.link(target)
    # decimate + apply
    try:
        mod = target.modifiers.new("LOD_Decimate", "DECIMATE")
        mod.decimate_type = "COLLAPSE"
        mod.ratio = ratio
        mod.use_collapse_triangulate = True
        bpy.context.view_layer.update()
        with bpy.context.temp_override(active_object=target, object=target, selected_editable_objects=[target]):
            bpy.ops.object.modifier_apply(modifier=mod.name)
    except Exception as e:
        print("[garage] decimate apply failed:", e, flush=True)
    target["lod_level"] = level
    target["decimate_ratio"] = ratio
    target["note"] = "Auto-generated LOD from LOD0 (source archive ships LOD0 only)"
    return target


# ---------------------------------------------------------------------------
# Main build
# ---------------------------------------------------------------------------
def build(plan, blend_path):
    global PAINT_COLOR
    workspace = Path(plan["workspace"])
    materials = plan.get("materials", {})
    cfg = plan["config"]
    PAINT_COLOR = cfg.get("paint", "#ffffff")
    scene = bpy.context.scene
    scene.name = "NFS_Garage"
    scene.unit_settings.system = "METRIC"
    scene.unit_settings.scale_length = 1.0

    # --- armature -----------------------------------------------------------
    log(6, "构建车辆骨架…")
    rig = None
    bone_names = []
    if plan.get("rootGltf"):
        extra_skins = []
        _seen_skip = {plan["rootGltf"]}
        for p_ in (plan.get("parts") or []):
            rid_ = p_.get("id")
            if rid_ and rid_ not in _seen_skip:
                _seen_skip.add(rid_)
                extra_skins.append(workspace / rid_)
        rig, bone_names = build_armature(workspace / plan["rootGltf"], extra_skins)
    col_body = ensure_collection("01_外观套件")
    col_wheels = ensure_collection("02_轮组")
    col_rig = ensure_collection("04_骨架与动画")

    lod0_ext = []   # exterior objects used for LOD generation
    lod0_all = []
    part_stats = []

    # --- body parts ---------------------------------------------------------
    parts = plan.get("parts", [])
    for pi, p in enumerate(parts):
        path = workspace / p["id"]
        if not path.exists():
            print("[garage] missing part", path, flush=True)
            continue
        try:
            pm = p.get("mount") or {}
            pmm = gltf_mount_matrix(pm["matrix"]) if pm.get("matrix") else None
            pbind = pm.get("bone") if pm.get("type") == "bone" else None
            pw = p.get("pruneWing") if isinstance(p.get("pruneWing"), dict) else None
            imported = import_gltf_meshes(str(path), materials, extra_matrix=pmm, bind_bone=pbind,
                                          prune_wing=pw, glass_cat=p.get("glassCat"))
        except Exception as e:
            print("[garage] failed to import", p["id"], e, flush=True)
            traceback.print_exc()
            continue
        prefix = PART_SLOT_PREFIX.get(p["slot"], p["slotLabel"])
        stem = Path(p["id"]).stem
        for oi, item in enumerate(imported):
            o = item["obj"]
            suffix = "" if len(imported) == 1 else "_%d" % (oi + 1)
            o.name = "%s_%s%s" % (prefix, stem, suffix)
            move_to_collection(o, col_body)
            if rig is not None:
                o.parent = rig
                o.matrix_parent_inverse = Matrix.Identity(4)
                o.matrix_world = Matrix.Identity(4)
                mod = o.modifiers.new("Armature", "ARMATURE")
                mod.object = rig
                mod.use_vertex_groups = True
            lod0_all.append(o)
            if p["slot"] in ("base", "front_kit", "rear_kit", "hood", "spoiler"):
                lod0_ext.append(o)
        part_stats.append({"slot": p["slot"], "name": stem, "label": p["label"]})
        log(10 + int(30 * (pi + 1) / max(1, len(parts))), "导入 %s（%s）" % (p["slotLabel"], p["label"]))

    # --- mounted accessories: universal spoiler (rear-kit Spoiler socket) + license plates ---
    accessibility_stats = []
    for ai, a in enumerate(plan.get("accessories", []) or []):
        apath = workspace / a["id"]
        if not apath.exists():
            print("[garage] missing accessory", apath, flush=True)
            continue
        try:
            amm = gltf_mount_matrix(a["matrix"]) if a.get("matrix") else None
            imported = import_gltf_meshes(str(apath), materials, extra_matrix=amm,
                                          mat_map=a.get("materialMap"))
        except Exception as e:
            print("[garage] accessory import failed", a.get("id"), e, flush=True)
            traceback.print_exc()
            continue
        role = a.get("role", "accessory")
        prefix = {"spoiler": "通用尾翼", "plate_front": "前车牌", "plate_rear": "后车牌"}.get(role, "配件")
        stem = Path(a["id"]).stem
        for oi, item in enumerate(imported):
            o = item["obj"]
            clear_vgroups(o)  # rigid accessory: fixed at its mount, no skin deformation
            o.name = "%s_%s%s" % (prefix, stem, "" if len(imported) == 1 else "_%d" % (oi + 1))
            move_to_collection(o, col_body)
            if rig is not None:
                o.parent = rig
                o.matrix_parent_inverse = Matrix.Identity(4)
                o.matrix_world = Matrix.Identity(4)
            lod0_all.append(o)
            if role == "spoiler":
                lod0_ext.append(o)
        accessibility_stats.append({"role": role, "label": a.get("label", role), "id": a["id"]})
        log(40, "安装配件 %s" % a.get("label", role))

    # --- wheels -------------------------------------------------------------
    wheels_plan = plan.get("wheels")
    wheel_objs = []
    if wheels_plan:
        templates = {}

        def get_template(rel):
            if rel in templates:
                return templates[rel]
            p = workspace / rel
            if not p.exists():
                templates[rel] = []
                return []
            try:
                imported = import_gltf_meshes(str(p), materials)
            except Exception as e:
                print("[garage] wheel import failed", rel, e, flush=True)
                imported = []
            for item in imported:
                clear_vgroups(item["obj"])
            templates[rel] = imported
            return imported

        corners = wheels_plan["corners"]
        order = [("brake", "D_Brake"), ("disk", "D_Disk"), ("hub", "D_Rim"), ("tyre", "D_Tyre")]
        total_steps = len(corners) * len(order)
        step = 0
        for corner in ("FL", "FR", "RL", "RR"):
            cp = corners[corner]
            side = corner[1]          # corner = FL / FR / RL / RR: [0]=axle, [1]=side
            idx = "01" if corner[0] == "F" else "02"
            for comp, bone_prefix in order:
                step += 1
                info = cp.get(comp)
                if not info or not info.get("path"):
                    continue
                # brake + disk use their own lateral offset center; hub + tyre use the hub center
                comp_center = cp.get("brakeCenter") if comp in ("brake", "disk") else cp.get("center")
                if not comp_center:
                    comp_center = cp["center"]
                center = gltf_point_to_bl(comp_center)
                rel = info["path"]
                gs = info.get("scale", [1, 1, 1])
                # glTF local (x,y radial, z width) -> Blender local (x width, y/z radial)
                bs = (float(gs[2]), float(gs[0]), float(gs[1]))
                remap = info.get("remap") if comp == "tyre" else None
                if remap:
                    bs = (1.0, 1.0, 1.0)  # remap already carries target radius and width
                bone_name = "%s_%s_%s" % (bone_prefix, side, idx)
                for item in get_template(rel):
                    src = item["obj"]
                    o = src.copy()
                    if remap:
                        o.data = src.data.copy()  # fitted tyre geometry is unique per corner
                        fit_tyre_mesh(o, remap)
                    else:
                        o.data = src.data  # other wheel parts share geometry between corners
                    o.name = "%s_%s_%02d" % (corner, rel.split("/")[-1].replace(".gltf", ""), step)
                    col_wheels.objects.link(o)
                    desired = Matrix.Translation(center) @ Matrix.Diagonal((bs[0], bs[1], bs[2], 1.0))
                    if rig is not None and bone_name in rig.pose.bones:
                        o.parent = rig
                        o.parent_type = "BONE"
                        o.parent_bone = bone_name
                        bpy.context.view_layer.update()
                        o.matrix_world = desired
                    else:
                        o.parent = None
                        o.matrix_world = desired
                    wheel_objs.append(o)
                    lod0_ext.append(o)
                    lod0_all.append(o)
            log(40 + int(10 * step / max(1, total_steps)), "安装轮组（%s）" % corner)

    # hide templates (not linked to scene)
    for items in ([] if not wheels_plan else templates.values()):
        for item in items:
            try:
                bpy.data.objects.remove(item["obj"], do_unlink=True)
            except Exception:
                pass

    # --- natural resting pose (auto ground / front-rear ride height) --------
    # Wheels stay on the stock hub bone positions (+ per-axle suspension offsets) and the whole
    # car is seated on the ground through its four tyre contacts: plan["carPose"] is the rigid
    # pose (glTF frame quaternion + translation) that makes the tyre contact plane horizontal
    # at z = 0 (bigger rear tyres pitch the tail up, front/rear ride differences tilt the body).
    # With 自动贴地 off the pose is solved from the stock tyre radii, so scaled tyres simply dip
    # below / float above z = 0.  Parts and wheels are parented to the rig (rigidly or via
    # bones), so transforming the rig object moves everything together; cars without an
    # armature are transformed object by object instead.
    M_bl = plan_pose_matrix(plan)
    identity4 = Matrix.Identity(4)
    pose_diff = max(abs(M_bl[i][j] - identity4[i][j]) for i in range(4) for j in range(4))
    if pose_diff > 1e-7:
        bpy.context.view_layer.update()
        if rig is not None:
            rig.matrix_world = M_bl @ rig.matrix_world
        else:
            for o in lod0_all:
                o.matrix_world = M_bl @ o.matrix_world
        bpy.context.view_layer.update()

    # --- LODs ---------------------------------------------------------------
    lods = int(plan.get("options", {}).get("lods", 4))
    lods = clampf(lods, 1, 5)
    lod_objs = []
    if lods > 1 and lod0_ext:
        col_lod = ensure_collection("03_LOD（自动生成·默认隐藏）")
        bpy.context.view_layer.update()
        for level in range(1, lods):
            log(52 + int(8 * level / max(1, lods - 1)), "生成 LOD%d…" % level)
            ratio = LOD_RATIOS.get(level, 0.05)
            ob = make_lod(lod0_ext, level, ratio, col_lod)
            if ob:
                lod_objs.append(ob)
        try:
            col_lod.hide_render = True
            col_lod.hide_viewport = True
        except Exception:
            for ob in lod_objs:
                ob.hide_render = True
                try:
                    ob.hide_set(True)
                except Exception:
                    pass

    # --- animations ---------------------------------------------------------
    actions = []
    if rig is not None:
        log(62, "读取并烘焙 PSA 动画…")
        actions = build_actions(rig, plan, workspace)
    scene.frame_start = 0
    scene.frame_end = max([int(a.get("nfs_frames", 60)) for a in actions] or [60]) - 1
    scene.render.fps = 30

    # --- camera / lights / world -------------------------------------------
    log(86, "布置展示灯光与相机…")
    setup_stage(scene, lod0_all, plan)
    apply_export_steer(plan, rig, wheel_objs)

    # --- metadata, README, save --------------------------------------------
    info = [
        "NFS GARAGE — %s" % plan["car"]["name"],
        "生成时间: %s" % plan.get("createdAt", ""),
        "配装: %s" % plan.get("summary", ""),
        "",
        "集合说明:",
        "  01_外观套件  — 当前配装的 LOD0 外观件（保留骨骼权重，可随骨架动画变形）",
        "  02_轮组      — 轮毂 / 轮胎 / 刹车盘 / 卡钳，已按配装缩放并绑定到对应轮位骨骼",
        "  03_LOD       — LOD1..%d 自动减面版本（默认隐藏，点击集合眼睛图标即可查看）" % max(1, lods - 1),
        "  04_骨架与动画 — CAR_Rig 及全部 Action（在 Dope Sheet → Action Editor 里切换）",
        "",
        "说明: 原始资源只提供 LOD0 网格，props.txt 里的 LODInfo 仅为引擎元数据；",
        "      这里的 LOD1+ 是由 LOD0 通过 Decimate 自动生成的简化版本。",
        "动画: 共 %d 个 Action，帧率 30fps。当前激活动作: %s" % (
            len(actions), actions[0].name if actions else "无"),
        "",
        "配装来源: NFS Garage 本地工具 · 资源版权归原游戏及厂商所有，仅供学习交流。",
    ]
    txt = bpy.data.texts.new("README_使用说明")
    txt.write("\n".join(info))
    scene["nfs_car"] = plan["car"]["name"]
    scene["nfs_summary"] = plan.get("summary", "")
    scene["nfs_paint"] = PAINT_COLOR
    scene["nfs_lods_generated"] = len(lod_objs)
    scene["nfs_lod_note"] = "LOD1+ auto-generated from LOD0 (Decimate); archive ships LOD0 only"
    if rig is not None:
        rig["nfs_actions"] = ", ".join(a.name for a in actions)
        rig["nfs_wheel_scale_note"] = "Wheel meshes are bone-parented and scaled; edit their Object Scale if needed."

    # Save (no pack_all needed: images were packed on load, but pack again to be safe)
    # Drop leftover importer datablocks and restore clean base names (MAT_X instead of MAT_X.001).
    # Orphan meshes from the glTF importer still reference the importer's own materials, so
    # remove them first; otherwise those materials keep users > 0 and occupy the clean names.
    try:
        for me in list(bpy.data.meshes):
            if me.users == 0:
                bpy.data.meshes.remove(me)
        for im in list(bpy.data.images):
            if im.users == 0 and im.name not in ("Render Result", "Viewer Node"):
                bpy.data.images.remove(im)
        used_mats = {m for m in MATS.values()}
        for m in list(bpy.data.materials):
            if m.users == 0 and m not in used_mats and m.name != "GroundStudio":
                bpy.data.materials.remove(m)
        for base, mat in MATS.items():
            cur = bpy.data.materials.get(base)
            if cur is not None and cur is not mat and cur.users == 0:
                bpy.data.materials.remove(cur)
                cur = None
            if mat.name != base and cur is None:
                mat.name = base
    except Exception as e:
        print("[garage] material cleanup warning:", e, flush=True)
    try:
        # Material textures are packed as they are loaded (get_image -> img.pack()).
        # Pack only small unpacked images here; keep huge custom HDRI/EXR environments external so the .blend opens fast.
        for img in bpy.data.images:
            try:
                if img.packed_file or img.source != "FILE" or not img.filepath:
                    continue
                if img.filepath.lower().endswith((".exr", ".hdr")):
                    continue
                if img.size[0] and img.size[0] * img.size[1] <= 4096 * 4096:
                    img.pack()
            except Exception:
                pass
    except Exception as e:
        print("[garage] pack warning:", e, flush=True)
    os.makedirs(os.path.dirname(blend_path), exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(blend_path), compress=True, relative_remap=True)

    tris = 0
    for o in lod0_all:
        if o.type == "MESH":
            tris += sum(max(0, len(p.vertices) - 2) for p in o.data.polygons)
    result = {
        "blend": str(blend_path), "parts": len(part_stats), "wheels": len(wheel_objs),
        "objects": len(lod0_all), "materials": len(bpy.data.materials), "missingMaterials": MISSING_MAT_COUNT,
        "animations": [a.name for a in actions], "lods": ["LOD0"] + ["LOD%d" % o["lod_level"] for o in lod_objs],
        "lodTris": {o.name: len(o.data.polygons) for o in lod_objs}, "lod0Tris": tris,
        "bones": len(bone_names), "paint": PAINT_COLOR, "packedImages": len([i for i in bpy.data.images if i.packed_file]),
        "missingMaterialNames": sorted(MISSING_MAT_NAMES),
    }
    print("[garage-result] " + json.dumps(result, ensure_ascii=False), flush=True)
    log(98, "工程已保存: %s" % blend_path)
    return result


def add_fixture_reference_empties(plan):
    """Create a dedicated collection of Empties preserving fixture transforms.

    Includes head / tail / reverse light anchors, underglow anchors and exhaust ports
    (including user-defined redundant exhaust slots), regardless of the includeScene option.
    Each Empty keeps the full location / rotation / scale decomposed from the fixture matrix,
    plus the original glTF-space matrix and role as custom properties.
    """
    fx = (plan or {}).get("fixtures") or {}
    if not isinstance(fx, dict):
        return
    M_pose = plan_pose_matrix(plan)
    groups = [
        ("head", "头灯位置"),
        ("tail", "尾灯位置"),
        ("reverse", "倒车灯位置"),
        ("underglow", "底盘灯位置"),
        ("exhaust", "排气口位置"),
    ]
    col = None
    for key, label in groups:
        items = fx.get(key) or []
        if not isinstance(items, list):
            continue
        for i, e in enumerate(items):
            if not isinstance(e, dict):
                continue
            mtx = e.get("matrix")
            if not (isinstance(mtx, (list, tuple)) and len(mtx) >= 16):
                continue
            if col is None:
                col = ensure_collection("06_位置参考（空物体）")
            emp = bpy.data.objects.new("%s_%02d" % (label, i + 1), None)
            emp.empty_display_type = "PLAIN_AXES"
            emp.empty_display_size = 0.12
            try:
                gm = Matrix([[float(mtx[c * 4 + r]) for c in range(4)] for r in range(4)])
                mb = M_pose @ C_GLTF2BL @ gm @ C_GLTF2BL.inverted()
                loc, rot, sca = mb.decompose()
                emp.location = loc
                emp.rotation_mode = "QUATERNION"
                emp.rotation_quaternion = rot
                emp.scale = sca
            except Exception as ex:
                try:
                    emp.location = gltf_point_to_bl([mtx[12], mtx[13], mtx[14]])
                except Exception:
                    pass
                print("[garage] fixture empty transform warning:", ex, flush=True)
            try:
                emp["garage_role"] = key
                emp["garage_fixture_name"] = str(e.get("name") or "")
                emp["garage_gltf_matrix"] = [float(x) for x in mtx[:16]]
                src = (fx.get("sources") or {}).get(key)
                if src:
                    emp["garage_source"] = str(src)
                if key == "exhaust":
                    emp["garage_custom"] = "CustomExhaust_" in str(e.get("name") or "")
            except Exception:
                pass
            col.objects.link(emp)


def setup_stage(scene, objs, plan=None):
    # compute bounds
    mn = Vector((1e9, 1e9, 1e9))
    mx = Vector((-1e9, -1e9, -1e9))
    for o in objs:
        if o.type != "MESH":
            continue
        for c in o.bound_box:
            w = o.matrix_world @ Vector(c)
            mn.x, mn.y, mn.z = min(mn.x, w.x), min(mn.y, w.y), min(mn.z, w.z)
            mx.x, mx.y, mx.z = max(mx.x, w.x), max(mx.y, w.y), max(mx.z, w.z)
    if mn.x > 1e8:
        mn, mx = Vector((-1, -2, 0)), Vector((1, 2, 1.2))
    center = (mn + mx) * 0.5
    size = mx - mn
    radius = max(size.x, size.y, size.z, 1.0)

    # Fixture / hardware reference empties in their own collection (independent of includeScene).
    try:
        add_fixture_reference_empties(plan)
    except Exception as e:
        print("[garage] fixture reference empties warning:", e, flush=True)

    # World
    world = bpy.data.worlds.new("Garage_World")
    world.use_nodes = True
    wnt = world.node_tree
    wnodes, wlinks = wnt.nodes, wnt.links
    for n in list(wnodes):
        if n.type not in ("OUTPUT_WORLD",):
            wnodes.remove(n)
    wout = next((n for n in wnodes if n.type == "OUTPUT_WORLD"), None) or wnodes.new("ShaderNodeOutputWorld")
    bg_cam = wnodes.new("ShaderNodeBackground")
    bg_cam.inputs[0].default_value = (0.010, 0.012, 0.016, 1.0)
    bg_cam.inputs[1].default_value = 1.0
    bg_env = wnodes.new("ShaderNodeBackground")
    bg_env.inputs[0].default_value = (0.38, 0.41, 0.47, 1.0)
    bg_env.inputs[1].default_value = 0.75
    lp = wnodes.new("ShaderNodeLightPath")
    mixw = wnodes.new("ShaderNodeMixShader")
    wlinks.new(lp.outputs["Is Camera Ray"], mixw.inputs[0])
    wlinks.new(bg_env.outputs[0], mixw.inputs[1])
    wlinks.new(bg_cam.outputs[0], mixw.inputs[2])
    wlinks.new(mixw.outputs[0], wout.inputs["Surface"])
    scene.world = world

    # Ground
    gm = bpy.data.meshes.new("Ground")
    s = radius * 8
    gm.from_pydata([(-s, -s, 0), (s, -s, 0), (s, s, 0), (-s, s, 0)], [], [(0, 1, 2, 3)])
    gm.update()
    ground = bpy.data.objects.new("展示地面", gm)
    ground.location.z = mn.z - 0.002
    scene.collection.objects.link(ground)
    gmat = bpy.data.materials.new("GroundStudio")
    gmat.use_nodes = True
    gb = gmat.node_tree.nodes.get("Principled BSDF")
    set_in(gb, "Base Color", (0.028, 0.03, 0.036, 1))
    set_in(gb, "Roughness", 0.38)
    set_in(gb, "Metallic", 0.25)
    gm.materials.append(gmat)

    # Camera
    cd = bpy.data.cameras.new("Cam")
    cd.lens = 55
    cd.clip_end = radius * 40
    cam = bpy.data.objects.new("Camera_展示", cd)
    scene.collection.objects.link(cam)
    cam.location = center + Vector((radius * 1.00, -radius * 1.48, radius * 0.52))
    target = Vector((center.x, center.y, center.z - size.z * 0.02))
    cam.rotation_euler = (target - cam.location).to_track_quat("-Z", "Y").to_euler()
    scene.camera = cam

    def add_area(name, loc, energy, size_, color=(1, 1, 1)):
        ld = bpy.data.lights.new(name, "AREA")
        ld.energy = energy * (radius / 4.5) ** 2
        ld.size = size_
        ld.color = color
        lo = bpy.data.objects.new(name, ld)
        lo.location = center + Vector(loc) * radius
        lo.rotation_euler = (center - lo.location).to_track_quat("-Z", "Y").to_euler()
        scene.collection.objects.link(lo)
        return lo

    add_area("Key_主光", (-2.6, -2.0, 2.6), 950, 3.2, (1.0, 0.96, 0.9))
    add_area("Fill_辅光", (2.8, -1.4, 1.6), 420, 3.5, (0.8, 0.88, 1.0))
    add_area("Rim_轮廓光", (0.4, 3.0, 2.2), 700, 2.6, (1.0, 0.9, 0.8))

    # Render settings
    for eng in ("BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"):
        try:
            scene.render.engine = eng
            break
        except Exception:
            pass
    try:
        scene.render.resolution_x = 1280
        scene.render.resolution_y = 720
        scene.view_settings.look = "AgX - Medium High Contrast"
    except Exception:
        pass
    try:
        scene.render.film_transparent = False
    except Exception:
        pass
    if plan and plan.get("options", {}).get("includeScene", True):
        try:
            apply_scene_from_plan(scene, plan, center, radius, mn)
        except Exception as e:
            print("[garage] scene export warning:", e, flush=True)
            traceback.print_exc()


ENV_SHELLS_BL = {
    "dark": {"top": "#0b0f16", "bottom": "#1a2230", "ground": "#0b0d11", "ground_rough": 0.62, "metal": 0.3, "world": 0.55, "fog": "#1a2633"},
    "dawn": {"top": "#1b2740", "bottom": "#d98e63", "ground": "#1a1412", "ground_rough": 0.55, "metal": 0.25, "world": 0.55, "fog": "#8a6a63"},
    "day": {"top": "#5f83ab", "bottom": "#e6eef5", "ground": "#9aa3ad", "ground_rough": 0.7, "metal": 0.15, "world": 0.9, "fog": "#cfd9e3"},
    "dusk": {"top": "#2a1a35", "bottom": "#d86a4a", "ground": "#1c1418", "ground_rough": 0.55, "metal": 0.25, "world": 0.58, "fog": "#6b4a55"},
    "midnight": {"top": "#04060c", "bottom": "#131c32", "ground": "#05070a", "ground_rough": 0.4, "metal": 0.35, "world": 0.35, "fog": "#0c1526"},
}


def apply_export_steer(plan, rig, wheel_objs):
    """Apply front wheel steering (+ steering-wheel bone) when includeSteer is enabled."""
    opts = plan.get("options") or {}
    if not opts.get("includeSteer", True):
        return
    angle = float((plan.get("steer") or {}).get("angle") or 0.0)
    if abs(angle) < 0.05:
        return
    rad = math.radians(angle)
    bpy.context.view_layer.update()
    # front wheels rotate around the vehicle vertical axis (Blender +Z) at each wheel centre
    for o in wheel_objs or []:
        if not o.name.startswith(("FL_", "FR_")):
            continue
        ctr = o.matrix_world.translation.copy()
        rot = Matrix.Translation(ctr) @ Matrix.Rotation(rad, 4, "Z") @ Matrix.Translation(-ctr)
        o.matrix_world = rot @ o.matrix_world
    # steering wheel bone: rotate around its local X axis (proportional to wheel angle)
    if rig is not None:
        pb = rig.pose.bones.get("ANC_SteeringWheel_00")
        if pb is not None:
            pb.rotation_mode = "QUATERNION"
            sw_rad = -rad * 10.0
            try:
                pb.rotation_quaternion = Quaternion((1.0, 0.0, 0.0), sw_rad) @ pb.rotation_quaternion
            except Exception:
                pass
    bpy.context.view_layer.update()


def _bl_material_emission(name, hexcol, strength=1.0):
    lin = hex_to_linear(hexcol)
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    for n in list(nt.nodes):
        if n.type not in ("OUTPUT_MATERIAL",):
            nt.nodes.remove(n)
    out = next((n for n in nt.nodes if n.type == "OUTPUT_MATERIAL"), None) or nt.nodes.new("ShaderNodeOutputMaterial")
    em = nt.nodes.new("ShaderNodeEmission")
    em.inputs["Color"].default_value = (lin[0], lin[1], lin[2], 1.0)
    em.inputs["Strength"].default_value = strength
    nt.links.new(em.outputs[0], out.inputs["Surface"])
    return mat


def _add_bl_mesh_obj(name, verts, faces, mat, coll=None):
    me = bpy.data.meshes.new(name)
    me.from_pydata(verts, [], faces)
    me.update()
    ob = bpy.data.objects.new(name, me)
    (coll or bpy.context.scene.collection).objects.link(ob)
    if mat is not None:
        me.materials.append(mat)
    return ob


def apply_scene_from_plan(scene, plan, center, radius, mn):
    """Rebuild world / backdrop / ground / studio lights / car light fixtures from the preview scene."""
    sc = plan.get("scene") or {}
    env_name = sc.get("env") if sc.get("env") in ENV_SHELLS_BL else "dark"
    env = ENV_SHELLS_BL[env_name]
    custom_env = None
    if sc.get("env") == "custom":
        epth = sc.get("envPath") or ""
        if epth and os.path.isfile(epth):
            custom_env = epth
    fx = plan.get("fixtures") or {}
    M_pose = plan_pose_matrix(plan)   # car resting pose: anchors must ride with the car
    col_stage = ensure_collection("05_场景与灯光")

    # ---- world: subtle ambient, gradient backdrop sphere provides the visible shell ----
    world = scene.world
    if world is None:
        world = bpy.data.worlds.new("World")
        scene.world = world
    world.use_nodes = True
    wnt = world.node_tree
    if custom_env:
        # custom EXR / HDR environment map as world lighting + visible backdrop
        for n in list(wnt.nodes):
            wnt.nodes.remove(n)
        wout = wnt.nodes.new("ShaderNodeOutputWorld")
        wbg = wnt.nodes.new("ShaderNodeBackground")
        wbg.inputs["Strength"].default_value = float(sc.get("envIntensity") or 1.0)
        wenv = wnt.nodes.new("ShaderNodeTexEnvironment")
        try:
            wenv.image = bpy.data.images.load(custom_env, check_existing=True)
            wenv.projection = "EQUIRECTANGULAR"
            wnt.links.new(wenv.outputs["Color"], wbg.inputs["Color"])
            wnt.links.new(wbg.outputs[0], wout.inputs["Surface"])
        except Exception:
            wbg.inputs["Color"].default_value = (0.05, 0.05, 0.06, 1.0)
            wnt.links.new(wbg.outputs[0], wout.inputs["Surface"])
    elif world.use_nodes:
        if not any(n.type == "BACKGROUND" for n in wnt.nodes):
            wout = wnt.nodes.new("ShaderNodeOutputWorld")
            wbg = wnt.nodes.new("ShaderNodeBackground")
            wnt.links.new(wbg.outputs[0], wout.inputs["Surface"])
        for n in wnt.nodes:
            if n.type == "BACKGROUND":
                lin = hex_to_linear(env["bottom"])
                n.inputs[0].default_value = (lin[0] * 0.7, lin[1] * 0.7, lin[2] * 0.7, 1.0)
                n.inputs[1].default_value = float(env.get("world", 0.55))
                break

    # ---- optional scene fog: World volume scatter drives light shafts / Tyndall haze ----
    fd = float(sc.get("fogDensity") or 0.0)
    if fd > 0.004:
        try:
            wnt2 = world.node_tree if world and world.use_nodes else None
            if wnt2 is not None:
                wout2 = next((n for n in wnt2.nodes if n.type == "OUTPUT_WORLD"), None)
                if wout2 is None:
                    wout2 = wnt2.nodes.new("ShaderNodeOutputWorld")
                flin = hex_to_linear(env.get("fog", "#1a2633"))
                vol = wnt2.nodes.new("ShaderNodeVolumeScatter")
                vol.inputs["Color"].default_value = (flin[0], flin[1], flin[2], 1.0)
                vol.inputs["Density"].default_value = fd * 0.035
                try:
                    vol.inputs["Anisotropy"].default_value = 0.45
                except Exception:
                    pass
                wnt2.links.new(vol.outputs[0], wout2.inputs["Volume"])
        except Exception as e:
            print("[garage] fog volume warning:", e, flush=True)

    # ---- backdrop sphere with vertical gradient (emission), skipped for custom env maps ----
    import bmesh
    if not custom_env:
        bm = bmesh.new()
        bmesh.ops.create_uvsphere(bm, u_segments=32, v_segments=20, radius=radius * 18.0)
        bm.to_mesh(me := bpy.data.meshes.new("SceneShell"))
        bm.free()
        shell = bpy.data.objects.new("场景外壳_环境渐变", me)
        col_stage.objects.link(shell)
        shell.location = center
        # invert faces so the camera sees the inside
        for poly in me.polygons:
            poly.flip()
        me.update()
        smat = bpy.data.materials.new("SceneShellGradient")
        smat.use_nodes = True
        snt = smat.node_tree
        for n in list(snt.nodes):
            if n.type not in ("OUTPUT_MATERIAL",):
                snt.nodes.remove(n)
        sout = next((n for n in snt.nodes if n.type == "OUTPUT_MATERIAL"), None) or snt.nodes.new("ShaderNodeOutputMaterial")
        tc = snt.nodes.new("ShaderNodeTexCoord")
        sep = snt.nodes.new("ShaderNodeSeparateXYZ")
        ramp = snt.nodes.new("ShaderNodeValToRGB")
        em = snt.nodes.new("ShaderNodeEmission")
        em.inputs["Strength"].default_value = 1.0
        snt.links.new(tc.outputs["Generated"], sep.inputs["Vector"])
        snt.links.new(sep.outputs["Y"], ramp.inputs["Fac"])
        lt = hex_to_linear(env["top"]); lb = hex_to_linear(env["bottom"])
        ramp.color_ramp.elements[0].position = 0.44
        ramp.color_ramp.elements[0].color = (lb[0], lb[1], lb[2], 1.0)
        ramp.color_ramp.elements[1].position = 0.9
        ramp.color_ramp.elements[1].color = (lt[0], lt[1], lt[2], 1.0)
        snt.links.new(ramp.outputs["Color"], em.inputs["Color"])
        snt.links.new(em.outputs[0], sout.inputs["Surface"])
        me.materials.append(smat)
        try:
            smat.use_backface_culling = False
        except Exception:
            pass

    # ---- ground recolor ----
    gm = bpy.data.objects.get("展示地面")
    if gm and gm.data.materials:
        gmat = gm.data.materials[0]
        if gmat.use_nodes:
            gb = gmat.node_tree.nodes.get("Principled BSDF")
            if gb:
                gl = hex_to_linear(env["ground"])
                set_in(gb, "Base Color", (gl[0], gl[1], gl[2], 1.0))
                set_in(gb, "Roughness", env["ground_rough"])
                set_in(gb, "Metallic", env["metal"])

    # ---- studio lights ----
    for o in list(bpy.data.objects):
        if o.type == "LIGHT" and o.name.startswith(("Key_", "Fill_", "Rim_")):
            bpy.data.objects.remove(o, do_unlink=True)
    studio = sc.get("studio") if isinstance(sc.get("studio"), list) else []
    if sc.get("studioOn", True):
        for i, st in enumerate(studio[:3]):
            if not isinstance(st, dict) or not st.get("enabled"):
                continue
            typ = st.get("type", "directional")
            col = hex_to_linear(st.get("color") or "#ffffff")
            inten = float(st.get("intensity") or 0.0)
            p = gltf_point_to_bl(st.get("pos") or [3, 5, 3])
            t = gltf_point_to_bl(st.get("target") or [0, 0.5, 0])
            if typ == "directional":
                ld = bpy.data.lights.new("棚灯_%d" % (i + 1), "SUN")
                ld.energy = inten * 3.2; ld.color = (col[0], col[1], col[2])
                lo = bpy.data.objects.new("棚灯_%d_平行光" % (i + 1), ld)
                lo.location = p
                lo.rotation_euler = (t - p).to_track_quat("-Z", "Y").to_euler()
            elif typ == "point":
                ld = bpy.data.lights.new("棚灯_%d" % (i + 1), "POINT")
                ld.energy = inten * 240.0; ld.color = (col[0], col[1], col[2]); ld.shadow_soft_size = 0.4
                lo = bpy.data.objects.new("棚灯_%d_点光" % (i + 1), ld)
                lo.location = p
            elif typ == "spot":
                ld = bpy.data.lights.new("棚灯_%d" % (i + 1), "SPOT")
                ld.energy = inten * 300.0; ld.color = (col[0], col[1], col[2])
                ld.spot_size = math.radians(float(st.get("angle") or 40)); ld.spot_blend = 0.45
                lo = bpy.data.objects.new("棚灯_%d_聚光" % (i + 1), ld)
                lo.location = p
                lo.rotation_euler = (t - p).to_track_quat("-Z", "Y").to_euler()
            else:
                ld = bpy.data.lights.new("棚灯_%d" % (i + 1), "AREA")
                ld.energy = inten * 260.0; ld.color = (col[0], col[1], col[2]); ld.size = float(st.get("size") or 2.2)
                lo = bpy.data.objects.new("棚灯_%d_柔光" % (i + 1), ld)
                lo.location = p
                lo.rotation_euler = (t - p).to_track_quat("-Z", "Y").to_euler()
            col_stage.objects.link(lo)
            lo["preview_pos"] = list(st.get("pos") or [])
            lo["preview_type"] = typ
            if st.get("shadow") and sc.get("shadows", True) and hasattr(ld, "use_shadow"):
                ld.use_shadow = True

    # ---- car light fixtures (head spot beams, tail/reverse point glows) ----
    ls = (plan.get("lights") or {}).get("state") or {}
    lcols = (plan.get("lights") or {}).get("colors") or {}
    _beam_cfg = ((plan.get("config") or {}).get("lights") or {}).get("beam") or {}
    _beam_angle = max(8.0, min(55.0, float(_beam_cfg.get("angle", 25.0) or 25.0)))
    _beam_src = max(0.03, min(0.4, float(_beam_cfg.get("source", 160.0) or 160.0) * 0.001))
    _beam_ratio = max(0.35, min(1.3, float(_beam_cfg.get("ratio", 0.70) or 0.70)))
    def add_car_light(name, ltype, items, hexcol, energy, spot_deg=None, filter_re=None):
        for j, e in enumerate(items or []):
            if not e.get("matrix"):
                continue
            nm = e.get("name") or ""
            if filter_re and not re.search(filter_re, nm):
                continue
            p = M_pose @ gltf_point_to_bl([e["matrix"][12], e["matrix"][13], e["matrix"][14]])
            col = hex_to_linear(hexcol or "#ffffff")
            ld = bpy.data.lights.new("%s_%d" % (name, j + 1), ltype)
            ld.energy = energy; ld.color = (col[0], col[1], col[2])
            if ltype == "SPOT":
                ld.spot_size = math.radians(spot_deg or 30); ld.spot_blend = 0.55
                try: ld.shadow_soft_size = _beam_src
                except Exception: pass
            lo = bpy.data.objects.new("%s_%d" % (name, j + 1), ld)
            lo.location = p
            if ltype == "SPOT":
                try:
                    lo["garage_beam_source_mm"] = round(_beam_src * 1000.0, 1)
                    lo["garage_beam_ratio"] = round(_beam_ratio, 3)
                    lo["garage_beam_angle_deg"] = round(_beam_angle, 1)
                except Exception: pass
            if ltype == "SPOT":
                # headlights point along glTF +X (car forward) -> Blender -Y, following car pitch
                dirv = M_pose.to_3x3() @ Vector((0.0, -1.0, -0.08))
                lo.rotation_euler = dirv.to_track_quat("-Z", "Y").to_euler()
            col_stage.objects.link(lo)
    if ls.get("head"):
        items = [e for e in (fx.get("head") or []) if re.search(r"Light_[LR]_01|FrontLight_[LR]", e.get("name") or "")]
        if not items:
            items = (fx.get("head") or [])[:2]
        add_car_light("头灯_投射", "SPOT", items, lcols.get("head", "#f4f7ff"), 260.0, spot_deg=_beam_angle)
    if ls.get("tail"):
        items = [e for e in (fx.get("tail") or []) if re.search(r"RearLight_[LR]|Light_[LR]_01", e.get("name") or "")]
        if not items:
            items = [e for e in (fx.get("tail") or []) if e.get("name") != "TailCenter"][:2]
        add_car_light("尾灯_发光", "POINT", items, lcols.get("tail", "#ff2a1a"), 12.0)
    if ls.get("reverse"):
        items = (fx.get("reverse") or fx.get("tail") or [])[:2]
        add_car_light("倒车灯_发光", "POINT", items, lcols.get("reverse", "#ffffff"), 8.0)

    # ---- underglow bars + soft ground light ----
    ug_plan = plan.get("underglow") or {}
    if ug_plan.get("installed") and ls.get("underglow") and ug_plan.get("source") == "socket" or (ug_plan.get("installed") and ls.get("underglow") and ug_plan.get("redundant")):
        ug_cfg = plan.get("config", {}).get("underglow") or {}
        zones = ug_cfg.get("zones") or {}
        bbox = fx.get("bodyBbox") or {"min": [-2.2, 0, -0.9], "max": [2.2, 1.2, 0.9]}
        bx0, bx1 = bbox["min"], bbox["max"]
        cx = (bx0[0] + bx1[0]) * 0.5; cz = (bx0[2] + bx1[2]) * 0.5; halfW = max(0.45, (bx1[2] - bx0[2]) * 0.5)
        y0 = max(bx0[1] + 0.035, 0.028)
        ug_items = fx.get("underglow") or []
        pivot = Vector((cx, y0, cz))
        if ug_plan.get("source") == "socket" and ug_items:
            pivot = Vector((ug_items[0]["matrix"][12], ug_items[0]["matrix"][13], ug_items[0]["matrix"][14]))
        def adj(cfg, key, fb=0.0):
            try: return float(cfg.get(key, fb))
            except Exception: return fb
        red = bool(ug_plan.get("redundant"))
        dx, dy, dz = (adj(ug_cfg, "dx"), adj(ug_cfg, "dy"), adj(ug_cfg, "dz")) if red else (0.0, 0.0, 0.0)
        rx, ry, rz = (adj(ug_cfg, "rx"), adj(ug_cfg, "ry"), adj(ug_cfg, "rz")) if red else (0.0, 0.0, 0.0)
        sx, sy, sz = (adj(ug_cfg, "sx", 1.0), adj(ug_cfg, "sy", 1.0), adj(ug_cfg, "sz", 1.0)) if red else (1.0, 1.0, 1.0)
        blink = (ug_cfg.get("color") or "#19e3ff")
        bright = max(0.1, adj(ug_cfg, "brightness", 1.0))
        # glTF-frame transform applied to bar points: p' = pos + R * S * (p - pivot)
        from mathutils import Euler
        Rq = Euler((math.radians(rx), math.radians(ry), math.radians(rz)), "XYZ").to_matrix()
        P = Vector((pivot.x + dx * 0.001, pivot.y + dy * 0.001, pivot.z + dz * 0.001))
        def xform(pt):
            q = Vector(((pt[0] - pivot.x) * sx, (pt[1] - pivot.y) * sy, (pt[2] - pivot.z) * sz))
            return P + Rq @ q
        zadj_all = ug_cfg.get("zoneAdj") or {}
        xL, xR = bx0[0] + 0.28, bx1[0] - 0.28
        zS = max(0.35, halfW * 0.68)
        bxx = bx1[0] - bx0[0]
        # physical strip sizes: (size along glTF X -> Blender X, size along glTF Z -> Blender Y)
        zone_defs = {
            "front": ("前", (bx1[0] - 0.02, y0, cz), (1.12, max(0.9, halfW * 1.55))),
            "rear": ("后", (bx0[0] + 0.02, y0, cz), (1.12, max(0.9, halfW * 1.55))),
            "left": ("左", (cx, y0, cz + zS), (max(1.4, bxx * 0.86), 1.32)),
            "right": ("右", (cx, y0, cz - zS), (max(1.4, bxx * 0.86), 1.32)),
        }
        for zk, (zlbl, base_c, base_sz) in zone_defs.items():
            if not zones.get(zk, True):
                continue
            za = zadj_all.get(zk) if isinstance(zadj_all.get(zk), dict) else {}
            zdx, zdy, zdz = float(za.get("dx") or 0.0), float(za.get("dy") or 0.0), float(za.get("dz") or 0.0)
            zsx, zsz = float(za.get("sx", 1.0) or 1.0), float(za.get("sz", 1.0) or 1.0)
            local = Vector((base_c[0] - pivot.x + zdx * 0.001, base_c[1] - pivot.y + zdy * 0.001, base_c[2] - pivot.z + zdz * 0.001))
            # apply global transform (scale/rotate/translate) to the zone centre
            wpos = P + Rq @ Vector((local.x * sx, local.y * sy, local.z * sz))
            ld = bpy.data.lights.new("底盘灯_%s" % zlbl, "AREA")
            col = hex_to_linear(blink)
            ld.color = (col[0], col[1], col[2])
            ld.shape = "RECTANGLE"
            ld.size = max(0.2, base_sz[0] * zsx * sx)
            ld.size_y = max(0.2, base_sz[1] * zsz * sz)
            ld.energy = (9.0 if zk in ("front", "rear") else 12.0) * bright
            lo = bpy.data.objects.new("底盘灯_%s" % zlbl, ld)
            # physical strip light at the underbody mount, shining DOWN onto the floor
            lo.location = M_pose @ gltf_point_to_bl([wpos.x, max(0.04, wpos.y + 0.035), wpos.z])
            # AREA light emits along local -Z: keep default orientation so the strip shines DOWN onto the ground
            lo.rotation_euler = (0.0, 0.0, 0.0)
            try:
                lo["garage_underglow_zone"] = zk
                lo["garage_underglow_length_m"] = round(float(ld.size if zk in ("left", "right") else ld.size_y), 3)
                lo["garage_underglow_width_m"] = round(float(ld.size_y if zk in ("left", "right") else ld.size), 3)
            except Exception:
                pass
            col_stage.objects.link(lo)



def main():
    args = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    plan_path = None
    for i, a in enumerate(args):
        if a == "--plan" and i + 1 < len(args):
            plan_path = args[i + 1]
    if not plan_path:
        print("usage: blender -b --python import_car.py -- --plan plan.json", file=sys.stderr)
        sys.exit(2)
    plan = json.loads(Path(plan_path).read_text(encoding="utf-8"))
    bpy.ops.wm.read_factory_settings(use_empty=True)
    blend = plan["output"]["blend"]
    try:
        build(plan, blend)
    except Exception:
        traceback.print_exc()
        print("[garage:100] 导出失败", flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()

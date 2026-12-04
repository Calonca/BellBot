"""Generate an original hotel concierge robot ("bellbot") in a night-time hotel lobby.

Run headless:
    blender -b -P robot.py                 # build, save bellbot.blend, render stills + animation
    blender -b -P robot.py -- --no-render  # build and save only
    blender -b -P robot.py -- --samples 16 --scale 50   # quick preview
    options: --only render_listening.png,render_speaking.png  --no-anim  --anim-only
             --anim-samples N

Face states: Robot_Root["face_state"] 0 idle (ears dim), 1 listening (ears glow),
2 speaking (mouth shape from Robot_Root["mouth_open"], 0..1, keyframed as a talking
rhythm over frames 1-48). Drivers feed both into the Screen_Face material.

Rig: the screen tilt is ONE property, the X rotation of the object "Screen_Hinge"
(rotation_euler.x, radians). Negative values tilt the face up (toward an adult),
positive values tilt it down (toward a child). The convenience property
Robot_Root["screen_tilt_deg"] drives it (positive = up).
"""

import math
import os
import sys

import bmesh
import bpy
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
NO_RENDER = "--no-render" in argv
SAMPLES = int(argv[argv.index("--samples") + 1]) if "--samples" in argv else 64
SCALE = int(argv[argv.index("--scale") + 1]) if "--scale" in argv else 100

TILT_UP_DEG = 24.0     # looking at a standing adult (~1.6 m eyes)
TILT_DOWN_DEG = -18.0  # looking at a child (~1.0 m eyes)

# ---------------------------------------------------------------- reset scene
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
col = scene.collection


# ---------------------------------------------------------------- helpers
def material(name, color, rough=0.5, metal=0.0, emit=None, strength=0.0, coat=0.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    p = m.node_tree.nodes["Principled BSDF"]
    p.inputs["Base Color"].default_value = (*color, 1.0)
    p.inputs["Roughness"].default_value = rough
    p.inputs["Metallic"].default_value = metal
    if coat:
        p.inputs["Coat Weight"].default_value = coat
        p.inputs["Coat Roughness"].default_value = 0.05
    if emit is not None:
        p.inputs["Emission Color"].default_value = (*emit, 1.0)
        p.inputs["Emission Strength"].default_value = strength
    return m


TEX_DIR = os.path.join(HERE, "textures")


def pbr(name, tex_id, res="1k", tile=1.0, tint=(1, 1, 1), rough_mul=1.0, sheen=0.0,
        coat=0.0, rot90=False):
    """CC0 Poly Haven texture (diffuse + roughness), box-projected in object space (metres)."""
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    p = nt.nodes["Principled BSDF"]
    tc = nt.nodes.new("ShaderNodeTexCoord")
    mp = nt.nodes.new("ShaderNodeMapping")
    mp.inputs["Scale"].default_value = (1 / tile, 1 / tile, 1 / tile)
    if rot90:
        mp.inputs["Rotation"].default_value = (0, 0, math.radians(90))
    nt.links.new(tc.outputs["Object"], mp.inputs["Vector"])

    def img(kind, non_color):
        n = nt.nodes.new("ShaderNodeTexImage")
        n.image = bpy.data.images.load(os.path.join(TEX_DIR, f"{tex_id}_{kind}_{res}.jpg"))
        if non_color:
            n.image.colorspace_settings.name = "Non-Color"
        n.projection = "BOX"
        n.projection_blend = 0.25
        nt.links.new(mp.outputs[0], n.inputs["Vector"])
        return n

    diff = img("diff", False)
    tintn = nt.nodes.new("ShaderNodeMix")
    tintn.data_type = "RGBA"
    tintn.blend_type = "MULTIPLY"
    tintn.inputs["Factor"].default_value = 1.0
    tintn.inputs[7].default_value = (*tint, 1)
    nt.links.new(diff.outputs["Color"], tintn.inputs[6])
    nt.links.new(tintn.outputs[2], p.inputs["Base Color"])
    rough = img("rough", True)
    rm = nt.nodes.new("ShaderNodeMath")
    rm.operation = "MULTIPLY"
    rm.inputs[1].default_value = rough_mul
    nt.links.new(rough.outputs["Color"], rm.inputs[0])
    nt.links.new(rm.outputs[0], p.inputs["Roughness"])
    if sheen:
        p.inputs["Sheen Weight"].default_value = sheen
    if coat:
        p.inputs["Coat Weight"].default_value = coat
        p.inputs["Coat Roughness"].default_value = 0.03
    return m


def emission_material(name, color, strength):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    em = nt.nodes.new("ShaderNodeEmission")
    em.inputs["Color"].default_value = (*color, 1.0)
    em.inputs["Strength"].default_value = strength
    nt.links.new(em.outputs[0], out.inputs[0])
    return m


def new_obj(name, bm, loc=(0, 0, 0), rot=(0, 0, 0), mat=None, parent=None,
            smooth=True, bevel=0.0, bevel_seg=3):
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    if smooth:
        for p in me.polygons:
            p.use_smooth = True
    ob = bpy.data.objects.new(name, me)
    col.objects.link(ob)
    ob.location = loc
    ob.rotation_euler = rot
    if mat:
        me.materials.append(mat)
    if parent:
        ob.parent = parent
    if bevel > 0:
        md = ob.modifiers.new("Bevel", "BEVEL")
        md.width = bevel
        md.segments = bevel_seg
        md.limit_method = "ANGLE"
        md.harden_normals = smooth
    return ob


def box(name, size, loc=(0, 0, 0), rot=(0, 0, 0), mat=None, parent=None, bevel=0.0, seg=3):
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.scale(bm, vec=size, verts=bm.verts)
    return new_obj(name, bm, loc, rot, mat, parent, smooth=bevel > 0, bevel=bevel, bevel_seg=seg)


def cyl(name, r1, r2, depth, loc=(0, 0, 0), rot=(0, 0, 0), mat=None, parent=None,
        seg=64, bevel=0.0, bseg=3):
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=seg,
                          radius1=r1, radius2=r2, depth=depth)
    return new_obj(name, bm, loc, rot, mat, parent, smooth=True, bevel=bevel, bevel_seg=bseg)


def sphere(name, r, loc=(0, 0, 0), scale=(1, 1, 1), mat=None, parent=None, seg=32):
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=seg, v_segments=seg // 2, radius=r)
    bmesh.ops.scale(bm, vec=scale, verts=bm.verts)
    return new_obj(name, bm, loc, (0, 0, 0), mat, parent, smooth=True)


def torus(name, R, r, loc=(0, 0, 0), mat=None, parent=None, seg=96, rseg=12):
    bm = bmesh.new()
    verts = []
    for i in range(seg):
        a = 2 * math.pi * i / seg
        ring = []
        for j in range(rseg):
            b = 2 * math.pi * j / rseg
            rr = R + r * math.cos(b)
            ring.append(bm.verts.new((rr * math.cos(a), rr * math.sin(a), r * math.sin(b))))
        verts.append(ring)
    for i in range(seg):
        for j in range(rseg):
            bm.faces.new((verts[i][j], verts[(i + 1) % seg][j],
                          verts[(i + 1) % seg][(j + 1) % rseg], verts[i][(j + 1) % rseg]))
    return new_obj(name, bm, loc, (0, 0, 0), mat, parent, smooth=True)


def quad(name, w, h, loc=(0, 0, 0), rot=(0, 0, 0), mat=None, parent=None):
    """Plane in local XZ facing -Y, with 0..1 UVs."""
    me = bpy.data.meshes.new(name)
    me.from_pydata([(-w / 2, 0, -h / 2), (w / 2, 0, -h / 2), (w / 2, 0, h / 2), (-w / 2, 0, h / 2)],
                   [], [(0, 1, 2, 3)])
    uv = me.uv_layers.new()
    for li, co in zip(range(4), [(0, 0), (1, 0), (1, 1), (0, 1)]):
        uv.data[li].uv = co
    ob = bpy.data.objects.new(name, me)
    col.objects.link(ob)
    ob.location, ob.rotation_euler = loc, rot
    if mat:
        me.materials.append(mat)
    if parent:
        ob.parent = parent
    return ob


def empty(name, loc=(0, 0, 0), parent=None):
    ob = bpy.data.objects.new(name, None)
    col.objects.link(ob)
    ob.location = loc
    ob.empty_display_size = 0.1
    if parent:
        ob.parent = parent
    return ob


# ---------------------------------------------------------------- face texture
def make_face_image():
    W, H = 768, 512
    y, x = np.mgrid[0:H, 0:W].astype(np.float32)  # y = 0 at top
    img = np.zeros((H, W, 4), np.float32)
    # dark navy background with a soft vignette glow
    d = np.sqrt(((x - W / 2) / W) ** 2 + ((y - H / 2) / H) ** 2)
    bg = np.clip(1.0 - d * 1.6, 0, 1)[..., None]
    img[..., :3] = np.array([0.004, 0.010, 0.030]) + bg * np.array([0.006, 0.025, 0.05])
    img[..., 3] = 1.0

    def paint(mask, color):
        a = np.clip(mask, 0, 1)[..., None]
        img[..., :3] = img[..., :3] * (1 - a) + np.array(color) * a

    def soft(v, edge=1.5):  # signed distance (negative inside) -> coverage
        return np.clip(0.5 - v / edge, 0, 1)

    eye_col = (0.35, 0.95, 1.0)
    for ex in (W * 0.33, W * 0.67):
        ey, rx, ry = H * 0.40, 52.0, 74.0
        dist = np.sqrt(((x - ex) / rx) ** 2 + ((y - ey) / ry) ** 2)
        paint(soft((dist - 1.0) * rx), eye_col)
        # sparkle highlight
        hd = np.sqrt((x - (ex + 16)) ** 2 + (y - (ey - 26)) ** 2)
        paint(soft(hd - 14), (1.0, 1.0, 1.0))
        # pink cheek blush (soft)
        cd = np.sqrt((x - (ex + (-1 if ex < W / 2 else 1) * 30)) ** 2 + (y - H * 0.66) ** 2)
        paint(np.clip(1 - cd / 46, 0, 1) ** 1.5 * 0.55, (1.0, 0.35, 0.5))
    # smile: arc of a circle, lower part only -> stored in a separate mask (R channel)
    masks = np.zeros((H, W, 4), np.float32)
    masks[..., 3] = 1.0
    cx, cy, R, th = W * 0.5, H * 0.50, 92.0, 11.0
    rd = np.sqrt((x - cx) ** 2 + (y - cy) ** 2)
    ang = np.degrees(np.arctan2(y - cy, x - cx))  # 90 = straight down
    arc = soft(np.abs(rd - R) - th) * ((ang > 35) & (ang < 145))
    # rounded arc caps
    for a in (35, 145):
        px, py = cx + R * math.cos(math.radians(a)), cy + R * math.sin(math.radians(a))
        arc = np.maximum(arc, soft(np.sqrt((x - px) ** 2 + (y - py) ** 2) - th))
    masks[..., 0] = arc
    # ears: rounded half-ovals at the left and right edges of the screen (G channel)
    ears = np.zeros((H, W), np.float32)
    for ex in (16.0, W - 16.0):
        dist = np.sqrt(((x - ex) / 40.0) ** 2 + ((y - H * 0.42) / 92.0) ** 2)
        ears = np.maximum(ears, soft((dist - 1.0) * 40.0))
    masks[..., 1] = ears

    def to_image(name, arr):
        im = bpy.data.images.new(name, W, H, alpha=False, float_buffer=True)
        im.pixels.foreach_set(arr[::-1].ravel())  # Blender rows start at the bottom
        im.pack()
        return im

    base = to_image("BellbotFace_Base", img)
    msk = to_image("BellbotFace_Masks", masks)
    msk.colorspace_settings.name = "Non-Color"
    return base, msk


FACE_DRIVEN = []  # (socket, property name) pairs wired to Robot_Root once it exists


def face_material(images):
    """Face shader with states.

    Robot_Root["face_state"]: 0 idle (smile, ears dim), 1 listening (smile, ears glow
    brightly in the accent colour), 2 speaking (procedural mouth sized by
    Robot_Root["mouth_open"], 0..1).
    """
    base_img, mask_img = images
    m = bpy.data.materials.new("Screen_Face")
    m.use_nodes = True
    nt = m.node_tree
    nt.nodes.clear()
    N, L = nt.nodes.new, nt.links.new

    def math_node(op, a=None, b=None, c=None):
        n = N("ShaderNodeMath")
        n.operation = op
        for i, v in enumerate((a, b, c)):
            if v is None:
                continue
            if isinstance(v, (int, float)):
                n.inputs[i].default_value = v
            else:
                L(v, n.inputs[i])
        return n.outputs[0]

    def value(prop, default):
        n = N("ShaderNodeValue")
        n.label = prop
        n.outputs[0].default_value = default
        FACE_DRIVEN.append((n.outputs[0], prop))
        return n.outputs[0]

    def scale_color(col, fac):
        n = N("ShaderNodeVectorMath")
        n.operation = "SCALE"
        L(col, n.inputs[0])
        if isinstance(fac, (int, float)):
            n.inputs["Scale"].default_value = fac
        else:
            L(fac, n.inputs["Scale"])
        return n.outputs[0]

    def add(a, b):
        n = N("ShaderNodeVectorMath")
        n.operation = "ADD"
        L(a, n.inputs[0])
        L(b, n.inputs[1])
        return n.outputs[0]

    def rgb(c):
        n = N("ShaderNodeRGB")
        n.outputs[0].default_value = (*c, 1)
        return n.outputs[0]

    state = value("face_state", 0.0)
    mouth_open = value("mouth_open", 0.0)
    is_listen = math_node("COMPARE", state, 1.0, 0.5)
    is_speak = math_node("COMPARE", state, 2.0, 0.5)

    tc = N("ShaderNodeTexCoord")
    tbase = N("ShaderNodeTexImage")
    tbase.image = base_img
    tmask = N("ShaderNodeTexImage")
    tmask.image = mask_img
    L(tc.outputs["UV"], tbase.inputs["Vector"])
    L(tc.outputs["UV"], tmask.inputs["Vector"])
    sep = N("ShaderNodeSeparateColor")
    L(tmask.outputs["Color"], sep.inputs[0])

    cyan = rgb((0.35, 0.95, 1.0))
    accent = rgb((0.1, 0.95, 0.8))
    # smile visible unless speaking
    smile = scale_color(cyan, math_node("MULTIPLY", sep.outputs["Red"],
                                        math_node("SUBTRACT", 1.0, is_speak)))
    # ears: dim 0.08 when idle/speaking, 2.5 (bright) when listening
    ear_gain = math_node("MULTIPLY_ADD", is_listen, 2.4, 0.08)
    ears = scale_color(accent, math_node("MULTIPLY", sep.outputs["Green"], ear_gain))

    # procedural mouth (speaking): outlined ellipse whose height follows mouth_open
    uv = N("ShaderNodeSeparateXYZ")
    L(tc.outputs["UV"], uv.inputs[0])
    u = math_node("MULTIPLY", math_node("SUBTRACT", uv.outputs["X"], 0.5), 1.5)  # aspect fix
    v = math_node("SUBTRACT", uv.outputs["Y"], 0.36)
    ry = math_node("MULTIPLY_ADD", mouth_open, 0.12, 0.012)

    def ellipse(rx, ry_sock, pad):
        ryp = math_node("ADD", ry_sock, pad)
        d = math_node("ADD",
                      math_node("POWER", math_node("DIVIDE", u, rx + pad), 2.0),
                      math_node("POWER", math_node("DIVIDE", v, ryp), 2.0))
        return math_node("LESS_THAN", d, 1.0)

    inner = ellipse(0.11, ry, 0.0)
    outer = ellipse(0.11, ry, 0.022)
    rim = math_node("MULTIPLY", math_node("SUBTRACT", outer, inner), is_speak)
    inside = math_node("MULTIPLY", inner, is_speak)
    mouth = add(scale_color(cyan, rim), scale_color(rgb((0.5, 0.05, 0.12)), inside))
    # hide the base background where the mouth interior is drawn
    keep = math_node("SUBTRACT", 1.0, inside)
    face = add(add(add(scale_color(tbase.outputs["Color"], keep), smile), ears), mouth)

    em = N("ShaderNodeEmission")
    em.inputs["Strength"].default_value = 3.0
    L(face, em.inputs["Color"])
    glossy = N("ShaderNodeBsdfGlossy")
    glossy.inputs["Roughness"].default_value = 0.04
    glossy.inputs["Color"].default_value = (0.04, 0.04, 0.04, 1)
    addsh = N("ShaderNodeAddShader")
    out = N("ShaderNodeOutputMaterial")
    L(em.outputs[0], addsh.inputs[0])
    L(glossy.outputs[0], addsh.inputs[1])
    L(addsh.outputs[0], out.inputs[0])

    # the physical ear tabs on the frame glow with the same state
    me = bpy.data.materials.new("Screen_EarTabs")
    me.use_nodes = True
    nt2 = me.node_tree
    p = nt2.nodes["Principled BSDF"]
    p.inputs["Base Color"].default_value = (0.0, 0.42, 0.40, 1)
    p.inputs["Roughness"].default_value = 0.3
    p.inputs["Emission Color"].default_value = (0.1, 0.95, 0.8, 1)
    FACE_DRIVEN.append((p.inputs["Emission Strength"], "ear_glow"))
    return m, me


def wire_face_drivers(root):
    for sock, prop in FACE_DRIVEN:
        fc = sock.driver_add("default_value")
        d = fc.driver
        d.type = "SCRIPTED"
        var = d.variables.new()
        var.name = "s"
        var.targets[0].id = root
        if prop == "ear_glow":  # 0 unless listening (state == 1) -> 10
            var.targets[0].data_path = '["face_state"]'
            d.expression = "max(0, 1 - abs(s - 1)) * 10"
        else:
            var.targets[0].data_path = f'["{prop}"]'
            d.expression = "s"


# ---------------------------------------------------------------- materials
M_WHITE = material("Body_White", (0.82, 0.83, 0.84), rough=0.28, coat=0.4)
M_GREY = material("Body_LightGrey", (0.50, 0.52, 0.55), rough=0.35)
M_DARK = material("Dark_Plastic", (0.015, 0.016, 0.02), rough=0.35)
M_ACCENT = material("Accent_Teal", (0.0, 0.42, 0.40), rough=0.3, coat=0.3)
M_LIDAR_RING = emission_material("Lidar_Glow", (0.2, 0.9, 1.0), 12.0)
M_ACCENT_GLOW = emission_material("Accent_Glow", (0.1, 0.85, 0.75), 6.0)
M_FACE, M_EARTABS = face_material(make_face_image())
M_LIDAR_GLASS = material("Lidar_SmokedGlass", (0.01, 0.012, 0.02), rough=0.05, coat=1.0)
M_LIDAR_LASER = emission_material("Lidar_Laser", (1.0, 0.08, 0.05), 6.0)
M_LENS = material("Lens_Glass", (0.005, 0.006, 0.012), rough=0.02, coat=1.0)
M_LENS_RING = material("Lens_Ring", (0.2, 0.2, 0.22), rough=0.3, metal=1.0)
M_IR_EMIT = emission_material("IR_Emitter", (0.5, 0.05, 0.08), 1.5)

# ---------------------------------------------------------------- robot
root = empty("Robot_Root")

# lidar skirt: dark puck near the floor with a thin glowing ring
cyl("Base_Wheelskirt", 0.24, 0.24, 0.05, (0, 0, 0.035), mat=M_DARK, parent=root, bevel=0.01)
torus("Lidar_Ring", 0.242, 0.0045, (0, 0, 0.062), mat=M_LIDAR_RING, parent=root)
# recessed dark core between the skirt and the body, so the lidar sits in a visible slot
cyl("Base_RecessCore", 0.205, 0.205, 0.06, (0, 0, 0.09), mat=M_DARK, parent=root)
# spinning-lidar puck at the front: dark caps around a smoked-glass window band
LP = (0, -0.225, 0.0)
lidar = empty("Lidar_Puck", (LP[0], LP[1], 0.067), parent=root)
cyl("Lidar_BottomCap", 0.062, 0.062, 0.012, (0, 0, 0.006), mat=M_DARK, parent=lidar, bevel=0.003)
cyl("Lidar_Window", 0.057, 0.057, 0.026, (0, 0, 0.025), mat=M_LIDAR_GLASS, parent=lidar)
torus("Lidar_Laser", 0.054, 0.0018, (0, 0, 0.025), mat=M_LIDAR_LASER, parent=lidar, seg=48, rseg=6)
cyl("Lidar_Rotor", 0.03, 0.03, 0.02, (0.0, 0.0, 0.025), mat=M_DARK, parent=lidar)
cyl("Lidar_TopCap", 0.062, 0.058, 0.012, (0, 0, 0.044), mat=M_DARK, parent=lidar, bevel=0.003)

# rounded low base body (tapered, heavily bevelled)
cyl("Base_Body", 0.30, 0.22, 0.30, (0, 0, 0.27), mat=M_WHITE, parent=root, bevel=0.06, bseg=6)
# accent band around the base
cyl("Base_AccentBand", 0.288, 0.282, 0.035, (0, 0, 0.175), mat=M_ACCENT, parent=root)
# top cap
cyl("Base_TopCap", 0.20, 0.15, 0.05, (0, 0, 0.44), mat=M_GREY, parent=root, bevel=0.015)
# small glowing status light on the front of the base
sphere("Base_StatusLight", 0.018, (0, -0.268, 0.31), scale=(1.6, 0.5, 1), mat=M_ACCENT_GLOW,
       parent=root)

# slim column / neck
cyl("Neck_Column", 0.042, 0.036, 0.34, (0, 0, 0.63), mat=M_WHITE, parent=root, bevel=0.004)
cyl("Neck_Collar", 0.05, 0.05, 0.025, (0, 0, 0.475), mat=M_ACCENT, parent=root, bevel=0.005)
# yoke at the top of the column
box("Neck_Yoke", (0.17, 0.05, 0.03), (0, 0, 0.805), mat=M_GREY, parent=root, bevel=0.01)
for sx in (-1, 1):
    box(f"Neck_YokeArm_{'L' if sx < 0 else 'R'}", (0.022, 0.05, 0.06), (sx * 0.075, 0, 0.835),
        mat=M_GREY, parent=root, bevel=0.008)

# hinge: the ONLY rig control (rotation_euler.x)
hinge = empty("Screen_Hinge", (0, 0, 0.845), parent=root)
cyl("Hinge_Knuckle", 0.019, 0.019, 0.128, (0, 0, 0), (0, math.radians(90), 0), mat=M_ACCENT,
    parent=hinge, bevel=0.004)

# tablet frame (pivots about its lower edge)
FW, FH, FD = 0.38, 0.26, 0.036
frame_z = FH / 2 + 0.012
box("Screen_Frame", (FW, FD, FH), (0, 0, frame_z), mat=M_WHITE, parent=hinge, bevel=0.016, seg=4)
box("Screen_BackBulge", (FW * 0.6, 0.03, FH * 0.55), (0, 0.022, frame_z - 0.01), mat=M_GREY,
    parent=hinge, bevel=0.012)
# bezel (black glass) + emissive face on top of it
box("Screen_Bezel", (FW - 0.03, 0.004, FH - 0.03), (0, -FD / 2 - 0.001, frame_z), mat=M_DARK,
    parent=hinge)
quad("Screen_Face", FW - 0.05, (FW - 0.05) * 512 / 768, (0, -FD / 2 - 0.0035, frame_z),
     mat=M_FACE, parent=hinge)
# little accent "ears" on the frame sides
for sx in (-1, 1):
    box(f"Screen_Ear_{'L' if sx < 0 else 'R'}", (0.012, 0.03, 0.07),
        (sx * (FW / 2 + 0.004), 0, frame_z), mat=M_EARTABS, parent=hinge, bevel=0.005)

# sensor bar on top of the frame: RGB camera in the middle, depth camera (two IR lenses
# + an IR emitter) beside it, all facing forward (-Y)
bar_z = frame_z + FH / 2 + 0.011
box("Sensor_Bar", (0.17, 0.03, 0.026), (0, -0.002, bar_z), mat=M_DARK, parent=hinge, bevel=0.009)
front = -0.002 - 0.015
FWD = (math.radians(90), 0, 0)  # cylinder axis -> Y
for name, x, r in (("RGB", 0.0, 0.0075), ("IR_L", -0.055, 0.0055), ("IR_R", 0.055, 0.0055)):
    cyl(f"Sensor_{name}_Ring", r + 0.0025, r + 0.0025, 0.004, (x, front - 0.001, bar_z), FWD,
        mat=M_LENS_RING, parent=hinge, seg=32)
    sphere(f"Sensor_{name}_Lens", r, (x, front - 0.003, bar_z), scale=(1, 0.45, 1), mat=M_LENS,
           parent=hinge, seg=24)
box("Sensor_IR_Emitter", (0.009, 0.003, 0.009), (-0.026, front - 0.001, bar_z), mat=M_IR_EMIT,
    parent=hinge)
sphere("Sensor_StatusLED", 0.0018, (0.028, front - 0.001, bar_z), mat=M_ACCENT_GLOW, parent=hinge,
       seg=12)

# face state properties (see face_material) + their drivers
root["face_state"] = 0
root["mouth_open"] = 0.0
wire_face_drivers(root)

# convenience property + driver: Robot_Root["screen_tilt_deg"] (positive = up)
root["screen_tilt_deg"] = TILT_UP_DEG
fc = hinge.driver_add("rotation_euler", 0)
drv = fc.driver
drv.type = "SCRIPTED"
var = drv.variables.new()
var.name = "t"
var.targets[0].id = root
var.targets[0].data_path = '["screen_tilt_deg"]'
drv.expression = "-t*0.0174533"  # simple expression, no Python auto-exec needed

# place the robot: foreground, turned a little toward the camera
root.location = (0.0, 0.0, 0.0)
root.rotation_euler = (0, 0, math.radians(22))

# ---------------------------------------------------------------- lobby
# CC0 Poly Haven textures (see textures/SOURCES.md)
M_FLOOR = pbr("Floor_Marble", "marble_01", res="2k", tile=1.6, rough_mul=0.35, coat=0.6)
M_WALL = pbr("Wall_Plaster", "plastered_wall_04", tile=2.0, tint=(0.95, 0.88, 0.78))
M_WOOD = pbr("Wood_Walnut", "walnut_veneer", tile=1.2, rough_mul=0.8, coat=0.3)
M_WOOD_LIGHT = pbr("Wood_Oak", "oak_veneer_01", tile=1.0, tint=(0.85, 0.7, 0.55), coat=0.2)
M_STONE = material("Desk_Stone", (0.85, 0.83, 0.78), rough=0.18, coat=0.5)
M_BRASS = material("Brass", (0.80, 0.58, 0.28), rough=0.25, metal=1.0)
M_BLACKMETAL = material("Black_Metal", (0.02, 0.02, 0.02), rough=0.4, metal=0.8)
M_CEILING = material("Ceiling", (0.75, 0.73, 0.70), rough=0.9)
M_LED = emission_material("LED_Warm", (1.0, 0.72, 0.42), 8.0)
M_BULB = emission_material("Bulb_Warm", (1.0, 0.75, 0.45), 30.0)
M_POT = material("Planter", (0.08, 0.08, 0.08), rough=0.5)
M_LEAF = material("Leaf", (0.04, 0.16, 0.05), rough=0.5)
M_SOIL = material("Soil", (0.05, 0.035, 0.02), rough=1.0)
M_SOFA = pbr("Velvet_Fabric", "velour_velvet", tile=0.5, tint=(0.75, 0.62, 0.5), sheen=0.6)
M_ART = material("Art_Canvas", (0.55, 0.30, 0.18), rough=0.8)

# night sky / city glow outside the window
M_NIGHT = bpy.data.materials.new("Night_Outside")
M_NIGHT.use_nodes = True
nt = M_NIGHT.node_tree
nt.nodes.clear()
out = nt.nodes.new("ShaderNodeOutputMaterial")
em = nt.nodes.new("ShaderNodeEmission")
em.inputs["Strength"].default_value = 1.0
tc = nt.nodes.new("ShaderNodeTexCoord")
sep = nt.nodes.new("ShaderNodeSeparateXYZ")
ramp = nt.nodes.new("ShaderNodeValToRGB")
ramp.color_ramp.elements[0].color = (0.04, 0.05, 0.10, 1)
ramp.color_ramp.elements[1].color = (0.003, 0.006, 0.02, 1)
vor = nt.nodes.new("ShaderNodeTexVoronoi")
vor.inputs["Scale"].default_value = 14.0
vor.feature = "F1"
lights_ramp = nt.nodes.new("ShaderNodeMapRange")
lights_ramp.inputs["From Min"].default_value = 0.0
lights_ramp.inputs["From Max"].default_value = 0.06
lights_ramp.inputs["To Min"].default_value = 2.0
lights_ramp.inputs["To Max"].default_value = 0.0
mask_z = nt.nodes.new("ShaderNodeMapRange")  # city lights only in the lower half
mask_z.inputs["From Min"].default_value = 0.45
mask_z.inputs["From Max"].default_value = 0.35
mul = nt.nodes.new("ShaderNodeMath")
mul.operation = "MULTIPLY"
addc = nt.nodes.new("ShaderNodeMix")
addc.data_type = "RGBA"
addc.blend_type = "ADD"
addc.inputs["Factor"].default_value = 1.0
addc.inputs[7].default_value = (1.0, 0.7, 0.4, 1)
nt.links.new(tc.outputs["UV"], sep.inputs[0])
nt.links.new(sep.outputs["Y"], ramp.inputs[0])
nt.links.new(tc.outputs["UV"], vor.inputs["Vector"])
nt.links.new(vor.outputs["Distance"], lights_ramp.inputs["Value"])
nt.links.new(sep.outputs["Y"], mask_z.inputs["Value"])
nt.links.new(lights_ramp.outputs[0], mul.inputs[0])
nt.links.new(mask_z.outputs[0], mul.inputs[1])
mulc = nt.nodes.new("ShaderNodeMix")
mulc.data_type = "RGBA"
mulc.blend_type = "MULTIPLY"
mulc.inputs["Factor"].default_value = 1.0
nt.links.new(mul.outputs[0], mulc.inputs[6])
mulc.inputs[7].default_value = (1.0, 0.7, 0.4, 1)
addc2 = nt.nodes.new("ShaderNodeMix")
addc2.data_type = "RGBA"
addc2.blend_type = "ADD"
addc2.inputs["Factor"].default_value = 1.0
nt.links.new(ramp.outputs["Color"], addc2.inputs[6])
nt.links.new(mulc.outputs[2], addc2.inputs[7])
nt.links.new(addc2.outputs[2], em.inputs["Color"])
nt.links.new(em.outputs[0], out.inputs[0])

ROOM_X0, ROOM_X1, ROOM_Y0, ROOM_Y1, ROOM_H = -4.5, 5.0, -6.0, 5.5, 3.4

box("Floor", (ROOM_X1 - ROOM_X0, ROOM_Y1 - ROOM_Y0, 0.1),
    ((ROOM_X0 + ROOM_X1) / 2, (ROOM_Y0 + ROOM_Y1) / 2, -0.05), mat=M_FLOOR)
box("Ceiling", (ROOM_X1 - ROOM_X0, ROOM_Y1 - ROOM_Y0, 0.1),
    ((ROOM_X0 + ROOM_X1) / 2, (ROOM_Y0 + ROOM_Y1) / 2, ROOM_H + 0.05), mat=M_CEILING)
box("Wall_Back", (ROOM_X1 - ROOM_X0, 0.2, ROOM_H), ((ROOM_X0 + ROOM_X1) / 2, ROOM_Y1 + 0.1,
                                                     ROOM_H / 2), mat=M_WALL)
box("Wall_Right", (0.2, ROOM_Y1 - ROOM_Y0, ROOM_H), (ROOM_X1 + 0.1, (ROOM_Y0 + ROOM_Y1) / 2,
                                                     ROOM_H / 2), mat=M_WALL)
box("Wall_Front", (ROOM_X1 - ROOM_X0, 0.2, ROOM_H), ((ROOM_X0 + ROOM_X1) / 2, ROOM_Y0 - 0.1,
                                                     ROOM_H / 2), mat=M_WALL)
# left wall with a large window (y -3.5..3.5, z 0.35..3.0)
WY0, WY1, WZ0, WZ1 = -3.5, 3.5, 0.35, 3.0
lx = ROOM_X0 - 0.1
box("Wall_Left_Below", (0.2, ROOM_Y1 - ROOM_Y0, WZ0), (lx, (ROOM_Y0 + ROOM_Y1) / 2, WZ0 / 2),
    mat=M_WALL)
box("Wall_Left_Above", (0.2, ROOM_Y1 - ROOM_Y0, ROOM_H - WZ1),
    (lx, (ROOM_Y0 + ROOM_Y1) / 2, (WZ1 + ROOM_H) / 2), mat=M_WALL)
box("Wall_Left_A", (0.2, WY0 - ROOM_Y0, WZ1 - WZ0), (lx, (ROOM_Y0 + WY0) / 2, (WZ0 + WZ1) / 2),
    mat=M_WALL)
box("Wall_Left_B", (0.2, ROOM_Y1 - WY1, WZ1 - WZ0), (lx, (WY1 + ROOM_Y1) / 2, (WZ0 + WZ1) / 2),
    mat=M_WALL)
for i in range(6):  # mullions
    y = WY0 + (WY1 - WY0) * i / 5
    box(f"Window_Mullion_{i}", (0.08, 0.06, WZ1 - WZ0), (ROOM_X0 + 0.0, y, (WZ0 + WZ1) / 2),
        mat=M_BLACKMETAL)
box("Window_Sill", (0.12, WY1 - WY0, 0.05), (ROOM_X0, 0, WZ0), mat=M_BLACKMETAL)
box("Window_Head", (0.12, WY1 - WY0, 0.05), (ROOM_X0, 0, WZ1), mat=M_BLACKMETAL)
quad("Outside_NightCity", 22, 9, (ROOM_X0 - 6, 0, 1.8), (0, 0, math.radians(-90)), mat=M_NIGHT)

# warm wood slat panels on the back wall
for i in range(34):
    x = -3.6 + i * 0.16
    box(f"Wall_Slat_{i:02d}", (0.09, 0.05, 2.9), (x, ROOM_Y1 - 0.03, 1.45),
        mat=M_WOOD if i % 2 else M_WOOD_LIGHT, bevel=0.005, seg=1)
box("Wall_SlatBacker", (5.6, 0.02, 2.9), (-0.92, ROOM_Y1 - 0.005, 1.45), mat=M_WOOD)
box("Wall_SlatLED", (5.5, 0.02, 0.02), (-0.92, ROOM_Y1 - 0.08, 2.93), mat=M_LED)
# warm wood panelling on the right wall too
box("Wall_Right_Panel", (0.04, 6.0, 2.6), (ROOM_X1 - 0.02, 1.5, 1.3), mat=M_WOOD_LIGHT,
    bevel=0.01, seg=1)

# reception desk (empty)
DX, DY = 0.4, 3.6
box("Desk_Front", (3.4, 0.7, 1.02), (DX, DY, 0.51), mat=M_WOOD, bevel=0.02)
box("Desk_Top", (3.6, 0.85, 0.05), (DX, DY - 0.02, 1.07), mat=M_STONE, bevel=0.012)
box("Desk_Kick", (3.3, 0.6, 0.08), (DX, DY + 0.06, 0.04), mat=M_BLACKMETAL)
box("Desk_KickLED", (3.32, 0.01, 0.015), (DX, DY - 0.24, 0.08), mat=M_LED)
for i in range(11):  # vertical fluting on the desk front
    box(f"Desk_Flute_{i:02d}", (0.12, 0.03, 0.9), (DX - 1.5 + i * 0.3, DY - 0.36, 0.55),
        mat=M_WOOD_LIGHT, bevel=0.012)
box("Desk_Monitor", (0.5, 0.03, 0.32), (DX - 0.7, DY + 0.25, 1.32),
    rot=(math.radians(-8), 0, math.radians(8)), mat=M_DARK, bevel=0.006)
cyl("Desk_MonitorStand", 0.015, 0.015, 0.16, (DX - 0.7, DY + 0.28, 1.17), mat=M_BLACKMETAL)
cyl("Desk_Bell", 0.05, 0.005, 0.05, (DX + 0.9, DY - 0.2, 1.12), mat=M_BRASS, bevel=0.01)
cyl("Desk_BellBase", 0.055, 0.055, 0.012, (DX + 0.9, DY - 0.2, 1.1), mat=M_BLACKMETAL)

# pendant lights over the desk
for i, px in enumerate((DX - 0.9, DX + 0.9)):
    cyl(f"Pendant_Cable_{i}", 0.004, 0.004, 1.2, (px, DY, ROOM_H - 0.6), mat=M_BLACKMETAL, seg=12)
    sh = sphere(f"Pendant_Shade_{i}", 0.2, (px, DY, ROOM_H - 1.3), scale=(1, 1, 0.65),
                mat=M_BRASS, seg=48)
    # open bottom: cut the lower half away
    bm = bmesh.new()
    bm.from_mesh(sh.data)
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if v.co.z < -0.01], context="VERTS")
    bm.to_mesh(sh.data)
    bm.free()
    sh.modifiers.new("Solid", "SOLIDIFY").thickness = 0.006
    sphere(f"Pendant_Bulb_{i}", 0.045, (px, DY, ROOM_H - 1.32), mat=M_BULB)
    L = bpy.data.lights.new(f"Pendant_Light_{i}", "POINT")
    L.energy, L.color, L.shadow_soft_size = 70, (1.0, 0.72, 0.45), 0.05
    lo = bpy.data.objects.new(f"Pendant_Light_{i}", L)
    lo.location = (px, DY, ROOM_H - 1.36)
    col.objects.link(lo)

# plant in a tall planter
PX, PY = -2.4, 2.2
cyl("Plant_Pot", 0.26, 0.2, 0.62, (PX, PY, 0.31), mat=M_POT, bevel=0.015)
cyl("Plant_Soil", 0.24, 0.24, 0.02, (PX, PY, 0.6), mat=M_SOIL)
import random
random.seed(7)
for i in range(26):
    h = random.uniform(0.6, 1.4)
    a = random.uniform(0, 2 * math.pi)
    lean = random.uniform(0.15, 0.6)
    stem = cyl(f"Plant_Stem_{i:02d}", 0.006, 0.004, h, (0, 0, 0), mat=M_LEAF, seg=6)
    stem.data.transform(__import__("mathutils").Matrix.Translation((0, 0, h / 2)))
    stem.location = (PX, PY, 0.6)
    stem.rotation_euler = (lean * math.cos(a), lean * math.sin(a), 0)
    leaf = sphere(f"Plant_Leaf_{i:02d}", 0.5, (0, 0, h), scale=(0.11, 0.012, 0.3), mat=M_LEAF,
                  parent=stem, seg=16)
    leaf.rotation_euler = (random.uniform(-0.5, 0.5), 0, random.uniform(0, math.pi))

# low sofa and art piece to fill the lobby
SX, SY = 3.6, 0.6
box("Sofa_Base", (0.9, 2.2, 0.4), (SX, SY, 0.22), mat=M_SOFA, bevel=0.06)
box("Sofa_Back", (0.25, 2.2, 0.45), (SX + 0.35, SY, 0.6), mat=M_SOFA, bevel=0.08)
box("Art_Frame", (0.04, 1.6, 1.0), (ROOM_X1 - 0.06, SY, 1.75), mat=M_BLACKMETAL, bevel=0.005)
box("Art_Canvas", (0.02, 1.5, 0.9), (ROOM_X1 - 0.09, SY, 1.75), mat=M_ART)

# two simple lounge chairs near the reception
def lounge_chair(name, x, y, yaw):
    c = empty(name, (x, y, 0))
    c.rotation_euler = (0, 0, math.radians(yaw))
    box(name + "_Seat", (0.68, 0.62, 0.14), (0, 0, 0.36), mat=M_SOFA, parent=c, bevel=0.04)
    box(name + "_Back", (0.68, 0.14, 0.44), (0, 0.27, 0.62), rot=(math.radians(-10), 0, 0),
        mat=M_SOFA, parent=c, bevel=0.05)
    for sx in (-1, 1):
        box(name + f"_Arm{sx:+d}", (0.09, 0.56, 0.2), (sx * 0.34, 0.02, 0.5), mat=M_SOFA,
            parent=c, bevel=0.035)
        for sy in (-1, 1):
            cyl(name + f"_Leg{sx:+d}{sy:+d}", 0.014, 0.01, 0.3, (sx * 0.28, sy * 0.24, 0.15),
                mat=M_BRASS, parent=c, seg=12)
    return c


lounge_chair("Chair_A", -1.85, 1.7, -35)
lounge_chair("Chair_B", -0.75, 2.2, 10)
cyl("SideTable_Top", 0.25, 0.25, 0.03, (-1.3, 2.2, 0.5), mat=M_WOOD, bevel=0.008)
cyl("SideTable_Stem", 0.02, 0.02, 0.48, (-1.3, 2.2, 0.25), mat=M_BRASS, seg=16)
cyl("SideTable_Foot", 0.16, 0.16, 0.015, (-1.3, 2.2, 0.008), mat=M_BRASS)

# recessed ceiling downlights (visible discs) + spot lights
for i, (x, y) in enumerate([(-2.5, -1.0), (0.0, -1.5), (2.5, -1.0), (-2.5, 2.5), (3.5, 2.5),
                            (0.0, 1.2), (3.6, 0.6)]):
    cyl(f"Downlight_Disc_{i}", 0.07, 0.07, 0.01, (x, y, ROOM_H - 0.004), mat=M_LED, seg=24)
    L = bpy.data.lights.new(f"Downlight_{i}", "SPOT")
    L.energy, L.color = 110, (1.0, 0.78, 0.55)
    L.spot_size, L.spot_blend, L.shadow_soft_size = math.radians(70), 0.6, 0.08
    lo = bpy.data.objects.new(f"Downlight_{i}", L)
    lo.location = (x, y, ROOM_H - 0.02)
    col.objects.link(lo)

# cool moon/city light through the window
L = bpy.data.lights.new("Window_Fill", "AREA")
L.shape, L.size, L.size_y = "RECTANGLE", 2.6, 7.0
L.energy, L.color = 400, (0.55, 0.68, 1.0)
lo = bpy.data.objects.new("Window_Fill", L)
lo.location = (ROOM_X0 - 0.3, 0, (WZ0 + WZ1) / 2)
lo.rotation_euler = (0, math.radians(-90), 0)  # light points along local -Z -> +X, into the room
col.objects.link(lo)

# soft key on the robot from the camera side (like a lobby lamp nearby)
L = bpy.data.lights.new("Robot_Key", "AREA")
L.shape, L.size = "DISK", 1.2
L.energy, L.color = 90, (1.0, 0.82, 0.62)
lo = bpy.data.objects.new("Robot_Key", L)
lo.location = (2.0, -1.5, 2.6)
col.objects.link(lo)
c = lo.constraints.new("TRACK_TO")
c.target = root
c.track_axis, c.up_axis = "TRACK_NEGATIVE_Z", "UP_Y"

# world: very dim night blue
world = bpy.data.worlds.new("Night")
world.use_nodes = True
world.node_tree.nodes["Background"].inputs["Color"].default_value = (0.01, 0.012, 0.025, 1)
world.node_tree.nodes["Background"].inputs["Strength"].default_value = 0.3
scene.world = world

# ---------------------------------------------------------------- camera
cam_data = bpy.data.cameras.new("Camera")
cam_data.lens = 27
cam_data.dof.use_dof = True
cam_data.dof.aperture_fstop = 4.0
cam = bpy.data.objects.new("Camera", cam_data)
col.objects.link(cam)
cam.location = (1.05, -2.05, 1.58)
target = empty("Camera_Target", (-0.3, 0.8, 0.64))
cam_data.dof.focus_object = empty("Focus_Point", (0, 0, 0.8))
c = cam.constraints.new("TRACK_TO")
c.target = target
c.track_axis, c.up_axis = "TRACK_NEGATIVE_Z", "UP_Y"
scene.camera = cam

# ---------------------------------------------------------------- render settings
scene.render.engine = "CYCLES"
scene.cycles.device = "CPU"
scene.cycles.samples = SAMPLES
scene.cycles.use_denoising = True
scene.cycles.denoiser = "OPENIMAGEDENOISE"
scene.cycles.max_bounces = 6
scene.cycles.diffuse_bounces = 3
scene.cycles.glossy_bounces = 3
scene.cycles.transmission_bounces = 2
scene.cycles.caustics_reflective = False
scene.cycles.caustics_refractive = False
scene.cycles.blur_glossy = 1.0
scene.cycles.sample_clamp_indirect = 8.0
scene.render.threads_mode = "FIXED"
scene.render.threads = 8
scene.render.resolution_x = 1600
scene.render.resolution_y = 1000
scene.render.resolution_percentage = SCALE
scene.render.image_settings.file_format = "PNG"
try:  # some distro Blenders ship an OCIO config their OCIO library cannot load
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.look = "AgX - Medium High Contrast"
except TypeError:
    print("WARNING: AgX not available, falling back to Standard view transform")
scene.view_settings.exposure = -0.6


def set_tilt(deg):
    root["screen_tilt_deg"] = deg
    hinge.rotation_euler.x = -math.radians(deg)  # same value the driver writes
    bpy.context.view_layer.update()


def set_face(state, mouth=0.0):
    root["face_state"] = state
    root["mouth_open"] = mouth
    bpy.context.view_layer.update()


# close-up camera on the screen (used for the speaking animation)
set_tilt(TILT_UP_DEG)
from mathutils import Vector  # noqa: E402

hw = hinge.matrix_world
screen_c = hw @ Vector((0, -FD / 2, frame_z + 0.012))
normal = (hw.to_3x3() @ Vector((0, -1, 0))).normalized()
close_target = empty("Closeup_Target", tuple(screen_c))
close_data = bpy.data.cameras.new("Camera_Closeup")
close_data.lens = 50
close_data.dof.use_dof = True
close_data.dof.aperture_fstop = 2.8
close_data.dof.focus_object = close_target
close_cam = bpy.data.objects.new("Camera_Closeup", close_data)
col.objects.link(close_cam)
close_cam.location = tuple(screen_c + normal * 0.95 + Vector((0.08, 0, 0.02)))
c = close_cam.constraints.new("TRACK_TO")
c.target = close_target
c.track_axis, c.up_axis = "TRACK_NEGATIVE_Z", "UP_Y"

# talking rhythm for Robot_Root["mouth_open"] (2 s at 24 fps); only shows when face_state == 2
TALK_KEYS = [(1, 0.0), (4, 0.8), (7, 0.2), (10, 1.0), (13, 0.3), (15, 0.7), (18, 0.1),
             (21, 0.9), (24, 0.35), (27, 0.85), (30, 0.15), (33, 0.6), (36, 0.0), (40, 0.0),
             (43, 0.75), (46, 0.2), (48, 0.0)]


def add_talk_keys():
    for f, v in TALK_KEYS:
        root["mouth_open"] = v
        root.keyframe_insert('["mouth_open"]', frame=f)


def save_blend():
    set_tilt(TILT_UP_DEG)
    root["face_state"] = 0
    scene.camera = cam
    scene.frame_set(1)
    bpy.ops.wm.save_as_mainfile(filepath=os.path.join(HERE, "bellbot.blend"))


scene.frame_start, scene.frame_end = 1, 48
scene.render.fps = 24
save_blend()

if not NO_RENDER:
    import shutil
    import subprocess
    import time

    stills = [  # (file, tilt, face_state, mouth_open)
        ("render_lobby.png", TILT_UP_DEG, 0, 0.0),
        ("render_tilt.png", TILT_DOWN_DEG, 0, 0.0),
        ("render_listening.png", TILT_UP_DEG, 1, 0.0),
        ("render_speaking.png", TILT_UP_DEG, 2, 0.85),
    ]
    only = argv[argv.index("--only") + 1].split(",") if "--only" in argv else None
    if "--anim-only" not in argv:
        for name, deg, st, mo in stills:
            if only and name not in only:
                continue
            set_tilt(deg)
            set_face(st, mo)
            t0 = time.time()
            scene.render.filepath = os.path.join(HERE, name)
            bpy.ops.render.render(write_still=True)
            print(f"RENDERED {name} tilt={deg} state={st} in {time.time() - t0:.1f}s")

    add_talk_keys()
    save_blend()

    if "--no-anim" not in argv:
        set_tilt(TILT_UP_DEG)
        root["face_state"] = 2
        scene.camera = close_cam
        scene.cycles.samples = int(argv[argv.index("--anim-samples") + 1]) \
            if "--anim-samples" in argv else 12
        scene.render.resolution_x, scene.render.resolution_y = 960, 600
        scene.render.resolution_percentage = 100
        scene.render.use_persistent_data = True
        fdir = os.path.join(HERE, "anim_frames")
        os.makedirs(fdir, exist_ok=True)
        scene.render.filepath = os.path.join(fdir, "f_")
        t0 = time.time()
        bpy.ops.render.render(animation=True)
        print(f"RENDERED animation in {time.time() - t0:.1f}s")
        if shutil.which("ffmpeg"):
            encoders = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"],
                                      capture_output=True, text=True).stdout
            # libx264 if present, else OpenH264 (distro ffmpeg builds), else MPEG-4 part 2
            codec = (["-c:v", "libx264", "-crf", "20"] if " libx264 " in encoders else
                     ["-c:v", "libopenh264", "-b:v", "4M"] if " libopenh264 " in encoders else
                     ["-c:v", "mpeg4", "-q:v", "3"])
            subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-framerate", "24", "-i",
                            os.path.join(fdir, "f_%04d.png"), *codec, "-pix_fmt", "yuv420p",
                            os.path.join(HERE, "speaking.mp4")], check=True)
            shutil.rmtree(fdir)
            print("WROTE speaking.mp4")
        else:
            print("ffmpeg not found: frames left in anim_frames/")

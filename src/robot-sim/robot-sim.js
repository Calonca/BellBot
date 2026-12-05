/* BellBot lobby sim: the robot drives through a hotel lobby and reacts with its face.
   Plain script (no modules) so it also loads from file:// inside an app bundle.
   Host API: window.bellbot (see the bottom of this file and INTEGRATION.md). */
(() => {
'use strict';
const params = new URLSearchParams(location.search);
const EMBED = params.get('embed') === '1' || window.bellbotEmbed === true;   // the app may set the flag instead
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;
if (EMBED) document.documentElement.classList.add('embed');
const V3 = THREE.Vector3;
const FONT = '"Avenir Next", "Helvetica Neue", "Segoe UI", system-ui, sans-serif';

/* ------------------------------------------------------------------ bridge */
function emit(type, data) {
  const msg = Object.assign({ type }, data || {});
  const h = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.bellbot;
  if (h) { try { h.postMessage(msg); } catch (e) { /* host gone */ } }
  else console.log('[bellbot]', JSON.stringify(msg));
  window.dispatchEvent(new CustomEvent('bellbot', { detail: msg }));
}

/* ------------------------------------------------------------------ renderer */
const stage = document.getElementById('stage');
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
// The iPad composites the scene and its foreground canvas at tablet size. Desktop browsers at a DPR of 2 would
// fill four times the pixels (twice, with the foreground canvas) for little visible gain: 1.5 at most, and 1
// once frames are slow (adaptResolution).
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, window.webkit?.messageHandlers?.bellbotNative ? 1 : 1.5));
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.1;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.shadowMap.autoUpdate = false; // redrawn only when a caster or the sun moved (shadowsMoved)
stage.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0a1020);
scene.fog = new THREE.Fog(0x0a1020, 14, 30);
const camera = new THREE.PerspectiveCamera(40, 1, 0.05, 60);

// small environment map for glossy highlights
// (a render target belongs to one WebGL context: a second renderer builds its own from envScene)
const envScene = new THREE.Scene();
(() => {
  const env = envScene;
  env.add(new THREE.Mesh(new THREE.SphereGeometry(10, 24, 12), new THREE.MeshBasicMaterial({ color: 0x1a2236, side: THREE.BackSide })));
  const panel = (c, x, y, z, w, h) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: c, side: THREE.DoubleSide }));
    m.position.set(x, y, z); m.lookAt(0, 0, 0); env.add(m);
  };
  panel(0xffd2a0, 3, 6, 3, 4, 2); panel(0xfff0e0, -4, 4, 4, 3, 3); panel(0x4060a0, -7, 1, -2, 4, 5); panel(0x806050, 0, -6, 0, 12, 12);
  const pm = new THREE.PMREMGenerator(renderer);
  scene.environment = pm.fromScene(env, 0.04).texture;
  pm.dispose();
})();

/* ------------------------------------------------------------------ helpers */
function canvasTex(w, h, draw, repeat) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  draw(c.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  if (repeat) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(repeat[0], repeat[1]); }
  return t;
}
function roundedRectShape(w, h, r) {
  const s = new THREE.Shape(), x = -w / 2, y = -h / 2;
  s.moveTo(x + r, y); s.lineTo(x + w - r, y); s.quadraticCurveTo(x + w, y, x + w, y + r);
  s.lineTo(x + w, y + h - r); s.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  s.lineTo(x + r, y + h); s.quadraticCurveTo(x, y + h, x, y + h - r);
  s.lineTo(x, y + r); s.quadraticCurveTo(x, y, x + r, y);
  return s;
}
function rbox(w, h, d, r, b, mat) {
  b = Math.min(b, d / 2 - 0.0005);
  const g = new THREE.ExtrudeGeometry(roundedRectShape(w - 2 * b, h - 2 * b, Math.max(0.001, r - b)), {
    depth: d - 2 * b, bevelEnabled: true, bevelThickness: b, bevelSize: b, bevelSegments: 3, curveSegments: 8,
  });
  g.center(); g.computeVertexNormals();
  const m = new THREE.Mesh(g, mat); m.castShadow = true;
  return m;
}
function cyl(rTop, rBot, h, mat, seg = 48) {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(rTop, rBot, h, seg), mat);
  m.castShadow = true; return m;
}
function box(w, h, d, mat, x, y, z, parent) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  m.position.set(x, y, z); m.receiveShadow = true; (parent || scene).add(m); return m;
}
function glowSprite(color, size) {
  const tex = canvasTex(64, 64, (g, w, h) => {
    const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(.25, 'rgba(255,255,255,.45)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
  });
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, color, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }));
  s.scale.set(size, size, 1); return s;
}
function label(text, w, h, opts = {}) {
  const px = 256, cw = Math.round(px * w / h);
  const tex = canvasTex(cw, px, (g, W, H) => {
    g.fillStyle = opts.bg || '#1b1410'; g.fillRect(0, 0, W, H);
    g.fillStyle = opts.fg || '#f1dcb8'; g.textAlign = 'center'; g.textBaseline = 'middle';
    let fs = Math.round(H * (opts.size || .5));
    const font = () => `${opts.weight || 600} ${fs}px ${FONT}`;
    g.font = font();
    while (fs > 8 && g.measureText(text).width > W * .9) { fs -= 2; g.font = font(); }
    g.fillText(text, W / 2, H / 2 + H * .03);
  });
  return new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map: tex, toneMapped: false, transparent: !!opts.transparent }));
}
const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const clamp = THREE.MathUtils.clamp;
const damp = (k, dt) => 1 - Math.exp(-k * dt);

/* ------------------------------------------------------------------ materials */
const M = {
  white: new THREE.MeshPhysicalMaterial({ color: 0xf1f4f3, roughness: .34, clearcoat: .7, clearcoatRoughness: .18 }),
  grey: new THREE.MeshStandardMaterial({ color: 0xc4cccd, roughness: .42 }),
  dark: new THREE.MeshStandardMaterial({ color: 0x14171c, roughness: .45 }),
  teal: new THREE.MeshStandardMaterial({ color: 0x0aa89e, roughness: .3 }),
  glass: new THREE.MeshStandardMaterial({ color: 0x05070c, roughness: .05 }),
  lens: new THREE.MeshStandardMaterial({ color: 0x020306, roughness: .02, metalness: .2 }),
  lensRing: new THREE.MeshStandardMaterial({ color: 0x4a4d55, roughness: .3, metalness: 1 }),
  lidar: new THREE.MeshBasicMaterial({ color: 0x66f0ff, toneMapped: false }),
  laser: new THREE.MeshBasicMaterial({ color: 0xff2a1a, toneMapped: false }),
  status: new THREE.MeshBasicMaterial({ color: 0x40ffe0, toneMapped: false }),
  ear: new THREE.MeshStandardMaterial({ color: 0x0b6b64, emissive: 0x19e6cc, emissiveIntensity: .2, roughness: .3 }),
  // lobby
  wall: new THREE.MeshStandardMaterial({ color: 0x6a5a4a, roughness: .9 }),
  wallLight: new THREE.MeshStandardMaterial({ color: 0x8a7a68, roughness: .9 }),
  wood: new THREE.MeshStandardMaterial({ color: 0x5a3822, roughness: .6 }),
  woodLight: new THREE.MeshStandardMaterial({ color: 0x9a6a44, roughness: .55 }),
  stone: new THREE.MeshStandardMaterial({ color: 0xece6dc, roughness: .3 }),
  brass: new THREE.MeshStandardMaterial({ color: 0xc9a050, metalness: 1, roughness: .3 }),
  steel: new THREE.MeshStandardMaterial({ color: 0x9aa3ab, metalness: 1, roughness: .28 }),
  velvet: new THREE.MeshStandardMaterial({ color: 0x9a2a32, roughness: .85 }),
  sofa: new THREE.MeshStandardMaterial({ color: 0x2f4a5a, roughness: .85 }),
  door: new THREE.MeshStandardMaterial({ color: 0x3c2618, roughness: .55 }),
  plant: new THREE.MeshStandardMaterial({ color: 0x2e6a3a, roughness: .8 }),
  pot: new THREE.MeshStandardMaterial({ color: 0xd8d2c8, roughness: .5 }),
  glassPane: new THREE.MeshStandardMaterial({ color: 0x9ad0e0, roughness: .05, metalness: .1, transparent: true, opacity: .22, depthWrite: false }),
  carpet: new THREE.MeshStandardMaterial({ color: 0x4a1e24, roughness: 1 }),
};

/* ------------------------------------------------------------------ lobby
   Plan (metres, y up). Lobby x -6..6, z -5..5; the camera looks from +z.
   Back wall (z=-5): reception desk, breakfast room door on the left.
   Left wall: night window and seating. Right wall: two lifts, then the corridor
   opening (z 1.6..3.4) that runs to x=18 with rooms 210-215 and the gym at the end.
   Front wall (z=5): glass entrance doors at x=-3.5.
   Walls are one-sided planes facing inward, so the camera sees through them from outside. */
const lobby = new THREE.Group(); scene.add(lobby);
const props = {};
// Walls are one-sided, so the camera sees through them from outside. A wall is also hidden when
// it stands between the camera and what it follows (camera in the corridor looking at the lobby).
// Things mounted on a wall disappear with it, and while the camera is behind them.
const walls = [], wallItems = [];
function onWall(obj, nx, nz) { wallItems.push({ obj, n: new V3(nx, 0, nz), wall: undefined }); return obj; }
function wallPlane(w, h, x, z, ry, mat) {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
  m.position.set(x, h / 2, z); m.rotation.y = ry; m.receiveShadow = true; lobby.add(m);
  walls.push({ mesh: m, c: new V3(x, 0, z), n: new V3(Math.sin(ry), 0, Math.cos(ry)), t: new V3(Math.cos(ry), 0, -Math.sin(ry)), half: w / 2 });
  return m;
}
const wv = new V3(), wf = new V3();
function updateWalls(camPos, focus) {
  for (const w of walls) {
    const dc = wv.copy(camPos).sub(w.c).dot(w.n), df = wf.copy(focus).sub(w.c).dot(w.n);
    let hide = false;
    if (dc > 0 && df < 0) {
      const p = wv.copy(camPos).lerp(focus, dc / (dc - df));
      hide = Math.abs(p.sub(w.c).dot(w.t)) < w.half + .5;
    }
    w.mesh.visible = !hide;
  }
  for (const it of wallItems) {
    if (it.wall === undefined) {
      const p = it.obj.position;
      it.wall = walls.find((w) => w.n.dot(it.n) > .99 && Math.abs(wv.copy(p).sub(w.c).dot(w.n)) < .2 && Math.abs(wv.copy(p).sub(w.c).dot(w.t)) < w.half + .2) || null;
    }
    it.obj.visible = wv.copy(camPos).sub(it.obj.position).dot(it.n) > 0 && (!it.wall || it.wall.mesh.visible);
  }
}
function doorAt(x, z, ry, name, opts = {}) {
  // a door group on a wall; the leaf pivots on its left edge. Faces the room along its local +z.
  const g = new THREE.Group(); g.position.set(x, 0, z); g.rotation.y = ry; lobby.add(g);
  for (const [w, h, x, y] of [[.08, 2.26, -.52, 1.13], [.08, 2.26, .52, 1.13], [1.12, .08, 0, 2.22]]) {
    const f = new THREE.Mesh(new THREE.BoxGeometry(w, h, .06), M.woodLight); f.position.set(x, y, .01); g.add(f);
  }
  const inside = new THREE.Mesh(new THREE.PlaneGeometry(.96, 2.18), new THREE.MeshBasicMaterial({ color: 0x9a6c40 }));
  inside.position.set(0, 1.09, .012); g.add(inside);
  const pivot = new THREE.Group(); pivot.position.set(-.48, 0, .05); g.add(pivot);
  const leaf = new THREE.Mesh(new THREE.BoxGeometry(.96, 2.14, .05), opts.mat || M.door); leaf.position.set(.48, 1.07, 0); leaf.castShadow = true; pivot.add(leaf);
  const knob = new THREE.Mesh(new THREE.SphereGeometry(.03, 12, 8), M.brass); knob.position.set(.86, 1.02, .05); pivot.add(knob);
  const sign = label(name, .34, .16, { size: .62, weight: 700 }); sign.position.set(.48, 1.62, .03); pivot.add(sign);
  let lamp = null;
  if (opts.lock) {
    lamp = new THREE.Mesh(new THREE.BoxGeometry(.05, .1, .02), new THREE.MeshBasicMaterial({ color: 0xff3030, toneMapped: false }));
    lamp.position.set(.86, 1.18, .04); pivot.add(lamp);
  }
  g.userData = { pivot, lamp, open: 0, want: 0 };
  onWall(g, Math.sin(ry), Math.cos(ry));
  return g;
}
{
  const floorTex = canvasTex(512, 512, (g, w, h) => {
    g.fillStyle = '#5c4e42'; g.fillRect(0, 0, w, h);
    for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) {
      g.fillStyle = `hsl(30, 20%, ${44 + ((i + j) % 2) * 4}%)`; g.fillRect(i * 256 + 3, j * 256 + 3, 250, 250);
      for (let k = 0; k < 30; k++) { g.fillStyle = `rgba(255,240,220,${Math.random() * .05})`; g.fillRect(i * 256 + Math.random() * 250, j * 256 + Math.random() * 250, 60 + Math.random() * 120, 2); }
    }
  }, [10, 8.33]);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(12, 10), new THREE.MeshStandardMaterial({ map: floorTex, roughness: .35, metalness: .05 }));
  floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true; lobby.add(floor);
  // corridor carpet
  const cTex = canvasTex(256, 64, (g, w, h) => {
    g.fillStyle = '#4a1e24'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#c9a050'; g.fillRect(0, 6, w, 3); g.fillRect(0, h - 9, w, 3);
    g.fillStyle = 'rgba(201,160,80,.35)'; for (let x = 16; x < w; x += 32) { g.beginPath(); g.arc(x, h / 2, 6, 0, Math.PI * 2); g.fill(); }
  }, [6, 1]);
  const carpet = new THREE.Mesh(new THREE.PlaneGeometry(12.6, 1.8), new THREE.MeshStandardMaterial({ map: cTex, roughness: 1 }));
  carpet.rotation.x = -Math.PI / 2; carpet.position.set(12.3, .001, 2.5); carpet.receiveShadow = true; lobby.add(carpet);

  // walls
  const slatTex = canvasTex(512, 256, (g, w, h) => {
    g.fillStyle = '#2a1a10'; g.fillRect(0, 0, w, h);
    for (let x = 0; x < w; x += 32) {
      const gr = g.createLinearGradient(x, 0, x + 22, 0);
      gr.addColorStop(0, '#5e3a24'); gr.addColorStop(.5, '#7e5636'); gr.addColorStop(1, '#4e3020');
      g.fillStyle = gr; g.fillRect(x + 4, 0, 22, h);
    }
  }, [6, 1]);
  wallPlane(12, 3.2, 0, -5, 0, new THREE.MeshStandardMaterial({ map: slatTex, roughness: .6 }));   // back
  wallPlane(10, 3.2, -6, 0, Math.PI / 2, M.wall);                                                   // left
  wallPlane(6.6, 3.2, 6, -1.7, -Math.PI / 2, M.wallLight);                                          // right, behind the lifts
  wallPlane(1.6, 3.2, 6, 4.2, -Math.PI / 2, M.wallLight);                                           // right, front of corridor
  wallPlane(12, 3.2, 0, 5, Math.PI, M.wall);                                                        // front
  wallPlane(12, 3.2, 12, 1.6, 0, M.wallLight);                                                      // corridor north
  wallPlane(12, 3.2, 12, 3.4, Math.PI, M.wallLight);                                                // corridor south
  wallPlane(1.8, 3.2, 18, 2.5, -Math.PI / 2, M.wallLight);                                          // corridor end
  const cfloor = new THREE.Mesh(new THREE.PlaneGeometry(12, 1.8), M.wall); cfloor.rotation.x = -Math.PI / 2; cfloor.position.set(12, -.001, 2.5); lobby.add(cfloor);

  // hotel name over the desk
  const name = label('MAISON DU RHIN', 2.6, .3, { bg: '#2a1a10', fg: '#e8c88a', size: .56, weight: 600 });
  name.position.set(1.5, 2.55, -4.98); lobby.add(name); onWall(name, 0, 1);

  // night window on the left wall
  const winTex = canvasTex(512, 256, (g, w, h) => {
    const gr = g.createLinearGradient(0, 0, 0, h); gr.addColorStop(0, '#0b1636'); gr.addColorStop(1, '#1a2a56');
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
    for (let i = 0; i < 60; i++) { g.fillStyle = `rgba(255,255,255,${Math.random() * .7})`; g.fillRect(Math.random() * w, Math.random() * h * .6, 1.5, 1.5); }
    g.fillStyle = '#0a0c12'; for (let x = 0; x <= w; x += w / 3) g.fillRect(x - 5, 0, 10, h); g.fillRect(0, 0, w, 8); g.fillRect(0, h - 8, w, 8);
  });
  const win = new THREE.Mesh(new THREE.PlaneGeometry(4.6, 2.2), new THREE.MeshBasicMaterial({ map: winTex, toneMapped: false }));
  win.rotation.y = Math.PI / 2; win.position.set(-5.98, 1.55, -.6); lobby.add(win); onWall(win, 1, 0);

  // reception desk (back wall, centred x=1.5)
  const deskFront = canvasTex(512, 128, (g, w, h) => {
    g.fillStyle = '#4a2e1c'; g.fillRect(0, 0, w, h);
    for (let x = 10; x < w; x += 46) { g.fillStyle = '#9a6a44'; g.fillRect(x, 10, 16, h - 20); }
  });
  const deskMat = new THREE.MeshStandardMaterial({ color: 0x4a2e1c, roughness: .6 });
  const desk = new THREE.Mesh(new THREE.BoxGeometry(3.2, 1.05, .8), [deskMat, deskMat, deskMat, deskMat, new THREE.MeshStandardMaterial({ map: deskFront, roughness: .55 }), deskMat]);
  desk.position.set(1.5, .525, -3.7); desk.castShadow = desk.receiveShadow = true; lobby.add(desk);
  const top = box(3.3, .05, .9, M.stone, 1.5, 1.075, -3.7, lobby); top.castShadow = true;
  const mon = rbox(.55, .34, .03, .02, .008, M.dark); mon.position.set(2.1, 1.36, -3.9); lobby.add(mon);
  const bellBase = cyl(.06, .065, .015, M.dark, 24); bellBase.position.set(.4, 1.108, -3.45); lobby.add(bellBase);
  const bell = new THREE.Mesh(new THREE.SphereGeometry(.05, 24, 12, 0, Math.PI * 2, 0, Math.PI / 2), M.brass); bell.position.set(.4, 1.115, -3.45); lobby.add(bell);
  const sign = label('Reception · back at 7:00', .62, .14, { bg: '#f4efe6', fg: '#2a1a10', size: .44 });
  sign.position.set(1.0, 1.16, -3.27); sign.rotation.x = -.2; lobby.add(sign);
  props.closedSign = sign;
  // the ID scanner at the desk (used by the fallback demo)
  const scanner = rbox(.26, .04, .18, .02, .01, M.dark); scanner.position.set(2.7, 1.12, -3.4); lobby.add(scanner);
  const scanGlow = new THREE.Mesh(new THREE.PlaneGeometry(.2, .12), new THREE.MeshBasicMaterial({ color: 0x40e8ff, transparent: true, opacity: .15, toneMapped: false }));
  scanGlow.rotation.x = -Math.PI / 2; scanGlow.position.set(2.7, 1.142, -3.4); lobby.add(scanGlow);
  props.scanGlow = scanGlow;

  // pendant lamps over the desk (glow only; one real light below)
  for (const px of [.7, 1.5, 2.3]) {
    const shade = new THREE.Mesh(new THREE.SphereGeometry(.16, 20, 10, 0, Math.PI * 2, 0, Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0xc9a050, metalness: .9, roughness: .3, side: THREE.DoubleSide }));
    shade.position.set(px, 2.45, -3.6); lobby.add(shade);
    const bulb = new THREE.Mesh(new THREE.SphereGeometry(.05, 12, 6), new THREE.MeshBasicMaterial({ color: 0xffe0b0, toneMapped: false }));
    bulb.position.set(px, 2.43, -3.6); lobby.add(bulb);
    const gl = glowSprite(0xffb070, .7); gl.position.set(px, 2.4, -3.6); lobby.add(gl);
  }

  // breakfast room door (back wall, x=-4)
  props.breakfastDoor = doorAt(-4, -5, 0, 'Breakfast', { mat: M.woodLight });
  // two lifts on the right wall
  for (const z of [-3.2, -1.4]) {
    const g = new THREE.Group(); g.position.set(6, 0, z); g.rotation.y = -Math.PI / 2; lobby.add(g); onWall(g, -1, 0);
    const fr = new THREE.Mesh(new THREE.BoxGeometry(1.3, 2.4, .08), M.brass); fr.position.set(0, 1.2, .02); g.add(fr);
    for (const s of [-1, 1]) { const d = new THREE.Mesh(new THREE.BoxGeometry(.54, 2.2, .04), M.steel); d.position.set(s * .275, 1.1, .07); g.add(d); }
    const btn = new THREE.Mesh(new THREE.CircleGeometry(.03, 16), new THREE.MeshBasicMaterial({ color: 0xffd080, toneMapped: false })); btn.position.set(.85, 1.15, .05); g.add(btn);
  }
  const liftSign = label('Lifts', .5, .16, { size: .6, weight: 700 }); liftSign.position.set(5.98, 2.65, -2.3); liftSign.rotation.y = -Math.PI / 2; lobby.add(liftSign); onWall(liftSign, -1, 0);
  const corrSign = label('Rooms 210–215 · Gym →', 1.3, .2, { size: .5 }); corrSign.position.set(5.98, 2.45, .5); corrSign.rotation.y = -Math.PI / 2; lobby.add(corrSign); onWall(corrSign, -1, 0);

  // corridor doors: north wall (z=1.6) even, south wall (z=3.4) odd
  props.doors = {};
  for (const [n, x] of [[210, 8], [212, 10.5], [214, 13]]) props.doors[n] = doorAt(x, 1.6, 0, String(n), { lock: true });
  for (const [n, x] of [[211, 9], [213, 11.5], [215, 14]]) props.doors[n] = doorAt(x, 3.4, Math.PI, String(n), { lock: true });
  props.gymDoor = doorAt(18, 2.5, -Math.PI / 2, 'Gym', { mat: M.woodLight });
  // corridor wall lamps
  for (const x of [7.4, 9.8, 12.2, 14.6, 17]) {
    const sc = new THREE.Mesh(new THREE.BoxGeometry(.18, .26, .06), new THREE.MeshBasicMaterial({ color: 0xffd8a0, toneMapped: false }));
    sc.position.set(x, 2.1, 1.63); lobby.add(sc); onWall(sc, 0, 1);
    const gl = glowSprite(0xffb070, .5); gl.position.set(x, 2.1, 1.7); lobby.add(gl); onWall(gl, 0, 1);
  }

  // glass entrance (front wall, x=-3.5): two sliding panes
  props.entrance = [];
  for (const s of [-1, 1]) {
    const p = new THREE.Mesh(new THREE.BoxGeometry(.9, 2.3, .03), M.glassPane); p.position.set(-3.5 + s * .45, 1.15, 4.96); lobby.add(p);
    p.userData.home = p.position.x; p.userData.side = s; props.entrance.push(p); onWall(p, 0, -1);
  }
  onWall(box(2.1, .12, .12, M.steel, -3.5, 2.36, 4.96, lobby), 0, -1);
  const mat = new THREE.Mesh(new THREE.PlaneGeometry(2, 1.2), M.carpet); mat.rotation.x = -Math.PI / 2; mat.position.set(-3.5, .002, 4.2); mat.receiveShadow = true; lobby.add(mat);

  // seating by the window
  const sofa = new THREE.Group(); sofa.position.set(-5.35, 0, -.6); sofa.rotation.y = Math.PI / 2; lobby.add(sofa);
  { const s = rbox(2.0, .4, .8, .08, .04, M.sofa); s.position.y = .28; sofa.add(s);
    const b = rbox(2.0, .5, .2, .08, .04, M.sofa); b.position.set(0, .62, -.32); sofa.add(b);
    for (const k of [-1, 1]) { const a = rbox(.18, .56, .8, .06, .03, M.sofa); a.position.set(k * 1.0, .34, 0); sofa.add(a); } }
  for (const [x, z, yaw] of [[-3.7, .9, -2.4], [-3.7, -2.1, -.7]]) {
    const c = new THREE.Group();
    const seat = rbox(.72, .2, .66, .06, .04, M.velvet); seat.position.y = .42; c.add(seat);
    const back = rbox(.72, .44, .14, .06, .04, M.velvet); back.position.set(0, .66, -.27); back.rotation.x = -.15; c.add(back);
    for (const s of [-1, 1]) { const arm = rbox(.12, .26, .66, .04, .03, M.velvet); arm.position.set(s * .36, .58, 0); c.add(arm); }
    c.position.set(x, 0, z); c.rotation.y = yaw; lobby.add(c);
  }
  const table = cyl(.42, .42, .04, M.stone, 32); table.position.set(-4.4, .42, -.6); lobby.add(table);
  const tleg = cyl(.05, .12, .4, M.brass, 16); tleg.position.set(-4.4, .2, -.6); lobby.add(tleg);
  // plants
  for (const [x, z] of [[-5.5, 4.4], [5.4, 4.4], [-5.4, -4.4], [-1.6, -4.5], [5.4, -4.4]]) {
    const pot = cyl(.22, .17, .45, M.pot, 20); pot.position.set(x, .225, z); lobby.add(pot);
    const leaves = new THREE.Mesh(new THREE.IcosahedronGeometry(.42, 1), M.plant); leaves.position.set(x, .85, z); leaves.scale.set(1, 1.3, 1); leaves.castShadow = true; lobby.add(leaves);
  }
  // rug in the middle of the lobby
  const rugTex = canvasTex(256, 256, (g, w, h) => {
    g.fillStyle = '#23364a'; g.fillRect(0, 0, w, h);
    g.strokeStyle = '#c9a050'; g.lineWidth = 6; g.strokeRect(14, 14, w - 28, h - 28);
    g.lineWidth = 2; g.strokeRect(30, 30, w - 60, h - 60);
  });
  const rug = new THREE.Mesh(new THREE.PlaneGeometry(4, 3), new THREE.MeshStandardMaterial({ map: rugTex, roughness: 1 }));
  rug.rotation.x = -Math.PI / 2; rug.position.set(0, .002, .8); rug.receiveShadow = true; lobby.add(rug);

  // charging dock beside the desk
  const dock = cyl(.34, .36, .02, M.dark, 32); dock.position.set(-.6, .01, -3.1); dock.receiveShadow = true; lobby.add(dock);
  const dockRing = new THREE.Mesh(new THREE.RingGeometry(.3, .33, 40), new THREE.MeshBasicMaterial({ color: 0x19c9b6, toneMapped: false }));
  dockRing.rotation.x = -Math.PI / 2; dockRing.position.set(-.6, .022, -3.1); lobby.add(dockRing);
}

/* ------------------------------------------------------------------ lights
   Hemisphere + one soft directional shadow that follows the robot + two point lights. */
scene.add(new THREE.HemisphereLight(0x8ea0d0, 0x3a2818, 1.1));
const sun = new THREE.DirectionalLight(0xffe2c0, 1.6);
sun.castShadow = true;
sun.shadow.mapSize.set(1024, 1024);
sun.shadow.camera.left = -3.5; sun.shadow.camera.right = 3.5; sun.shadow.camera.top = 3.5; sun.shadow.camera.bottom = -3.5;
sun.shadow.camera.near = .5; sun.shadow.camera.far = 14;
sun.shadow.bias = -.0005; sun.shadow.radius = 4;
scene.add(sun, sun.target);
const deskLight = new THREE.PointLight(0xffb070, 6, 7, 1.6); deskLight.position.set(1.5, 2.2, -3.0); scene.add(deskLight);
const corrLight = new THREE.PointLight(0xffc890, 5, 9, 1.4); corrLight.position.set(12, 2.4, 2.5); scene.add(corrLight);

/* ------------------------------------------------------------------ robot (from the pitch) */
const robot = new THREE.Group(); scene.add(robot);
const hinge = new THREE.Group();
let tabletScreen;
const face = { mode: 'idle', ear: 0, mouth: 0, talking: false, look: { x: 0, y: 0 }, tLook: { x: 0, y: 0 }, blink: 0, nextBlink: 2, nextLook: 0, dim: 1 };
{
  const skirt = cyl(.24, .24, .05, M.dark); skirt.position.y = .035; robot.add(skirt);
  const ring = new THREE.Mesh(new THREE.TorusGeometry(.243, .006, 8, 64), M.lidar); ring.rotation.x = Math.PI / 2; ring.position.y = .062; robot.add(ring);
  const core = cyl(.205, .205, .06, M.dark); core.position.y = .09; robot.add(core);
  const fg = canvasTex(128, 128, (g, w, h) => {
    const gr = g.createRadialGradient(64, 64, 30, 64, 64, 64);
    gr.addColorStop(0, 'rgba(80,230,255,0)'); gr.addColorStop(.62, 'rgba(80,230,255,.55)'); gr.addColorStop(.75, 'rgba(80,230,255,.15)'); gr.addColorStop(1, 'rgba(80,230,255,0)');
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
  });
  const floorGlow = new THREE.Mesh(new THREE.PlaneGeometry(.8, .8), new THREE.MeshBasicMaterial({ map: fg, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }));
  floorGlow.rotation.x = -Math.PI / 2; floorGlow.position.y = .004; robot.add(floorGlow);
  robot.userData.ringGlow = floorGlow;

  const puck = new THREE.Group(); puck.position.set(0, .067, .225); robot.add(puck);
  const b1 = cyl(.062, .062, .012, M.dark, 24); b1.position.y = .006; puck.add(b1);
  const w1 = cyl(.057, .057, .026, M.glass, 24); w1.position.y = .025; puck.add(w1);
  const las = new THREE.Mesh(new THREE.TorusGeometry(.0575, .002, 6, 32), M.laser); las.rotation.x = Math.PI / 2; las.position.y = .025; puck.add(las);
  const t1 = cyl(.058, .062, .012, M.dark, 24); t1.position.y = .044; puck.add(t1);

  const prof = [[0, .12], [.25, .12], [.285, .128], [.299, .15], [.3, .19], [.293, .25], [.28, .31], [.262, .36], [.24, .395], [.215, .415], [.19, .42], [0, .42]].map(([r, y]) => new THREE.Vector2(r, y));
  const body = new THREE.Mesh(new THREE.LatheGeometry(prof, 64), M.white); body.castShadow = true; robot.add(body);
  const band = cyl(.3035, .3045, .035, M.teal, 64); band.position.y = .175; robot.add(band);
  const capProf = [[0, .415], [.2, .415], [.198, .43], [.185, .452], [.16, .465], [0, .468]].map(([r, y]) => new THREE.Vector2(r, y));
  const cap = new THREE.Mesh(new THREE.LatheGeometry(capProf, 48), M.grey); cap.castShadow = true; robot.add(cap);
  const st = new THREE.Mesh(new THREE.SphereGeometry(.018, 12, 6), M.status); st.scale.set(1.6, 1, .5); st.position.set(0, .31, .281); robot.add(st);

  const neck = cyl(.036, .042, .34, M.white, 24); neck.position.y = .63; robot.add(neck);
  const collar = cyl(.05, .05, .025, M.teal, 24); collar.position.y = .475; robot.add(collar);
  const yoke = rbox(.17, .03, .05, .012, .008, M.grey); yoke.position.y = .805; robot.add(yoke);
  for (const s of [-1, 1]) { const a = rbox(.022, .06, .05, .008, .006, M.grey); a.position.set(s * .075, .835, 0); robot.add(a); }

  hinge.position.y = .845; robot.add(hinge);
  const knuckle = cyl(.019, .019, .128, M.teal, 16); knuckle.rotation.z = Math.PI / 2; hinge.add(knuckle);
  const FW = .38, FH = .26, FD = .036, fz = FH / 2 + .012;
  const frame = rbox(FW, FH, FD, .03, .012, M.white); frame.position.y = fz; hinge.add(frame);
  const bulge = rbox(FW * .6, FH * .55, .03, .02, .01, M.grey); bulge.position.set(0, fz - .01, -.022); hinge.add(bulge);
  const bezel = new THREE.Mesh(new THREE.ShapeGeometry(roundedRectShape(FW - .03, FH - .03, .014)), new THREE.MeshStandardMaterial({ color: 0x050608, roughness: .1 }));
  bezel.position.set(0, fz, FD / 2 + .0008); hinge.add(bezel);

  const fc = document.createElement('canvas'); fc.width = 512; fc.height = 342;
  const faceTex = new THREE.CanvasTexture(fc); faceTex.colorSpace = THREE.SRGBColorSpace; faceTex.anisotropy = 4;
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(FW - .05, (FW - .05) * 342 / 512), new THREE.MeshBasicMaterial({ map: faceTex, toneMapped: false }));
  screen.position.set(0, fz, FD / 2 + .0015); hinge.add(screen);
  tabletScreen = screen;
  face.canvas = fc; face.ctx = fc.getContext('2d'); face.tex = faceTex;
  const sg = glowSprite(0x2080ff, .55); sg.position.set(0, fz, FD / 2 + .02); sg.material.opacity = .12; hinge.add(sg);

  face.earSprites = [];
  for (const s of [-1, 1]) {
    const e = rbox(.012, .07, .03, .005, .004, M.ear); e.position.set(s * (FW / 2 + .004), fz, 0); hinge.add(e);
    const eg = glowSprite(0x30ffe0, .16); eg.position.set(s * (FW / 2 + .01), fz, .01); eg.material.opacity = 0; hinge.add(eg); face.earSprites.push(eg);
  }

  const bz = fz + FH / 2 + .011;
  const bar = rbox(.17, .026, .03, .01, .008, M.dark); bar.position.set(0, bz, .002); hinge.add(bar);
  for (const [x, r] of [[0, .0075], [-.055, .0055], [.055, .0055]]) {
    const rr = cyl(r + .0025, r + .0025, .004, M.lensRing, 16); rr.rotation.x = Math.PI / 2; rr.position.set(x, bz, .018); hinge.add(rr);
    const l = new THREE.Mesh(new THREE.SphereGeometry(r, 12, 6), M.lens); l.scale.z = .45; l.position.set(x, bz, .02); hinge.add(l);
  }

  // scan beam (face + depth check)
  const h = 1.1, cg = new THREE.ConeGeometry(.42, h, 32, 1, true); cg.translate(0, -h / 2, 0); cg.rotateX(-Math.PI / 2);
  const beam = new THREE.Mesh(cg, new THREE.MeshBasicMaterial({ color: 0x40e8ff, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false }));
  beam.position.set(0, bz, .02); hinge.add(beam);
  robot.userData.beam = beam;
}

/* key card and ID card props */
function makeCard(kind) {
  const tex = canvasTex(344, 216, (g, w, h) => {
    g.beginPath(); g.roundRect ? g.roundRect(0, 0, w, h, 18) : g.rect(0, 0, w, h); g.clip();
    if (kind === 'key') {
      const gr = g.createLinearGradient(0, 0, w, h); gr.addColorStop(0, '#0fb5a8'); gr.addColorStop(1, '#0b5f7a');
      g.fillStyle = gr; g.fillRect(0, 0, w, h);
      g.fillStyle = 'rgba(255,255,255,.95)'; g.font = `700 30px ${FONT}`; g.fillText('Room 214', 24, 52);
      g.strokeStyle = 'rgba(255,255,255,.9)'; g.lineWidth = 8;
      g.beginPath(); g.arc(80, 140, 26, 0, Math.PI * 2); g.stroke();
      g.beginPath(); g.moveTo(106, 140); g.lineTo(190, 140); g.moveTo(170, 140); g.lineTo(170, 162); g.moveTo(150, 140); g.lineTo(150, 158); g.stroke();
    } else {
      g.fillStyle = '#f5f3ee'; g.fillRect(0, 0, w, h);
      g.fillStyle = '#d23b4c'; g.fillRect(0, 0, w, 44);
      g.fillStyle = '#fff'; g.font = `700 24px ${FONT}`; g.fillText('ID', 20, 31);
      g.fillStyle = '#c9ccd2'; g.fillRect(22, 64, 90, 120);
      g.fillStyle = '#9aa0aa'; g.beginPath(); g.arc(67, 108, 22, 0, Math.PI * 2); g.fill(); g.fillRect(37, 138, 60, 46);
      g.fillStyle = '#b8bcc4'; for (let i = 0; i < 4; i++) g.fillRect(132, 76 + i * 28, 170 - i * 24, 12);
    }
  });
  const m = new THREE.Mesh(new THREE.PlaneGeometry(.25, .16), new THREE.MeshBasicMaterial({ map: tex, transparent: true, side: THREE.DoubleSide, toneMapped: false }));
  m.visible = false; m.userData.s = 0; scene.add(m);
  return m;
}
const cards = { key: makeCard('key'), id: makeCard('id') };

/* key-card encoder on the reception desk: the hotel's lock system writes a new key card; BellBot only asks for it */
const encoder = (() => {
  const g = new THREE.Group(); g.position.set(1.55, 1.1, -3.42); scene.add(g);
  const body = rbox(.22, .12, .17, .025, .008, M.dark); body.position.set(0, .06, 0); g.add(body);
  const lid = rbox(.2, .012, .15, .02, .004, M.steel); lid.position.set(0, .124, -.002); g.add(lid);
  const slotMat = new THREE.MeshBasicMaterial({ color: 0x020203 });
  box(.11, .008, .02, slotMat, 0, .131, -.03, g);                       // top slot: blank cards go in
  box(.11, .008, .004, slotMat, 0, .035, .086, g);                      // front slot: the written card comes out
  const tray = rbox(.13, .012, .1, .01, .003, M.brass); tray.position.set(0, .006, .14); g.add(tray);
  box(.13, .02, .006, M.brass, 0, .016, .19, g).castShadow = true;
  const led = new THREE.Mesh(new THREE.CircleGeometry(.008, 16), new THREE.MeshBasicMaterial({ color: 0x40ffa0, transparent: true, toneMapped: false }));
  led.position.set(.085, .095, .0862); g.add(led);
  const ledGlow = glowSprite(0x40ffa0, .06); ledGlow.position.set(.085, .095, .095); g.add(ledGlow);
  // a small progress bar beside the LED, lit while the card is written
  const barBg = new THREE.Mesh(new THREE.PlaneGeometry(.1, .008), new THREE.MeshBasicMaterial({ color: 0x0a2030, toneMapped: false }));
  barBg.position.set(-.02, .095, .0862); g.add(barBg);
  const bar = new THREE.Mesh(new THREE.PlaneGeometry(.1, .008), new THREE.MeshBasicMaterial({ color: 0x40d8ff, toneMapped: false }));
  bar.position.set(-.02, .095, .0865); bar.scale.x = .001; g.add(bar);
  const writeGlow = glowSprite(0x40d8ff, .35); writeGlow.position.set(0, .14, 0); writeGlow.material.opacity = 0; g.add(writeGlow);
  const tag = label('KEY CARDS', .09, .016, { bg: '#14171c', fg: '#c9a050', size: .6 }); tag.position.set(-.02, .065, .0862); g.add(tag);
  // the card: blank while it goes in, the room's key face when it comes out
  const canvas = document.createElement('canvas'); canvas.width = 344; canvas.height = 216;
  const tex = new THREE.CanvasTexture(canvas); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
  function drawCard(room) {
    const c = canvas.getContext('2d'), w = canvas.width, h = canvas.height;
    c.clearRect(0, 0, w, h); c.save(); c.beginPath(); if (c.roundRect) c.roundRect(0, 0, w, h, 18); else c.rect(0, 0, w, h); c.clip();
    if (room === null) { c.fillStyle = '#f2efe8'; c.fillRect(0, 0, w, h); c.fillStyle = '#d8d2c6'; c.fillRect(0, h - 46, w, 14); }
    else {
      const gr = c.createLinearGradient(0, 0, w, h); gr.addColorStop(0, '#0fb5a8'); gr.addColorStop(1, '#0b5f7a');
      c.fillStyle = gr; c.fillRect(0, 0, w, h);
      c.fillStyle = 'rgba(255,255,255,.95)'; c.font = `700 34px ${FONT}`; c.fillText(room ? 'Room ' + room : 'Room key', 24, 56);
      c.font = `600 20px ${FONT}`; c.fillStyle = '#f0d9a8'; c.fillText('MAISON DU RHIN', 24, 190);
      c.strokeStyle = 'rgba(255,255,255,.9)'; c.lineWidth = 8;
      c.beginPath(); c.arc(250, 110, 22, 0, Math.PI * 2); c.stroke();
      c.beginPath(); c.moveTo(272, 110); c.lineTo(322, 110); c.moveTo(310, 110); c.lineTo(310, 128); c.stroke();
    }
    c.restore(); tex.needsUpdate = true;
  }
  const faceMat = new THREE.MeshStandardMaterial({ map: tex, roughness: .35, transparent: true });
  const card = new THREE.Mesh(new THREE.BoxGeometry(.086, .054, .0015), [M.white, M.white, M.white, M.white, faceMat, M.white]);
  card.castShadow = true; card.visible = false; g.add(card);
  drawCard(null);
  return { card, led, ledGlow, bar, writeGlow, drawCard, job: null, resting: false };
})();
const ENCODER_FOCUS = new V3(1.55, 1.15, -3.3);
function printKey(opts) {
  const room = opts && opts.room != null ? String(opts.room).replace(/[^\w -]/g, '').slice(0, 8) : '';
  if (encoder.job) { finishEncoderShot(encoder.job); if (!encoder.job.done) encoder.job.resolve(false); }
  encoder.drawCard(null);
  encoder.resting = false;
  let resolve; const done = new Promise((r) => { resolve = r; });
  encoder.job = { room, t0: performance.now(), ms: REDUCED ? 600 : 4200, written: false, resolve, shot: null, done: false };
  // Third person: frame the desk while the card is written, then go back to the previous shot.
  if (!fly && !tabletView) {
    encoder.job.shot = { want: { ...cam.want }, hold: cam.hold };
    cam.hold = ENCODER_FOCUS.clone(); cam.userUntil = 0;
    shot(.35, .38, 1.5);
  }
  emit('keyPrinting', { room });
  return done;
}
function finishEncoderShot(job) {
  if (!job.shot) return;
  if (cam.hold && cam.hold.equals(ENCODER_FOCUS)) { cam.hold = job.shot.hold; cam.want = job.shot.want; }
  job.shot = null;
}
function collectKey() { encoder.resting = false; encoder.card.visible = false; }
function updateEncoder(t) {
  const e = encoder, j = e.job, card = e.card;
  const ease = (k) => 1 - Math.pow(1 - clamp(k, 0, 1), 3);
  let ledColor = 0x40ffa0, ledOn = 1, glow = 0, bar = 0;
  if (j) {
    const k = (performance.now() - j.t0) / j.ms;   // 0..1 over the print; the camera stays a little longer
    card.visible = true;
    if (k < .35) {                                   // LED blinks; the blank card appears and slides into the top slot
      ledColor = 0xffb030; ledOn = Math.sin(t * 22) > 0 ? 1 : .15;
      card.rotation.set(0, 0, 0);
      card.scale.setScalar(Math.max(.001, Math.min(1, k / .12)));
      card.position.set(0, .21 - ease((k - .15) / .2) * .2, -.03);
    } else if (k < .72) {                            // writing: blue pulse and progress
      card.visible = false;
      ledColor = 0x40d8ff; ledOn = .6 + .4 * Math.sin(t * 9);
      glow = .35 + .25 * Math.sin(t * 9); bar = (k - .35) / .37;
    } else {                                         // the written card pops out of the front slot into the tray
      if (!j.written) { j.written = true; e.drawCard(j.room); }
      const q = ease((k - .72) / .2);
      bar = 1;
      card.scale.setScalar(1);
      card.position.set(0, .035 + Math.sin(q * Math.PI) * .03 - q * .016, .05 + q * .09);
      card.rotation.set(-Math.PI / 2 + .12 * (1 - q), 0, 0);
      if (k >= 1 && !j.done) {
        j.done = true; e.resting = true;
        emit('keyPrinted', { room: j.room });
        j.resolve(true);
      }
      if (k >= 1.6) { finishEncoderShot(j); e.job = null; }
    }
  } else if (!e.resting) card.visible = false;
  e.led.material.color.setHex(ledColor); e.ledGlow.material.color.setHex(ledColor);
  e.led.material.opacity = ledOn; e.ledGlow.material.opacity = .9 * ledOn;
  e.writeGlow.material.opacity = glow;
  const b = Math.max(.001, bar);
  e.bar.scale.x = b; e.bar.position.x = -.02 - .05 * (1 - b);
}

/* ------------------------------------------------------------------ guest: a simple figure */
const guest = new THREE.Group(); scene.add(guest);
{
  const coat = new THREE.MeshStandardMaterial({ color: 0x8a5a2e, roughness: .8 });
  const pants = new THREE.MeshStandardMaterial({ color: 0x232838, roughness: .8 });
  const skin = new THREE.MeshStandardMaterial({ color: 0xd8a888, roughness: .6 });
  const hair = new THREE.MeshStandardMaterial({ color: 0x2a1c14, roughness: .9 });
  const legs = [];
  for (const s of [-1, 1]) {
    const hip = new THREE.Group(); hip.position.set(s * .1, .86, 0); guest.add(hip);
    const leg = new THREE.Mesh(new THREE.CapsuleGeometry(.065, .7, 4, 10), pants); leg.position.y = -.42; leg.castShadow = true; hip.add(leg);
    legs.push(hip);
  }
  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(.19, .5, 4, 14), coat); torso.position.y = 1.2; torso.scale.z = .7; torso.castShadow = true; guest.add(torso);
  const arms = [];
  for (const s of [-1, 1]) {
    const sh = new THREE.Group(); sh.position.set(s * .25, 1.45, 0); guest.add(sh);
    const arm = new THREE.Mesh(new THREE.CapsuleGeometry(.05, .5, 4, 8), coat); arm.position.y = -.3; arm.castShadow = true; sh.add(arm);
    arms.push(sh);
  }
  const head = new THREE.Mesh(new THREE.SphereGeometry(.12, 20, 14), skin); head.position.y = 1.66; head.castShadow = true; guest.add(head);
  const hr = new THREE.Mesh(new THREE.SphereGeometry(.125, 20, 10, 0, Math.PI * 2, 0, Math.PI * .55), hair); hr.position.set(0, 1.675, -.01); hr.rotation.x = -.25; guest.add(hr);
  const nose = new THREE.Mesh(new THREE.SphereGeometry(.02, 8, 6), skin); nose.position.set(0, 1.65, .12); guest.add(nose);
  guest.userData = { legs, arms };
}
const GUEST_HEAD_Y = 1.66;

/* ------------------------------------------------------------------ places + waypoint graph
   Place ids follow what the guest asks for. Each node: [x, z, facing yaw or null]. */
const NODES = {
  dock: [-.6, -3.1, 0],
  reception: [1.7, -2.7, null],
  keyDesk: [2.35, -2.75, -Math.PI / 2],   // beside the key-card encoder; the guest stands at KEY_GUEST
  entrance: [-3.3, 2.7, null],
  hall: [0, 1.4, null],
  lounge: [-2.6, -.5, null],
  bk_mid: [-1.9, -2.9, null],
  breakfast: [-4, -4.1, null],
  lifts: [4.7, -2.3, null],
  corridor: [5.3, 2.5, null],
  c210: [8, 2.5, null],
  c212: [10.5, 2.5, null],
  room214: [13, 2.45, Math.PI],
  c215: [14.6, 2.5, null],
  gym: [17.1, 2.5, null],
};
const EDGES = [
  ['dock', 'reception'], ['dock', 'hall'], ['dock', 'bk_mid'], ['reception', 'hall'], ['reception', 'lifts'], ['reception', 'keyDesk'],
  ['hall', 'entrance'], ['hall', 'lounge'], ['hall', 'bk_mid'], ['hall', 'lifts'], ['hall', 'corridor'],
  ['lounge', 'entrance'], ['lounge', 'bk_mid'], ['bk_mid', 'breakfast'], ['lifts', 'corridor'],
  ['corridor', 'c210'], ['c210', 'c212'], ['c212', 'room214'], ['room214', 'c215'], ['c215', 'gym'],
];
const ALIASES = {
  desk: 'reception', 'front desk': 'reception', lobby: 'hall', door: 'entrance', exit: 'entrance', outside: 'entrance',
  restaurant: 'breakfast', 'breakfast room': 'breakfast', fitness: 'gym', elevator: 'lifts', elevators: 'lifts', lift: 'lifts',
  seating: 'lounge', home: 'dock', keydesk: 'keyDesk', '214': 'room214', 'room 214': 'room214',
};
const nodePos = (id) => new V3(NODES[id][0], 0, NODES[id][1]);
const ADJ = {};
for (const [a, b] of EDGES) { (ADJ[a] = ADJ[a] || []).push(b); (ADJ[b] = ADJ[b] || []).push(a); }
function resolvePlace(id) {
  if (!id) return null;
  const k = String(id).trim().toLowerCase();
  if (NODES[k] && !k.startsWith('c2') && k !== 'bk_mid') return k;
  return ALIASES[k] || (NODES[k] ? k : null);
}
function nearestNode(p) {
  let best = null, bd = 1e9;
  for (const id in NODES) { const d = nodePos(id).distanceTo(p); if (d < bd) { bd = d; best = id; } }
  return best;
}
function findPath(fromPos, goal) {
  const start = nearestNode(fromPos);
  const dist = { [start]: 0 }, prev = {}, open = new Set([start]);
  while (open.size) {
    let u = null; for (const n of open) if (u === null || dist[n] < dist[u]) u = n;
    open.delete(u);
    if (u === goal) break;
    for (const v of ADJ[u] || []) {
      const d = dist[u] + nodePos(u).distanceTo(nodePos(v));
      if (dist[v] === undefined || d < dist[v]) { dist[v] = d; prev[v] = u; open.add(v); }
    }
  }
  const ids = [goal]; while (ids[0] !== start) { const p = prev[ids[0]]; if (!p) break; ids.unshift(p); }
  const pts = ids.map(nodePos);
  // skip the first node when we are already past it toward the second
  if (pts.length > 1 && fromPos.distanceTo(pts[1]) < pts[0].distanceTo(pts[1])) pts.shift();
  if (pts.length > 1 && fromPos.distanceTo(pts[0]) < .3) pts.shift();
  return pts;
}

/* ------------------------------------------------------------------ navigation
   The floor as a grid of 10 cm cells, built from the scene itself: every mesh between the floor and
   head height leaves its footprint, an oriented box in x/z. Furniture may move: before a plan the
   footprints are checked (at most once a second) and the grid is rebuilt when one changes. Each cell keeps its clearance (the
   distance to the nearest footprint), so one grid serves BellBot and the guest, each with its own
   radius. Both plan with A* (8-connected, octile heuristic) and string pulling. The other one is a
   moving disc of extra cost, evaluated at each cell centre from its exact position, so the space it
   occupies slides along with it. BellBot's waypoint routes are cheaper lanes for its own plans. */
const ROBOT_BODY = .3, GUEST_BODY = .25;           // footprints that never overlap anything
const ROBOT_PLAN_R = .42, GUEST_PLAN_R = .34;      // planning radius: the body plus a margin
const BODY_GAP = ROBOT_BODY + GUEST_BODY + .05;    // the closest BellBot and the guest come
const NAV = { cell: .1, x0: -6.4, z0: -5.4, nx: 248, nz: 128, clr: null, lane: null, boxes: [], sig: 0, checkAt: 0 };
const NAV_CAP = 1.2;                               // clearances are capped here
const NAV_OPENINGS = [[-4.4, 4.7, -2.6, 5.3]];      // the glass entrance: a gap in the front wall
const navSkip = new Set([robot, guest, cards.key, cards.id]);   // not obstacles
for (const p of props.entrance) p.userData.navSkip = true;       // the sliding panes open for whoever comes

function navFootprints() {
  scene.updateMatrixWorld(true);
  const out = [], c = new V3();
  const walk = (o) => {
    if (navSkip.has(o)) return;
    if (o.isMesh && o.geometry && !o.userData.navSkip) {
      const g = o.geometry; if (!g.boundingBox) g.computeBoundingBox();
      const bb = g.boundingBox, e = o.matrixWorld.elements;
      let ux = e[0], uz = e[2], L = Math.hypot(ux, uz);
      if (L < 1e-6) { ux = 1; uz = 0; L = 1; }
      ux /= L; uz /= L;
      let y0 = 1e9, y1 = -1e9, u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9;
      for (let i = 0; i < 8; i++) {
        c.set(i & 1 ? bb.max.x : bb.min.x, i & 2 ? bb.max.y : bb.min.y, i & 4 ? bb.max.z : bb.min.z).applyMatrix4(o.matrixWorld);
        const u = c.x * ux + c.z * uz, v = c.z * ux - c.x * uz;
        y0 = Math.min(y0, c.y); y1 = Math.max(y1, c.y);
        u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
      }
      if (y1 > .05 && y0 < 1.9) navCut(out, { ux, uz, u0, u1, v0, v1 });   // not floor marks, not lamps overhead
    }
    for (const ch of o.children) walk(ch);
  };
  walk(scene);
  return out;
}
// A wall (thin, long along u) that crosses an opening is split in two around it.
function navCut(out, b) {
  if (b.v1 - b.v0 < .15) {
    for (const [x0, z0, x1, z1] of NAV_OPENINGS) {
      const us = [], vs = [];
      for (const [x, z] of [[x0, z0], [x1, z0], [x0, z1], [x1, z1]]) { us.push(x * b.ux + z * b.uz); vs.push(z * b.ux - x * b.uz); }
      const ua = Math.min(...us), ub = Math.max(...us), va = Math.min(...vs), vb = Math.max(...vs);
      if (b.v1 <= va || b.v0 >= vb || b.u1 <= ua || b.u0 >= ub) continue;
      if (b.u0 < ua) navCut(out, Object.assign({}, b, { u1: ua }));
      if (b.u1 > ub) navCut(out, Object.assign({}, b, { u0: ub }));
      return;
    }
  }
  out.push({ ux: b.ux, uz: b.uz, cu: (b.u0 + b.u1) / 2, cv: (b.v0 + b.v1) / 2, hu: (b.u1 - b.u0) / 2, hv: (b.v1 - b.v0) / 2 });
}
function boxDist(b, x, z) {
  const du = Math.abs(x * b.ux + z * b.uz - b.cu) - b.hu, dv = Math.abs(z * b.ux - x * b.uz - b.cv) - b.hv;
  return Math.hypot(Math.max(du, 0), Math.max(dv, 0));
}
/** Exact distance from a floor point to the nearest footprint (capped at NAV_CAP). */
function navClearance(x, z) {
  let d = NAV_CAP;
  for (const b of NAV.boxes) { const e = boxDist(b, x, z); if (e < d) d = e; }
  return d;
}
function navSig(boxes) {
  let s = boxes.length;
  for (const b of boxes) s += b.cu * 1.1 + b.cv * 1.3 + b.hu * 1.7 + b.hv * 1.9 + b.ux * .7;
  return s;
}
const navX = (k) => NAV.x0 + (k % NAV.nx + .5) * NAV.cell;
const navZ = (k) => NAV.z0 + (Math.floor(k / NAV.nx) + .5) * NAV.cell;
function navCell(x, z) {
  const i = Math.floor((x - NAV.x0) / NAV.cell), j = Math.floor((z - NAV.z0) / NAV.cell);
  return i < 0 || j < 0 || i >= NAV.nx || j >= NAV.nz ? -1 : j * NAV.nx + i;
}
function navBuild(boxes) {
  const { nx, nz, cell, x0, z0 } = NAV;
  const clr = new Float32Array(nx * nz).fill(NAV_CAP);
  for (const b of boxes) {
    const ex = Math.abs(b.ux) * b.hu + Math.abs(b.uz) * b.hv + NAV_CAP, ez = Math.abs(b.uz) * b.hu + Math.abs(b.ux) * b.hv + NAV_CAP;
    const cx = b.cu * b.ux - b.cv * b.uz, cz = b.cu * b.uz + b.cv * b.ux;
    const i0 = Math.max(0, Math.floor((cx - ex - x0) / cell)), i1 = Math.min(nx - 1, Math.ceil((cx + ex - x0) / cell));
    const j0 = Math.max(0, Math.floor((cz - ez - z0) / cell)), j1 = Math.min(nz - 1, Math.ceil((cz + ez - z0) / cell));
    for (let j = j0; j <= j1; j++) {
      const pz = z0 + (j + .5) * cell;
      for (let i = i0; i <= i1; i++) { const k = j * nx + i, d = boxDist(b, x0 + (i + .5) * cell, pz); if (d < clr[k]) clr[k] = d; }
    }
  }
  if (!NAV.lane) {
    // 0 on BellBot's waypoint routes, rising to 1 at 0.8 m from them
    NAV.lane = new Float32Array(nx * nz);
    for (let k = 0; k < nx * nz; k++) {
      const p = { x: navX(k), z: navZ(k) };
      let d = 1e9;
      for (const [a, b] of EDGES) d = Math.min(d, segmentDistance(p, nodePos(a), nodePos(b)).d);
      NAV.lane[k] = Math.min(1, d / .8);
    }
  }
  NAV.clr = clr; NAV.boxes = boxes; NAV.sig = navSig(boxes);
  if (navDbg) navDbg.dirty = true;
}
function navRefresh() {
  if (simTime < NAV.checkAt) return;
  NAV.checkAt = simTime + 1;
  const boxes = navFootprints();
  if (Math.abs(navSig(boxes) - NAV.sig) > 1e-4) navBuild(boxes);
}

// Moving agents: a capsule from where they stand to a little ahead of them, with a hard core
// (the two bodies would touch) and a soft rim. The cost is smooth in the distance.
function navDisc(p, yaw, ahead) {
  return { ax: p.x, az: p.z, bx: p.x + Math.sin(yaw) * ahead, bz: p.z + Math.cos(yaw) * ahead, hard: BODY_GAP + .05, soft: .5 };
}
function navDyn(x, z, discs) {
  let w = 0;
  for (const o of discs) {
    const abx = o.bx - o.ax, abz = o.bz - o.az, l2 = abx * abx + abz * abz;
    const t = l2 > 1e-9 ? clamp(((x - o.ax) * abx + (z - o.az) * abz) / l2, 0, 1) : 0;
    const f = (o.hard + o.soft - Math.hypot(o.ax + abx * t - x, o.az + abz * t - z)) / o.soft;
    if (f > 0) w += 30 * Math.min(f, 2.5) ** 2;
  }
  return w;
}
function navStep(k, spec) {
  const c = NAV.clr[k];
  if (c < spec.r) return Infinity;
  let w = 1;
  if (c < spec.r + .4) { const t = (spec.r + .4 - c) / .4; w += 2 * t * t; }   // keep off walls and furniture
  if (spec.lane) w += .5 * NAV.lane[k];
  if (spec.discs.length) w += navDyn(navX(k), navZ(k), spec.discs);
  return w;
}

const NAVN = NAV.nx * NAV.nz;
const aG = new Float32Array(NAVN), aFrom = new Int32Array(NAVN), aSeen = new Uint32Array(NAVN), aShut = new Uint32Array(NAVN);
const aCost = new Float32Array(NAVN), aCostAt = new Uint32Array(NAVN);
const heapK = new Int32Array(NAVN * 8), heapF = new Float32Array(NAVN * 8);
let aRun = 0, heapN = 0;
function heapPush(k, f) {
  let i = heapN++;
  while (i > 0) { const p = (i - 1) >> 1; if (heapF[p] <= f) break; heapK[i] = heapK[p]; heapF[i] = heapF[p]; i = p; }
  heapK[i] = k; heapF[i] = f;
}
function heapPop() {
  const top = heapK[0], k = heapK[--heapN], f = heapF[heapN];
  let i = 0;
  for (;;) {
    let c = 2 * i + 1; if (c >= heapN) break;
    if (c + 1 < heapN && heapF[c + 1] < heapF[c]) c++;
    if (heapF[c] >= f) break;
    heapK[i] = heapK[c]; heapF[i] = heapF[c]; i = c;
  }
  heapK[i] = k; heapF[i] = f;
  return top;
}
function navCost(k, spec) {
  if (aCostAt[k] !== aRun) { aCostAt[k] = aRun; aCost[k] = navStep(k, spec); }
  return aCost[k];
}
function navNearestFree(k, r) {
  const nx = NAV.nx, ci = k % nx, cj = (k / nx) | 0;
  for (let rad = 0; rad < 40; rad++) {
    let best = -1, bd = 1e9;
    for (let j = cj - rad; j <= cj + rad; j++) for (let i = ci - rad; i <= ci + rad; i++) {
      if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== rad || i < 0 || j < 0 || i >= nx || j >= NAV.nz) continue;
      const q = j * nx + i, d = (i - ci) ** 2 + (j - cj) ** 2;
      if (NAV.clr[q] >= r && d < bd) { bd = d; best = q; }
    }
    if (best >= 0) return best;
  }
  return -1;
}
const DI = [1, -1, 0, 0, 1, 1, -1, -1], DJ = [0, 0, 1, -1, 1, -1, 1, -1];
// Straight walk from a to b stays clear: off the furniture (by the planning radius, or by what the
// ends have when they are tighter) and outside the hard core of the other agent.
function navLine(a, b, spec) {
  const ka = navCell(a.x, a.z), kb = navCell(b.x, b.z);
  if (ka < 0 || kb < 0) return false;
  const need = Math.max(spec.r, Math.min(spec.r + .08, NAV.clr[ka], NAV.clr[kb]));
  const n = Math.ceil(a.distanceTo(b) / .05);
  for (let i = 1; i <= n; i++) {
    const x = a.x + (b.x - a.x) * i / n, z = a.z + (b.z - a.z) * i / n, k = navCell(x, z);
    if (k < 0 || NAV.clr[k] < need) return false;
    if (spec.discs.length && navDyn(x, z, spec.discs) > 30) return false;
  }
  return true;
}
/** A* from `from` to `to` for an agent `spec` = { r, lane, discs }. Returns the smoothed points after
    `from` (the last one is `to` when it is reachable: `reached`), or null when there is no way. */
function navPlan(from, to, spec) {
  navRefresh();   // furniture is checked only when someone plans (at most once a second), not every frame
  if (!NAV.clr) return null;
  let s = navCell(from.x, from.z), t = navCell(to.x, to.z);
  if (s < 0 || t < 0) return null;
  const startFree = NAV.clr[s] >= spec.r, goalFree = NAV.clr[t] >= spec.r;
  if (!startFree) s = navNearestFree(s, spec.r);
  if (!goalFree) t = navNearestFree(t, spec.r);
  if (s < 0 || t < 0) return null;
  aRun++; heapN = 0;
  const nx = NAV.nx, tx = t % nx, tz = (t / nx) | 0;
  const h = (k) => { const dx = Math.abs(k % nx - tx), dz = Math.abs(((k / nx) | 0) - tz); return dx + dz + (Math.SQRT2 - 2) * Math.min(dx, dz); };
  aG[s] = 0; aSeen[s] = aRun; aFrom[s] = -1; heapPush(s, h(s));
  let found = false, n = 0;
  while (heapN) {
    const k = heapPop();
    if (aShut[k] === aRun) continue;
    aShut[k] = aRun;
    if (k === t) { found = true; break; }
    if (++n > 40000) break;
    const i = k % nx, j = (k / nx) | 0, ck = navCost(k, spec);
    for (let d = 0; d < 8; d++) {
      const di = DI[d], dj = DJ[d], ii = i + di, jj = j + dj;
      if (ii < 0 || jj < 0 || ii >= nx || jj >= NAV.nz) continue;
      const q = jj * nx + ii;
      if (aShut[q] === aRun) continue;
      const cq = navCost(q, spec);
      if (cq === Infinity) continue;
      if (di && dj && (navCost(j * nx + ii, spec) === Infinity || navCost(jj * nx + i, spec) === Infinity)) continue;   // no corner cutting
      const g = aG[k] + (di && dj ? Math.SQRT2 : 1) * ((ck === Infinity ? cq : ck) + cq) / 2;
      if (aSeen[q] !== aRun || g < aG[q]) { aSeen[q] = aRun; aG[q] = g; aFrom[q] = k; heapPush(q, g + h(q)); }
    }
  }
  if (!found) return null;
  const pts = [];
  for (let k = t; k !== -1; k = aFrom[k]) pts.push(new V3(navX(k), 0, navZ(k)));
  pts.reverse();
  if (startFree) pts[0] = from.clone(); else pts.unshift(from.clone());
  if (goalFree) pts[pts.length - 1] = to.clone();
  // string pulling: from each corner, the farthest point still in straight sight
  const out = [];
  for (let a = 0; a < pts.length - 1;) {
    let b = a + 1;
    while (b + 1 < pts.length && navLine(pts[a], pts[b + 1], spec)) b++;
    out.push(pts[b]); a = b;
  }
  out.reached = goalFree;
  return out;
}
/** Can an agent of radius `body` step from p to (x, z)? Never into furniture or the other agent;
    a step that leaves a tight spot (more room than before) is always allowed. */
function navFits(p, x, z, body, other) {
  if (body > 0) {
    const c1 = navClearance(x, z);
    if (c1 < body + .02 && c1 < navClearance(p.x, p.z)) return false;
  }
  if (other) {
    const d1 = Math.hypot(x - other.x, z - other.z);
    if (d1 < BODY_GAP && d1 < Math.hypot(p.x - other.x, p.z - other.z)) return false;
  }
  return true;
}

// ?navdebug=1 draws the grid (red: furniture, orange: too tight for the guest, magenta: BellBot's
// moving cost for the guest) and both planned paths.
const NAV_DEBUG = params.get('navdebug') === '1';
let navDbg = null;
function navDebugInit() {
  const { nx, nz, cell } = NAV, data = new Uint8Array(nx * nz * 4);
  const tex = new THREE.DataTexture(data, nx, nz); tex.magFilter = THREE.NearestFilter;
  const grp = new THREE.Group(); navSkip.add(grp); scene.add(grp);
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(nx * cell, nz * cell), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, toneMapped: false }));
  plane.rotation.x = -Math.PI / 2; plane.position.set(NAV.x0 + nx * cell / 2, .012, NAV.z0 + nz * cell / 2); plane.renderOrder = 2; grp.add(plane);
  const line = (color) => {
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(256 * 3), 3));
    const l = new THREE.Line(g, new THREE.LineBasicMaterial({ color, depthTest: false, toneMapped: false })); l.renderOrder = 3; grp.add(l); return l;
  };
  navDbg = { data, tex, robotLine: line(0x40f0ff), guestLine: line(0xffa040), at: 0, dirty: true };
}
function navDebugDraw() {
  if (!navDbg) return;
  if (navDbg.dirty || simTime > navDbg.at) {
    navDbg.at = simTime + .2; navDbg.dirty = false;
    const { nx, nz } = NAV, d = navDbg.data, discs = [navDisc(R.pos, R.yaw, .2 + R.v * .8)];
    for (let k = 0; k < nx * nz; k++) {
      const c = NAV.clr[k], o = ((nz - 1 - ((k / nx) | 0)) * nx + k % nx) * 4;
      let rgba = [0, 0, 0, 0];
      if (c < .02) rgba = [255, 40, 40, 170];
      else if (c < GUEST_PLAN_R) rgba = [255, 150, 40, 90];
      else { const w = navDyn(navX(k), navZ(k), discs); if (w > 0) rgba = [255, 60, 220, Math.min(160, w * 4)]; }
      d[o] = rgba[0]; d[o + 1] = rgba[1]; d[o + 2] = rgba[2]; d[o + 3] = rgba[3];
    }
    navDbg.tex.needsUpdate = true;
  }
  const put = (l, pts) => {
    const a = l.geometry.attributes.position, n = Math.min(256, pts.length);
    for (let i = 0; i < n; i++) a.setXYZ(i, pts[i].x, .05, pts[i].z);
    a.needsUpdate = true; l.geometry.setDrawRange(0, n); l.geometry.computeBoundingSphere();
  };
  put(navDbg.robotLine, R.path.length ? [R.pos, ...R.path] : []);
  put(navDbg.guestLine, G.route.length ? [G.pos, ...G.route] : []);
}

/* ------------------------------------------------------------------ robot motion
   Differential drive: turns in place when the heading error is large, eases speed in and out, and
   slows before the last waypoint. It drives the grid plan, around the guest, and plans again when
   the guest steps onto the way ahead or it has been blocked for a moment. */
const VMAX = .8, ACC = .6, DEC = .7, WMAX = 1.9;
const R = { pos: new V3(), yaw: 0, v: 0, w: 0, path: [], place: null, faceYaw: null, onArrive: null, trail: [], lookGuest: false, tiltOverride: null, tilt: 0, wait: false, blocked: 0, replanAt: 0 };
function setRobot(x, z, yaw) { R.pos.set(x, 0, z); R.yaw = yaw; R.v = R.w = 0; R.path = []; R.trail = [R.pos.clone()]; R.faceYaw = null; }
function emitDeparted() {
  emit('departed', { place: R.place, path: [R.pos, ...R.path].map((p) => [+p.x.toFixed(3), +p.z.toFixed(3)]) });
}
function robotGoTo(placeId) {
  const id = resolvePlace(placeId);
  if (!id) { emit('error', { message: 'unknown place', place: placeId }); return Promise.resolve(false); }
  if (R.onArrive) R.onArrive(false);
  R.path = planPath(id); R.place = id; R.faceYaw = null; R.lookGuest = false; R.blocked = 0; R.replanAt = simTime + .4;
  emitDeparted();
  return new Promise((res) => { R.onArrive = res; });
}
function segmentDistance(p, a, b) {
  const abx = b.x - a.x, abz = b.z - a.z, l2 = abx * abx + abz * abz || 1e-9;
  const t = clamp(((p.x - a.x) * abx + (p.z - a.z) * abz) / l2, 0, 1);
  return { d: Math.hypot(a.x + abx * t - p.x, a.z + abz * t - p.z), t };
}
function robotSpec() {
  return { r: ROBOT_PLAN_R, lane: true, discs: [...(guest.visible ? [navDisc(G.pos, G.yaw, G.v * .6)] : []), ...crowdDiscs(null, BODY_GAP + .05)] };
}
/** BellBot's way to a place: the grid plan around furniture and the guest (the waypoint graph if
    the grid has none). */
function planPath(id) {
  const goal = nodePos(id), pts = navPlan(R.pos, goal, robotSpec());
  if (pts && pts.length) { if (!pts.reached) pts.push(goal); return pts; }
  return findPath(R.pos, id);
}
// The guest stands on the next 2.5 m of BellBot's way.
function guestOnPath() {
  if (!guest.visible) return false;
  let a = R.pos, L = 0;
  for (const b of R.path) {
    if (segmentDistance(G.pos, a, b).d < BODY_GAP + .1) return true;
    L += a.distanceTo(b); a = b;
    if (L > 2.5) break;
  }
  return false;
}
function remainingLength() {
  let L = 0, p = R.pos;
  for (const q of R.path) { L += p.distanceTo(q); p = q; }
  return L;
}
function robotArrived() {
  R.path = []; R.v = 0; R.blocked = 0;
  const n = NODES[R.place];
  if (n && n[2] !== null) R.faceYaw = n[2];
  emit('arrived', { place: R.place });
  const cb = R.onArrive; R.onArrive = null; if (cb) cb(true);
}
function updateRobot(dt) {
  let wantW = 0, wantV = 0;
  if (R.path.length && simTime > R.replanAt) {
    R.replanAt = simTime + .4;
    if ((R.blocked > .3 || guestOnPath()) && R.place) {
      R.path = planPath(R.place); R.blocked = 0;
      emitDeparted();
    }
  }
  if (R.path.length) {
    const tgt = R.path[0], last = R.path.length === 1;
    const dx = tgt.x - R.pos.x, dz = tgt.z - R.pos.z, dist = Math.hypot(dx, dz);
    if (!last && dist < .15) { R.path.shift(); return updateRobot(dt); }
    const err = wrapAngle(Math.atan2(dx, dz) - R.yaw);
    // arrived, or held up by the guest standing at the goal
    if (last && (dist < .05 || (dist < .3 && Math.abs(err) > 1.4) || (R.blocked > 1.2 && dist < .9))) robotArrived();
    else {
      wantW = clamp(err * 3, -WMAX, WMAX);
      const aligned = 1 - Math.min(1, Math.abs(err) / .55);
      wantV = VMAX * aligned * aligned;
      wantV = Math.min(wantV, Math.sqrt(2 * DEC * Math.max(0, remainingLength() - .03)) + .05);
      if (R.wait) wantV = 0;   // the guest fell behind
    }
  }
  if (!R.path.length) {
    let fy = R.faceYaw;
    if (R.lookGuest) fy = Math.atan2(guest.position.x - R.pos.x, guest.position.z - R.pos.z);
    if (fy !== null) { const err = wrapAngle(fy - R.yaw); wantW = Math.abs(err) > .02 ? clamp(err * 3, -WMAX, WMAX) : 0; }
  }
  R.w += (wantW - R.w) * damp(10, dt);
  R.yaw = wrapAngle(R.yaw + R.w * dt);
  R.v += clamp(wantV - R.v, -DEC * dt * 1.5, ACC * dt);
  if (R.v < 0) R.v = 0;
  const nx = R.pos.x + Math.sin(R.yaw) * R.v * dt, nz = R.pos.z + Math.cos(R.yaw) * R.v * dt;
  if (R.v > 0 && !(navFits(R.pos, nx, nz, ROBOT_BODY, guest.visible ? G.pos : null) && crowdFits(R.pos, nx, nz, BODY_GAP, null))) { R.v = 0; R.blocked += dt; }
  else { R.pos.x = nx; R.pos.z = nz; if (R.v > 0) R.blocked = 0; }
  const lastT = R.trail[R.trail.length - 1];
  if (!lastT || lastT.distanceTo(R.pos) > .05) { R.trail.push(R.pos.clone()); if (R.trail.length > 400) R.trail.shift(); }
  robot.position.copy(R.pos); robot.rotation.y = R.yaw;
}

/* ------------------------------------------------------------------ guest motion
   The guest walks a grid plan too, planned again four times a second (BellBot moves): to the
   scripted points, or when following, to a point 1.2 m behind BellBot on the way it drove. Steering
   turns at a limited rate and slows on arrival; a step into furniture or BellBot is never taken
   (the guest waits). A scripted point beyond reach (through a door) ends with a straight walk. */
const GUEST_VMAX = 1.15, GUEST_ACC = 1.4, GUEST_TURN = 4;
const G = { pos: new V3(), yaw: 0, v: 0, path: [], yieldTo: null, route: [], routeGoal: null, routeAt: 0, ghost: false, follow: false, onArrive: null, phase: 0, lookRobot: false };
function setGuest(x, z, yaw) { G.pos.set(x, 0, z); G.yaw = yaw; G.v = 0; G.path = []; G.yieldTo = null; G.route = []; G.routeGoal = null; G.follow = false; guest.visible = true; }
function guestWalk(points) {
  G.follow = false; G.path = points.map((p) => (p.isVector3 ? p.clone() : new V3(p[0], 0, p[1])));
  G.routeGoal = null;
  return new Promise((res) => { G.onArrive = res; });
}
function trailPointBehind(d) {
  let acc = 0, p = R.pos;
  for (let i = R.trail.length - 1; i >= 0; i--) {
    const q = R.trail[i], s = p.distanceTo(q);
    if (acc + s >= d) return p.clone().lerp(q, (d - acc) / Math.max(s, 1e-6));
    acc += s; p = q;
  }
  return p.clone();
}
// The nearest free spot as far off BellBot's next 3 m as the floor allows (at least 0.9 m when it can).
function yieldSpot() {
  const way = [R.pos];
  let L = 0;
  for (const b of R.path) { L += way[way.length - 1].distanceTo(b); way.push(b); if (L > 3) break; }
  const off = (p) => { let d = 9; for (let i = 1; i < way.length; i++) d = Math.min(d, segmentDistance(p, way[i - 1], way[i]).d); return d; };
  let best = null, bs = 1e9;
  const p = new V3();
  for (let r = 0; r <= 1.6; r += .1) for (let a = 0; a < 16; a++) {
    p.set(G.pos.x + Math.cos(a * Math.PI / 8) * r, 0, G.pos.z + Math.sin(a * Math.PI / 8) * r);
    if (navClearance(p.x, p.z) < GUEST_PLAN_R) continue;
    const s = r - 2 * Math.min(off(p), .9);
    if (s < bs) { bs = s; best = p.clone(); }
  }
  return best;
}
function guestSpec() { return { r: GUEST_PLAN_R, lane: false, discs: [navDisc(R.pos, R.yaw, .2 + R.v * .8), ...crowdDiscs(null, PERSON_GAP + .05)] }; }
function updateGuest(dt) {
  // make way when BellBot's next metres pass through the guest (it turns back past them, e.g. in
  // the corridor); wait there until it has gone by
  if (G.yieldTo && (!R.path.length || (!guestOnPath() && Math.sin(R.yaw) * (G.pos.x - R.pos.x) + Math.cos(R.yaw) * (G.pos.z - R.pos.z) < 0))) G.yieldTo = null;
  if (!G.yieldTo && (G.follow || !G.path.length) && R.path.length && guest.visible && G.pos.distanceTo(R.pos) < 2.5 && guestOnPath()) G.yieldTo = yieldSpot();
  let goal = null, stopAt = .05;
  if (G.yieldTo) goal = G.yieldTo;
  else if (G.follow) {
    // keep about a metre behind the robot, on its trail
    if (G.pos.distanceTo(R.pos) > 1.3) { goal = trailPointBehind(1.2); stopAt = .12; }
  } else if (G.path.length) {
    if (G.path.length > 1 && G.pos.distanceTo(G.path[0]) < .3) { G.path.shift(); G.routeGoal = null; }
    goal = G.path[0];
  }
  if (!goal) { G.route = []; G.routeGoal = null; G.ghost = false; }
  else if (!G.routeGoal || G.routeGoal.distanceTo(goal) > .25 || simTime > G.routeAt) {
    G.routeAt = simTime + .25; G.routeGoal = goal.clone();
    const pts = navPlan(G.pos, goal, guestSpec());
    G.route = pts || [];
    G.ghost = !!pts && !pts.reached && !G.follow;
    if (G.ghost) G.route.push(goal.clone());
  }
  let wantV = 0;
  if (goal) {
    while (G.route.length > 1 && G.pos.distanceTo(G.route[0]) < .2) G.route.shift();
    if (G.pos.distanceTo(goal) <= stopAt) {
      if (!G.follow && !G.yieldTo && G.path.length === 1) { G.path = []; G.route = []; const cb = G.onArrive; G.onArrive = null; if (cb) cb(true); }
    } else if (G.route.length) {
      const tgt = G.route[0], err = wrapAngle(Math.atan2(tgt.x - G.pos.x, tgt.z - G.pos.z) - G.yaw);
      G.yaw = wrapAngle(G.yaw + clamp(err * 8, -GUEST_TURN, GUEST_TURN) * dt);
      let rem = G.pos.distanceTo(tgt);
      for (let i = 1; i < G.route.length; i++) rem += G.route[i - 1].distanceTo(G.route[i]);
      wantV = Math.min(GUEST_VMAX, Math.sqrt(2 * GUEST_ACC * Math.max(0, rem - stopAt)) + .08) * Math.max(0, Math.cos(err));
    }
  }
  if (!wantV && G.lookRobot) G.yaw += wrapAngle(Math.atan2(R.pos.x - G.pos.x, R.pos.z - G.pos.z) - G.yaw) * damp(5, dt);
  // short-range separation: slow down when walking toward BellBot close by
  const dR = G.pos.distanceTo(R.pos);
  if (wantV && dR < BODY_GAP + .35 && Math.sin(G.yaw) * (R.pos.x - G.pos.x) + Math.cos(G.yaw) * (R.pos.z - G.pos.z) > 0) wantV *= clamp((dR - BODY_GAP) / .35, 0, 1);
  G.v += (wantV - G.v) * damp(6, dt);
  if (G.v > .001) {
    const body = G.ghost && G.route.length === 1 ? -1 : GUEST_BODY;
    let moved = false;
    for (const turn of [0, .5, -.5, 1, -1]) {
      const sp = turn ? G.v * .6 : G.v, a = G.yaw + turn;
      const x = G.pos.x + Math.sin(a) * sp * dt, z = G.pos.z + Math.cos(a) * sp * dt;
      if (navFits(G.pos, x, z, body, R.pos) && crowdFits(G.pos, x, z, PERSON_GAP, null)) { G.pos.x = x; G.pos.z = z; moved = true; break; }
    }
    if (!moved) { G.v = 0; G.routeAt = 0; }   // blocked: wait, and plan again
  }
  G.phase += G.v * dt * 5.5;
  const swing = Math.sin(G.phase) * Math.min(1, G.v * 1.2) * .5;
  guest.userData.legs[0].rotation.x = swing; guest.userData.legs[1].rotation.x = -swing;
  guest.userData.arms[0].rotation.x = -swing * .8; guest.userData.arms[1].rotation.x = swing * .8 - (G.reach || 0) * 1.25;
  guest.position.set(G.pos.x, Math.abs(Math.cos(G.phase)) * .025 * Math.min(1, G.v), G.pos.z);
  guest.rotation.y = G.yaw;
  // the robot waits when the escorted guest falls behind
  R.wait = G.follow && G.pos.distanceTo(R.pos) > 2.2;
}
navBuild(navFootprints());
if (NAV_DEBUG) navDebugInit();

/* ------------------------------------------------------------------ crowd
   A few other hotel guests make the lobby busy: they walk between plausible spots, pause, sit in the
   lounge, and two of them chat by the front windows. They plan on the same grid, with BellBot, the
   guest and each other as moving discs (planned again about once a second), only step where they
   fit, keep off the dock and the reception desk front, and make way when BellBot's or the guest's
   way passes them. They are scenery: escort, recognition and pose events never look at them, and
   their clothes are muted so the guest stands out. ?crowd=0 starts without them; bellbot.crowd(n). */
const PERSON_GAP = 2 * GUEST_BODY + .05;           // closest two people come
const SEATS = [   // seat centre, top height and facing of the armchairs and the sofa built above
  { x: -3.7, z: .9, y: .52, yaw: -2.4 }, { x: -3.7, z: -2.1, y: .52, yaw: -.7 },
  { x: -5.3, z: -1.1, y: .48, yaw: Math.PI / 2 }, { x: -5.3, z: -.1, y: .48, yaw: Math.PI / 2 },
];
const SPOTS = {
  entrance: [-3.3, 3.7], hallN: [-.9, 3.7], hallW: [-2.3, 1.9], window: [-4.9, 2.6], lifts1: [4.85, -3.2], lifts2: [4.85, -1.4],
  breakfast: [-4, -4.15], east: [3.6, -.6], c211: [9, 2.95], c212: [10.5, 2.05], c213: [11.5, 2.95], c215: [14, 2.95],
};
// spots the crowd keeps clear: BellBot's dock, the reception spot and the desk front by the encoder and the scanner
const KEEP_OUT = [[-.6, -3.1], [1.7, -2.7], [1.55, -2.85], [2.35, -2.75], [2.9, -2.85]]; // dock, reception, key tray, keyDesk, scanner
const KEEP_OUT_DISCS = KEEP_OUT.map(([x, z]) => ({ ax: x, az: z, bx: x, bz: z, hard: .55, soft: .6 }));
const ROLES = [   // in the order bellbot.crowd(n) adds them
  { coat: 0x5a6470, pants: 0x2a2d33, hair: 0x6a5a48, skin: 0xc89878, h: 1.04, vmax: .95, spots: ['entrance', 'lifts1', 'lifts2', 'c213', 'c211'], suitcase: true },
  { coat: 0x7a7266, pants: 0x34302c, hair: 0x9a9590, skin: 0xe0b898, h: .95, vmax: .75, spots: ['breakfast', 'lifts2', 'c212', 'east'], seats: [0, 1] },
  { coat: 0x4a5a56, pants: 0x262a2c, hair: 0x1a1410, skin: 0x9a6a4c, h: 1.0, chat: [3.0, 4.0] },
  { coat: 0x6a6276, pants: 0x2c2a30, hair: 0x3a2a20, skin: 0xd8b090, h: .92, chat: [3.7, 3.62] },
  { coat: 0x84806e, pants: 0x30302a, hair: 0x2a201a, skin: 0xb88868, h: 1.07, vmax: .55, spots: ['hallN', 'hallW', 'window', 'east', 'c215'], phone: true },
  { coat: 0x56606c, pants: 0x2a2c30, hair: 0xb0a8a0, skin: 0xe8c0a0, h: .97, sofa: 2 },
];
const PG = {   // shared geometry (one draw each per person, few triangles)
  leg: new THREE.CapsuleGeometry(.065, .7, 3, 8), torso: new THREE.CapsuleGeometry(.19, .5, 3, 10), arm: new THREE.CapsuleGeometry(.05, .5, 3, 6),
  head: new THREE.SphereGeometry(.12, 14, 10), hair: new THREE.SphereGeometry(.125, 14, 6, 0, Math.PI * 2, 0, Math.PI * .55),
  bag: new THREE.BoxGeometry(.2, .5, .36), handle: new THREE.BoxGeometry(.02, .32, .02), phone: new THREE.BoxGeometry(.06, .012, .11),
};
const crowdMat = (c) => new THREE.MeshStandardMaterial({ color: c, roughness: .85 });
let rngState = 20261204;
const rnd = () => { rngState = (rngState * 1664525 + 1013904223) >>> 0; return rngState / 4294967296; };
function makePerson(role) {
  const g = new THREE.Group(); g.scale.setScalar(role.h); scene.add(g); navSkip.add(g);
  const coat = crowdMat(role.coat), pants = crowdMat(role.pants), skin = crowdMat(role.skin), hair = crowdMat(role.hair);
  const legs = [], arms = [];
  for (const s of [-1, 1]) {
    const hip = new THREE.Group(); hip.position.set(s * .1, .86, 0); g.add(hip);
    const leg = new THREE.Mesh(PG.leg, pants); leg.position.y = -.42; hip.add(leg); legs.push(hip);
    const sh = new THREE.Group(); sh.position.set(s * .25, 1.45, 0); g.add(sh);
    const arm = new THREE.Mesh(PG.arm, coat); arm.position.y = -.3; sh.add(arm); arms.push(sh);
  }
  const torso = new THREE.Mesh(PG.torso, coat); torso.position.y = 1.2; torso.scale.z = .7; torso.castShadow = true; g.add(torso);
  const head = new THREE.Mesh(PG.head, skin); head.position.y = 1.66; g.add(head);
  const hr = new THREE.Mesh(PG.hair, hair); hr.position.set(0, 1.675, -.01); hr.rotation.x = -.25; g.add(hr);
  if (role.suitcase) {   // pulled along on the left
    const bag = new THREE.Group(); bag.position.set(-.36, 0, -.12); g.add(bag);
    const b = new THREE.Mesh(PG.bag, crowdMat(0x30343a)); b.position.y = .27; bag.add(b);
    const hd = new THREE.Mesh(PG.handle, M.steel); hd.position.set(0, .66, -.1); bag.add(hd);
  }
  if (role.phone) { const ph = new THREE.Mesh(PG.phone, M.dark); ph.position.set(0, -.58, .06); arms[1].add(ph); }
  return {
    role, g, legs, arms, on: false, pos: new V3(), yaw: 0, v: 0, phase: rnd() * 6, state: 'pause', t: rnd() * 4,
    target: null, seat: -1, sit: 0, from: new V3(), route: [], routeGoal: null, routeAt: 0, yieldTo: null, spot: null,
  };
}
const crowd = ROLES.map(makePerson);
function personHome(p) {
  const r = p.role;
  p.v = 0; p.route = []; p.routeGoal = null; p.yieldTo = null; p.target = null; p.sit = 0;
  if (r.sofa !== undefined || r.seats) {
    const s = SEATS[r.sofa !== undefined ? r.sofa : r.seats[0]];
    p.seat = SEATS.indexOf(s); p.state = 'seated'; p.sit = 1; p.t = r.sofa !== undefined ? 1e9 : 4 + rnd() * 6;
    p.pos.set(s.x, 0, s.z); p.yaw = s.yaw;
  } else if (r.chat) { p.state = 'chat'; p.pos.set(r.chat[0], 0, r.chat[1]); }
  else { const s = SPOTS[r.spots[0]]; p.spot = r.spots[0]; p.pos.set(s[0], 0, s[1]); p.state = 'pause'; p.t = 1 + rnd() * 3; }
}
function setCrowd(n) {
  n = clamp(Math.round(+n || 0), 0, crowd.length);
  crowd.forEach((p, i) => {
    const on = i < n;
    if (on && !p.on) personHome(p);
    p.on = on; p.g.visible = on;
  });
  // the chatting pair faces each other
  const [a, b] = [crowd[2], crowd[3]];
  a.yaw = Math.atan2(b.pos.x - a.pos.x, b.pos.z - a.pos.z); b.yaw = a.yaw + Math.PI;
  return n;
}
/** Moving discs of the crowd for someone's plan (not `except`). */
function crowdDiscs(except, hard) {
  const out = [];
  for (const p of crowd) if (p.on && p !== except) out.push({ ax: p.pos.x, az: p.pos.z, bx: p.pos.x + Math.sin(p.yaw) * p.v * .5, bz: p.pos.z + Math.cos(p.yaw) * p.v * .5, hard, soft: .4 });
  return out;
}
/** Does a step from p to (x, z) keep `gap` from everyone in the crowd (but `except`)? Stepping away is fine. */
function crowdFits(p, x, z, gap, except) {
  for (const q of crowd) {
    if (!q.on || q === except) continue;
    const d1 = Math.hypot(x - q.pos.x, z - q.pos.z);
    if (d1 < gap && d1 < Math.hypot(p.x - q.pos.x, p.z - q.pos.z)) return false;
  }
  return true;
}
// BellBot's next 3 m and the guest's walk, as polylines
function crowdWays() {
  const ways = [], cut = (start, pts) => {
    const w = [start]; let L = 0;
    for (const b of pts) { L += w[w.length - 1].distanceTo(b); w.push(b); if (L > 3) break; }
    if (w.length > 1) ways.push(w);
  };
  if (R.path.length) cut(R.pos, R.path);
  if (guest.visible && G.route.length) cut(G.pos, G.route);
  return ways;
}
function wayDist(pos, ways) {
  let d = 9;
  for (const w of ways) for (let i = 1; i < w.length; i++) d = Math.min(d, segmentDistance(pos, w[i - 1], w[i]).d);
  return d;
}
function crowdYieldSpot(p, ways) {
  let best = null, bs = 1e9;
  const q = new V3();
  for (let r = .2; r <= 1.8; r += .2) for (let a = 0; a < 12; a++) {
    q.set(p.pos.x + Math.cos(a * Math.PI / 6) * r, 0, p.pos.z + Math.sin(a * Math.PI / 6) * r);
    if (navClearance(q.x, q.z) < GUEST_PLAN_R) continue;
    let crowded = false;
    for (const o of crowd) if (o.on && o !== p && o.pos.distanceTo(q) < PERSON_GAP + .2) crowded = true;
    if (crowded) continue;
    const s = r - 2 * Math.min(wayDist(q, ways), 1);
    if (s < bs) { bs = s; best = q.clone(); }
  }
  return best;
}
function pickTarget(p) {
  const r = p.role, taken = (x, z) => crowd.some((o) => o.on && o !== p && ((o.target && Math.hypot(o.target.x - x, o.target.z - z) < 1) || Math.hypot(o.pos.x - x, o.pos.z - z) < 1));
  if (r.seats && p.spot !== 'seat' && rnd() < .4) {
    const free = r.seats.filter((i) => !crowd.some((o) => o.on && o !== p && o.seat === i));
    if (free.length) {
      const i = free[Math.floor(rnd() * free.length)], s = SEATS[i];
      p.seat = i; p.spot = 'seat';
      return new V3(s.x + Math.sin(s.yaw) * .62, 0, s.z + Math.cos(s.yaw) * .62);
    }
  }
  const opts = r.spots.filter((k) => k !== p.spot && !taken(SPOTS[k][0], SPOTS[k][1]));
  if (!opts.length) return null;
  const k = opts[Math.floor(rnd() * opts.length)];
  p.spot = k; p.seat = -1;
  return new V3(SPOTS[k][0] + (rnd() - .5) * .3, 0, SPOTS[k][1] + (rnd() - .5) * .3);
}
const crowdFrustum = new THREE.Frustum(), crowdM = new THREE.Matrix4(), crowdSphere = new THREE.Sphere(new V3(), 1.1);
function updateCrowd(dt) {
  if (!crowd.some((p) => p.on)) return;
  crowdFrustum.setFromProjectionMatrix(crowdM.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  const ways = crowdWays();
  for (const p of crowd) if (p.on) updatePerson(p, dt, ways);
}
function updatePerson(p, dt, ways) {
  const r = p.role;
  let goal = null, stopAt = .1, wantV = 0;
  // sitting down and standing up are scripted (the seat is furniture)
  if (p.state === 'sit' || p.state === 'stand') {
    p.sit = clamp(p.sit + (p.state === 'sit' ? dt : -dt) / .8, 0, 1);
    const s = SEATS[p.seat], front = new V3(s.x + Math.sin(s.yaw) * .62, 0, s.z + Math.cos(s.yaw) * .62);
    p.pos.copy(front).lerp(new V3(s.x, 0, s.z), p.sit);
    p.yaw += wrapAngle(s.yaw - p.yaw) * damp(8, dt);
    if (p.state === 'sit' && p.sit >= 1) { p.state = 'seated'; p.t = 6 + rnd() * 8; }
    if (p.state === 'stand' && p.sit <= 0) { p.state = 'pause'; p.t = .5 + rnd(); p.seat = -1; }
  } else if (p.state === 'seated') {
    p.t -= dt;
    // stand up only when nobody passes close by and the spot in front of the seat is free
    const s = SEATS[p.seat], fx = s.x + Math.sin(s.yaw) * .62, fz = s.z + Math.cos(s.yaw) * .62;
    if (p.t <= 0 && wayDist(p.pos, ways) > 1.5 && Math.hypot(fx - R.pos.x, fz - R.pos.z) > BODY_GAP + .2 &&
      (!guest.visible || Math.hypot(fx - G.pos.x, fz - G.pos.z) > PERSON_GAP + .2) &&
      !crowd.some((o) => o.on && o !== p && Math.hypot(fx - o.pos.x, fz - o.pos.z) < PERSON_GAP + .2)) p.state = 'stand';
  } else {
    // make way for BellBot and the guest; wait until they have gone by
    const near = wayDist(p.pos, ways);
    if (p.yieldTo) {
      const behind = !R.path.length || Math.sin(R.yaw) * (p.pos.x - R.pos.x) + Math.cos(R.yaw) * (p.pos.z - R.pos.z) < 0;
      if (near > BODY_GAP + .3 && behind) p.yieldTo = null;
    } else if (ways.length && near < BODY_GAP + .2 && (p.pos.distanceTo(R.pos) < 4 || p.pos.distanceTo(G.pos) < 4)) {
      p.yieldTo = crowdYieldSpot(p, ways); p.routeGoal = null;
    }
    if (p.yieldTo) goal = p.yieldTo;
    else if (p.state === 'chat') {
      const home = new V3(r.chat[0], 0, r.chat[1]);
      if (p.pos.distanceTo(home) > .15) goal = home;
    } else if (p.state === 'walk') goal = p.target;
    else if (p.state === 'pause') {
      p.t -= dt;
      if (p.t <= 0) { p.target = pickTarget(p); if (p.target) { p.state = 'walk'; goal = p.target; p.routeGoal = null; } else p.t = 1 + rnd() * 2; }
    }
  }
  if (goal) {
    if (!p.routeGoal || p.routeGoal.distanceTo(goal) > .25 || simTime > p.routeAt) {
      p.routeAt = simTime + .9 + rnd() * .3; p.routeGoal = goal.clone();
      const discs = [navDisc(R.pos, R.yaw, .2 + R.v * .8), ...crowdDiscs(p, PERSON_GAP + .05), ...KEEP_OUT_DISCS];
      if (guest.visible) discs.push({ ax: G.pos.x, az: G.pos.z, bx: G.pos.x + Math.sin(G.yaw) * G.v * .5, bz: G.pos.z + Math.cos(G.yaw) * G.v * .5, hard: PERSON_GAP + .05, soft: .4 });
      p.route = navPlan(p.pos, goal, { r: GUEST_PLAN_R, lane: false, discs }) || [];
    }
    while (p.route.length > 1 && p.pos.distanceTo(p.route[0]) < .2) p.route.shift();
    if (p.pos.distanceTo(goal) <= stopAt) {
      p.route = [];
      if (goal === p.target && !p.yieldTo) {
        p.target = null;
        if (p.spot === 'seat') { p.state = 'sit'; p.sit = 0; }
        else { p.state = 'pause'; p.t = (r.phone ? 5 : 2) + rnd() * 5; }
      }
    } else if (p.route.length) {
      const tgt = p.route[0], err = wrapAngle(Math.atan2(tgt.x - p.pos.x, tgt.z - p.pos.z) - p.yaw);
      p.yaw = wrapAngle(p.yaw + clamp(err * 6, -3, 3) * dt);
      let rem = p.pos.distanceTo(tgt);
      for (let i = 1; i < p.route.length; i++) rem += p.route[i - 1].distanceTo(p.route[i]);
      wantV = Math.min(r.vmax || .8, Math.sqrt(2 * 1.2 * Math.max(0, rem - stopAt)) + .06) * Math.max(0, Math.cos(err));
    }
  } else if (p.state === 'chat') {
    const o = crowd[crowd.indexOf(p) === 2 ? 3 : 2];
    if (o.on) p.yaw += wrapAngle(Math.atan2(o.pos.x - p.pos.x, o.pos.z - p.pos.z) - p.yaw) * damp(4, dt);
  } else if (p.yieldTo && R.path.length) p.yaw += wrapAngle(Math.atan2(R.pos.x - p.pos.x, R.pos.z - p.pos.z) - p.yaw) * damp(4, dt);
  if (p.state !== 'sit' && p.state !== 'stand' && p.state !== 'seated') {
    p.v += (wantV - p.v) * damp(5, dt);
    if (p.v > .001) {
      let moved = false;
      for (const turn of [0, .5, -.5, 1, -1]) {
        const sp = turn ? p.v * .6 : p.v, a = p.yaw + turn;
        const x = p.pos.x + Math.sin(a) * sp * dt, z = p.pos.z + Math.cos(a) * sp * dt;
        if (navFits(p.pos, x, z, GUEST_BODY, R.pos) && (!guest.visible || navFitsGap(p.pos, x, z, G.pos, PERSON_GAP)) && crowdFits(p.pos, x, z, PERSON_GAP, p)) {
          p.pos.x = x; p.pos.z = z; moved = true; break;
        }
      }
      if (!moved) { p.v = 0; p.routeAt = 0; }
    }
  } else p.v = 0;
  // pose, only when on screen
  p.g.position.set(p.pos.x, 0, p.pos.z); p.g.rotation.y = p.yaw;
  crowdSphere.center.set(p.pos.x, .9, p.pos.z);
  if (!crowdFrustum.intersectsSphere(crowdSphere)) return;
  p.phase += p.v * dt * 5.5;
  const swing = Math.sin(p.phase) * Math.min(1, p.v * 1.2) * .5, sit = p.sit;
  const seatY = p.seat >= 0 ? SEATS[p.seat].y : .5;
  p.g.position.y = sit ? -sit * (.86 * r.h - seatY) : Math.abs(Math.cos(p.phase)) * .02 * Math.min(1, p.v);
  p.legs[0].rotation.x = swing - 1.05 * sit; p.legs[1].rotation.x = -swing - 1.05 * sit;
  const talk = p.state === 'chat' && !p.yieldTo ? Math.sin(simTime * 2.2 + p.phase) * .25 : 0;
  p.arms[0].rotation.x = -swing * .8 - .35 * sit + (r.suitcase ? .35 : 0) - Math.max(0, talk);
  p.arms[1].rotation.x = r.phone ? -1.25 : swing * .8 - .35 * sit + Math.min(0, talk);
}
function navFitsGap(p, x, z, o, gap) {
  const d1 = Math.hypot(x - o.x, z - o.z);
  return !(d1 < gap && d1 < Math.hypot(p.x - o.x, p.z - o.z));
}
setCrowd(params.get('crowd') === '0' ? 0 : crowd.length);

/* ------------------------------------------------------------------ face drawing (from the pitch, 2/3 scale canvas) */
function drawFace(t) {
  const g = face.ctx, W = 768, H = 512, mode = face.mode;
  g.setTransform(512 / 768, 0, 0, 512 / 768, 0, 0);
  g.globalAlpha = 1;
  const bg = g.createRadialGradient(W / 2, H / 2, 40, W / 2, H / 2, W * .62);
  bg.addColorStop(0, '#0a2046'); bg.addColorStop(1, '#020611');
  g.fillStyle = bg; g.fillRect(0, 0, W, H);
  g.save();
  g.globalAlpha = face.dim;
  const ea = .14 + .86 * face.ear;
  for (const ex of [16, W - 16]) {
    g.save();
    g.shadowColor = 'rgba(40,255,220,' + face.ear + ')'; g.shadowBlur = 50 * face.ear;
    g.fillStyle = `rgba(30,235,205,${ea})`;
    g.beginPath(); g.ellipse(ex, H * .42, 40, 92, 0, 0, Math.PI * 2); g.fill();
    g.restore();
  }
  if (face.ear > .05) {
    for (let i = 0; i < 2; i++) {
      const p = ((t * .9 + i * .5) % 1);
      g.strokeStyle = `rgba(60,255,225,${(1 - p) * .5 * face.ear})`; g.lineWidth = 4;
      for (const [ex, dir] of [[16, 1], [W - 16, -1]]) { g.beginPath(); g.ellipse(ex, H * .42, 40 + p * 50, 92 + p * 40, 0, dir > 0 ? -1.1 : Math.PI - 1.1, dir > 0 ? 1.1 : Math.PI + 1.1); g.stroke(); }
    }
  }
  const cyan = '#59f2ff';
  const lx = face.look.x * 26, ly = face.look.y * 18;
  for (const [cx, s] of [[W * .33, -1], [W * .67, 1]]) {
    const r = mode === 'happy' ? 56 : 46;
    const gr = g.createRadialGradient(cx + s * 30 + lx * .4, H * .66 + ly * .3, 0, cx + s * 30 + lx * .4, H * .66 + ly * .3, r);
    gr.addColorStop(0, `rgba(255,90,128,${mode === 'happy' ? .75 : .55})`); gr.addColorStop(1, 'rgba(255,90,128,0)');
    g.fillStyle = gr; g.fillRect(0, 0, W, H);
  }
  for (const ex of [W * .33, W * .67]) {
    const x = ex + lx, y = H * .40 + ly;
    g.fillStyle = cyan; g.strokeStyle = cyan; g.lineCap = 'round';
    g.save(); g.shadowColor = 'rgba(90,240,255,.7)'; g.shadowBlur = 24;
    if (mode === 'happy') {
      g.lineWidth = 22; g.beginPath(); g.arc(x, y + 22, 44, Math.PI * 1.12, Math.PI * 1.88); g.stroke();
    } else if (mode === 'sleep') {
      g.lineWidth = 12; g.beginPath(); g.arc(x, y - 4, 40, Math.PI * .15, Math.PI * .85); g.stroke();
    } else {
      const open = 1 - face.blink;
      const sz = mode === 'sorry' ? .86 : 1;
      const ry = 74 * sz * Math.max(.08, open) * (mode === 'listen' ? 1.06 : 1);
      g.beginPath(); g.ellipse(x, y + (mode === 'sorry' ? 10 : 0), 52 * sz, ry, 0, 0, Math.PI * 2); g.fill();
      if (mode === 'sorry') {
        const s = ex < W / 2 ? 1 : -1;
        g.lineWidth = 12; g.beginPath(); g.moveTo(x - s * 50, y - 78); g.quadraticCurveTo(x - s * 6, y - 84, x + s * 34, y - 112); g.stroke();
      }
      g.restore(); g.save();
      if (open > .4) { g.fillStyle = '#fff'; g.beginPath(); g.arc(x + 16, y - 26 * open, 14, 0, Math.PI * 2); g.fill(); }
    }
    g.restore();
  }
  const mx = W / 2 + lx * .6, my = H / 2 + ly * .5;
  g.save(); g.shadowColor = 'rgba(90,240,255,.6)'; g.shadowBlur = 18;
  if (mode === 'speak' || face.talking || face.mouth > .02) {
    const o = face.mouth;
    const w = 64 + 18 * o, hh = 10 + 46 * o;
    g.fillStyle = '#6a1530'; g.strokeStyle = cyan; g.lineWidth = 11;
    g.beginPath(); g.ellipse(mx, my + 66, w, hh, 0, 0, Math.PI * 2); g.fill(); g.stroke();
    g.shadowBlur = 0; g.fillStyle = 'rgba(255,110,140,.85)';
    if (hh > 22) { g.beginPath(); g.ellipse(mx, my + 66 + hh * .45, w * .45, hh * .32, 0, Math.PI, 0); g.fill(); }
  } else if (mode === 'think') {
    g.strokeStyle = cyan; g.lineWidth = 14; g.lineCap = 'round';
    g.beginPath(); g.moveTo(mx - 36, my + 70); g.quadraticCurveTo(mx, my + 62, mx + 36, my + 74); g.stroke();
  } else if (mode === 'sleep') {
    g.strokeStyle = cyan; g.lineWidth = 9; g.lineCap = 'round';
    g.beginPath(); g.arc(mx, my + 40, 22, Math.PI * .2, Math.PI * .8); g.stroke();
  } else if (mode === 'listen') {
    g.strokeStyle = cyan; g.lineWidth = 13; g.lineCap = 'round';
    g.beginPath(); g.moveTo(mx - 30, my + 68); g.lineTo(mx + 30, my + 68); g.stroke();
  } else if (mode === 'sorry') {
    g.strokeStyle = cyan; g.lineWidth = 11; g.lineCap = 'round'; g.lineJoin = 'round';
    g.beginPath();
    for (let i = 0; i <= 24; i++) { const u = i / 24, px = mx - 48 + u * 96, py = my + 74 + Math.sin(u * Math.PI * 3) * 7; i ? g.lineTo(px, py) : g.moveTo(px, py); }
    g.stroke();
  } else if (mode === 'happy') {
    g.fillStyle = cyan;
    g.beginPath(); g.moveTo(mx - 108, my + 22); g.quadraticCurveTo(mx, my + 34, mx + 108, my + 22);
    g.bezierCurveTo(mx + 100, my + 150, mx - 100, my + 150, mx - 108, my + 22); g.fill();
  } else {
    g.strokeStyle = cyan; g.lineWidth = 22; g.lineCap = 'round';
    g.beginPath(); g.arc(mx, my, 92, Math.PI * (35 / 180), Math.PI * (145 / 180)); g.stroke();
  }
  g.restore();
  if (mode === 'think') {
    const a0 = Math.PI * 1.2 + ((t * .8) % 1) * Math.PI * .6;
    g.save(); g.strokeStyle = cyan; g.lineWidth = 8; g.lineCap = 'round'; g.shadowColor = 'rgba(90,240,255,.7)'; g.shadowBlur = 16;
    g.beginPath(); g.arc(W / 2 + lx, H * .40 + ly + 40, 170, a0, a0 + .45); g.stroke(); g.restore();
    for (let i = 0; i < 3; i++) {
      const a = .3 + .7 * Math.max(0, Math.sin(t * 5 - i * .8));
      g.fillStyle = `rgba(90,240,255,${a})`; g.beginPath(); g.arc(W / 2 - 34 + i * 34 + lx, H * .40 + ly - 98, 10, 0, Math.PI * 2); g.fill();
    }
  }
  if (mode === 'sleep') {
    g.fillStyle = 'rgba(90,240,255,.8)';
    for (let i = 0; i < 3; i++) {
      const p = (t * .35 + i / 3) % 1;
      g.globalAlpha = face.dim * Math.sin(p * Math.PI);
      g.font = `700 ${30 + p * 34}px ${FONT}`;
      g.fillText('z', W * .7 + p * 90, H * .3 - p * 110);
    }
    g.globalAlpha = face.dim;
  }
  if (mode === 'scan') {
    const y = (Math.sin(t * 3) * .5 + .5) * H;
    const gr = g.createLinearGradient(0, y - 30, 0, y + 30);
    gr.addColorStop(0, 'rgba(90,240,255,0)'); gr.addColorStop(.5, 'rgba(90,240,255,.35)'); gr.addColorStop(1, 'rgba(90,240,255,0)');
    g.fillStyle = gr; g.fillRect(0, y - 30, W, 60);
    g.strokeStyle = 'rgba(90,240,255,.8)'; g.lineWidth = 5;
    const c = 40, x0 = 120, y0 = 50, x1 = W - 120, y1 = H - 50;
    for (const [px, py, sx, sy] of [[x0, y0, 1, 1], [x1, y0, -1, 1], [x0, y1, 1, -1], [x1, y1, -1, -1]]) {
      g.beginPath(); g.moveTo(px, py + sy * c); g.lineTo(px, py); g.lineTo(px + sx * c, py); g.stroke();
    }
  }
  g.restore();
  face.tex.needsUpdate = true;
}

/* ------------------------------------------------------------------ speech bubbles */
const bubbles = {
  robot: { el: document.getElementById('bubble-robot'), until: 0, y: 1.32 },
  guest: { el: document.getElementById('bubble-guest'), until: 0, y: 1.98 },
};
let simTime = 0;
function showBubble(who, text, seconds) {
  const b = bubbles[who];
  b.el.textContent = text; b.el.classList.add('on'); b.until = simTime + seconds;
}
const projV = new V3();
function placeBubbles() {
  for (const who of ['robot', 'guest']) {
    const b = bubbles[who];
    if (b.until && simTime > b.until) { b.el.classList.remove('on'); b.until = 0; }
    if (!b.until) continue;
    const src = who === 'robot' ? R.pos : G.pos;
    projV.set(src.x, b.y, src.z).project(camera);
    const w = renderer.domElement.clientWidth, h = renderer.domElement.clientHeight;
    const x = clamp((projV.x * .5 + .5) * w, 90, w - 90), y = clamp((-projV.y * .5 + .5) * h, EMBED ? 60 : 120, h - 10);
    b.el.style.transform = `translate(${x}px, ${y}px) translate(-50%, -100%)`;
  }
}

/* ------------------------------------------------------------------ camera: follows the action, free orbit */
const cam = {
  focus: new V3(0, .8, 0), az: 0, el: .42, dist: 4.6,
  want: { az: 0, el: .42, dist: 4.6 }, userUntil: 0, hold: null,
};
function shot(az, el, dist) { cam.want = { az, el, dist }; }
// a conversation shot: `offset` radians off the robot-guest line, on the side nearer the viewer (+z)
function shotTalk(offset, el, dist) {
  if (R.pos.x > 6) el = Math.max(el, .6);   // in the corridor: look down between the walls
  const a = Math.atan2(G.pos.x - R.pos.x, G.pos.z - R.pos.z);
  shot(Math.cos(a + offset) >= Math.cos(a - offset) ? a + offset : a - offset, el, dist);
}
const tabletLauncher = document.getElementById('open-tablet');
const nativeCheckIn = EMBED && window.bellbotCheckInHost === true;
const tabletEnabled = !EMBED || nativeCheckIn;
let tabletView = null;
const tablet = createGuestTablet(leaveTablet);
function leaveTablet() {
  if (!tabletView) return;
  cam.want = tabletView.returnShot;
  guest.visible = tabletView.guestVisible;
  R.tiltOverride = null;
  tabletView = null;
  document.body.classList.remove('tablet-open');
  tabletLauncher.focus({ preventScroll: true });
}
function openTablet() {
  if (!tabletEnabled || tabletView) return;
  if (nativeCheckIn) { emit('openCheckIn'); return; }
  focusTablet();
}
function focusTablet() {
  if (!tabletEnabled || tabletView) return;
  const returnShot = { az: cam.az, el: cam.el, dist: cam.dist };
  tabletView = { returnShot, guestVisible: guest.visible, ready: nativeCheckIn };
  stopDemo();
  R.faceYaw = null; R.v = R.w = 0; R.tiltOverride = 8;
  guest.visible = false; setFace('idle');
  document.querySelectorAll('#ui button.on').forEach(b => b.classList.remove('on'));
  currentDemoLabel = '';
  setCaption('Drag to orbit · pinch / wheel to zoom · pick a demo');
  document.body.classList.add('tablet-open');
}
tabletLauncher.hidden = !tabletEnabled;
tabletLauncher.addEventListener('click', openTablet);
const tabletCenter = new V3(), tabletNormal = new V3();
function updateTabletCamera(dt) {
  tabletScreen.getWorldPosition(tabletCenter);
  tabletScreen.getWorldDirection(tabletNormal);
  const width = Math.min(stage.clientWidth * .9, stage.clientHeight * 1.35, 770);
  const distance = .33 * stage.clientHeight / (2 * width * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
  const az = Math.atan2(tabletNormal.x, tabletNormal.z);
  const el = Math.asin(tabletNormal.y);
  const ease = tabletView.ready || REDUCED ? 1 : damp(7, dt);
  cam.focus.lerp(tabletCenter, ease);
  cam.az += wrapAngle(az - cam.az) * ease;
  cam.el += (el - cam.el) * ease;
  cam.dist += (distance - cam.dist) * ease;
  if (!tabletView.ready && Math.abs(cam.dist - distance) < .003 && cam.focus.distanceTo(tabletCenter) < .005 && Math.abs(wrapAngle(az - cam.az)) < .015) {
    tabletView.ready = true;
    tablet.open();
  }
}
const projectedTablet = new V3();
function placeTabletLauncher() {
  if (!tabletEnabled || tabletView) return;
  tabletScreen.getWorldPosition(projectedTablet).project(camera);
  const w = stageW, h = stageH;
  tabletLauncher.style.left = clamp((projectedTablet.x + 1) * w / 2, 65, w - 65) + 'px';
  tabletLauncher.style.top = clamp((1 - projectedTablet.y) * h / 2 + 22, 8, h - 52) + 'px';
}
let frameHook = null;
/* Occluders over the host's screen: the host lays its live DOM screen over BellBot's screen, above this page.
   A second, transparent canvas (owned by the host, above that DOM) draws only what lies between the camera
   and the screen plane, inside the screen's rectangle, so the guest's body hides the screen as it should. */
let front = null, frontHidden = null, frontEnv = null, frontShadowsStale = true;
const frontPlane = new THREE.Plane(), frontSize = new THREE.Vector2();
function renderFront() {
  const w = stageW, h = stageH; // the host's canvas covers the same area as this page (no layout read per frame)
  if (!w || !h) return;
  if (front.getPixelRatio() !== renderer.getPixelRatio()) front.setPixelRatio(renderer.getPixelRatio());
  front.getSize(frontSize);
  if (frontSize.x !== w || frontSize.y !== h) front.setSize(w, h, false);
  front.setScissorTest(false);
  front.clear();
  if (guestAlpha < 1) return; // mid-flight the faded guest would blend twice
  const shot = screenCorners();
  if (!shot.facing) return;
  const xs = shot.corners.map((p) => p[0]), ys = shot.corners.map((p) => p[1]);
  const x0 = Math.max(0, Math.floor(Math.min(...xs))), x1 = Math.min(w, Math.ceil(Math.max(...xs)));
  const y0 = Math.max(0, Math.floor(Math.min(...ys))), y1 = Math.min(h, Math.ceil(Math.max(...ys)));
  if (x1 <= x0 || y1 <= y0) return;
  // keep only geometry on the camera's side of the screen (a few millimetres in front of it)
  frontPlane.setFromNormalAndCoplanarPoint(tabletNormal, tabletCenter);
  frontPlane.constant -= .006;
  front.clippingPlanes = [frontPlane];
  front.setScissor(x0, h - y1, x1 - x0, y1 - y0);
  front.setScissorTest(true);
  // Only solid occluders: no glows, sprites or see-through materials (they would tint the screen), and none
  // of BellBot's own screen assembly.
  if (!frontHidden) {
    frontHidden = [hinge];
    scene.traverse((o) => {
      if (o === hinge || guest.getObjectById(o.id)) return;
      if (o.isSprite || o.isPoints || o.isLine || (o.material && (Array.isArray(o.material) ? o.material.some((m) => m.transparent) : o.material.transparent))) frontHidden.push(o);
    });
  }
  const was = frontHidden.map((o) => o.visible);
  frontHidden.forEach((o) => { o.visible = false; });
  const bg = scene.background, env = scene.environment;
  scene.background = null;
  scene.environment = frontEnv;
  front.shadowMap.needsUpdate = frontShadowsStale;
  frontShadowsStale = false;
  // Only the screen's rectangle: the camera cropped to it also culls everything around it (same pixels).
  camera.setViewOffset(w, h, x0, y0, x1 - x0, y1 - y0);
  front.setViewport(x0, h - y1, x1 - x0, y1 - y0);
  front.render(scene, camera);
  front.setViewport(0, 0, w, h);
  camera.clearViewOffset();
  scene.background = bg;
  scene.environment = env;
  frontHidden.forEach((o, i) => { o.visible = was[i]; });
}
function useFrontCanvas(canvas) {
  if (front) { front.dispose(); front = null; }
  if (!canvas) return;
  front = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, premultipliedAlpha: true });
  front.setClearColor(0x000000, 0);
  front.setPixelRatio(renderer.getPixelRatio());
  front.toneMapping = renderer.toneMapping;
  front.toneMappingExposure = renderer.toneMappingExposure;
  front.outputColorSpace = renderer.outputColorSpace;
  front.shadowMap.enabled = renderer.shadowMap.enabled;
  front.shadowMap.type = renderer.shadowMap.type;
  front.shadowMap.autoUpdate = false;
  frontShadowsStale = true;
  // the main environment map lives in the main context; without its own copy the front pass renders darker
  const pm = new THREE.PMREMGenerator(front);
  frontEnv = pm.fromScene(envScene, 0.04).texture;
  pm.dispose();
}
let lastPoseAt = 0, poseWasMoving = false;
function robotPose() {
  return { x: R.pos.x, z: R.pos.z, yaw: R.yaw, gx: G.pos.x, gz: G.pos.z, place: R.place, moving: R.path.length > 0 };
}
// Like emit(), without a console line (sent several times a second).
function emitQuiet(type, data) {
  const msg = Object.assign({ type }, data || {});
  const h = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.bellbot;
  if (h) { try { h.postMessage(msg); } catch (e) { /* host gone */ } }
  window.dispatchEvent(new CustomEvent('bellbot', { detail: msg }));
}
/** Lead the guest to a place: the guest follows a step behind, the camera keeps both in view. */
async function escortTo(place) {
  const id = resolvePlace(place);
  if (!id) return false;
  leaveTablet();
  if (!guest.visible || G.pos.distanceTo(R.pos) > 2.5) setGuest(R.pos.x + Math.sin(R.yaw) * .9, R.pos.z + Math.cos(R.yaw) * .9, R.yaw + Math.PI);
  G.path = []; G.follow = true; G.lookRobot = false; R.lookGuest = false; cam.hold = null; cam.userUntil = 0;
  shot(NODES[id][0] > 6 ? .9 : -.6, .5, 5.2);
  const ok = await robotGoTo(id);
  G.follow = false; G.lookRobot = true;
  if (ok) { lookAtGuest(); shotTalk(1.2, .35, 4.0); }
  return ok;
}
/* Key walk: BellBot leads the guest to the encoder; the guest stands at the tray, BellBot beside them.
   The camera follows both, frames guest + encoder at the desk, and the guest reaches for the card. */
const KEY_GUEST = new V3(1.55, 0, -2.82);
async function keyEscort() {
  const token = ++keyWalkToken;
  leaveTablet();
  if (!guest.visible || G.pos.distanceTo(R.pos) > 2.5) setGuest(R.pos.x + Math.sin(R.yaw) * .9, R.pos.z + Math.cos(R.yaw) * .9, R.yaw + Math.PI);
  G.path = []; G.follow = true; G.lookRobot = false; R.lookGuest = false; cam.hold = null; cam.userUntil = 0;
  shot(.35, .5, 4.2);   // a chase shot from the lobby side: the lobby camera keeps BellBot and the guest in frame
  const ok = await robotGoTo('keyDesk');
  if (token !== keyWalkToken) return false;
  // the guest steps up to the tray, facing the desk
  cam.hold = new V3(1.8, 1.0, -3.1); shot(-.45, .55, 2.5);   // over the guest's shoulder: guest, tray and BellBot
  await guestWalk([KEY_GUEST]);
  if (token !== keyWalkToken) return false;
  G.lookRobot = false; G.yaw = Math.PI; lookAtGuest();
  while (encoder.job && !encoder.job.done && token === keyWalkToken) await new Promise((r) => setTimeout(r, 100));
  if (token !== keyWalkToken) return false;
  // reach for the card, take it, turn back to BellBot
  await animate(REDUCED ? 1 : 700, (k) => { G.reach = k; });
  collectKey();
  await animate(REDUCED ? 1 : 600, (k) => { G.reach = 1 - k; });
  G.reach = 0; G.lookRobot = true;
  shotTalk(1.1, .35, 3.4); cam.hold = null;
  emit('keyCollected', {});
  return ok;
}
let keyWalkToken = 0;
function animate(ms, fn) {
  const t0 = performance.now();
  return new Promise((res) => {
    const step = () => { const k = Math.min(1, (performance.now() - t0) / ms); fn(k); if (k < 1) setTimeout(step, 30); else res(); };
    step();
  });
}
const screenCorner = new V3(), toCamera = new V3();
function screenCorners() {
  const { width, height } = tabletScreen.geometry.parameters, w = stageW, h = stageH;
  tabletScreen.updateWorldMatrix(true, false);
  const corners = [[-1, 1], [1, 1], [1, -1], [-1, -1]].map(([sx, sy]) => {
    screenCorner.set(sx * width / 2, sy * height / 2, 0);
    tabletScreen.localToWorld(screenCorner).project(camera);
    return [(screenCorner.x + 1) * w / 2, (1 - screenCorner.y) * h / 2, screenCorner.z];
  });
  tabletScreen.getWorldPosition(tabletCenter);
  tabletScreen.getWorldDirection(tabletNormal);
  toCamera.copy(camera.position).sub(tabletCenter);
  return { corners: corners.map(c => [c[0], c[1]]), facing: tabletNormal.dot(toCamera) > 0 && corners.every(c => c[2] < 1) };
}
const tabletRay = new THREE.Raycaster(), pointer = new THREE.Vector2();
function hitsTablet(x, y) {
  if (!tabletEnabled || tabletView) return false;
  const rect = renderer.domElement.getBoundingClientRect();
  pointer.set((x - rect.left) / rect.width * 2 - 1, 1 - (y - rect.top) / rect.height * 2);
  tabletRay.setFromCamera(pointer, camera);
  return tabletRay.intersectObjects(hinge.children.filter(child => child.isMesh && child !== robot.userData.beam), false).length > 0;
}
{
  const el = renderer.domElement, pts = new Map();
  let pinch0 = 0, dist0 = 0, tap = null;
  el.addEventListener('pointerdown', e => {
    if (tabletView || e.button !== 0) return;
    el.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    tap = pts.size === 1 ? { id: e.pointerId, x: e.clientX, y: e.clientY } : null;
    if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      pinch0 = Math.hypot(a.x - b.x, a.y - b.y);
      dist0 = cam.dist;
    }
  });
  el.addEventListener('pointermove', (e) => {
    if (tabletView) return;
    const p = pts.get(e.pointerId);
    if (!p) {
      if (e.pointerType === 'mouse') el.style.cursor = hitsTablet(e.clientX, e.clientY) ? 'pointer' : '';
      return;
    }
    if (tap && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 6) tap = null;
    if (pts.size === 1) {
      cam.az -= (e.clientX - p.x) * .006; cam.el = clamp(cam.el + (e.clientY - p.y) * .004, .08, 1.35);
      cam.want.az = cam.az; cam.want.el = cam.el;
    }
    p.x = e.clientX; p.y = e.clientY;
    if (pts.size === 2) {
      const [a, b] = [...pts.values()], d = Math.hypot(a.x - b.x, a.y - b.y);
      cam.dist = cam.want.dist = clamp(dist0 * pinch0 / Math.max(d, 1), 1.4, 12);
    }
    cam.userUntil = simTime + 6;
  });
  const up = e => {
    const selected = tap && e.type === 'pointerup' && tap.id === e.pointerId &&
      Math.hypot(e.clientX - tap.x, e.clientY - tap.y) <= 6 && hitsTablet(e.clientX, e.clientY);
    pts.delete(e.pointerId); tap = null;
    if (selected) openTablet();
  };
  el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  el.addEventListener('wheel', (e) => { e.preventDefault(); if (tabletView) return; cam.dist = cam.want.dist = clamp(cam.dist * Math.exp(e.deltaY * .001), 1.4, 12); cam.userUntil = simTime + 6; }, { passive: false });
}
/* Camera flights for the host's view switch: from BellBot's screen (filling the window) out to the
   observer shot, or back in. The guest figure fades with the flight. */
let fly = null, guestAlpha = 1, guestMaterialsOwn = false;
const flyEnd = { focus: new V3(), az: 0, el: 0, dist: 0 };
function screenPose(out) {
  tabletScreen.getWorldPosition(tabletCenter);
  tabletScreen.getWorldDirection(tabletNormal);
  const { width, height } = tabletScreen.geometry.parameters, t = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  out.focus.copy(tabletCenter);
  out.az = Math.atan2(tabletNormal.x, tabletNormal.z);
  out.el = Math.asin(clamp(tabletNormal.y, -1, 1));
  out.dist = Math.max(width / (2 * t * camera.aspect), height / (2 * t)); // the screen fits the window, like the Robot screen view
  return out;
}
function setGuestAlpha(a) {
  if (!guestMaterialsOwn) { guest.traverse((o) => { if (o.isMesh) o.material = o.material.clone(); }); guestMaterialsOwn = true; }
  guestAlpha = a;
  guest.traverse((o) => { if (o.isMesh) { o.material.transparent = a < 1; o.material.opacity = a; o.material.depthWrite = a >= 1; } });
}
function observerShot() {
  leaveTablet();
  setGuest(R.pos.x + Math.sin(R.yaw) * .8, R.pos.z + Math.cos(R.yaw) * .8, R.yaw + Math.PI);
  G.lookRobot = true; R.lookGuest = true; cam.hold = null; cam.userUntil = 0;
  shotTalk(1.05, .32, 2.6);
}
function flyTo(target, ms, fromScreen) {
  leaveTablet();
  if (fromScreen) { const p = screenPose({ focus: cam.focus, az: 0, el: 0, dist: 0 }); cam.az = p.az; cam.el = p.el; cam.dist = p.dist; }
  if (target === 'observer') observerShot();
  else if (target === 'follow') { cam.hold = null; cam.userUntil = 0; }   // keep the escort: the guest stays where it walks
  const reduced = REDUCED || !(ms > 0);
  fly = { target, t0: performance.now(), ms: reduced ? 0 : ms, from: { focus: cam.focus.clone(), az: cam.az, el: cam.el, dist: cam.dist }, alpha0: target !== 'screen' && fromScreen ? 0 : guestAlpha };
  if (fly.target !== 'screen' && fromScreen) setGuestAlpha(0);
}
function updateFly() {
  const k = fly.ms ? clamp((performance.now() - fly.t0) / fly.ms, 0, 1) : 1;
  const e = k < .5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;   // ease in-out
  if (fly.target === 'screen') screenPose(flyEnd);
  else {
    // where the lobby camera settles: the robot, pulled toward the guest
    flyEnd.focus.set(R.pos.x, .8, R.pos.z).lerp(new V3(G.pos.x, 1.0, G.pos.z), .4);
    flyEnd.az = cam.want.az; flyEnd.el = cam.want.el; flyEnd.dist = cam.want.dist;
  }
  cam.focus.copy(fly.from.focus).lerp(flyEnd.focus, e);
  cam.az = fly.from.az + wrapAngle(flyEnd.az - fly.from.az) * e;
  cam.el = fly.from.el + (flyEnd.el - fly.from.el) * e;
  cam.dist = fly.from.dist + (flyEnd.dist - fly.from.dist) * e;
  const alpha = fly.target === 'screen' ? fly.alpha0 * (1 - clamp(k * 1.6, 0, 1)) : fly.alpha0 + (1 - fly.alpha0) * clamp(k * 1.3, 0, 1);
  if (alpha !== guestAlpha) setGuestAlpha(alpha);
  if (k >= 1 && fly.target !== 'screen') fly = null;   // the screen target holds until the next call
}
function updateCamera(dt) {
  if (fly) updateFly();
  else if (tabletView) updateTabletCamera(dt);
  else updateLobbyCamera(dt);
  const ce = Math.cos(cam.el);
  camera.position.set(cam.focus.x + Math.sin(cam.az) * ce * cam.dist, cam.focus.y + Math.sin(cam.el) * cam.dist, cam.focus.z + Math.cos(cam.az) * ce * cam.dist);
  camera.lookAt(cam.focus);
}
function updateLobbyCamera(dt) {
  // focus: the robot, pulled toward the guest when they are together
  const f = new V3(R.pos.x, .8, R.pos.z);
  if (cam.hold) f.copy(cam.hold);
  else if (guest.visible && G.pos.distanceTo(R.pos) < 3.5) f.lerp(new V3(G.pos.x, 1.0, G.pos.z), .4);
  cam.focus.lerp(f, damp(2.2, dt));
  if (simTime > cam.userUntil) {
    cam.az += wrapAngle(cam.want.az - cam.az) * damp(1.6, dt);
    cam.el += (cam.want.el - cam.el) * damp(1.6, dt);
    cam.dist += (cam.want.dist - cam.dist) * damp(1.6, dt);
  }

}

/* ------------------------------------------------------------------ state from the host */
const S = { listening: false, beam: 0, card: null, cardAt: null };
function setFace(mode) {
  const map = { ready: 'idle', listening: 'listen', thinking: 'think', speaking: 'speak', verifying: 'scan', welcome: 'happy', sleeping: 'sleep' };
  mode = map[mode] || mode;
  if (!['idle', 'listen', 'speak', 'think', 'happy', 'sorry', 'sleep', 'scan'].includes(mode)) return;
  face.mode = mode;
  S.beam = mode === 'scan' ? 1 : 0;
}
let sayTimer = null;
function say(text, seconds) {
  seconds = seconds > 0 ? seconds : clamp(String(text || '').length * .065, 1.4, 8);
  if (text) showBubble('robot', text, seconds);
  face.talking = true;
  clearTimeout(sayTimer);
  return new Promise((res) => {
    sayTimer = setTimeout(() => { face.talking = false; emit('sayDone', {}); res(); }, seconds * 1000);
  });
}
function listen(on) {
  S.listening = !!on;
  if (on) face.mode = 'listen';
  else if (face.mode === 'listen') face.mode = 'idle';
}
function lookAtGuest() { R.lookGuest = true; R.tiltOverride = null; }

/* ------------------------------------------------------------------ demos */
let demoToken = 0;
class Cancelled extends Error {}
function demoCtx(name) {
  const token = ++demoToken;
  const check = () => { if (token !== demoToken) throw new Cancelled(); };
  let n = 0;
  return {
    step(label) { check(); n++; emit('demoStep', { demo: name, step: n, label }); setCaption(label); },
    wait: (s) => new Promise((res) => setTimeout(res, s * 1000)).then(check),
    go: (p) => robotGoTo(p).then(check),
    say: (t, s) => say(t, s).then(check),
    guestSay: (t, s) => { showBubble('guest', t, s); return new Promise((res) => setTimeout(res, s * 1000)).then(check); },
    walk: (pts) => guestWalk(pts).then(check),
    check,
  };
}
function resetWorld() {
  for (const d of Object.values(props.doors)) d.userData.want = d.userData.open = 0;
  props.gymDoor.userData.want = props.breakfastDoor.userData.want = 0;
  S.card = null; S.listening = false; face.talking = false; R.lookGuest = false; R.tiltOverride = null;
  for (const b of Object.values(bubbles)) { b.until = 0; b.el.classList.remove('on'); }
  G.follow = false; G.lookRobot = false; R.onArrive = null; G.onArrive = null;
  props.closedSign.visible = true; cam.hold = null; cam.userUntil = 0;
}
function setCaption(text) { const c = document.getElementById('caption'); if (c) c.innerHTML = '<b>' + (currentDemoLabel || 'BellBot') + '</b> · ' + text; }
let currentDemoLabel = '';
const DEMOS = {
  async nightKey(d) {
    resetWorld();
    setRobot(-.6, -3.1, 0); setFace('sleep'); R.tiltOverride = -18;
    setGuest(-3.5, 6.5, Math.PI); G.lookRobot = false;
    cam.hold = new V3(-2.0, .8, .2); cam.focus.copy(cam.hold); cam.az = .3; cam.el = .55; cam.dist = 9; shot(.25, .5, 8.5);
    d.step('2 am. A guest comes back without a key.');
    await d.walk([[-3.5, 3.7]]);
    G.lookRobot = true;
    await d.wait(.4);
    d.step('BellBot wakes up and drives over.');
    setFace('idle'); R.tiltOverride = null; cam.hold = null; shot(.5, .45, 5.5);
    await d.wait(.6);
    await d.go('entrance');
    lookAtGuest(); shotTalk(1.15, .3, 3.6);
    await d.wait(.8);
    d.step('Greet');
    await d.say('Good evening! Locked out of your room?', 2.6);
    d.step('Listen');
    listen(true);
    await d.guestSay('Yes, I left my key card inside. Room 214.', 2.8);
    listen(false);
    d.step('Verify: face match + liveness');
    setFace('scan'); shotTalk(.95, .22, 2.9);
    await d.say('Please look at my screen for a moment.', 2.2);
    await d.wait(1.6);
    setFace('think');
    await d.wait(1.4);
    d.step('Verified. Escort to room 214.');
    setFace('happy');
    await d.say('Welcome back! Follow me to room 214.', 2.4);
    setFace('idle'); shot(.9, .5, 5.2);
    G.follow = true;
    await d.go('room214');
    await d.wait(.3);
    lookAtGuest(); setFace('happy'); shot(.35, .6, 4.4);
    props.doors[214].userData.want = 1;
    d.step('Door 214 unlocked.');
    await d.say('Here we are. Your door is open. Good night!', 2.8);
    G.follow = false;
    await d.walk([[13.0, 1.2]]);
    d.step('Done');
  },
  async wayfinding(d, place) {
    place = place === 'breakfast' ? 'breakfast' : 'gym';
    resetWorld();
    setRobot(1.7, -2.7, Math.PI * .1); setFace('idle');
    setGuest(-2.0, .6, Math.PI * .8); G.lookRobot = false;
    cam.az = .2; cam.el = .45; cam.dist = 6; shot(.3, .4, 5);
    d.step('A guest walks up to BellBot.');
    await d.walk([[1.2, -1.3]]);
    G.lookRobot = true; lookAtGuest(); shotTalk(1.15, .3, 3.6);
    d.step('Listen');
    listen(true);
    await d.guestSay(place === 'gym' ? 'Hi! Where is the gym?' : 'Morning! Where do I get breakfast?', 2.2);
    listen(false);
    setFace('think');
    await d.wait(1.2);
    setFace('happy');
    d.step('Answer');
    await d.say(place === 'gym' ? 'The gym is at the end of the corridor. I’ll show you!' : 'Breakfast is served until 10:30. Come with me!', 2.8);
    setFace('idle');
    d.step('Lead the way to the ' + (place === 'gym' ? 'gym' : 'breakfast room') + '.');
    G.follow = true; shot(place === 'gym' ? .9 : -.6, .5, 5.2);
    await d.go(place);
    await d.wait(.3);
    lookAtGuest(); setFace('happy'); shotTalk(1.2, .35, 4.0);
    (place === 'gym' ? props.gymDoor : props.breakfastDoor).userData.want = 1;
    d.step('Arrived');
    await d.say(place === 'gym' ? 'Here is the gym, open 24 hours. Enjoy!' : 'Here we are. Enjoy your breakfast!', 2.6);
    G.follow = false;
    d.step('Done');
  },
  async fallback(d) {
    resetWorld();
    setRobot(-.6, -3.1, 0); setFace('idle');
    setGuest(-3.5, 6.5, Math.PI);
    cam.hold = new V3(-2.0, .8, .2); cam.focus.copy(cam.hold); cam.az = .3; cam.el = .55; cam.dist = 9; shot(.25, .5, 8.5);
    d.step('A guest asks for a new key.');
    const walking = d.walk([[-3.5, 3.7]]);
    await d.wait(1.0);
    cam.hold = null; shot(.5, .45, 5.5);
    await d.go('entrance');
    await walking;
    G.lookRobot = true; lookAtGuest(); shotTalk(1.15, .3, 3.6);
    await d.say('Good evening! How can I help?', 2.0);
    listen(true);
    await d.guestSay('I lost my key card.', 2.0);
    listen(false);
    d.step('Verify: face match + liveness');
    setFace('scan'); shotTalk(.95, .22, 2.9);
    await d.say('Please look at my screen.', 1.8);
    await d.wait(1.4);
    setFace('think');
    await d.wait(1.4);
    d.step('Low confidence. Not sure it’s you.');
    setFace('sorry');
    await d.say('Sorry, I couldn’t confirm it’s you. Could you show your ID card at the desk?', 3.6);
    d.step('Fallback: ID card at the desk.');
    setFace('idle'); G.follow = true; shot(.2, .45, 5);
    await d.go('reception');
    G.follow = false;
    await d.walk([[2.9, -2.85]]);
    lookAtGuest(); shotTalk(1.1, .3, 3.6);
    S.card = 'id';
    await d.say('Please place your ID on the scanner.', 2.2);
    setFace('scan');
    await d.wait(2.2);
    S.card = 'key'; setFace('happy');
    d.step('ID checked. New key for room 214.');
    await d.say('Thank you! Here is your new key for room 214.', 2.8);
    S.card = null;
    d.step('Done');
  },
};
const DEMO_LABELS = { nightKey: 'Night key', wayfinding: 'Wayfinding', fallback: 'Fallback' };
async function runDemo(name, arg) {
  const fn = DEMOS[name];
  if (!fn) { emit('error', { message: 'unknown demo', demo: name }); return; }
  currentDemoLabel = DEMO_LABELS[name] + (arg ? ': ' + arg : '');
  document.querySelectorAll('#ui button').forEach((b) => b.classList.toggle('on', b.dataset.demo === name && (b.dataset.arg || '') === (arg || '')));
  const d = demoCtx(name);
  try { await fn(d, arg); emit('demoDone', { demo: name }); }
  catch (e) { if (!(e instanceof Cancelled)) { console.error(e); emit('error', { message: String(e) }); } }
}
function stopDemo() { demoToken++; resetWorld(); R.path = []; G.path = []; }

/* ------------------------------------------------------------------ loop */
let beamLevel = 0, tilt = 0, running = true, rafId = 0, drawing = true;
const clock = new THREE.Clock();
const tmp = new V3();
function frame() {
  rafId = 0;
  if (!running) return;
  const dt = Math.min(clock.getDelta(), .2);
  simTime += dt; const t = simTime;

  updateRobot(dt);
  updateGuest(dt);
  updateCrowd(dt);
  navDebugDraw();

  // screen tilt: toward the guest's head when engaged, else a resting angle
  let wantTilt = 8;
  const engaged = R.lookGuest || face.talking || S.listening || ['listen', 'speak', 'scan', 'happy', 'sorry'].includes(face.mode);
  const gd = Math.hypot(G.pos.x - R.pos.x, G.pos.z - R.pos.z);
  if (guest.visible && engaged && gd < 3) wantTilt = THREE.MathUtils.radToDeg(Math.atan2(GUEST_HEAD_Y - .985, gd));
  if (R.tiltOverride !== null) wantTilt = R.tiltOverride;
  wantTilt = clamp(wantTilt, -20, 35);
  if (!REDUCED) {
    if (face.mode === 'happy') wantTilt += Math.sin(t * 6) * 3;
    if (face.talking) wantTilt += Math.sin(t * 2.2) * 1.5;
    if (face.mode === 'think') wantTilt += 5;
  }
  tilt += (wantTilt - tilt) * damp(3.2, dt);
  hinge.rotation.x = -THREE.MathUtils.degToRad(tilt);

  // face
  const sf = damp(8, dt);
  face.ear += ((S.listening || face.mode === 'listen' ? 1 : 0) - face.ear) * sf;
  const wantMouth = (face.talking || face.mode === 'speak') ? Math.max(0, .45 + .35 * Math.sin(t * 13) + .25 * Math.sin(t * 7.3 + 1) - (Math.sin(t * 1.7) > .85 ? .6 : 0)) : 0;
  face.mouth += (wantMouth - face.mouth) * damp(20, dt);
  face.dim += ((face.mode === 'sleep' ? .55 : 1) - face.dim) * sf;
  if (face.mode === 'scan') { face.tLook.x = Math.sin(t * 2.5); face.tLook.y = Math.sin(t * 1.3) * .3; }
  else if (face.mode === 'think') { face.tLook.x = .7; face.tLook.y = -.8; }
  else if (R.v > .1) { face.tLook.x = clamp(R.w * .5, -.8, .8); face.tLook.y = 0; }
  else if (t > face.nextLook) { face.tLook.x = (Math.random() - .5) * .6; face.tLook.y = (Math.random() - .5) * .4; face.nextLook = t + 1.5 + Math.random() * 2.5; }
  face.look.x += (face.tLook.x - face.look.x) * damp(6, dt);
  face.look.y += (face.tLook.y - face.look.y) * damp(6, dt);
  if (t > face.nextBlink) { face.blinkStart = t; face.nextBlink = t + 2.5 + Math.random() * 3; }
  const bp = face.blinkStart ? (t - face.blinkStart) / .16 : 2;
  face.blink = bp < 1 ? Math.sin(bp * Math.PI) : 0;
  M.ear.emissiveIntensity = .2 + face.ear * 2.6;
  face.earSprites.forEach((e) => { e.material.opacity = face.ear * (.75 + .25 * Math.sin(t * 6)); });
  if (drawing && !frameHook) drawFace(t); // with a host, its live screen covers this face

  // lidar ring: steady when parked, pulses while driving
  const moving = clamp(R.v / VMAX + Math.abs(R.w) / WMAX * .6, 0, 1);
  const pulse = .5 + .5 * Math.sin(t * (2 + moving * 7));
  M.lidar.color.setHSL(.52, 1, .55 + .1 * pulse * (.3 + moving));
  const rg = robot.userData.ringGlow;
  rg.material.opacity = .55 + .45 * pulse * (.3 + .7 * moving);
  rg.scale.setScalar(1 + .18 * moving * pulse);

  // scan beam
  beamLevel += (S.beam - beamLevel) * sf;
  const beam = robot.userData.beam;
  beam.material.opacity = beamLevel * (.1 + .05 * Math.sin(t * 9));
  beam.visible = beamLevel > .01;
  props.scanGlow.material.opacity = S.card === 'id' && face.mode === 'scan' ? .5 + .4 * Math.sin(t * 9) : .15;
  updateEncoder(t);

  // cards float between the robot and the guest
  for (const name of ['key', 'id']) {
    const c = cards[name];
    c.userData.s += ((S.card === name ? 1 : 0) - c.userData.s) * damp(6, dt);
    c.visible = c.userData.s > .01;
    if (!c.visible) continue;
    c.scale.setScalar(Math.max(.001, c.userData.s));
    tmp.set(Math.sin(R.yaw), 0, Math.cos(R.yaw));
    c.position.set(R.pos.x + tmp.x * .45, 1.2 + Math.sin(t * 2) * .02, R.pos.z + tmp.z * .45);
    c.lookAt(camera.position);
    c.rotateY(Math.sin(t * 1.6) * .3);
  }

  // doors swing, the entrance slides when someone is near it
  for (const dr of [...Object.values(props.doors), props.gymDoor, props.breakfastDoor]) {
    const u = dr.userData; u.open += (u.want - u.open) * damp(2.5, dt);
    u.pivot.rotation.y = u.open * 1.4;   // swings into the room, behind the wall
    if (u.lamp) u.lamp.material.color.set(u.want ? 0x30ff70 : 0xff3030);
  }
  const nearDoor = Math.min(Math.hypot(G.pos.x + 3.5, G.pos.z - 5), Math.hypot(R.pos.x + 3.5, R.pos.z - 5)) < 2.2;
  for (const p of props.entrance) {
    const want = p.userData.home + p.userData.side * (nearDoor ? .85 : 0);
    p.position.x += (want - p.position.x) * damp(3, dt);
  }

  // shadow camera follows the robot
  sun.position.set(R.pos.x + 2.5, 6, R.pos.z + 3); sun.target.position.set(R.pos.x, 0, R.pos.z);

  updateCamera(dt);
  updateWalls(camera.position, cam.focus);
  if (drawing) {
    if (shadowsMoved()) { renderer.shadowMap.needsUpdate = true; frontShadowsStale = true; }
    renderer.render(scene, camera);
    if (frameHook) { try { frameHook(); } catch (e) { /* host error */ } }
    if (front) renderFront();
    adaptResolution(dt);
  } else scene.updateMatrixWorld(); // what render() would do: the lobby logic reads world matrices
  // Position for the host's floor-plan map: ~10/s while BellBot moves, once more when it stops.
  const posing = R.path.length > 0 || R.v > .01;
  if ((posing || poseWasMoving) && simTime - lastPoseAt > .1) { lastPoseAt = simTime; poseWasMoving = posing; emitQuiet('pose', robotPose()); }
  if (drawing) { placeBubbles(); placeTabletLauncher(); }
  rafId = requestAnimationFrame(frame);
}
// The shadow map is redrawn only when it would change: a visible caster moved, appeared or disappeared, or the
// sun (which follows the robot) moved. Idle lobby frames only animate glows, sprites and faces.
let shadowKey = new Float64Array(0), shadowLen = -1;
function shadowsMoved() {
  scene.updateMatrixWorld();
  let i = 0, moved = false;
  const put = (m) => {
    if (i + 16 > shadowKey.length) { const k = new Float64Array(Math.max(256, shadowKey.length * 2)); k.set(shadowKey); shadowKey = k; }
    const e = m.elements;
    for (let j = 0; j < 16; j++, i++) if (shadowKey[i] !== e[j]) { shadowKey[i] = e[j]; moved = true; }
  };
  put(sun.matrixWorld); put(sun.target.matrixWorld);
  scene.traverseVisible((o) => { if (o.castShadow && o.isMesh) put(o.matrixWorld); });
  if (i !== shadowLen) { shadowLen = i; moved = true; }
  return moved;
}
// Slow frames (under ~45 fps for two seconds of drawing) drop the scene to one pixel per CSS pixel, once.
const pace = { sum: 0, n: 0 };
function adaptResolution(dt) {
  if (renderer.getPixelRatio() <= 1 || dt > .1) return; // hitches (shader compiles, a busy tab) are not the pace
  pace.sum += dt; pace.n++;
  if (pace.sum < 2) return;
  const slow = pace.sum / pace.n > 1 / 45;
  pace.sum = pace.n = 0;
  if (slow) renderer.setPixelRatio(1);
}
function setRunning(on) {
  running = on;
  if (on && !rafId) { clock.getDelta(); rafId = requestAnimationFrame(frame); }
}
document.addEventListener('visibilitychange', () => setRunning(!document.hidden));

let stageW = 0, stageH = 0; // the stage's CSS size, read once per resize rather than every frame
function resize() {
  const w = stage.clientWidth || innerWidth, h = stage.clientHeight || innerHeight;
  stageW = w; stageH = h;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.fov = w / h < 1 ? 56 : 40;   // portrait (the iPad side panel) needs a wider view
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize);
resize();

/* ------------------------------------------------------------------ start state + UI */
setRobot(-.6, -3.1, 0); setFace('idle');
setGuest(-1.4, 1.8, Math.PI * .85); G.lookRobot = true;
cam.az = cam.want.az = .35; cam.el = cam.want.el = .45; cam.dist = cam.want.dist = 5.5;
cam.focus.set(-.8, .8, -1.2);
document.querySelectorAll('#ui button[data-demo]').forEach((b) => b.addEventListener('click', () => runDemo(b.dataset.demo, b.dataset.arg)));

/* ------------------------------------------------------------------ host API */
window.bellbot = {
  /** Drive to a place: dock, reception, entrance, lounge, lifts, breakfast, gym, room214. Resolves on arrival. */
  goTo: (place) => robotGoTo(place),
  /** idle | listen | speak | think | happy | sorry | sleep | scan (the app's ready/listening/thinking/speaking also work) */
  face: (mode) => { R.tiltOverride = mode === 'sleep' ? -18 : null; setFace(mode); },
  /** Show a speech bubble and move the mouth for `seconds` (default: from the text length). */
  say: (text, seconds) => say(text, seconds),
  listen: (on) => listen(on),
  /** Tilt the screen to `deg` (positive looks up); null returns to automatic. */
  tilt: (deg) => { R.tiltOverride = deg === null || deg === undefined ? null : +deg; },
  lookAtGuest: () => lookAtGuest(),
  /** Show or hide the guest figure (the app may prefer only the robot). */
  showGuest: (on) => { guest.visible = on !== false; },
  /** Other hotel guests walking and sitting around the lobby: `n` of them (0 to 6; ?crowd=0 starts with none). Returns the count. */
  crowd: (n) => setCrowd(n),
  /** Where the crowd is: [{ x, z, seated }] (seated: on a chair or the sofa). */
  crowdPoses: () => crowd.filter((p) => p.on).map((p) => ({ x: p.pos.x, z: p.pos.z, seated: p.sit > 0 })),
  runDemo: (name, arg) => runDemo(name, arg),
  stopDemo: () => stopDemo(),
  /** Pause or resume rendering (the page also pauses itself when hidden). */
  pause: () => setRunning(false),
  resume: () => setRunning(true),
  /** Draw frames (true, the default) or only run the lobby (false): while the host shows its own screen over the
      whole window, BellBot still drives, escorts and emits `pose`, without rendering what nobody sees. */
  draw: (on) => { drawing = on !== false; if (drawing) pace.sum = pace.n = 0; },
  focusTablet: () => { if (nativeCheckIn) focusTablet(); },
  leaveTablet: () => { if (nativeCheckIn) leaveTablet(); },
  places: () => Object.keys(NODES).filter((k) => resolvePlace(k) === k),
  /** Observer view: the guest stands in front of BellBot's screen and a wide camera sees both. */
  observe: () => { fly = null; if (guestAlpha < 1) setGuestAlpha(1); observerShot(); },
  /** Fly the camera to 'screen' (BellBot's screen covering the window) or 'observer', over `ms` (0: at once).
      `fromScreen` starts the flight at the screen. The guest fades out toward the screen and in toward the observer. */
  /** A transparent canvas (from the host page, above its DOM screen) for what stands in front of BellBot's screen; null stops it. */
  frontCanvas: (canvas) => useFrontCanvas(canvas),
  flyTo: (target, ms, fromScreen) => flyTo(target === 'screen' || target === 'follow' ? target : 'observer', +ms || 0, !!fromScreen),
  /** BellBot's screen in this page's CSS px: corners [top-left, top-right, bottom-right, bottom-left], and whether it faces the camera. */
  screenCorners: () => screenCorners(),
  /** Lead the guest to a place (escort). Resolves true on arrival. Emits `pose` while moving, then `arrived`. */
  escort: (place) => escortTo(place),
  /** Key walk: lead the guest to the key-card encoder (guest at the tray, BellBot beside them); once the card is in
      the tray the guest takes it. Emits `arrived` { place: 'keyDesk' } for BellBot, then `keyCollected`. */
  keyEscort: () => keyEscort(),
  /** The path BellBot would drive to `place` now (around the guest), as [[x, z], ...] from its position. */
  plan: (place) => { const id = resolvePlace(place); return id ? [R.pos, ...planPath(id)].map((p) => [p.x, p.z]) : null; },
  /** Distance (m) from a floor point to the nearest furniture or wall footprint, capped at 1.2 (for checks). */
  clearance: (x, z) => navClearance(x, z),
  /** The guest figure follows BellBot a step behind (true) or stops (false). */
  followRobot: (on) => { G.follow = on !== false; G.lookRobot = !G.follow; },
  /** BellBot's and the guest's position and heading on the floor (x, z in metres; yaw in radians). */
  pose: () => robotPose(),
  /** Called right after each rendered frame (one host callback; null removes it). */
  onFrame: (fn) => { frameHook = typeof fn === 'function' ? fn : null; },
  /** Dolly the camera like the mouse wheel; `deltaY` as in a wheel event. */
  dolly: (deltaY) => { if (tabletView) return; cam.dist = cam.want.dist = clamp(cam.dist * Math.exp(deltaY * .001), 1.4, 12); cam.userUntil = simTime + 6; },
  /** The reception desk's key-card encoder writes a key for `room` (LED, blank card in, writing, card out into the tray).
      In the lobby view the camera frames the desk meanwhile. Emits `keyPrinting`, then `keyPrinted`; resolves true when done. */
  printKey: (opts) => printKey(opts),
  /** The guest took the card from the tray: hide it. */
  collectKey: () => collectKey(),
  state: () => ({ place: R.place, moving: R.path.length > 0, x: R.pos.x, z: R.pos.z, face: face.mode, listening: S.listening, drawCalls: renderer.info.render.calls }),
};
rafId = requestAnimationFrame(frame);
emit('ready', { places: window.bellbot.places() });
if (params.get('demo')) runDemo(params.get('demo'), params.get('arg') || undefined);
})();

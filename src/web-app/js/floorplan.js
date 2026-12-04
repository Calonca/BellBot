/* The hotel's ground floor as a top-down map, copied from src/robot-sim/robot-sim.js
   (NODES, EDGES, ALIASES and the wallPlane() calls). Keep both in sync.
   x and z in metres, as in the 3D lobby: x to the right, z toward the entrance. */
(() => {
  'use strict';
  const NODES = {
    dock: [-.6, -3.1], reception: [1.7, -2.7], keyDesk: [2.35, -2.75], entrance: [-3.3, 2.7], hall: [0, 1.4], lounge: [-2.6, -.5],
    bk_mid: [-1.9, -2.9], breakfast: [-4, -4.1], lifts: [4.7, -2.3], corridor: [5.3, 2.5], c210: [8, 2.5],
    c212: [10.5, 2.5], room214: [13, 2.45], c215: [14.6, 2.5], gym: [17.1, 2.5],
  };
  const EDGES = [
    ['dock', 'reception'], ['dock', 'hall'], ['dock', 'bk_mid'], ['reception', 'hall'], ['reception', 'lifts'], ['reception', 'keyDesk'],
    ['hall', 'entrance'], ['hall', 'lounge'], ['hall', 'bk_mid'], ['hall', 'lifts'], ['hall', 'corridor'],
    ['lounge', 'entrance'], ['lounge', 'bk_mid'], ['bk_mid', 'breakfast'], ['lifts', 'corridor'],
    ['corridor', 'c210'], ['c210', 'c212'], ['c212', 'room214'], ['room214', 'c215'], ['c215', 'gym'],
  ];
  const WALLS = [
    [-6, -5, 6, -5], [-6, -5, -6, 5], [6, -5, 6, 1.6], [6, 3.4, 6, 5], [-6, 5, 6, 5],
    [6, 1.6, 18, 1.6], [6, 3.4, 18, 3.4], [18, 1.6, 18, 3.4],
  ];
  // Words a guest (or the model) may use, to the robot-sim place id.
  const WORDS = [
    [/\bbreakfast( room)?\b|\brestaurant\b|\bdining room\b/, 'breakfast'],
    [/\bgym\b|\bfitness\b/, 'gym'],
    [/\blifts?\b|\belevators?\b/, 'lifts'],
    [/\breception\b|\bfront desk\b|\bdesk\b/, 'reception'],
    [/\blounge\b|\bseating\b/, 'lounge'],
    [/\bentrance\b|\bexit\b|\bfront door\b|\bmain door\b/, 'entrance'],
    [/\b(my )?room\b|\broom 2\d\d\b|\b214\b/, 'room214'],
    [/\bcorridor\b|\bhallway\b/, 'corridor'],
    [/\blobby\b|\bhall\b/, 'hall'],
  ];
  const NAMES = {
    breakfast: 'the breakfast room', gym: 'the gym', lifts: 'the lifts', reception: 'reception', keyDesk: 'reception', lounge: 'the lounge',
    entrance: 'the entrance', room214: 'room 214', corridor: 'the corridor', hall: 'the lobby', dock: 'BellBot’s dock',
  };
  const LABELS = [
    ['Breakfast', -4, -3.4], ['Reception', 1.7, -3.6], ['Lounge', -2.6, .3], ['Entrance', -3.3, 4.4],
    ['Lifts', 4.7, -3.1], ['Lobby', 0, 2.3], ['Room 214', 13, 2.0], ['Gym', 17.1, 2.0],
  ];

  /** The indoor place a text names, or null (city places such as Basel SBB stay on the city map). */
  function placeFor(text) {
    const t = String(text || '').toLowerCase();
    if (/\b(sbb|station|museum|café|cafe|pharmacy|airport|rhine|bridge|cathedral|münster|old town)\b/.test(t)) return null;
    for (const [re, id] of WORDS) if (re.test(t)) return id;
    return null;
  }

  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  function nearest(p) {
    let best = null, bd = 1e9;
    for (const id in NODES) { const d = dist(NODES[id], p); if (d < bd) { bd = d; best = id; } }
    return best;
  }
  /** Route from a floor position to a place, along the robot's waypoint graph (same as robot-sim findPath). */
  function route(from, goal) {
    const adj = {};
    for (const [a, b] of EDGES) { (adj[a] = adj[a] || []).push(b); (adj[b] = adj[b] || []).push(a); }
    const start = nearest(from);
    const d = { [start]: 0 }, prev = {}, open = new Set([start]);
    while (open.size) {
      let u = null; for (const n of open) if (u === null || d[n] < d[u]) u = n;
      open.delete(u);
      if (u === goal) break;
      for (const v of adj[u] || []) {
        const nd = d[u] + dist(NODES[u], NODES[v]);
        if (d[v] === undefined || nd < d[v]) { d[v] = nd; prev[v] = u; open.add(v); }
      }
    }
    const ids = [goal]; while (ids[0] !== start) { const p = prev[ids[0]]; if (!p) break; ids.unshift(p); }
    const pts = ids.map((id) => NODES[id].slice());
    if (pts.length > 1 && dist(from, pts[1]) < dist(pts[0], pts[1])) pts.shift();
    return [from.slice(), ...pts];
  }
  function length(pts) { let L = 0; for (let i = 1; i < pts.length; i++) L += dist(pts[i - 1], pts[i]); return L; }

  // Split the route at the point closest to the robot: [walked, remaining].
  function split(pts, p) {
    let best = { i: 0, q: pts[0], d: 1e9 };
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i], ab = [b[0] - a[0], b[1] - a[1]];
      const l2 = ab[0] * ab[0] + ab[1] * ab[1] || 1;
      const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * ab[0] + (p[1] - a[1]) * ab[1]) / l2));
      const q = [a[0] + ab[0] * t, a[1] + ab[1] * t];
      const dd = dist(q, p);
      if (dd < best.d) best = { i, q, d: dd };
    }
    return [[...pts.slice(0, best.i), best.q], [best.q, ...pts.slice(best.i)]];
  }

  const line = (pts) => pts.map((p) => p[0].toFixed(2) + ',' + p[1].toFixed(2)).join(' ');
  /** SVG markup of the floor with the route, the destination and BellBot (an arrow) and the guest. */
  function svg({ route: pts, goal, robot, guest }) {
    const [walked, ahead] = robot ? split(pts, [robot.x, robot.z]) : [[], pts];
    const g = NODES[goal];
    let out = `<svg class="floorplan" viewBox="-6.4 -5.4 24.8 10.8" role="img" aria-label="Floor plan with the route to ${NAMES[goal] || goal}">
      <rect x="-6" y="-5" width="12" height="10" class="fp-floor"/><rect x="6" y="1.6" width="12" height="1.8" class="fp-floor"/>
      <rect x="-.2" y="-4.15" width="3.4" height=".9" rx=".1" class="fp-desk"/>
      ${WALLS.map((w) => `<line x1="${w[0]}" y1="${w[1]}" x2="${w[2]}" y2="${w[3]}" class="fp-wall"/>`).join('')}
      ${LABELS.map(([t, x, z]) => `<text x="${x}" y="${z}" class="fp-label">${t}</text>`).join('')}
      ${walked.length > 1 ? `<polyline points="${line(walked)}" class="fp-walked"/>` : ''}
      <polyline points="${line(ahead)}" class="fp-route"/>
      <g transform="translate(${g[0]} ${g[1]})"><circle r=".55" class="fp-goal-halo"/><circle r=".3" class="fp-goal"/></g>`;
    if (guest) out += `<circle cx="${guest.x.toFixed(2)}" cy="${guest.z.toFixed(2)}" r=".22" class="fp-guest"/>`;
    if (robot) {
      const deg = Math.atan2(Math.cos(robot.yaw), Math.sin(robot.yaw)) * 180 / Math.PI;
      out += `<g transform="translate(${robot.x.toFixed(2)} ${robot.z.toFixed(2)}) rotate(${deg.toFixed(1)})"><circle r=".42" class="fp-robot-halo"/><path d="M.45 0 L-.3 .3 L-.15 0 L-.3 -.3 Z" class="fp-robot"/></g>`;
    }
    return out + '</svg>';
  }

  window.FloorPlan = { NODES, NAMES, placeFor, route, length, svg, dock: { x: -.6, z: -3.1, yaw: 0 } };
})();

/* BellBot's screen face on a 2D canvas. Drawing ported from src/robot-sim/robot-sim.js (drawFace,
   itself from the pitch), unchanged in look; here it fills any canvas size and animates itself.
   API: const f = new BellFace(canvas); f.mode = 'idle'|'listen'|'speak'|'think'|'happy'|'sorry'|'sleep'|'scan';
        f.level = 0..1 (mouth opening from live audio), f.talking = true for a mouth without audio. */
(function () {
'use strict';
const FONT = '"Avenir Next", "Helvetica Neue", "Segoe UI", system-ui, sans-serif';
const damp = (k, dt) => 1 - Math.exp(-k * dt);

class BellFace {
  constructor(canvas) {
    this.canvas = canvas;
    this.g = canvas.getContext('2d');
    this.mode = 'idle';
    this.talking = false;
    this.level = null;
    this.s = { ear: 0, mouth: 0, look: { x: 0, y: 0 }, tLook: { x: 0, y: 0 }, blink: 0, nextBlink: 2, nextLook: 0, dim: 1 };
    this.last = performance.now() / 1000;
    const loop = () => { this.frame(); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }

  frame() {
    const now = performance.now() / 1000, dt = Math.min(.1, now - this.last), t = now;
    this.last = now;
    const c = this.canvas, dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(c.clientWidth * dpr)), h = Math.max(1, Math.round(c.clientHeight * dpr));
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    const f = this.s, sf = damp(8, dt), mode = this.mode;
    f.ear += ((mode === 'listen' ? 1 : 0) - f.ear) * sf;
    let want = 0;
    if (this.level !== null && this.level !== undefined) want = Math.min(1, this.level * 3.2);
    else if (this.talking || mode === 'speak') want = Math.max(0, .45 + .35 * Math.sin(t * 13) + .25 * Math.sin(t * 7.3 + 1) - (Math.sin(t * 1.7) > .85 ? .6 : 0));
    f.mouth += (want - f.mouth) * damp(20, dt);
    f.dim += ((mode === 'sleep' ? .55 : 1) - f.dim) * sf;
    if (mode === 'scan') { f.tLook.x = Math.sin(t * 2.5); f.tLook.y = Math.sin(t * 1.3) * .3; }
    else if (mode === 'think') { f.tLook.x = .7; f.tLook.y = -.8; }
    else if (t > f.nextLook) { f.tLook.x = (Math.random() - .5) * .6; f.tLook.y = (Math.random() - .5) * .4; f.nextLook = t + 1.5 + Math.random() * 2.5; }
    f.look.x += (f.tLook.x - f.look.x) * damp(6, dt);
    f.look.y += (f.tLook.y - f.look.y) * damp(6, dt);
    if (t > f.nextBlink) { f.blinkStart = t; f.nextBlink = t + 2.5 + Math.random() * 3; }
    const bp = f.blinkStart ? (t - f.blinkStart) / .16 : 2;
    f.blink = bp < 1 ? Math.sin(bp * Math.PI) : 0;
    this.draw(t, w, h);
  }

  draw(t, cw, ch) {
    const g = this.g, W = 768, H = 512, f = this.s;
    const speaking = this.talking || this.mode === 'speak' || (this.level !== null && this.level !== undefined);
    const mode = this.mode === 'speak' ? 'idle' : this.mode;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalAlpha = 1;
    g.fillStyle = '#020611'; g.fillRect(0, 0, cw, ch);
    const k = Math.min(cw / W, ch / H);
    g.setTransform(k, 0, 0, k, (cw - W * k) / 2, (ch - H * k) / 2);
    const bg = g.createRadialGradient(W / 2, H / 2, 40, W / 2, H / 2, W * .62);
    bg.addColorStop(0, '#0a2046'); bg.addColorStop(1, '#020611');
    g.fillStyle = bg; g.fillRect(-W, -H, W * 3, H * 3);
    g.save();
    g.globalAlpha = f.dim;
    const ea = .14 + .86 * f.ear;
    for (const ex of [16, W - 16]) {
      g.save();
      g.shadowColor = 'rgba(40,255,220,' + f.ear + ')'; g.shadowBlur = 50 * f.ear;
      g.fillStyle = `rgba(30,235,205,${ea})`;
      g.beginPath(); g.ellipse(ex, H * .42, 40, 92, 0, 0, Math.PI * 2); g.fill();
      g.restore();
    }
    if (f.ear > .05) {
      for (let i = 0; i < 2; i++) {
        const p = ((t * .9 + i * .5) % 1);
        g.strokeStyle = `rgba(60,255,225,${(1 - p) * .5 * f.ear})`; g.lineWidth = 4;
        for (const [ex, dir] of [[16, 1], [W - 16, -1]]) { g.beginPath(); g.ellipse(ex, H * .42, 40 + p * 50, 92 + p * 40, 0, dir > 0 ? -1.1 : Math.PI - 1.1, dir > 0 ? 1.1 : Math.PI + 1.1); g.stroke(); }
      }
    }
    const cyan = '#59f2ff';
    const lx = f.look.x * 26, ly = f.look.y * 18;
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
        const open = 1 - f.blink;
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
    if (speaking || f.mouth > .02) {
      const o = f.mouth;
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
        g.globalAlpha = f.dim * Math.sin(p * Math.PI);
        g.font = `700 ${30 + p * 34}px ${FONT}`;
        g.fillText('z', W * .7 + p * 90, H * .3 - p * 110);
      }
      g.globalAlpha = f.dim;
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
  }
}
window.BellFace = BellFace;
})();

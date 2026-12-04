/* BellBot's face: a canvas port of Sources/Concierge/BellBotAvatar.swift
   (itself the guest-facing face from src/pitch/index.html). Moods: ready, listening, thinking, speaking. */
(() => {
  'use strict';
  const CYAN = 'rgb(89,242,255)';
  const TEAL = (a) => `rgba(30,235,205,${a})`;
  const PINK = (a) => `rgba(255,90,128,${a})`;
  const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Latest microphone level (0–1), smoothed; `at` is in the same seconds as the draw clock.
  const voiceLevel = { value: 0, at: -1 };
  if (window.bellbotNative) {
    window.bellbotNative.on('voice.level', (p) => {
      const v = Math.max(0, Math.min(1, Number(p && p.level) || 0));
      voiceLevel.value = v > voiceLevel.value ? v : voiceLevel.value * 0.7 + v * 0.3;
      voiceLevel.at = performance.now() / 1000;
    });
  }

  function oval(ctx, x, y, rx, ry) {
    ctx.beginPath();
    ctx.ellipse(x, y, Math.max(rx, 0.01), Math.max(ry, 0.01), 0, 0, Math.PI * 2);
  }

  function draw(ctx, w, h, t, mood, dpr) {
    if (w <= 0 || h <= 0) return;
    const scale = Math.min(w / 768, h / 512);
    const cx = w / 2, cy = h / 2;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const field = ctx.createRadialGradient(cx, cy, 40 * scale, cx, cy, Math.max(w, h) * 0.62);
    field.addColorStop(0, 'rgb(10,32,70)');
    field.addColorStop(1, 'rgb(2,6,17)');
    ctx.fillStyle = field;
    ctx.fillRect(0, 0, w, h);

    const lookX = mood === 'thinking' ? 18 : 4 * Math.sin(t * 0.56);
    const lookY = mood === 'thinking' ? -14 : 2 * Math.sin(t * 0.42);
    const blink = t % 4.7;
    const open = blink < 0.16 ? Math.max(0.08, 1 - Math.sin(blink / 0.16 * Math.PI)) : 1;
    const glow = (on, color, radius) => {
      ctx.shadowColor = on ? color : 'transparent';
      ctx.shadowBlur = on ? radius * scale * 2 * dpr : 0;
    };

    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(scale, scale);
    for (const side of [-1, 1]) {
      // Ear
      const listening = mood === 'listening';
      ctx.save();
      ctx.translate(side * (w / (2 * scale) - 16), -41);
      // While listening, the ears' colour follows the guest's voice volume (voice.level events).
      const heard = !listening ? 0.14 : t - voiceLevel.at < 0.5 ? 0.3 + 0.7 * voiceLevel.value : 1;
      glow(listening, TEAL(0.85 * heard), 22);
      ctx.fillStyle = TEAL(heard);
      oval(ctx, 0, 0, 40, 92);
      ctx.fill();
      glow(false);
      if (listening) {
        for (const offset of [0, 0.5]) {
          const phase = (t * 0.9 + offset) % 1;
          ctx.save();
          ctx.scale(-side * (40 + phase * 50), 92 + phase * 40);
          ctx.beginPath();
          ctx.arc(0, 0, 1, -1.1, 1.1, false);
          ctx.restore();
          ctx.strokeStyle = TEAL((1 - phase) * 0.5);
          ctx.lineWidth = 4;
          ctx.stroke();
        }
      }
      ctx.restore();
      // Cheek
      const chx = side * 161 + lookX * 0.4, chy = 82 + lookY * 0.3;
      const cheek = ctx.createRadialGradient(chx, chy, 0, chx, chy, 46);
      cheek.addColorStop(0, PINK(0.55));
      cheek.addColorStop(1, PINK(0));
      ctx.fillStyle = cheek;
      oval(ctx, chx, chy, 46, 46);
      ctx.fill();
      // Eye
      const ex = side * 131 + lookX, ey = -51 + lookY;
      glow(true, 'rgba(89,242,255,0.7)', 12);
      ctx.fillStyle = CYAN;
      oval(ctx, ex, ey, 52, (mood === 'listening' ? 78 : 74) * open);
      ctx.fill();
      glow(false);
      if (open > 0.4) {
        ctx.fillStyle = '#fff';
        oval(ctx, ex + 16, ey - 26 * open, 14, 14);
        ctx.fill();
      }
    }

    glow(true, 'rgba(89,242,255,0.7)', 12);
    if (mood === 'thinking') {
      const angle = (216 + ((t * 0.8) % 1) * 108) * Math.PI / 180;
      ctx.beginPath();
      ctx.arc(lookX, lookY - 11, 170, angle, angle + 26 * Math.PI / 180, false);
      ctx.strokeStyle = CYAN;
      ctx.lineWidth = 8;
      ctx.lineCap = 'round';
      ctx.stroke();
      for (let i = 0; i < 3; i++) {
        const alpha = 0.3 + 0.7 * Math.max(0, Math.sin(t * 5 - i * 0.8));
        ctx.fillStyle = `rgba(89,242,255,${alpha})`;
        oval(ctx, lookX + (i - 1) * 34, lookY - 149, 10, 10);
        ctx.fill();
      }
    }

    // Mouth
    ctx.translate(lookX * 0.6, lookY * 0.5);
    ctx.lineCap = 'round';
    ctx.strokeStyle = CYAN;
    ctx.beginPath();
    let width;
    if (mood === 'listening') {
      width = 13;
      ctx.moveTo(-30, 68); ctx.lineTo(30, 68);
    } else if (mood === 'thinking') {
      width = 14;
      ctx.moveTo(-36, 70); ctx.quadraticCurveTo(0, 62, 36, 74);
    } else if (mood === 'speaking') {
      const opening = Math.max(0, 0.45 + 0.35 * Math.sin(t * 13) + 0.25 * Math.sin(t * 7.3 + 1)
        - (Math.sin(t * 1.7) > 0.85 ? 0.6 : 0));
      const rx = 64 + 18 * opening, ry = 10 + 46 * opening;
      width = 11;
      oval(ctx, 0, 66, rx, ry);
      ctx.fillStyle = 'rgb(106,21,48)';
      ctx.fill();
      if (ry > 22) {
        ctx.save();
        ctx.fillStyle = PINK(1);
        oval(ctx, 0, 66 + ry * 0.45, rx * 0.45, ry * 0.28);
        ctx.fill();
        ctx.restore();
        oval(ctx, 0, 66, rx, ry);
      }
    } else {
      width = 22;
      ctx.arc(0, 0, 92, 35 * Math.PI / 180, 145 * Math.PI / 180, false);
    }
    ctx.lineWidth = width;
    ctx.stroke();
    ctx.restore();
    glow(false);
  }

  /** Mounts an animated face filling `host`. Returns { setMood(m), destroy() }. */
  window.BellBotAvatar = function mount(host, mood) {
    const canvas = document.createElement('canvas');
    canvas.className = 'avatar-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    host.prepend(canvas);
    const ctx = canvas.getContext('2d');
    let current = mood || 'ready';
    let raf = 0;
    let last = 0;
    // The host's size, kept by an observer: reading clientWidth every frame forces a layout after each render().
    let w = host.clientWidth, h = host.clientHeight;
    const sized = new ResizeObserver(() => { w = host.clientWidth; h = host.clientHeight; });
    sized.observe(host);
    function frame(ms) {
      raf = requestAnimationFrame(frame);
      if (ms - last < 1000 / 30 - 2) return; // 30 fps like the SwiftUI TimelineView
      last = ms;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      draw(ctx, w, h, REDUCED ? 0 : ms / 1000, current, dpr);
    }
    raf = requestAnimationFrame(frame);
    return {
      setMood(m) { current = m; },
      destroy() { cancelAnimationFrame(raf); sized.disconnect(); canvas.remove(); },
    };
  };
})();

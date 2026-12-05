/* BellBot's face: a canvas port of Sources/Concierge/BellBotAvatar.swift
   (itself the guest-facing face from src/pitch/index.html). Moods: ready, listening, thinking, speaking.
   On top of the mood, a feeling (happy, excited, surprised, curious, concerned, sad, neutral) shapes the
   eyes, brows, cheeks and mouth; every feature eases toward its target so changes read as expressions.
   While BellBot talks the mouth follows the playback level (`voice.speechLevel`), not a canned loop.
   Reactions: BellBotAvatar.react('arrive') when someone walks up, react('leave') when they go. */
(() => {
  'use strict';
  const CYAN = 'rgb(89,242,255)';
  const CYA = (a) => `rgba(89,242,255,${a})`;
  const TEAL = (a) => `rgba(30,235,205,${a})`;
  const PINK = (a) => `rgba(255,90,128,${a})`;
  const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const now = () => performance.now() / 1000;
  const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
  // Latest microphone level (0–1), smoothed; `at` is in the same seconds as the draw clock.
  const voiceLevel = { value: 0, at: -1 };
  // Latest playback level of BellBot's own voice (0–1): drives the mouth while speaking.
  const speechLevel = { value: 0, at: -1 };
  if (window.bellbotNative) {
    window.bellbotNative.on('voice.level', (p) => {
      const v = clamp(Number(p && p.level) || 0);
      voiceLevel.value = v > voiceLevel.value ? v : voiceLevel.value * 0.7 + v * 0.3;
      voiceLevel.at = now();
    });
    window.bellbotNative.on('voice.speechLevel', (p) => {
      speechLevel.value = clamp(Number(p && p.level) || 0);
      speechLevel.at = now();
    });
  }

  /* ------------------------------------------------------------ feelings */
  // Targets per feeling. smile: mouth curve (-1 frown … 1 grin); squint: lower lid push (1 = ^ ^ eyes);
  // lid: upper lid drop; droop: outer corner of the lid lower than the inner; brow: alpha; raise: brow height;
  // tilt: inner brow end up (+, worried) or down (−, focused); eye: eye size; head: degrees; bounce: hop.
  const BASE = { smile: 0.55, squint: 0, lid: 0, droop: 0, brow: 0, raise: 0, tilt: 0, eye: 1, head: 0, bounce: 0,
    cheek: 1, sparkle: 0, tear: 0, ear: 0, lookX: 0, lookY: 0, o: 0, browL: 0 };
  const FEELINGS = {
    neutral: {},
    happy: { smile: 1, squint: 0.45, brow: 0.8, raise: 0.25, tilt: 0.15, cheek: 1.5, bounce: 0.25 },
    excited: { smile: 1, squint: 1, brow: 1, raise: 0.6, tilt: 0.2, cheek: 1.9, bounce: 1, sparkle: 1, ear: 1, eye: 1.05 },
    surprised: { smile: 0, eye: 1.28, brow: 1, raise: 1.1, tilt: 0.25, o: 1, ear: 1, cheek: 0.8, lookY: -4 },
    curious: { smile: 0.4, brow: 1, raise: 0.4, browL: 0.7, head: 7, lookX: 14, lookY: -8, eye: 1.06 },
    concerned: { smile: -0.35, brow: 1, raise: 0.3, tilt: 0.9, lid: 0.18, droop: 0.4, eye: 0.94, cheek: 0.5, head: -3 },
    sad: { smile: -0.5, brow: 1, raise: 0.2, tilt: 1, lid: 0.35, droop: 0.8, eye: 0.9, cheek: 0.35, tear: 1, lookY: 10, head: -5 },
    sleepy: { smile: 0.25, lid: 0.55, eye: 0.95, cheek: 0.6, lookY: 6 },
    // The guest's face just left the camera: wide eyes darting side to side, brows up and a little worried.
    searching: { smile: 0, brow: 1, raise: 0.7, tilt: 0.45, eye: 1.12, cheek: 0.6, ear: 0.6, lookY: -4 },
  };
  // Module state, so a remounted face (home ↔ chat) keeps the feeling it was showing.
  const feel = { name: 'neutral', until: 0, steps: [], lookSide: 1 };
  function setFeeling(name, ms) {
    feel.steps = [];
    feel.name = FEELINGS[name] ? name : 'neutral';
    feel.until = ms ? now() + ms / 1000 : Infinity;
    feel.since = now();
  }
  function sequence(steps) {
    feel.steps = steps.slice(1);
    const [first] = steps;
    feel.name = first[0];
    feel.since = now();
    feel.until = now() + first[1] / 1000;
  }
  function currentFeeling() {
    const t = now();
    while (t > feel.until) {
      const next = feel.steps.shift();
      if (next) { feel.name = next[0]; feel.since = feel.until; feel.until += next[1] / 1000; } else { feel.name = 'neutral'; feel.until = Infinity; }
    }
    return feel.name;
  }
  /** What a line of speech should look like on the face. */
  function emotionFor(text) {
    const s = String(text || '');
    if (/\b(sorry|unfortunately|can[’']?t|cannot|unable|not able|didn[’']?t|did not|failed|problem|locked|no match)\b/i.test(s)) return 'concerned';
    if (/\b(bye|goodbye|see you|safe travels)\b/i.test(s)) return 'happy';
    if (/\b(welcome|hello|hi|hey|wonderful|fantastic|great news|amazing|congratulations|enjoy)\b/i.test(s) && /!/.test(s)) return 'excited';
    if (/!|\b(great|perfect|done|ready|welcome|glad|happy|lovely|of course|sure)\b/i.test(s)) return 'happy';
    if (/\?\s*$/.test(s.trim())) return 'curious';
    return 'neutral';
  }

  /* ------------------------------------------------------------ drawing */
  function oval(ctx, x, y, rx, ry) {
    ctx.beginPath();
    ctx.ellipse(x, y, Math.max(rx, 0.01), Math.max(ry, 0.01), 0, 0, Math.PI * 2);
  }
  function sparkle(ctx, x, y, r, a) {
    ctx.save();
    ctx.translate(x, y);
    ctx.fillStyle = CYA(a);
    ctx.beginPath();
    ctx.moveTo(0, -r); ctx.quadraticCurveTo(0, 0, r, 0); ctx.quadraticCurveTo(0, 0, 0, r);
    ctx.quadraticCurveTo(0, 0, -r, 0); ctx.quadraticCurveTo(0, 0, 0, -r);
    ctx.fill();
    ctx.restore();
  }

  function draw(ctx, w, h, t, mood, dpr, f) {
    if (w <= 0 || h <= 0) return;
    const scale = Math.min(w / 768, h / 512);
    const cx = w / 2, cy = h / 2;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const field = ctx.createRadialGradient(cx, cy, 40 * scale, cx, cy, Math.max(w, h) * 0.62);
    field.addColorStop(0, 'rgb(10,32,70)');
    field.addColorStop(1, 'rgb(2,6,17)');
    ctx.fillStyle = field;
    ctx.fillRect(0, 0, w, h);

    const idleX = 4 * Math.sin(t * 0.56) + (t % 7 < 1.2 ? 10 * Math.sin(t * 1.3) : 0);
    const lookX = (mood === 'thinking' ? 18 : idleX) + f.lookX;
    const lookY = (mood === 'thinking' ? -14 : 2 * Math.sin(t * 0.42)) + f.lookY;
    const blinkT = t % 4.7;
    const doubleBlink = Math.floor(t / 4.7) % 3 === 1 && blinkT > 0.3 && blinkT < 0.46;
    const bt = doubleBlink ? blinkT - 0.3 : blinkT;
    const open = bt < 0.16 ? Math.max(0.08, 1 - Math.sin(bt / 0.16 * Math.PI)) : 1;
    const glow = (on, color, radius) => {
      ctx.shadowColor = on ? color : 'transparent';
      ctx.shadowBlur = on ? radius * scale * 2 * dpr : 0;
    };

    ctx.save();
    // Hop (bounce), surprise jump, and the talking nod, then the head tilt around the face centre.
    const hop = -Math.abs(Math.sin(t * 6.5)) * 26 * f.bounce;
    const nod = f.talk * 10;
    ctx.translate(cx, cy + (hop + nod - f.jump * 30) * scale);
    ctx.rotate(f.head * Math.PI / 180);
    ctx.scale(scale, scale);
    const halfW = w / (2 * scale);

    for (const side of [-1, 1]) {
      // Ear
      const listening = mood === 'listening';
      ctx.save();
      ctx.translate(side * (halfW - 16), -41);
      // While listening, the ears' colour follows the guest's voice volume (voice.level events).
      const heard = !listening ? 0.14 + 0.86 * f.ear : t - voiceLevel.at < 0.5 ? 0.3 + 0.7 * voiceLevel.value : 1;
      glow(listening || f.ear > 0.05, TEAL(0.85 * heard), 22);
      ctx.fillStyle = TEAL(clamp(heard));
      oval(ctx, 0, 0, 40, 92);
      ctx.fill();
      glow(false);
      if (listening || f.ear > 0.3) {
        for (const offset of [0, 0.5]) {
          const phase = (t * 0.9 + offset) % 1;
          ctx.save();
          ctx.scale(-side * (40 + phase * 50), 92 + phase * 40);
          ctx.beginPath();
          ctx.arc(0, 0, 1, -1.1, 1.1, false);
          ctx.restore();
          ctx.strokeStyle = TEAL((1 - phase) * 0.5 * (listening ? 1 : f.ear));
          ctx.lineWidth = 4;
          ctx.stroke();
        }
      }
      ctx.restore();
      // Cheek
      const chx = side * 161 + lookX * 0.4, chy = 82 + lookY * 0.3 - f.squint * 8;
      const cr = 46 * (0.85 + 0.15 * f.cheek);
      const cheek = ctx.createRadialGradient(chx, chy, 0, chx, chy, cr);
      cheek.addColorStop(0, PINK(clamp(0.55 * f.cheek)));
      cheek.addColorStop(1, PINK(0));
      ctx.fillStyle = cheek;
      oval(ctx, chx, chy, cr, cr);
      ctx.fill();

      // Eye
      const ex = side * 131 + lookX, ey = -51 + lookY;
      const rx = 52 * f.eye, ry = (mood === 'listening' ? 78 : 74) * f.eye * open;
      glow(true, 'rgba(89,242,255,0.7)', 12);
      ctx.fillStyle = CYAN;
      ctx.strokeStyle = CYAN;
      if (f.squint > 0.82 && open > 0.4) {
        // ^ ^ : a closed, smiling eye
        ctx.beginPath();
        ctx.arc(ex, ey + 26, 48, Math.PI * 1.13, Math.PI * 1.87, false);
        ctx.lineWidth = 17;
        ctx.lineCap = 'round';
        ctx.stroke();
      } else {
        ctx.save();
        // Upper lid: a line across the eye, its outer end lower when drooping (sad, worried).
        const lid = f.lid * 2 * ry;
        if (lid > 0.5) {
          const inner = ey - ry + lid * (1 - 0.5 * f.droop), outer = ey - ry + lid * (1 + 0.5 * f.droop);
          ctx.beginPath();
          ctx.moveTo(ex - side * 80, inner); ctx.lineTo(ex + side * 80, outer);
          ctx.lineTo(ex + side * 80, ey + 200); ctx.lineTo(ex - side * 80, ey + 200);
          ctx.closePath();
          ctx.clip();
        }
        // Lower lid: the cheeks push up into a smile.
        if (f.squint > 0.02) {
          const cut = ey + ry - f.squint * ry * 1.25;
          ctx.beginPath();
          ctx.moveTo(ex - 80, ey - 200); ctx.lineTo(ex + 80, ey - 200); ctx.lineTo(ex + 80, cut + 18);
          ctx.quadraticCurveTo(ex, cut - 30 * f.squint, ex - 80, cut + 18);
          ctx.closePath();
          ctx.clip();
        }
        oval(ctx, ex, ey, rx, ry);
        ctx.fill();
        glow(false);
        if (open > 0.4) {
          ctx.fillStyle = '#fff';
          const hr = 14 * (0.9 + 0.25 * (f.eye - 1) * 4);
          oval(ctx, ex + 16, ey - 26 * open * f.eye, hr, hr);
          ctx.fill();
          if (f.eye > 1.1) { oval(ctx, ex - 14, ey + 18, 6, 6); ctx.fill(); }
        }
        ctx.restore();
      }
      glow(false);

      // Brow: fades in with expression; inner end lifts when worried, one side lifts when curious.
      if (f.brow > 0.02) {
        const by = ey - 74 * f.eye - 26 - f.raise * 24 - (side === -1 ? f.browL * 18 : 0) - f.talk * 6;
        const innerX = ex - side * 46, outerX = ex + side * 46;
        const innerY = by - f.tilt * 18, outerY = by + f.tilt * 10;
        ctx.beginPath();
        ctx.moveTo(innerX, innerY);
        ctx.quadraticCurveTo(ex, Math.min(innerY, outerY) - 12, outerX, outerY);
        ctx.strokeStyle = CYA(clamp(f.brow));
        ctx.lineWidth = 11;
        ctx.lineCap = 'round';
        glow(true, CYA(0.5 * f.brow), 8);
        ctx.stroke();
        glow(false);
      }
      // Tear (sad): slides down from the outer corner and fades.
      if (f.tear > 0.1) {
        const p = (t * 0.45) % 1;
        const tx = ex + side * 36, ty = ey + 40 + p * 90;
        ctx.fillStyle = CYA(f.tear * (1 - p) * 0.9);
        ctx.beginPath();
        ctx.moveTo(tx, ty - 16);
        ctx.quadraticCurveTo(tx + 10, ty, tx, ty + 8);
        ctx.quadraticCurveTo(tx - 10, ty, tx, ty - 16);
        ctx.fill();
      }
    }

    // Sparkles (excited)
    if (f.sparkle > 0.05) {
      const spots = [[-300, -170], [290, -150], [-250, 120], [260, 140], [0, -215], [-120, -200], [140, 205]];
      spots.forEach(([x, y], i) => {
        const a = f.sparkle * Math.max(0, Math.sin(t * 4 + i * 1.7));
        sparkle(ctx, x, y, 10 + 10 * a, a);
      });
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

    // Mouth: one curve for every state. Corners rise with the smile; the opening follows the voice.
    ctx.translate(lookX * 0.6, lookY * 0.5);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = CYAN;
    const smile = f.smile, openAmt = f.mouth;
    const y0 = 68;
    if (f.o > 0.5 && openAmt < 0.15) {
      // "O" of surprise
      oval(ctx, 0, y0 + 6, 24 + 6 * Math.sin(t * 3), 32);
      ctx.fillStyle = 'rgb(106,21,48)';
      ctx.fill();
      ctx.lineWidth = 11;
      ctx.stroke();
    } else if (openAmt < 0.04) {
      const hw = mood === 'listening' ? 32 : 58 + smile * 18;
      const s = mood === 'listening' ? 0 : mood === 'thinking' ? -0.1 : smile;
      ctx.beginPath();
      ctx.moveTo(-hw, y0 - s * 15);
      ctx.quadraticCurveTo(mood === 'thinking' ? 12 : 0, y0 + s * 63, hw, y0 - s * 15 + (mood === 'thinking' ? 6 : 0));
      ctx.lineWidth = mood === 'listening' ? 13 : 14 + 8 * clamp(smile);
      ctx.stroke();
    } else {
      // Talking: the top lip stays a gentle curve, the jaw drops with the level; louder is wider.
      const hw = 52 + smile * 14 + openAmt * 22 - f.round * 18;
      const cyc = y0 - smile * 15;
      const top = y0 + smile * 22 - openAmt * 8;
      const bottom = y0 + smile * 40 + openAmt * 130 + f.round * 20;
      ctx.beginPath();
      ctx.moveTo(-hw, cyc);
      ctx.quadraticCurveTo(0, top, hw, cyc);
      ctx.quadraticCurveTo(0, bottom, -hw, cyc);
      ctx.closePath();
      ctx.fillStyle = 'rgb(106,21,48)';
      ctx.fill();
      if (openAmt > 0.25) {
        ctx.save();
        ctx.clip();
        ctx.fillStyle = PINK(1);
        const mid = (cyc + bottom) / 2;
        oval(ctx, 0, mid + (bottom - cyc) * 0.32, hw * 0.5, (bottom - cyc) * 0.22);
        ctx.fill();
        ctx.restore();
        ctx.beginPath();
        ctx.moveTo(-hw, cyc);
        ctx.quadraticCurveTo(0, top, hw, cyc);
        ctx.quadraticCurveTo(0, bottom, -hw, cyc);
        ctx.closePath();
      }
      ctx.lineWidth = 11;
      ctx.stroke();
    }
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
    // Eased feature values; start at the current feeling so a remount does not snap.
    const f = { ...BASE, ...FEELINGS[currentFeeling()], mouth: 0, talk: 0, round: 0, jump: 0 };
    let jumpV = 0, lastFeel = feel.name, fakeTalk = 0;
    // The host's size, kept by an observer: reading clientWidth every frame forces a layout after each render().
    let w = host.clientWidth, h = host.clientHeight;
    const sized = new ResizeObserver(() => { w = host.clientWidth; h = host.clientHeight; });
    sized.observe(host);
    function step(t, dt) {
      const name = currentFeeling();
      if (name !== lastFeel) { if (name === 'surprised' || name === 'excited') jumpV = 1; lastFeel = name; }
      const target = { ...BASE, ...FEELINGS[name] };
      // Listening and thinking calm the face; speaking keeps it lively.
      if (current === 'listening' && name === 'neutral') Object.assign(target, { smile: 0, brow: 0.6, raise: 0.35 });
      if (current === 'thinking' && name === 'neutral') Object.assign(target, { smile: 0, brow: 0.9, tilt: -0.5, raise: 0.1 });
      if (feel.name === 'sad' || feel.name === 'curious') target.lookX *= feel.lookSide;
      if (name === 'searching') { target.lookX = 46 * Math.sign(Math.sin(t * 2.6)); target.head = 5 * Math.sign(Math.sin(t * 2.6)); }
      const k = 1 - Math.exp(-dt * (name === 'searching' ? 18 : 14));
      for (const key of Object.keys(BASE)) f[key] += (target[key] - f[key]) * k;
      // Mouth opening from BellBot's real playback level; a soft loop only when no level arrives.
      let level = 0;
      if (current === 'speaking') {
        if (t - speechLevel.at < 0.3) level = clamp((speechLevel.value - 0.03) * 1.6);
        else {
          fakeTalk = Math.max(0, 0.45 + 0.35 * Math.sin(t * 13) + 0.25 * Math.sin(t * 7.3 + 1) - (Math.sin(t * 1.7) > 0.85 ? 0.6 : 0));
          level = clamp(fakeTalk * 0.8);
        }
      }
      const attack = level > f.mouth ? 0.75 : 0.4;
      f.mouth += (level - f.mouth) * attack;
      f.round += ((level > 0.15 && level < 0.45 ? 1 : 0) - f.round) * 0.2;
      f.talk += ((current === 'speaking' ? level * 0.6 : 0) - f.talk) * 0.3;
      // Spring jump on surprise or delight
      if (jumpV) { f.jump = Math.min(1, f.jump + jumpV * 0.5); jumpV = f.jump >= 1 ? 0 : jumpV; } else f.jump *= 0.8;
    }
    function frame(ms) {
      raf = requestAnimationFrame(frame);
      if (ms - last < 1000 / 30 - 2) return; // 30 fps like the SwiftUI TimelineView
      const dt = Math.min(0.1, (ms - last) / 1000);
      last = ms;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      const t = REDUCED ? 0 : ms / 1000;
      step(ms / 1000, dt);
      draw(ctx, w, h, t, current, dpr, f);
    }
    raf = requestAnimationFrame(frame);
    return {
      setMood(m) { current = m; },
      destroy() { cancelAnimationFrame(raf); sized.disconnect(); canvas.remove(); },
    };
  };
  /** Shows a feeling for `ms` (or until replaced). */
  window.BellBotAvatar.feel = setFeeling;
  window.BellBotAvatar.emotionFor = emotionFor;
  /** Shows the feeling a line of speech carries, for about as long as it takes to say. */
  window.BellBotAvatar.say = (text) => {
    // A reaction (arrive, leave) plays out before the line's own feeling.
    const name = emotionFor(text);
    const ms = Math.max(2500, String(text || '').length * 75);
    if (feel.steps.length) feel.steps.push([name, ms]); else setFeeling(name, ms);
  };
  /** Someone walked up ('arrive') or walked away ('leave'). */
  // The first camera frame with a face reacts at once; the identity match that follows seconds later
  // must not restart the same reaction.
  let lastReact = { what: '', at: 0 };
  window.BellBotAvatar.react = (what) => {
    if (what === 'arrive' && lastReact.what === 'arrive' && now() - lastReact.at < 15) return;
    if (what === 'lost' && lastReact.what !== 'arrive' && lastReact.what !== 'back') return; // nobody to lose
    // Back within the departure window: "there you are", not a whole new welcome.
    if (what === 'arrive' && lastReact.what === 'lost' && now() - lastReact.at < 15) what = 'back';
    lastReact = { what, at: now() };
    feel.lookSide = Math.random() < 0.5 ? -1 : 1;
    if (what === 'arrive') sequence([['surprised', 450], ['excited', 2200], ['happy', 2500]]);
    else if (what === 'back') sequence([['surprised', 250], ['happy', 2200]]);
    else if (what === 'lost') sequence([['searching', 9000], ['concerned', 2000]]);
    else if (what === 'leave') sequence([['curious', 900], ['sad', 3200], ['neutral', 1500], ['sleepy', 6000]]);
  };
})();

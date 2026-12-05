/* Browser face recognition for the dev backend: YuNet (detector) + SFace (embedder), OpenCV Zoo, Apache-2.0,
   run with onnxruntime-web. The files live in face-models/ (scripts/get-face-models.sh, never committed); when
   they are missing, load() resolves false and the dev backend says the model is not configured.
   Nothing here stores anything: embed() returns a vector, the caller decides (only enrolled guests keep one). */
(() => {
  'use strict';
  const BASE = 'face-models/';
  const SIZE = 640;            // YuNet input (fixed 640×640 in this model, letterboxed)
  const SCORE = 0.8;           // detector confidence
  // ArcFace 112×112 reference landmarks: right eye, left eye (image left/right), nose, mouth corners
  const REF = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];
  let det = null, rec = null, loading = null;

  function script(src) {
    return new Promise((ok, fail) => {
      const s = document.createElement('script');
      s.src = src; s.onload = ok; s.onerror = () => fail(new Error('missing ' + src));
      document.head.appendChild(s);
    });
  }
  async function present(path) {
    try { const r = await fetch(BASE + path, { method: 'HEAD' }); return r.ok; } catch (e) { return false; }
  }
  /** Loads the runtime and both models once. Resolves true when recognition is available. */
  function load() {
    if (!loading) loading = (async () => {
      if (!(await present('sface.onnx')) || !(await present('yunet.onnx'))) return false;
      // One runtime for the page: the voice detector may be loading it already.
      if (!window.ort) await (window.bellbotOrt || (window.bellbotOrt = script(BASE + 'ort.wasm.min.js')));
      const ort = window.ort;
      ort.env.wasm.wasmPaths = new URL(BASE, location.href).href;
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = true; // inference in a worker: a 640×640 YuNet run must not block the page's frames
      const opt = { executionProviders: ['wasm'] };
      det = await ort.InferenceSession.create(BASE + 'yunet.onnx', opt);
      rec = await ort.InferenceSession.create(BASE + 'sface.onnx', opt);
      return true;
    })().catch((e) => { console.warn('[face]', e); return false; });
    return loading;
  }

  const work = document.createElement('canvas');
  const ctx = work.getContext('2d', { willReadFrequently: true });

  // planar float tensor from canvas pixels; YuNet wants BGR, SFace RGB (OpenCV swapRB), both 0..255
  function tensor(size, bgr) {
    const px = ctx.getImageData(0, 0, size, size).data, n = size * size, out = new Float32Array(3 * n);
    for (let i = 0; i < n; i++) {
      const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
      out[i] = bgr ? b : r; out[n + i] = g; out[2 * n + i] = bgr ? r : b;
    }
    return new window.ort.Tensor('float32', out, [1, 3, size, size]);
  }

  /** Every confident face in the video frame, largest first: [{ box, kps (5 points in video px), score }]. */
  async function detectAll(video) {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return [];
    const scale = SIZE / Math.max(vw, vh);
    work.width = work.height = SIZE;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, SIZE, SIZE);
    ctx.drawImage(video, 0, 0, vw * scale, vh * scale);
    const out = await det.run({ [det.inputNames[0]]: tensor(SIZE, true) });
    const found = [];
    for (const s of [8, 16, 32]) {
      const cls = out['cls_' + s].data, obj = out['obj_' + s].data, bbox = out['bbox_' + s].data, kps = out['kps_' + s].data;
      const cols = SIZE / s;
      for (let i = 0; i < cls.length; i++) {
        const score = Math.sqrt(Math.min(1, Math.max(0, cls[i])) * Math.min(1, Math.max(0, obj[i])));
        if (score < SCORE) continue;
        const c = i % cols, r = Math.floor(i / cols);
        const cx = (c + bbox[i * 4]) * s, cy = (r + bbox[i * 4 + 1]) * s;
        const w = Math.exp(bbox[i * 4 + 2]) * s, h = Math.exp(bbox[i * 4 + 3]) * s;
        const pts = [];
        for (let k = 0; k < 5; k++) pts.push([(kps[i * 10 + 2 * k] + c) * s / scale, (kps[i * 10 + 2 * k + 1] + r) * s / scale]);
        found.push({ area: w * h, score, box: [(cx - w / 2) / scale, (cy - h / 2) / scale, w / scale, h / scale], kps: pts });
      }
    }
    // keep the strongest of overlapping boxes (simple non-maximum suppression)
    found.sort((a, b) => b.score - a.score);
    const iou = (a, b) => {
      const x1 = Math.max(a.box[0], b.box[0]), y1 = Math.max(a.box[1], b.box[1]);
      const x2 = Math.min(a.box[0] + a.box[2], b.box[0] + b.box[2]), y2 = Math.min(a.box[1] + a.box[3], b.box[1] + b.box[3]);
      const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
      return inter / (a.box[2] * a.box[3] + b.box[2] * b.box[3] - inter || 1);
    };
    const kept = [];
    for (const f of found) if (kept.length < 6 && kept.every((k) => iou(k, f) < 0.3)) kept.push(f);
    return kept.sort((a, b) => b.area - a.area);
  }
  /** The largest confident face, or null. */
  async function detect(video) { return (await detectAll(video))[0] || null; }

  // least-squares similarity transform mapping src points onto REF
  function similarity(src) {
    let mx = 0, my = 0, ux = 0, uy = 0;
    for (let i = 0; i < 5; i++) { mx += src[i][0]; my += src[i][1]; ux += REF[i][0]; uy += REF[i][1]; }
    mx /= 5; my /= 5; ux /= 5; uy /= 5;
    let a = 0, b = 0, d = 0;
    for (let i = 0; i < 5; i++) {
      const x = src[i][0] - mx, y = src[i][1] - my, u = REF[i][0] - ux, v = REF[i][1] - uy;
      a += x * u + y * v; b += x * v - y * u; d += x * x + y * y;
    }
    a /= d; b /= d;
    return [a, b, -b, a, ux - (a * mx - b * my), uy - (b * mx + a * my)]; // canvas setTransform order
  }

  /** Aligned SFace embedding (unit length, 128 floats) of a detected face. */
  async function embed(video, face) {
    work.width = work.height = 112;
    const m = similarity(face.kps);
    ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
    ctx.drawImage(video, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const out = await rec.run({ [rec.inputNames[0]]: tensor(112, false) });
    const v = Array.from(out[rec.outputNames[0]].data);
    const n = Math.hypot(...v) || 1;
    return v.map((x) => x / n);
  }
  const cosine = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);

  window.bellbotFace = { load, detect, detectAll, embed, cosine };
})();

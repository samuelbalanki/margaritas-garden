'use strict';
/* On-device plant recognition. Nothing leaves the iPad: the photo is decoded in memory,
   converted to a tensor and classified by ONNX Runtime Web (WebAssembly, single thread).
   The model + runtime are an optional one-time download kept in their own cache. */
const Recognizer = (() => {
  const MANIFEST_URL = 'model/manifest.json';
  let manifest = null, session = null, config = null, loading = null;

  async function getManifest() {
    if (!manifest) {
      const r = await fetch(MANIFEST_URL);
      if (!r.ok) throw new Error('manifest ' + r.status);
      manifest = await r.json();
    }
    return manifest;
  }
  const cacheName = m => 'margaritas-garden-model-' + m.version;
  const abs = u => new URL(u, location.href).href;

  async function hex(buf) {
    const d = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
  }

  /* true when every model/runtime file is in the model cache with the expected size */
  async function isInstalled() {
    try {
      const m = await getManifest();
      const c = await caches.open(cacheName(m));
      for (const f of m.files) {
        const r = await c.match(abs(f.path));
        if (!r) return false;
        const len = Number(r.headers.get('x-mg-size') || 0);
        if (len !== f.size) return false;
      }
      return true;
    } catch (e) { return false; }
  }

  /* Download, verify (size + SHA-256) and cache every file. onProgress(0..1). */
  async function install(onProgress) {
    const m = await getManifest();
    const total = m.files.reduce((a, f) => a + f.size, 0);
    let done = 0;
    const c = await caches.open(cacheName(m));
    for (const f of m.files) {
      const existing = await c.match(abs(f.path));
      if (existing && Number(existing.headers.get('x-mg-size')) === f.size) { done += f.size; onProgress?.(done / total); continue; }
      const r = await fetch(f.path, { cache: 'no-store' });
      if (!r.ok) throw new Error(f.path + ' HTTP ' + r.status);
      const reader = r.body.getReader(), parts = [];
      let got = 0;
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end) break;
        parts.push(value); got += value.length;
        onProgress?.((done + Math.min(got, f.size)) / total);
      }
      const buf = await new Blob(parts).arrayBuffer();
      if (buf.byteLength !== f.size) throw new Error(f.path + ': size ' + buf.byteLength + ' ≠ ' + f.size);
      if (await hex(buf) !== f.sha256) throw new Error(f.path + ': checksum mismatch');
      await c.put(abs(f.path), new Response(buf, { headers: {
        'content-type': f.type || 'application/octet-stream', 'x-mg-size': String(f.size) } }));
      done += f.size;
    }
    // remove older model versions (prefix-scoped; never touches other apps)
    for (const k of await caches.keys())
      if (k.startsWith('margaritas-garden-model-') && k !== cacheName(m)) await caches.delete(k);
    onProgress?.(1);
  }

  async function remove() {
    for (const k of await caches.keys()) if (k.startsWith('margaritas-garden-model-')) await caches.delete(k);
    session = null;
  }

  async function cachedBytes(path) {
    const m = await getManifest();
    const r = await (await caches.open(cacheName(m))).match(abs(path));
    if (!r) throw new Error('not installed: ' + path);
    return r;
  }

  function loadScript(src) {
    return new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src; s.onload = res; s.onerror = () => rej(new Error('script ' + src));
      document.head.appendChild(s);
    });
  }

  async function load() {
    if (session) return;
    if (loading) return loading;
    loading = (async () => {
      const m = await getManifest();
      if (!self.ort) {
        // runtime JS comes from the model cache via a blob URL so it works offline without the service worker
        const js = await (await cachedBytes(m.runtime.js)).text();
        const url = URL.createObjectURL(new Blob([js], { type: 'text/javascript' }));
        try { await loadScript(url); } finally { URL.revokeObjectURL(url); }
      }
      const mjs = URL.createObjectURL(new Blob([await (await cachedBytes(m.runtime.mjs)).text()], { type: 'text/javascript' }));
      const wasm = URL.createObjectURL(await (await cachedBytes(m.runtime.wasm)).blob());
      ort.env.wasm.wasmPaths = { mjs, wasm };
      ort.env.wasm.numThreads = 1;      // GitHub Pages is not cross-origin isolated
      ort.env.wasm.proxy = false;
      config = await (await cachedBytes(m.config)).json();
      const modelBuf = await (await cachedBytes(m.model)).arrayBuffer();
      session = await ort.InferenceSession.create(modelBuf, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    })();
    try { await loading; } finally { loading = null; }
  }

  /* Image (File/Blob) -> Float32 NCHW tensor using the model's own preprocessing settings. */
  async function toTensor(file) {
    const p = manifest.preprocess;
    let bmp;
    try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch (e) {
      const img = new Image(), u = URL.createObjectURL(file);
      try { img.src = u; await img.decode(); bmp = img; } finally { URL.revokeObjectURL(u); }
    }
    const w = bmp.width, h = bmp.height, short = Math.min(w, h);
    const scale = p.resizeShortestEdge / short;
    const rw = Math.round(w * scale), rh = Math.round(h * scale);
    const S = p.crop;
    const cv = document.createElement('canvas'); cv.width = S; cv.height = S;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    // resize to shortest edge, then centre-crop S×S (done in one drawImage)
    const ox = Math.round((rw - S) / 2), oy = Math.round((rh - S) / 2);
    ctx.drawImage(bmp, 0, 0, w, h, -ox, -oy, rw, rh);
    bmp.close?.();
    const px = ctx.getImageData(0, 0, S, S).data, n = S * S;
    const out = new Float32Array(3 * n);
    const order = p.channelOrder === 'BGR' ? [2, 1, 0] : [0, 1, 2];
    const mean = p.mean || [0, 0, 0], std = p.std || [1, 1, 1];
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++)
      out[c * n + i] = (px[i * 4 + order[c]] * p.rescale - mean[c]) / std[c];
    return new ort.Tensor('float32', out, [1, 3, S, S]);
  }

  /* Returns {ranked:[{label,p}], threshold} — probabilities after softmax, synonyms merged by caller. */
  async function classify(file) {
    await load();
    const t0 = performance.now();
    const input = await toTensor(file);
    const feeds = { [manifest.inputName]: input };
    const res = await session.run(feeds);
    const logits = res[manifest.outputName].data;
    let mx = -Infinity; for (const v of logits) mx = Math.max(mx, v);
    const ex = Array.from(logits, v => Math.exp(v - mx)), sum = ex.reduce((a, b) => a + b, 0);
    const ranked = ex.map((v, i) => ({ label: manifest.labels[i], p: v / sum })).sort((a, b) => b.p - a.p);
    return { ranked, threshold: manifest.threshold, ms: Math.round(performance.now() - t0) };
  }

  return { getManifest, isInstalled, install, remove, load, classify };
})();

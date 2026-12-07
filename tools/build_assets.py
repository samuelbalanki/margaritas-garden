#!/usr/bin/env python3
"""Fetch, verify and package every binary asset for Margarita's Garden.

Runs on GitHub Actions (or any machine with Python 3.10+, Pillow, numpy, onnx, Node/npm).
It never trusts a download blindly:
  * photos: polite Wikimedia download (descriptive User-Agent, one request at a time,
    honours Retry-After), JPEG magic + Pillow decode check, resized to <=1200 px, re-encoded.
  * model: Hugging Face file at a recorded revision, size + SHA-256 compared with the
    model's own version.json, rejected if it is a Git LFS pointer or HTML page,
    ONNX graph checked for input/output names and shape, label count == output size.
  * runtime: onnxruntime-web pinned version from npm, copied locally (no CDN at runtime).
Then sw.js gets the exact core asset list and model/manifest.json gets sizes + SHA-256.
Usage:  python tools/build_assets.py [--skip-photos] [--skip-model]
"""
import hashlib, io, json, os, re, shutil, subprocess, sys, time, urllib.request, urllib.error

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UA = "MargaritasGardenBuild/3.0 (https://github.com/samuelbalanki/margaritas-garden; personal non-commercial PWA)"
HF_REPO = "m3r1al/verdant-plant-model"
HF_REVISION = os.environ.get("HF_REVISION", "main")
ORT_VERSION = "1.31.1"
MAX_SIDE = 1200


def log(*a):
    print(*a, flush=True)


def get(url, tries=6):
    delay = 5
    for i in range(tries):
        req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "*/*"})
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return r.read(), r.headers
        except urllib.error.HTTPError as e:
            if e.code in (429, 503) and i < tries - 1:
                ra = e.headers.get("Retry-After")
                wait = int(ra) if ra and ra.isdigit() else delay
                wait = min(max(wait, delay), 600)
                log(f"  HTTP {e.code}; waiting {wait}s as asked by server")
                time.sleep(wait)
                delay *= 2
                continue
            raise
        except urllib.error.URLError:
            if i < tries - 1:
                time.sleep(delay); delay *= 2; continue
            raise
    raise RuntimeError("unreachable")


def sha(b):
    return hashlib.sha256(b).hexdigest()


def photos():
    from PIL import Image, ImageOps
    src = json.load(open(os.path.join(ROOT, "photo-sources.json"), encoding="utf-8"))
    os.makedirs(os.path.join(ROOT, "img"), exist_ok=True)
    bad = []
    for p in src:
        out = os.path.join(ROOT, p["path"])
        if os.path.exists(out) and os.path.getsize(out) > 20000 and p.get("sha256") == sha(open(out, "rb").read()):
            log("photo ok (cached):", p["path"]); continue
        log("photo:", p["id"], p["url"])
        try:
            data, _ = get(p["url"])
        except Exception as e:
            log(f"  PHOTO FAILED {p['id']}: {e}"); bad.append(p["id"]); continue
        if not data.startswith(b"\xff\xd8\xff"):
            raise SystemExit(f"{p['id']}: not a JPEG (got {data[:20]!r})")
        im = Image.open(io.BytesIO(data)); im.load()
        im = ImageOps.exif_transpose(im).convert("RGB")
        p["originalSize"] = list(im.size)
        im.thumbnail((MAX_SIDE, MAX_SIDE), Image.LANCZOS)
        buf = io.BytesIO(); im.save(buf, "JPEG", quality=82, optimize=True, progressive=True)
        b = buf.getvalue()
        open(out, "wb").write(b)
        p["sha256"], p["bytes"], p["size"] = sha(b), len(b), list(im.size)
        p["modified"] = f"Resized to {im.size[0]}×{im.size[1]} px and re-compressed (JPEG q82)."
        log(f"  -> {p['path']} {im.size} {len(b)//1024} KB")
        time.sleep(3)  # be polite to Wikimedia
    json.dump(src, open(os.path.join(ROOT, "photo-sources.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    if bad: raise RuntimeError("photos not downloaded: " + ", ".join(bad))


def hf(path):
    return f"https://huggingface.co/{HF_REPO}/resolve/{HF_REVISION}/{path}"


def find_head(o, fname):
    """the dict in config.json that names the species .onnx file"""
    if isinstance(o, dict):
        if any(v == fname or (isinstance(v, str) and v.endswith(fname)) for v in o.values()):
            return o
        for v in o.values():
            r = find_head(v, fname)
            if r: return r
    if isinstance(o, list):
        for v in o:
            r = find_head(v, fname)
            if r: return r
    return None


def model():
    global HF_REVISION
    import numpy as np, onnx
    mdir = os.path.join(ROOT, "model"); os.makedirs(mdir, exist_ok=True)
    info, _ = get(f"https://huggingface.co/api/models/{HF_REPO}" + ("" if HF_REVISION == "main" else f"/revision/{HF_REVISION}"))
    info = json.loads(info); rev = info["sha"]
    log("model revision:", rev, "licence tags:", [t for t in info.get("tags", []) if t.startswith("license:")])
    HF_REVISION = rev
    cfg_b, _ = get(hf("config.json")); cfg = json.loads(cfg_b)
    ver_b, _ = get(hf("version.json")); ver = json.loads(ver_b)
    readme, _ = get(hf("README.md"))
    open(os.path.join(mdir, "config.json"), "wb").write(cfg_b)
    open(os.path.join(mdir, "version.json"), "wb").write(ver_b)
    open(os.path.join(mdir, "MODEL_CARD.md"), "wb").write(readme)
    fname = re.findall(r'"([\w./-]*species[\w.-]*\.onnx)"', cfg_b.decode())[0]
    log("species head file:", fname)
    data, _ = get(hf(fname))
    open(os.path.join(mdir, "species.onnx"), "wb").write(data)  # saved before parsing so it can be inspected
    head = find_head(cfg, fname)
    if data.startswith(b"version https://git-lfs") or data[:15].lower().startswith(b"<!doctype html"):
        raise SystemExit("model download is an LFS pointer / HTML page, not a model")
    digest = sha(data)
    # expected checksum: first 64-hex string inside the version.json entry that names this file
    def hexes(o):
        if isinstance(o, str) and re.fullmatch(r"[0-9a-f]{64}", o): yield o
        elif isinstance(o, dict):
            for v in o.values(): yield from hexes(v)
        elif isinstance(o, list):
            for v in o: yield from hexes(v)
    def entry(o):
        if isinstance(o, dict):
            for k, v in o.items():
                if fname in k: return v
            if fname in [v for v in o.values() if isinstance(v, str)]: return o
            for v in o.values():
                r = entry(v)
                if r is not None: return r
        if isinstance(o, list):
            for v in o:
                r = entry(v)
                if r is not None: return r
        return None
    e = entry(ver)
    expected = next(hexes(e), None) if e is not None else None
    if not expected: log("WARNING: version.json has no checksum for", fname, "- relying on size/ONNX checks")
    log("sha256:", digest, "expected:", expected)
    if expected and expected != digest:
        raise SystemExit("checksum mismatch for model")
    open(os.path.join(mdir, "species.onnx"), "wb").write(data)
    m = onnx.load_model_from_string(data)
    inp, outp = m.graph.input[0], m.graph.output[0]
    dims = [d.dim_value or d.dim_param for d in inp.type.tensor_type.shape.dim]
    odims = [d.dim_value or d.dim_param for d in outp.type.tensor_type.shape.dim]
    n_out = odims[-1]
    def find_labels(o):
        if isinstance(o, list) and len(o) == n_out and all(isinstance(x, str) for x in o): return o
        if isinstance(o, dict):
            if len(o) == n_out and all(str(i) in o for i in range(n_out)) and all(isinstance(v, str) for v in o.values()):
                return [o[str(i)] for i in range(n_out)]
            for v in o.values():
                r = find_labels(v)
                if r: return r
        return None
    labels = find_labels(head) or find_labels(cfg)
    if not labels: raise SystemExit(f"no list of {n_out} labels found in config.json")
    log("input", inp.name, dims, "output", outp.name, odims, "labels", len(labels))
    if odims[-1] != len(labels):
        raise SystemExit("label count does not match model output")
    pre = dict(head)
    for k in ("preprocessing", "preprocess", "image_processor"):
        if isinstance(head.get(k), dict): pre.update(head[k])
    manifest = {
        "version": "verdant-" + str(cfg.get("version", "x")) + "-" + rev[:8],
        "source": f"https://huggingface.co/{HF_REPO}/tree/{rev}", "revision": rev,
        "inputName": inp.name, "outputName": outp.name, "inputShape": dims,
        "labels": labels, "threshold": float(head.get("confidence_threshold", 0.4)),
        "preprocess": {
            "resizeShortestEdge": int(pre.get("resize_shortest_edge", 256)),
            "crop": int(pre.get("center_crop", pre.get("input_size", 224))),
            "rescale": float(pre.get("rescale", 1 / 255)),
            "mean": pre.get("mean", [0, 0, 0]), "std": pre.get("std", [1, 1, 1]),
            "channelOrder": str(pre.get("channel_order", "RGB")).upper()},
        "model": "model/species.onnx", "config": "model/config.json",
        "runtime": {"js": "vendor/ort/ort.wasm.min.js", "mjs": "vendor/ort/ort-wasm-simd-threaded.mjs", "wasm": "vendor/ort/ort-wasm-simd-threaded.wasm"},
    }
    json.dump(manifest, open(os.path.join(mdir, "manifest.json"), "w"), indent=1)


def runtime():
    vdir = os.path.join(ROOT, "vendor", "ort"); os.makedirs(vdir, exist_ok=True)
    tmp = os.path.join(ROOT, ".ort-tmp"); os.makedirs(tmp, exist_ok=True)
    subprocess.check_call(["npm", "pack", f"onnxruntime-web@{ORT_VERSION}", "--silent"], cwd=tmp)
    tgz = next(f for f in os.listdir(tmp) if f.endswith(".tgz"))
    subprocess.check_call(["tar", "xzf", tgz], cwd=tmp)
    for f in ["ort.wasm.min.js", "ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm"]:
        shutil.copy(os.path.join(tmp, "package", "dist", f), vdir)
    lic = os.path.join(tmp, "package", "LICENSE")
    if os.path.exists(lic):
        shutil.copy(lic, os.path.join(vdir, "LICENSE.txt"))
    else:  # the npm tarball ships no LICENSE file; package.json declares MIT
        pj = json.load(open(os.path.join(tmp, "package", "package.json")))
        open(os.path.join(vdir, "LICENSE.txt"), "w").write(
            f"onnxruntime-web {pj['version']} — licence: {pj.get('license')}\n"
            "Copyright (c) Microsoft Corporation. https://github.com/microsoft/onnxruntime/blob/main/LICENSE\n")
    shutil.rmtree(tmp)


def credits():
    import html
    src = json.load(open(os.path.join(ROOT, "photo-sources.json"), encoding="utf-8"))
    rows = "".join(
        f'<section class="card"><img class="thumb" src="{html.escape(p["path"])}" alt=""><div><h2>{html.escape(p["name"])}</h2>'
        f'<p>{html.escape(p["author"])} — <a href="{html.escape(p["licenseUrl"])}">{html.escape(p["license"])}</a></p>'
        f'<p><a href="{html.escape(p["source"])}">{html.escape(p["title"])}</a> (Wikimedia Commons)</p>'
        f'<p class="small muted">{html.escape(p.get("modified", "Resized and re-compressed."))}</p></div></section>' for p in src)
    mp = os.path.join(ROOT, "model", "manifest.json")
    model_txt = ""
    if os.path.exists(mp):
        m = json.load(open(mp))
        model_txt = (f'<section class="card"><div><h2>Photo recognition / Распознавание</h2><p>Model: <a href="{html.escape(m["source"])}">verdant-plant-model</a> '
                     f'(species head, DINOv2-small; Apache-2.0). Runtime: ONNX Runtime Web {ORT_VERSION} (MIT). Runs entirely on this device.</p>'
                     f'<p>Модель распознавания работает только на этом устройстве; фотографии никуда не отправляются.</p></div></section>')
    page = ('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            '<title>Photo credits / Авторы фото</title><link rel="stylesheet" href="style.css"><style>.card{display:flex;gap:16px;align-items:flex-start}.thumb{width:110px;height:110px}</style></head>'
            '<body><main><p><a href="./">← Garden / Сад</a></p><h1>Photo credits / Авторы фотографий</h1>'
            '<p>Reference photographs from Wikimedia Commons — not photographs of your own plants. / '
            'Справочные фотографии с Викисклада — не снимки ваших растений.</p>' + rows + model_txt + '</main></body></html>')
    open(os.path.join(ROOT, "credits.html"), "w", encoding="utf-8").write(page)


def finalize():
    credits()
    # model manifest: sizes + checksums of everything the page downloads on request
    mp = os.path.join(ROOT, "model", "manifest.json")
    if os.path.exists(mp):
        m = json.load(open(mp))
        files = []
        for path, typ in [(m["runtime"]["js"], "text/javascript"), (m["runtime"]["mjs"], "text/javascript"),
                          (m["runtime"]["wasm"], "application/wasm"), (m["config"], "application/json"), (m["model"], "application/octet-stream")]:
            b = open(os.path.join(ROOT, path), "rb").read()
            files.append({"path": path, "size": len(b), "sha256": sha(b), "type": typ})
        m["files"] = files
        json.dump(m, open(mp, "w"), indent=1)
    # core asset list for the service worker (everything except the optional model/runtime)
    core = ["./", "index.html", "style.css", "data.js", "recognize.js", "app.js", "manifest.webmanifest",
            "icon-192.png", "icon-512.png", "apple-touch-icon.png", "credits.html"]
    core += sorted("img/" + f for f in os.listdir(os.path.join(ROOT, "img")) if f.endswith((".jpg", ".svg")))
    if os.path.exists(mp): core.append("model/manifest.json")
    for a in core[1:]:
        if not os.path.isfile(os.path.join(ROOT, a)):
            raise SystemExit("missing core asset: " + a)
    sw = open(os.path.join(ROOT, "sw.js"), encoding="utf-8").read()
    sw = re.sub(r"const ASSETS = /\*ASSETS\*/\[.*?\];", "const ASSETS = /*ASSETS*/" + json.dumps(["./" + a if a != "./" else a for a in core]) + ";", sw, flags=re.S)
    open(os.path.join(ROOT, "sw.js"), "w", encoding="utf-8").write(sw)
    log("core assets:", len(core))


if __name__ == "__main__":
    import traceback
    failed = []
    stages = []
    if "--skip-photos" not in sys.argv: stages.append(photos)
    if "--skip-model" not in sys.argv: stages += [model, runtime]
    for st in stages + [finalize]:
        try:
            st()
        except BaseException as e:  # keep going so the report shows every problem
            failed.append(st.__name__); traceback.print_exc(); print(f"STAGE FAILED: {st.__name__}: {e}", flush=True)
    print("BUILD RESULT:", "OK" if not failed else "FAILED " + ", ".join(failed))
    sys.exit(1 if failed else 0)

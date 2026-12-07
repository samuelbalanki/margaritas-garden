#!/usr/bin/env python3
"""Smoke-test the recognition model with the bundled reference photos.
Fails if the model cannot load/run or the output is not a valid distribution.
Prints top-3 per photo. Eight reference photos are a sanity check, NOT an accuracy benchmark."""
import json, os, sys
import numpy as np, onnxruntime as ort
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
m = json.load(open(os.path.join(ROOT, "model", "manifest.json")))
p = m["preprocess"]
sess = ort.InferenceSession(os.path.join(ROOT, m["model"]), providers=["CPUExecutionProvider"])
SYN = {"dumb-cane": "dieffenbachia", "kalanchoe-blossfeldiana": "kalanchoe"}
EXPECT = {"dieffenbachia": "dieffenbachia", "kalanchoe": "kalanchoe", "monstera": "monstera-deliciosa", "ficus": "weeping-fig",
          "bulb": "amaryllis", "orchid": "orchid-phalaenopsis", "jewel": None, "cactus": None}


def tensor(path, bilinear=False):
    im = Image.open(path).convert("RGB")
    w, h = im.size; s = p["resizeShortestEdge"] / min(w, h)
    im = im.resize((round(w * s), round(h * s)), Image.BILINEAR if bilinear else Image.BICUBIC)
    c = p["crop"]; L = round((im.width - c) / 2); T = round((im.height - c) / 2)
    a = np.asarray(im.crop((L, T, L + c, T + c)), dtype=np.float32) * p["rescale"]
    if p["channelOrder"] == "BGR": a = a[..., ::-1]
    a = (a - np.array(p["mean"], np.float32)) / np.array(p["std"], np.float32)
    return a.transpose(2, 0, 1)[None].astype(np.float32)


hits = 0; report = []
for sid, want in EXPECT.items():
    f = os.path.join(ROOT, "img", f"public-{sid}.jpg")
    logits = sess.run([m["outputName"]], {m["inputName"]: tensor(f)})[0][0]
    pr = np.exp(logits - logits.max()); pr /= pr.sum()
    assert np.isfinite(pr).all() and abs(pr.sum() - 1) < 1e-4
    merged = {}
    for i, v in enumerate(pr):
        k = SYN.get(m["labels"][i], m["labels"][i]); merged[k] = merged.get(k, 0) + float(v)
    top = sorted(merged.items(), key=lambda kv: -kv[1])[:3]
    ok = want is not None and top[0][0] == SYN.get(want, want)
    hits += ok
    line = f"{sid:14s} expect={str(want):22s} top3=" + ", ".join(f"{k} {v:.2f}" for k, v in top) + ("  ✓" if ok else "")
    print(line); report.append(line)
# also print bilinear (browser-canvas-like) preprocessing for comparison
print("\nbilinear resize (closer to browser canvas):")
for sid in EXPECT:
    logits = sess.run([m["outputName"]], {m["inputName"]: tensor(os.path.join(ROOT, "img", f"public-{sid}.jpg"), True)})[0][0]
    pr = np.exp(logits - logits.max()); pr /= pr.sum(); i = int(pr.argmax())
    print(f"{sid:14s} {m['labels'][i]} {pr[i]:.2f}")
print(f"\nreference-photo sanity check: {hits}/6 recognisable plants correct (not an accuracy benchmark)")
open(os.path.join(ROOT, "model", "smoke-test.txt"), "w").write("\n".join(report) + f"\n{hits}/6\n")

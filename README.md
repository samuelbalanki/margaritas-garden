# Margarita’s Garden — Сад Маргариты (V3)

A personal plant-care web app for Mom. Static PWA on GitHub Pages; works offline after first launch. No accounts, no server, no API keys. Records stay on the iPad.

**For Mom, with love. — Samuel**

## What's here
| Path | What |
|---|---|
| `index.html`, `app.js`, `style.css`, `data.js` | The app (vanilla JS). `data.js` = bilingual care guides. |
| `recognize.js` | On-device photo recognition (ONNX Runtime Web, WebAssembly). Photos never leave the device. |
| `sw.js` | Offline cache. Core files install all-or-nothing; updates wait for “Update now”. |
| `img/` | Licensed Wikimedia Commons reference photos (built) + illustrated fallbacks. |
| `model/`, `vendor/ort/` | Recognition model + runtime (built). Downloaded by the iPad only if Mom taps “Download recognition”. |
| `tools/build_assets.py` | Fetches, verifies (size, SHA-256, decode) and packages photos/model/runtime. |
| `.github/workflows/build-assets.yml` | Runs the build on GitHub's servers and commits the verified files. |

## Deploy (Windows, browser only)
1. Upload the contents of this folder to the repo root (Add file → Upload files), including the `.github`, `tools` and `img` folders. Commit to `main`.
2. Open **Actions** → “Build photos and recognition model”. It starts automatically; wait for the green tick (about 2–5 min). It commits `img/*.jpg`, `model/`, `vendor/` and `build-report.txt`.
3. Wait for “pages build and deployment” to finish, then open https://samuelbalanki.github.io/margaritas-garden/ and check the photos.
4. Pages settings stay as they are: Deploy from branch → `main` → `/ (root)`.

## iPad
Safari → open the site → Share → Add to Home Screen → open from the Home Screen icon. Settings → *Offline* should say “Ready”. Test once in Airplane Mode.
If an old version shows: open the app; a blue “Update now” card appears in Home/Settings. Never clear Safari site data (it would delete Mom's records).

## Data safety
- Same IndexedDB database/key as V1/V2 (`margaritas-garden` / `state` / `main`); migration only adds fields, never re-seeds or deletes plants.
- First V3 launch stores a copy of the old data under key `pre-v3`; a restore keeps the previous data under `before-restore`.
- Advanced Mode → Back up / Restore care records (JSON file).

## Photo recognition
Model: [m3r1al/verdant-plant-model](https://huggingface.co/m3r1al/verdant-plant-model) species head (DINOv2-small, 110 houseplant classes, Apache-2.0, int8 ONNX, ~24 MB) + ONNX Runtime Web (MIT, ~15 MB WASM). Top-3 suggestions, “not sure” below the model's own threshold, user always confirms. Recognises 6 of the 8 plants; **Madagascar jewel and the columnar cactus are not in the model** and are added from pictures. No disease diagnosis.

## Known limits
- Care guidance is general houseplant guidance, not a botanist's assessment; IDs of the amaryllis and cactus are tentative.
- Calendar: the .ics file opens Calendar on most iPads; if not, create a 9:00 daily event manually.
- Safari can evict website storage in rare cases — keep a backup.

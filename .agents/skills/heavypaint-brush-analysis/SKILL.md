---
name: heavypaint-brush-analysis
description: Reverse-engineer HeavyPaint 3 brushes and tools (browser WebGL2 paint app with unminified source). Use when analyzing how a specific HeavyPaint brush/tool is built — its geometry, texture sampling, noise distortion, or color jitter — or when porting a HeavyPaint brush technique into Sutu. Triggers on requests like "analyze the X brush in HeavyPaint", "how does HeavyPaint do color jitter", "拆解 heavypaint 笔刷".
---

# HeavyPaint Brush Analysis

## Overview

HeavyPaint 3 (`https://www.heavypaint.com/hp3-3/`) serves **unminified** front-end source. Every brush is a preset parameter block interpreted by one shared WebGL2 stroke pipeline, so analyzing any brush means: find the preset → decode the geometry for its shape enum → read the shared shader with those uniform values → inspect the referenced textures.

Two completed analyses are the canonical examples and evidence base; read them before re-deriving shared mechanics:

- `docs/research/2026-08-12-heavypaint-fan-charcoal-brush-analysis.md` (fanStretch geometry, color jitter framework)
- `docs/research/2026-08-12-heavypaint-lasso-tex-tool-analysis.md` (lasso tessellation, accumulate rendering)

## When To Use

- "分析一下 HeavyPaint 的 X 笔刷 / X 工具"
- "HeavyPaint 的颜色抖动 / 噪声形变 / 扇形笔刷是怎么做的"
- Porting a HeavyPaint brush technique into Sutu's `src/gpu` pipeline

## Step 1 — Fetch The Source

```bash
bash .agents/skills/heavypaint-brush-analysis/scripts/fetch_heavypaint_source.sh /tmp/hp3 --textures <tex1.webp,tex2.webp>
```

This downloads `index.html` plus every script it references (~56 JS files) into the outdir, and any named textures into `textures/`. Texture names come from the preset you find in step 2. The script auto-skips unreachable files and SPA-fallback HTML responses.

Key files and their roles:

| File | Role |
| --- | --- |
| `state.js` | Brush **presets** (search by display name), shape/type enums, tool setting definitions with UI names and defaults |
| `twgl.js` | Geometry generation per shape (vertex fill), uniform assembly (`drawStrokeUniforms`), render mode dispatch (accum/non-accum/blur), blend modes |
| `shaders.js` | The **single shared stroke shader** (vertex + fragment) — all brushes are parameter variations of it |
| `canvas.js` | `createStroke` — where the global Jitter slider (`clM`) is baked into stroke data |
| `strokeFactory.js` | Pointer input → stroke point arrays (`pl/pr/ps/pd`), per-shape point recording |
| `tools.js` | `shaderSettings` (uniform list), texture preview shader (mini reference) |
| `libraries/triangulate.js` | libtess wrapper + `refineDelaunay` (lasso shapes) |
| `toolTexturesInventory.js` | Texture inventory, per-texture wrap/filter modes |

## Step 2 — Locate And Decode The Preset

```bash
grep -n "name: 'Fan Charcoal'\|name: 'Lasso Tex'" /tmp/hp3/state.js
```

Presets live in one big object in `state.js` (~lines 1400-2600). Two pitfalls:

1. **Duplicate keys**: some presets list the same key twice (`tx`, `dA`, `dC`, ...). JS semantics — **the later one wins**. Always compute effective values.
2. **Inheritance gaps**: unset keys fall back to `defaultToolSettings` (`state.js:1317-1400`) — check defaults there, not just the preset.

## Step 3 — Map The Shape Enum To Geometry

```js
// state.js:599
shapes = { fan:0, fanStretch:1, stamp:2, pen:3, lasso:4, line:5, lineRadial:6, rectangle:7 }
```

`sh` in the preset selects the vertex generator in `twgl.js` (giant switch, ~lines 6050-6412). All strokes share one interleaved 8-float vertex layout:

```
a_position(2) a_texCoord(2) a_disp(2) a_prs(1) a_index(1)
```

Shape cheat sheet:

| Shape | Draw mode | Essence |
| --- | --- | --- |
| `stamp` | TRIANGLES | Quad per subdivided point along path |
| `fanStretch` | TRIANGLE_FAN | Stroke points as fan rim, **pointer-down point as hub** → radial streaks |
| `fan` | TRIANGLES | Triangle per segment anchored at stroke start |
| `lasso` | TRIANGLES | Freehand contour → libtess NONZERO tessellation → Delaunay edge flips; UV in stroke-aligned local frame (anchor = stroke end, scale = `sz*10`) |
| `line`/`pen` | TRIANGLE_STRIP | Ribbon along path |

Draw mode dispatch: `twgl.js:3466-3479` (`drawStrokeVertices`).

## Step 4 — Read The Shared Shader With Effective Uniforms

The stroke shader (`shaders.js:2-358`) is identical for every brush; the preset only sets uniforms. Parameter glossary:

| Key | UI name | Shader semantics |
| --- | --- | --- |
| `tx` | Texture | Tool texture file; alpha is usually the brush mask |
| `txX`/`txY` | Tex Scale X/Y | UV divisor: `(uv-0.5)/(txX,txY)+0.5`. **>1 zooms into texture center; negative mirrors** |
| `rpX`/`rpY` | Repeat | mod-repeat vs clamp+inset |
| `dA` | Distortion | Noise displacement of stamp UV: `distortedUV = uv + (noise.rg-0.5)·dA·2` |
| `dX`/`dY` | Dist X/Y | Noise field frequency (UV multiplier). Tiny values (0.02) = low-frequency cloud warp; large (4.5) = fine grain |
| `prDx`/`prDy` | — | Pressure modulates noise frequency |
| `dC` | Color Noise | Pixel color jitter from **the same noise texture**: `col += vibrantColorDelta(noise.rgb)·dC·6·yMix` |
| `cjP` | Color Point | Per-vertex random color offset (GPU hash from `a_index`) |
| `cjS` | Color Stroke | Whole-stroke random tint (one constant per stroke) |
| `cjV` | Color Vibrancy | 0=luma-only jitter, 1=RGB jitter, 2=chroma×2 (clean, vibrant jitter) |
| `txC` | Tex Saturation | `lerp(color, color·tex.rgb, txC)` |
| `clM` | Color Jitter | **Global slider**: at stroke start, `[cjP,dC,txC,cjS] *= clM·0.5` (`canvas.js:363`) |
| `colorJitterDecayInternal` | — | `yMix = mix(1.0, y, decay)`, `y` = 1 at stroke head → 0 at tail; scales cjP/dC along the stroke |
| `rtO` | Noise Offset Jtr | Per-stroke noise field window offset: `noiseOffset = u_randomOffset·rtO` |
| `ro` | Texture Jitter | Per-stamp random UV offset |
| `bl` | Blur | Sample offset along noise direction (smudge-like), decays with `y` |
| `subd` | — | Point subdivision density (2^subd) |
| `prSz` | Pressure Size | Texture UV scales with pressure |
| `accumulate` | — | Draws directly into layer fb with premult `ONE, ONE_MINUS_SRC_ALPHA`, full redraw per move |
| `wetness` | — | 0=dry single pass; >0 mixes with pre-stroke snapshot (`u_screenTexture`) |

Randomness is **deterministic**: Bob Jenkins hash in the vertex shader seeded by `stroke.time` (per stroke) and `a_index` (per point) → undo/replay stable. See Fan Charcoal doc §3 for the full framework including `vibrantColorDelta`.

## Step 5 — Inspect Textures Correctly

- Textures live at `https://www.heavypaint.com/hp3-3/assets/toolTextures/<name>` (wrong paths return HTTP 200 with SPA HTML — always `file` the download)
- **The mask/gradient is often in alpha while RGB is near-white** (`radialGradientGrainy.webp`: mean alpha ≈14/255). `sips` conversion shows RGB only. Extract alpha before judging:

```bash
python3 -m venv /tmp/hp3/.venv && /tmp/hp3/.venv/bin/pip -q install Pillow
/tmp/hp3/.venv/bin/python -c "
from PIL import Image
img = Image.open('/tmp/hp3/textures/<name>').convert('RGBA')
img.getchannel('A').point(lambda v: min(255, v*8)).save('/tmp/hp3/alpha_boost.png')"
```

- Wrap/filter per texture: `toolTexturesInventory.js` (e.g. `noise_color_blur.webp` = MIRRORED_REPEAT+LINEAR; `toolTextureAntialias:false` in preset → NEAREST)

## Step 6 — Rendering Path Checklist

- `shouldAccumulate(stroke)` (`twgl.js:1085`) selects accum vs non-accum path in `drawStrokeB` (`twgl.js:5631`)
- Blend modes (`twgl.js:3564`): normal = premult over; erase = REVERSE_SUBTRACT; smudge/alphaReplace = replace
- Erase forces `dC=0` (`twgl.js:3443`); missing noise texture forces `dC=dA=0` (`canvas.js:383`)
- Stroke-start snapshot (`texStrokeStart`) enables live redraw restore and wet mixing

## Output Convention

Write the analysis to `docs/research/YYYY-MM-DD-heavypaint-<tool>-analysis.md` in Chinese, following the structure of the two existing docs:

1. 结论速览 (one-paragraph mechanism summary)
2. 预设参数 (effective values, noting duplicate keys and inherited defaults)
3. 几何构造 (shape pipeline with file:line evidence)
4. 贴图采样 (UV transforms, texture content findings)
5. 颜色抖动算法 (effective values after clM scaling)
6. 渲染管线 (accum/blend/wet path)
7. 对 Sutu 的可借鉴点 (concrete, mapped to `src/gpu` architecture)
8. 附录：取证来源 (evidence table: every claim → file:line or URL)

## Pitfalls Learned

- Preset duplicate keys: later wins — never quote the first occurrence
- UI display name ≠ preset key (`Fan Charcoal` → `fanCharcoal`); grep the name string
- `clM` scaling happens once at stroke creation, not per frame — effective jitter = preset × clM × 0.5
- Texture URLs: directory is `assets/toolTextures/`, not `textures/`; SPA fallback masks 404s with HTML 200 responses
- `u_distColorMult` is hardcoded 1.0; ignore it in effective-value math
- Line numbers drift as the app updates; re-fetch source for each new analysis and re-verify citations

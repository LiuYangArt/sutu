---
name: rebelle-watercolor-analysis
description: Reverse-engineer the public Rebelle Experimental watercolor web app and compare it with official desktop Rebelle behavior. Use when analyzing Rebelle watercolor diffusion, wet/dry pigment transfer, color mixing, paper influence, Blow/Tilt/DropEngine, or when translating those techniques into Sutu's GPU-first architecture.
---

# Rebelle Watercolor Analysis

## Scope

Analyze the public web prototype at `https://www.escapemotions.com/products/rebelle/try` from observable behavior, official browser-delivered source, official product documentation, and relevant primary research.

Keep these generations separate:

1. **Rebelle Experimental v0.75**: the 2015–2016 Processing.js/Canvas prototype whose source is publicly delivered by the web page.
2. **Later desktop Rebelle**: product behavior documented by Escape Motions, including DropEngine, granulation, paper heightmaps, and Pigment Color Mixing.
3. **Research baselines**: watercolor, shallow-water, capillary, LBM, or Kubelka–Munk papers. These explain plausible mechanisms but do not prove Rebelle's private implementation.

The canonical completed analysis is `docs/research/2026-08-19-rebelle-web-watercolor-technical-analysis.md`. Read it before re-deriving shared mechanics or extending the analysis.

## Evidence Contract

Label conclusions by evidence quality:

| Level | Meaning |
|---|---|
| A | Direct official page, manual, blog, or developer statement |
| A- | Official source or asset actually loaded by the web prototype |
| B | High-confidence interpretation of relationships in minified/obfuscated source |
| C | Plausible explanation from primary research; not confirmed as Rebelle's implementation |

Never promote a field interpretation to an official physical name. The prototype's `f`, `cM`, `c4`, and `aS` are obfuscated. Describe what their reads and writes prove before assigning a tentative role.

## Fetch The Public Prototype

Run from the repository root:

```bash
bash .agents/skills/rebelle-watercolor-analysis/scripts/fetch_rebelle_experimental.sh /tmp/rebelle-experimental
```

The script downloads the try page, prototype program, paper textures, and brush texture; rejects HTML fallbacks; produces a formatted source copy when Prettier is available; and records SHA-256 hashes.

Key artifacts:

| Artifact | Role |
|---|---|
| `try.html` | Product boundary, controls, canvas entrypoint, loaded resources |
| `processing.mini_v1.js` | Public prototype simulation, input, mixing, drying, transport, and compositing |
| `processing.mini_v1.pretty.js` | Formatted copy used for readable citations; line numbers are fetch-specific |
| `paper_1.jpg`–`paper_3.jpg` | Periodic paper fields sampled by the simulation |
| `brush_texture.png` | Grayscale brush mask |
| `SHA256SUMS` | Identifies the exact public assets analyzed |

Use the in-app Browser when behavior or visible controls must be verified. Static source inspection is sufficient for claims about arrays and update relationships; do not simulate clicks merely to repeat facts already proven by source.

## Analysis Checklist

### 1. Establish the version boundary

Confirm that the page calls this an experimental prototype created before the 2016 release. Do not attribute Rebelle 8 internals to it.

### 2. Recover the state model

Trace allocation, writers, readers, transport, drying, and final compositing for:

- surface water or mobile-medium state;
- mobile pigment amount and color;
- deposited pigment amount and color;
- velocity and temporary velocity fields;
- paper texture/height field;
- wetness/resistance/visual helper state;
- active-region or dirty markers.

Prefer behavioral names such as “mobile color storage” until the complete data flow supports a stronger physical interpretation.

### 3. Recover the frame pipeline

Identify which work occurs every frame and which work is time-sliced. Distinguish brush injection, drying and transfer, velocity updates, transport, divergence-like correction, dirty-region expansion, and final compositing.

The prototype uses backward tracing with bilinear sampling plus in-place empirical subtraction/addition. Call this **semi-Lagrangian-like transport**, not a standard ping-pong semi-Lagrangian solver; note possible traversal-order and conservation error.

### 4. Explain each tool through state changes

Map Paint, Erase, Smudge, Blend, Wet, Dry, Blow, Tilt, Wet Canvas, Dry Canvas, Fast Dry, and Show Wet to the state they alter. Keep Blend (neighborhood averaging) distinct from Smudge (directional relocation).

The prototype's Pressure is a UI slider. Do not claim it reads live stylus pressure unless Pointer Event `pressure` handling is found in the current source.

### 5. Analyze color mixing at two levels

Separate spatial mixing caused by transport into the same cell from local RGB mixing weighted by medium/pigment amount and nonlinear coverage.

Search before claiming spectral mixing. The web prototype has two RGB color stores and amount fields but no confirmed wavelength samples, pigment library, Kubelka–Munk K/S parameters, or persistent per-pigment channels. Treat modern desktop Pigment Color Mixing as a later official product claim whose exact formula is unpublished.

### 6. Analyze paper and drying together

Trace how paper samples affect brush contact, velocity, wetness/resistance, deposition, and final shading. For edge darkening, identify the actual boundary-sensitive evaporation/deposition rule; uniform evaporation alone cannot create a convincing dark edge.

Do not call `aS` an independent capillary layer. Its confirmed role is a wetness/resistance/visual helper involved in Wet, Dry, transport, and Show Wet; its physical meaning remains uncertain.

### 7. Compare with later desktop behavior carefully

Use official sources for Absorbency, Re-wet, Texture Influence, Edge Darkening, Diffusion Speed, Granulation, paper heightmaps, DropEngine, and pigment mixing. State whether each item is present in the public prototype source, a later product behavior only, or an unpublished implementation detail.

### 8. Translate findings to Sutu

Recommend the state/data-flow pattern, not the prototype's CPU loops. Fit proposals to Sutu's GPU-first invariant:

- simulation state remains in GPU textures or buffers;
- brush, simulation, and compositing avoid GPU→CPU readback;
- use ping-pong updates to remove traversal-order dependence;
- process active tiles rather than the full canvas;
- keep fluid transport separate from optical/pigment mixing;
- defer readback to export or explicit capture.

Do not claim a minimal model supports dark edges unless it includes a boundary-dependent evaporation/deposition or contact-line rule.

## Primary Sources

Prefer these sources before general web search:

- Prototype and controls: `https://www.escapemotions.com/products/rebelle/try`
- Public prototype source: `https://www.escapemotions.com/assets/experiments/rebelle/processing.mini_v1.js`
- Current product claims: `https://www.escapemotions.com/products/rebelle/about`
- Official manual: `https://escapemotions.com/products/rebelle/manual/8/`
- Papers: `https://www.escapemotions.com/products/rebelle/papers`
- Developer history: `https://www.escapemotions.com/blog/10-years-of-rebelle-interview-with-developers`
- Curtis et al., *Computer-Generated Watercolor*: `https://grail.cs.washington.edu/wp-content/uploads/2015/08/curtis-1997-cgw.pdf`
- Small 1991: `https://doi.org/10.1117/12.45214`
- Chu and Tai, *MoXi*: `https://doi.org/10.1145/1073204.1073241`

For technical research, use primary papers or author/publisher copies. If a page or current product claim may have changed, verify it instead of relying only on the canonical report.

## Output Convention

Write a detailed Chinese report to:

```text
docs/research/YYYY-MM-DD-rebelle-<topic>-technical-analysis.md
```

Include only sections supported by the request, but normally cover conclusion and version boundary, evidence limits, runtime and resources, state/data flow, watercolor effects, color mixing, paper/forces, product-generation boundaries, Sutu recommendations, validation scenes, sources, and fetch hashes.

Every implementation claim should point to a current formatted-source line, an official URL/manual page, or be explicitly labeled as an inference. Line numbers drift when the hosted script changes, so fetch again for each analysis.

## Known Pitfalls

- Do not equate the 2015–2016 prototype with current Rebelle.
- Do not call amount-weighted RGB mixing spectral pigment mixing.
- Do not identify the obfuscated fields solely from one function; trace the complete lifecycle.
- Do not describe the in-place transport as a standard conservative semi-Lagrangian solver.
- Do not infer a full capillary paper layer from `aS`.
- The page states right-click Blow, but verify the current input path before claiming the script wires it end to end.
- HTTP 200 may be an HTML fallback; validate downloaded file types.
- Do not copy the prototype's CPU architecture into Sutu; reuse the material-state decomposition on GPU.

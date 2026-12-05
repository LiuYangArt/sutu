# UI Guidelines

- **Single Source of Truth**: All design tokens (colors, Mica glass, `--z-*` layers, `--radius-*`, borders/dividers) are defined in `src/styles/global.css`. Read `src/styles/global.css` directly instead of duplicating token tables.
- **No Hardcoding**: Do not introduce raw hex/rgb colors, numeric `z-index`, or raw `border-radius` in `src/components/**/*.css` (enforced via ratchet in `pnpm check:ui-conventions`). Exceptions: `--pattern-light` / `--pattern-dark`, uncovered gradients, or documented third-party overrides.
- **Panels & Glass**: Prefer `.mica-panel` (or `--mica-*` tokens). Floating panels default to `minimizable: false` (close button only, no minimize `-` button).
- **Icons**: Use `lucide-react` (`size={18}` in toolbars; smaller allowed inline).
- **Sliders**: Render a trailing numeric value in the same row, editable on click (commit on `Enter`/blur with matching clamp/range and unit), disabled when the slider is disabled.
- **Toolbar Dropdowns**: Use `src/components/Toolbar/ToolbarSelect.tsx`; native `<select>` under `src/components/Toolbar/` is blocked by `pnpm check:ui-conventions`.
- **Continuous Drag**: Follow `docs/standards/pointer-drag-session-model.md` and reuse unified drag hooks instead of writing ad-hoc `pointerdown/move/up` loops.

# Postmortem: Toolbar Slider Editability Debug

**Date**: 2026-03-09
**Status**: Resolved
**Area**: Toolbar interaction consistency

## Summary

We updated the selection and gradient toolbars so the numeric value after `Opacity` matches the brush toolbar and can be edited directly. The first implementation passed targeted unit tests, but two real-world issues still slipped through:

1. The gradient toolbar input expanded to the full available width instead of matching the brush toolbar.
2. In selection/lasso mode, users could misread the disabled `Opacity` control as a broken editable value because `Auto Fill Selection` was off and the visual disabled signal was too weak.

## Root Causes

### 1. CSS Variable Scoped Too Narrowly

The shared editable value component used `var(--toolbar-setting-value-width)` for width, which worked in the brush toolbar because that variable was defined on `.brush-settings`.

The gradient toolbar reused the same component but did **not** live under `.brush-settings`, so the variable was undefined there. The browser silently fell back to `auto`, and the input stretched with the surrounding flex layout.

This bug did not show up in unit tests because the tests verified interaction behavior, not computed layout in a real browser.

### 2. Functional Disable State Was Correct but UX Signal Was Weak

The selection/lasso toolbar correctly disabled the opacity slider and numeric editor when `Auto Fill Selection` was off. However, the slider track and label still looked too similar to the enabled state, so it was easy to assume the editable value itself was broken.

The behavior was correct, but the affordance was not.

## Fix

### 1. Promote Shared Width Token

We moved `--toolbar-setting-value-width` to the shared `.toolbar` scope so every toolbar variant can resolve the same width token.

### 2. Strengthen Disabled Styling

For the selection opacity control, when `Auto Fill Selection` is off we now:

- gray out the label
- gray out the slider track
- gray out the slider thumb
- switch cursor to `not-allowed`
- keep the numeric value non-editable

## Verification

We verified the final behavior in a real browser instead of relying only on unit tests:

- In `lasso` mode with `Auto Fill Selection` enabled, clicking `100%` opens an editable textbox and committing `35` updates the control to `35%`.
- In the gradient toolbar, the editable textbox width now resolves to `42px`, matching the brush toolbar.
- In the disabled selection state, the label color resolves to `rgb(75, 85, 99)` and the slider reports `cursor: not-allowed`.

## Lessons Learned

1. Shared UI primitives must not depend on CSS variables defined only inside one concrete parent variant.
2. Unit tests are good for behavior, but layout regressions around CSS variables and flex sizing need browser verification.
3. A correct disabled state is still a bug if the user cannot quickly perceive that it is disabled.
4. For toolbars with feature gates, disable the whole control group visually, not just the interactive element.

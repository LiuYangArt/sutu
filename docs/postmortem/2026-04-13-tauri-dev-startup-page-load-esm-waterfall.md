# 2026-04-13 Tauri Dev Startup Page-Load ESM Waterfall

## Summary

Desktop dev startup had a long black-screen interval before the UI appeared.
Initial suspicion focused on artboard restore and frontend startup gates, but the main delay was elsewhere.

The key finding was that the long gap happened during Tauri/WebView2 page load itself, specifically between:

- `page load event ... phase=started`
- `page load event ... phase=finished`

In `tauri dev`, WebView2 was spending that interval fetching and evaluating a very large ESM module graph from Vite.

## Symptoms

- Long black screen before any meaningful UI appeared.
- The black screen happened before frontend trace logs became visible.
- Artboard shell-first restore changes did not materially improve the perceived startup delay.
- Rust startup logs showed a large gap inside page load:
  - `phase=started`
  - several seconds of waiting
  - `phase=finished`

Observed sample on April 13, 2026:

- `phase=started` at `2026-04-13T13:08:03.711523Z`
- `phase=finished` at `2026-04-13T13:08:07.589692Z`

## Investigation

### 1. Backend and app startup instrumentation

Added Rust startup logs in [src-tauri/src/lib.rs](/F:/CodeProjects/sutu/src-tauri/src/lib.rs) to separate:

- backend init
- Tauri builder setup/build
- setup hook
- page load phase
- ready event

This confirmed the delay was not in Rust initialization itself.

### 2. Frontend startup tracing

Added optional frontend traces in:

- [src/utils/startupTrace.ts](/F:/CodeProjects/sutu/src/utils/startupTrace.ts)
- [src/main.tsx](/F:/CodeProjects/sutu/src/main.tsx)
- [src/web-entry/bootstrap.ts](/F:/CodeProjects/sutu/src/web-entry/bootstrap.ts)
- [src/web-entry/WebEntryShell.tsx](/F:/CodeProjects/sutu/src/web-entry/WebEntryShell.tsx)
- [src/App.tsx](/F:/CodeProjects/sutu/src/App.tsx)

These were later gated behind localStorage flags so they stay off by default.

### 3. Browser comparison outside Tauri

Direct Playwright navigation to `http://localhost:1420/` loaded in roughly 330ms.

This was important because it showed:

- the Vite page itself was not inherently taking several seconds in plain Chromium
- the long delay was specific to the Tauri/WebView2 dev path

### 4. Vite request tracing inside startup

Added an opt-in Vite dev-server request tracer in [vite.config.ts](/F:/CodeProjects/sutu/vite.config.ts), enabled only with:

```bash
SUTU_TRACE_VITE_STARTUP=1
```

This made it possible to see exactly what was fetched during the `started -> finished` interval.

## Root Cause

The primary delay was a large ESM request/evaluation waterfall during Tauri dev startup.

Before the fix, `App` statically imported heavy desktop-only modules such as:

- canvas runtime
- toolbar
- side panels
- deferred panels
- floating overlays

That caused WebView2 to eagerly pull a very large dependency graph during first page load, even when startup only needed the artboard path.

Observed evidence before the lazy-loading split:

- around 976 startup requests in the traced run
- `/src/App.tsx`, `/src/constants/appMeta.ts`, `/src/web-entry/bootstrap.ts`, `/src/i18n/index.ts`, and `/src/web-entry/runtime.ts` each showed roughly 1.9s request lifetimes in the traced waterfall
- the canvas-heavy dependency chain started getting pulled around `+3.6s` and continued deep into the startup window

This means the slow path was not “artboard restore is slow”.
It was “startup mode still imports the full canvas application graph too early”.

## What Fixed It

### 1. Keep diagnostics optional

- Rust startup logs stayed available.
- Frontend startup trace and artboard perf logs were switched to opt-in only.

### 2. Split startup-critical and deferred module loading

Refactored app startup imports so `App` no longer eagerly loads the full canvas stack.

Key files:

- [src/App.tsx](/F:/CodeProjects/sutu/src/App.tsx)
- [src/appLazyComponents.tsx](/F:/CodeProjects/sutu/src/appLazyComponents.tsx)
- [src/AppOverlays.tsx](/F:/CodeProjects/sutu/src/AppOverlays.tsx)

What changed:

- `Canvas` moved behind `React.lazy`
- `Toolbar` moved behind `React.lazy`
- left/right side panels moved behind `React.lazy`
- floating overlays and deferred panels moved behind `React.lazy`
- artboard startup path stopped paying the full canvas import cost on first render

Observed evidence after the split:

- `/src/App.tsx` dropped to about `82ms` in the traced run
- the first `Canvas` request moved much later, around `+21.1s`
- this confirmed the heavy canvas graph had been removed from the initial page-load critical path

## Non-Solutions / Dead Ends

These changes did not address the main delay:

- artboard shell-first restore by itself
- removing `App` lazy/Suspense gate alone
- auto-open DevTools changes
- `optimizeDeps` expansion by itself

They were either neutral or only secondary improvements.

## Follow-up Opportunities

One remaining unnecessary dependency edge still exists:

- [src/components/Artboard/ArtboardWorkspace.tsx](/F:/CodeProjects/sutu/src/components/Artboard/ArtboardWorkspace.tsx) imports `AppMenu` from [src/components/Toolbar/index.tsx](/F:/CodeProjects/sutu/src/components/Toolbar/index.tsx)

That means artboard startup still pulls the whole toolbar module early.

If startup needs more improvement, the next clean step is:

- split `AppMenu` into its own file
- let `ArtboardWorkspace` import only the menu surface it actually uses

## Lessons

1. Do not guess from visual symptoms alone.
   The black screen looked like “frontend not rendering artboard early enough”, but the main delay was earlier in the page-load lifecycle.

2. Distinguish “restore cost” from “module graph cost”.
   A fast restore path still does not matter if startup eagerly imports the wrong modules.

3. In `tauri dev`, measure the actual request graph.
   The `started -> finished` gap was only actionable after request-level evidence was captured.

4. Keep startup diagnostics opt-in.
   Always-on frontend logs made noise without helping once the root cause was understood.

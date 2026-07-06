# Canvas exit recovery restored as blank after artboard usage

Date: 2026-05-26

## Symptom
After using artboard, creating a standalone canvas, drawing, closing Sutu, and reopening, startup restored a blank/default canvas instead of the last canvas. In some runs the terminal also had no clear workspace checkpoint entry.

## Root Cause
There were multiple coupled failures in the exit/startup path:

1. The exit path treated any stale in-memory artboard as active, even when `appMode` had returned to `canvas-edit`.
2. Canvas exit autosave could be skipped for a clean-looking document, so no recoverable checkpoint was guaranteed at close.
3. Startup gated desktop workspace recovery behind `openLastFileOnStartup`; if that setting was off, Sutu created the default 1920x1080 canvas even though a recoverable checkpoint existed.
4. Active canvas GPU/export state was not explicitly prepared before building the workspace snapshot.
5. Startup loaded document metadata before the Canvas layer-image loader existed, so layer PNG bytes were skipped and the restored canvas looked blank even when size metadata survived.

## Fix
- Canvas-edit exit now ignores stale artboard state and saves the canvas recovery checkpoint.
- Exit autosave is forced and cancels close if recovery is not written.
- Desktop workspace recovery is attempted before checking `openLastFileOnStartup`.
- Snapshot creation prepares the active canvas first.
- Startup defers layer PNG hydration until the Canvas loader is registered, instead of silently skipping image bytes.
- Rust logs `save_workspace_checkpoint received` before writing, so terminal output proves the save command was reached.

## Regression Verification
Automated Tauri/WebView2 CDP flow used an isolated workspace DB:

1. Launch Sutu.
2. Resize canvas to 777x555.
3. Fill active layer.
4. Call app close path.
5. Relaunch Sutu with the same workspace DB.
6. Verify rendered canvases and DB checkpoints are 777x555.
7. Verify restored layer pixels are not blank.

Observed DB checkpoints:

```text
[("autosave", 777, 555, 1), ("autosave", 777, 555, 1)]
```

Observed restored canvases included:

```text
gpu-canvas 777x555
main-canvas 777x555
gradient-preview-canvas 777x555
restored green pixels: 431235
```

## Future Debug Entry Points
- Terminal log: `[workspace] save_workspace_checkpoint received: ...`
- Frontend close event log: `[AppExit] close requested event received`
- Workspace DB: `checkpoint_heads`, `checkpoints`, `checkpoint_layers`
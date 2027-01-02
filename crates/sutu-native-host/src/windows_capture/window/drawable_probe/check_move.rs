//! Actual hidden HWND/PointerOwner/GPU Move path: retained feathered
//! selection, Ctrl+T and a whole-layer Up before cold bounds.
use super::{batch, Context, Event, GpuWorker, Result, HWND};
use crate::{windows_capture::RawPen, CanvasCommand, LiveCanvas};
use std::sync::{atomic::Ordering, mpsc::Receiver, Arc};
use sutu_native_engine::{
    rasterize_cpu,
    transform::{self, TransformEdit},
    CanvasSize, Complete, Engine, Limits, PixelSelection, RasterEdit, Snapshot,
};
use windows::Win32::UI::{
    Input::Pointer::{
        POINTER_FLAG_DOWN, POINTER_FLAG_INCONTACT, POINTER_FLAG_UP, POINTER_FLAG_UPDATE,
    },
    WindowsAndMessaging::*,
};

fn wait_frame(
    ctx: &Context,
    rx: &Receiver<Event>,
    owner: &mut LiveCanvas,
    worker: &GpuWorker,
    ready: impl Fn(&LiveCanvas) -> bool,
) -> Result<()> {
    loop {
        if ready(owner) && owner.display_idle() {
            return Ok(());
        }
        let mut msg = MSG::default();
        if unsafe { GetMessageW(&mut msg, None, 0, 0) }.0 <= 0 {
            return Err("Move hidden message loop stopped".into());
        }
        unsafe {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if ctx.overflow.load(Ordering::Acquire) {
            return Err("Move hidden event overflow".into());
        }
        while let Ok(event) = rx.try_recv() {
            match event {
                Event::GpuWake => owner.gpu_wake(worker)?,
                Event::Fence(epoch) => owner.fence(worker, epoch)?,
                Event::Timeout => {
                    return Err(format!("Move hidden watchdog {:?}", owner.state()).into())
                }
                _ => return Err("unexpected hidden Move event".into()),
            }
        }
    }
}
fn move_drag(
    owner: &mut LiveCanvas,
    worker: &GpuWorker,
    epoch: u64,
    frame: u32,
    from: [f32; 2],
    to: [f32; 2],
) -> Result<[i32; 2]> {
    let view = owner.geometry().input_viewport();
    let screen = |p: [f32; 2]| -> [i32; 2] {
        [
            (view.physical_origin_x + p[0] * view.physical_per_document_pixel).round() as i32,
            (view.physical_origin_y + p[1] * view.physical_per_document_pixel).round() as i32,
        ]
    };
    let a = screen(from);
    let b = screen(to);
    for (delta, message, flags, p, pressure) in [
        (
            0,
            WM_POINTERDOWN,
            POINTER_FLAG_DOWN.0 | POINTER_FLAG_INCONTACT.0,
            a,
            Some(1024),
        ),
        (
            1,
            WM_POINTERUPDATE,
            POINTER_FLAG_UPDATE.0 | POINTER_FLAG_INCONTACT.0,
            b,
            Some(1024),
        ),
        (2, WM_POINTERUP, POINTER_FLAG_UP.0, b, None),
    ] {
        let id = frame + delta;
        let raw = RawPen {
            device: 8,
            pointer: 3,
            frame: id,
            screen_x: p[0],
            screen_y: p[1],
            raw_screen_x: p[0],
            raw_screen_y: p[1],
            flags,
            pen_flags: 0,
            pressure,
            tilt_x: Some(0),
            tilt_y: Some(0),
            rotation: None,
            time_ms: id,
            performance_ticks: u64::from(id) * 1000,
        };
        let mut input = batch(message, vec![raw]);
        if id >= 100 {
            input.clock.arrival_tick_ms = u64::from(id) + 5;
            input.clock.arrival_qpc_us = input.clock.arrival_tick_ms * 1000;
        }
        if owner.accept(worker, epoch, input)? == 0 {
            return Err("Move fixture contact not admitted".into());
        }
    }
    Ok(std::array::from_fn(|i| {
        ((f64::from(b[i] - a[i]) / f64::from(view.physical_per_document_pixel)) + 0.5).floor()
            as i32
    }))
}
fn command(owner: &mut LiveCanvas, worker: &GpuWorker, command: CanvasCommand) -> Result<()> {
    if let Some(error) = owner.local_command(worker, command)? {
        return Err(format!("Move probe command {command:?}: {error:?}").into());
    }
    Ok(())
}
fn cpu_one_move(
    before: &[u8],
    size: CanvasSize,
    selection: PixelSelection,
    delta: [i32; 2],
) -> Result<Snapshot> {
    let root = Snapshot::from_rgba8(7, size, before, 16)?;
    let mut cpu = Engine::from_recovered_root(root, Limits::default())?;
    cpu.set_pixel_selection(0, selection.clone())?;
    let source = selection.bounds(size).ok_or("no selection bounds")?;
    let edit = TransformEdit::new(
        source,
        transform::translate(transform::rect_quad(source), delta.map(f64::from)),
    )?
    .with_cell_centers();
    let rev = cpu.snapshot().revision();
    cpu.submit_local(1, rev, RasterEdit::Transform(Arc::new(edit)))?;
    let job = cpu.next_job()?.ok_or("missing CPU move job")?;
    if !matches!(
        cpu.complete(job.ticket(), rasterize_cpu(&job)),
        Complete::Published(_)
    ) {
        return Err("CPU move oracle did not publish".into());
    }
    Ok(cpu.snapshot())
}
fn compare_soft(actual: &[u8], expected: &[u8]) -> Result<(u8, u16)> {
    if actual.len() != expected.len() {
        return Err("Move oracle length mismatch".into());
    }
    let mut alpha = 0u8;
    let mut pm = 0u16;
    for (a, b) in actual
        .as_chunks::<4>()
        .0
        .iter()
        .zip(expected.as_chunks::<4>().0)
    {
        alpha = alpha.max(a[3].abs_diff(b[3]));
        for c in 0..3 {
            pm = pm.max(
                (u16::from(a[c]) * u16::from(a[3])).abs_diff(u16::from(b[c]) * u16::from(b[3])),
            );
        }
    }
    if alpha > 1 || pm > 255 {
        return Err(format!("Move CPU/GPU mismatch alpha {alpha}, pm {pm}").into());
    }
    Ok((alpha, pm))
}
pub(super) fn run(
    _hwnd: HWND,
    ctx: &Context,
    rx: &Receiver<Event>,
    owner: &mut LiveCanvas,
    worker: &GpuWorker,
    before: &[u8],
) -> Result<()> {
    let initial = owner.state();
    let size = owner.snapshot().size();
    let selection = owner.snapshot().pixel_selection().shape;
    command(owner, worker, CanvasCommand::Move)?;
    let first = move_drag(owner, worker, ctx.epoch.get(), 50, [100., 80.], [112., 85.])?;
    let second = move_drag(
        owner,
        worker,
        ctx.epoch.get(),
        60,
        [130., 90.],
        [125., 103.],
    )?;
    let delta = std::array::from_fn(|i| first[i] + second[i]);
    let t = owner.state().transform.ok_or("floating Move not created")?;
    if !t.move_only
        || t.dragging
        || [t.settings.dx, t.settings.dy] != delta
        || owner.state().doc_revision != initial.doc_revision
        || owner.state().undo != initial.undo
    {
        return Err(
            format!("floating Move offset/history mismatch {t:?} expected {delta:?}").into(),
        );
    }
    let previous = owner.state();
    owner.retire_panel_tools(worker)?;
    let renewed = owner.attach_panel()?;
    if renewed.transform != previous.transform
        || renewed.panel_lease == previous.panel_lease
        || renewed.doc_revision != previous.doc_revision
    {
        return Err("panel disconnect/reconnect dropped canvas Move".into());
    }
    let preview = owner.preview_key().ok_or("floating Move preview absent")?;
    wait_frame(ctx, rx, owner, worker, |o| {
        o.submitted()
            .is_some_and(|f| f.preview == Some(preview) && f.transform_guide)
    })?;
    if worker.readback_for_validation(owner.snapshot())? != before {
        return Err("floating Move changed root".into());
    }
    command(owner, worker, CanvasCommand::Transform)?;
    let t = owner.state().transform.ok_or("Move handoff absent")?;
    if t.move_only || [t.settings.dx, t.settings.dy] != delta {
        return Err("Move handoff changed offset".into());
    }
    if let Some(error) = owner.apply_transform(worker)? {
        return Err(format!("Move apply failed {error:?}").into());
    }
    let revision = initial.doc_revision + 1;
    wait_frame(ctx, rx, owner, worker, |o| {
        o.submitted()
            .is_some_and(|f| f.revision == revision && f.preview.is_none())
            && o.state().doc_revision == revision
    })?;
    let pixels = worker.readback_for_validation(owner.snapshot())?;
    let oracle = cpu_one_move(before, size, selection, delta)?;
    let (alpha, pm) = compare_soft(&pixels, &oracle.rgba8(pixels.len())?)?;
    if owner.snapshot().pixel_selection().shape != oracle.pixel_selection().shape
        || owner.state().undo != initial.undo + 1
    {
        return Err("Move handoff selection/history mismatch".into());
    }
    println!("PASS hidden floating feather selection two Move drags + panel reconnect + Ctrl+T one commit: alpha delta {alpha} premul {pm}, exact coverage, unchanged preview root");
    command(owner, worker, CanvasCommand::Deselect)?;
    let base = owner.state();
    let layer_delta = move_drag(
        owner,
        worker,
        ctx.epoch.get(),
        70,
        [170., 100.],
        [180., 107.],
    )?;
    let t = owner
        .state()
        .transform
        .ok_or("pending whole-layer Move absent")?;
    if !t.move_only || !t.bounds_pending || owner.state().doc_revision != base.doc_revision {
        return Err("whole-layer Up did not await exact bounds".into());
    }
    owner.fence(worker, ctx.advance_epoch())?;
    owner.attach_panel()?;
    let revision = base.doc_revision + 1;
    wait_frame(ctx, rx, owner, worker, |o| {
        o.state().doc_revision == revision
            && o.submitted()
                .is_some_and(|f| f.revision == revision && f.preview.is_none())
    })?;
    let actual = worker.readback_for_validation(owner.snapshot())?;
    let w = size.width() as i32;
    let h = size.height() as i32;
    let mut expected = vec![0u8; pixels.len()];
    for y in 0..h {
        for x in 0..w {
            let [dx, dy] = [x + layer_delta[0], y + layer_delta[1]];
            if dx >= 0 && dy >= 0 && dx < w && dy < h {
                let i = ((y * w + x) * 4) as usize;
                let j = ((dy * w + dx) * 4) as usize;
                expected[j..j + 4].copy_from_slice(&pixels[i..i + 4]);
            }
        }
    }
    if actual != expected
        || owner.state().undo != base.undo + 1
        || owner.durability().committed != revision
        || owner.state().transform.is_some()
    {
        return Err("whole-layer accepted Up did not preserve exact pixels/history".into());
    }
    println!("PASS hidden whole-layer Move Up waits exact alpha bounds, survives focus and panel lease; rev {revision} {} RGBA bytes exact",actual.len());
    let state = owner.attach_panel()?;
    let base_layer = state.active_layer;
    let request = crate::PanelRequest {
        panel_lease: state.panel_lease,
        document: state.document,
        request_id: 1,
        action: crate::PanelAction::LayerAdd {
            expected_doc_revision: state.doc_revision,
            expected_layer_view_revision: state.layer_view_revision,
            name: "Layer hit fixture".into(),
        },
    };
    if !matches!(
        owner.panel(worker, request)?,
        crate::PanelReply::Accepted { .. }
    ) {
        return Err("layer hit fixture add rejected".into());
    }
    let after = owner.state();
    if after.active_layer == base_layer {
        return Err("new hit fixture layer not selected".into());
    }
    let point = (3..h - 3)
        .flat_map(|y| (3..w - 3).map(move |x| [x, y]))
        .find(|[x, y]| {
            (-2..=2)
                .all(|dy| (-2..=2).all(|dx| actual[(((y + dy) * w + x + dx) * 4 + 3) as usize] > 0))
        })
        .ok_or("no interior Move pixel for Ctrl hit")?;
    owner.set_move_control(true);
    move_drag(
        owner,
        worker,
        ctx.epoch.get(),
        80,
        point.map(|v| v as f32 + 0.2),
        point.map(|v| v as f32 + 0.2),
    )?;
    owner.set_move_control(false);
    wait_frame(ctx, rx, owner, worker, |o| {
        o.state().active_layer == base_layer
    })?;
    let picked = owner.state();
    let root = owner.snapshot();
    let layer = root.layer_id();
    let upper = root
        .layer_info()
        .find(|info| info.id.get() == after.active_layer)
        .ok_or("new layer missing after hit")?
        .id;
    let upper_pixels = worker.readback_layer_for_validation(root.for_layer(upper)?)?;
    if picked.doc_revision != after.doc_revision
        || picked.undo != after.undo
        || picked.layer_view_revision != after.layer_view_revision + 1
        || picked.transform.is_some()
        || worker.readback_layer_for_validation(root.for_layer(layer)?)? != actual
        || upper_pixels.iter().any(|byte| *byte != 0)
    {
        return Err("Ctrl layer hit changed pixels/history or selected wrong target".into());
    }
    println!("PASS hidden LiveCanvas Ctrl+click selects visible lower layer {base_layer}, no raster/history mutation");
    // All three selection shortcuts finalize the same frozen Move transaction.
    // Keep the upper blank layer unchanged; compare final selection against an
    // independent ordinary Move followed by the old selection operation.
    let mut center = point;
    let mut before = actual;
    for (frame, cmd) in [
        (85, CanvasCommand::Deselect),
        (90, CanvasCommand::SelectAll),
        (95, CanvasCommand::InvertSelection),
    ] {
        let clip = |p: [i32; 2]| [p[0].clamp(0, w) as u32, p[1].clamp(0, h) as u32];
        let rect = sutu_native_engine::PixelRect::new(
            clip([center[0] - 3, center[1] - 3]),
            clip([center[0] + 4, center[1] + 4]),
        )?;
        let selection = PixelSelection::Rect(rect).feathered(size, 2, || false)?;
        owner.set_pixel_selection(worker, owner.state().doc_revision, selection.clone())?;
        let original = owner.state();
        let delta = move_drag(
            owner,
            worker,
            ctx.epoch.get(),
            frame,
            [100., 80.],
            [106., 85.],
        )?;
        let oracle = cpu_one_move(&before, size, selection.clone(), delta)?;
        let final_selection = match cmd {
            CanvasCommand::Deselect => PixelSelection::Unrestricted,
            CanvasCommand::SelectAll => PixelSelection::select_all(size),
            CanvasCommand::InvertSelection => oracle.pixel_selection().shape.inverted(size)?,
            _ => unreachable!(),
        };
        command(owner, worker, cmd)?;
        let rev = original.doc_revision + 1;
        wait_frame(ctx, rx, owner, worker, |o| {
            o.state().doc_revision == rev
                && o.submitted()
                    .is_some_and(|f| f.revision == rev && f.preview.is_none())
        })?;
        let root = owner.snapshot();
        let pixels = worker.readback_layer_for_validation(root.for_layer(layer)?)?;
        let (alpha, pm) = compare_soft(&pixels, &oracle.rgba8(pixels.len())?)?;
        if root.pixel_selection().shape != final_selection
            || owner.state().undo != original.undo + 1
        {
            return Err(format!("Move {cmd:?} final selection/history differs").into());
        }
        if worker
            .readback_layer_for_validation(root.for_layer(upper)?)?
            .iter()
            .any(|&v| v != 0)
        {
            return Err("Move selection shortcut touched inactive layer".into());
        }
        command(owner, worker, CanvasCommand::Undo)?;
        wait_frame(ctx, rx, owner, worker, |o| {
            o.state().doc_revision == rev + 1
        })?;
        if owner.snapshot().pixel_selection().shape != selection
            || worker.readback_layer_for_validation(owner.snapshot().for_layer(layer)?)? != before
        {
            return Err("one Undo did not restore selected pixels and original mask".into());
        }
        command(owner, worker, CanvasCommand::Redo)?;
        wait_frame(ctx, rx, owner, worker, |o| {
            o.state().doc_revision == rev + 2
        })?;
        if owner.snapshot().pixel_selection().shape != final_selection
            || worker.readback_layer_for_validation(owner.snapshot().for_layer(layer)?)? != pixels
        {
            return Err("Redo did not restore anchored pixels and final selection".into());
        }
        println!("PASS hidden Move {cmd:?} one history step, alpha delta {alpha}, premul {pm}, final coverage exact, undo/redo exact");
        center = [center[0] + delta[0], center[1] + delta[1]];
        before = pixels;
    }
    let rect = sutu_native_engine::PixelRect::new(
        [(center[0] - 3).max(0) as u32, (center[1] - 3).max(0) as u32],
        [(center[0] + 4).min(w) as u32, (center[1] + 4).min(h) as u32],
    )?;
    let selection = PixelSelection::Rect(rect).feathered(size, 2, || false)?;
    owner.set_pixel_selection(worker, owner.state().doc_revision, selection.clone())?;
    let original = owner.state();
    let delta = move_drag(
        owner,
        worker,
        ctx.epoch.get(),
        105,
        [100., 80.],
        [108., 85.],
    )?;
    let oracle = cpu_one_move(&before, size, selection.clone(), delta)?;
    command(owner, worker, CanvasCommand::Undo)?;
    let rev = original.doc_revision + 2;
    wait_frame(ctx, rx, owner, worker, |o| {
        o.state().doc_revision == rev
            && o.durability().committed == rev
            && o.submitted()
                .is_some_and(|f| f.revision == rev && f.preview.is_none())
    })?;
    if owner.state().undo != original.undo
        || owner.state().redo != 1
        || owner.snapshot().pixel_selection().shape != selection
        || worker.readback_layer_for_validation(owner.snapshot().for_layer(layer)?)? != before
    {
        return Err("floating Ctrl+Z reversed an older edit or lost redo".into());
    }
    command(owner, worker, CanvasCommand::Redo)?;
    wait_frame(ctx, rx, owner, worker, |o| {
        o.state().doc_revision == rev + 1 && o.durability().committed == rev + 1
    })?;
    let root = owner.snapshot();
    let moved = worker.readback_layer_for_validation(root.for_layer(layer)?)?;
    let (alpha, pm) = compare_soft(&moved, &oracle.rgba8(moved.len())?)?;
    if root.pixel_selection().shape != oracle.pixel_selection().shape
        || owner.state().undo != original.undo + 1
    {
        return Err("floating Move redo did not restore exact coverage".into());
    }
    println!("PASS hidden floating Ctrl+Z commits and undoes exactly this Move (durability advances both revisions), redo restores alpha delta {alpha}, premul {pm}, exact mask");
    let before_switch = owner.state();
    let delta = move_drag(
        owner,
        worker,
        ctx.epoch.get(),
        110,
        [100., 80.],
        [106., 85.],
    )?;
    let oracle = cpu_one_move(&moved, size, root.pixel_selection().shape, delta)?;
    let state = owner.state();
    let request = crate::PanelRequest {
        document: state.document,
        panel_lease: state.panel_lease,
        request_id: 2,
        action: crate::PanelAction::LayerSelect {
            expected_doc_revision: state.doc_revision,
            expected_layer_view_revision: state.layer_view_revision,
            layer: upper.get(),
        },
    };
    if !matches!(
        owner.panel(worker, request)?,
        crate::PanelReply::Accepted { .. }
    ) || owner.state().active_layer != layer.get()
    {
        return Err("layer selection happened before frozen Move commit".into());
    }
    owner.retire_panel_tools(worker)?;
    owner.attach_panel()?;
    let revision = before_switch.doc_revision + 1;
    wait_frame(ctx, rx, owner, worker, |o| {
        o.state().doc_revision == revision
            && o.state().active_layer == upper.get()
            && o.submitted()
                .is_some_and(|f| f.revision == revision && f.preview.is_none())
    })?;
    let root = owner.snapshot();
    let pixels = worker.readback_layer_for_validation(root.for_layer(layer)?)?;
    let (alpha, pm) = compare_soft(&pixels, &oracle.rgba8(pixels.len())?)?;
    if root.pixel_selection().shape != oracle.pixel_selection().shape
        || owner.state().undo != before_switch.undo + 1
        || owner.state().layer_view_revision != before_switch.layer_view_revision + 1
        || worker
            .readback_layer_for_validation(root.for_layer(upper)?)?
            .iter()
            .any(|&v| v != 0)
    {
        return Err("switch layer redirected Move or modified new target".into());
    }
    println!("PASS hidden floating Move anchors old layer before panel row selection/new active layer; panel reconnect preserves accepted intent; alpha {alpha} premul {pm} coverage exact, upper blank");
    Ok(())
}

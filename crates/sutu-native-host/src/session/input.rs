//! Owner admission of native input: no rendering, UI, or blocking work.
use super::*;
use crate::{ingress::ContactBlock, CaptureTool, Route};

impl<T: TileData> HostSession<T> {
    /// Only admission and document sequencing happen on the owner. This never waits
    /// for an executor, and the OS message callback does not enter this method.
    pub fn admit_input(
        &mut self,
        generation: u64,
        event: NativeTabletEventV3,
        viewport: Viewport,
    ) -> Result<Option<RequestId>, HostError> {
        self.admit_input_scoped(generation, event, viewport, true)
    }

    pub(crate) fn admit_input_scoped(
        &mut self,
        generation: u64,
        event: NativeTabletEventV3,
        viewport: Viewport,
        allow_new_contact: bool,
    ) -> Result<Option<RequestId>, HostError> {
        if self.engine.requires_recovery() {
            return Err(HostError::Engine(EngineError::DeviceLost));
        }
        let snap = self.engine.snapshot();
        let rectangle = self.tool == CanvasTool::RectangleSelect;
        let lasso = self.tool == CanvasTool::LassoSelect;
        let gradient = self.tool == CanvasTool::Gradient;
        let pick = self.tool == CanvasTool::Eyedropper || self.pick_modifier();
        let down = event.phase == sutu_input::types::InputPhaseV3::Down;
        let capture_ids = (event.stroke_id, event.seq);
        let screen = [event.x_px, event.y_px];
        let transforming = self.transform.is_some();
        let moving = self.tool == CanvasTool::Move && (!transforming || self.moving_transform());
        let move_layer_pick =
            moving && !transforming && self.move_tool.control && down && !self.pan_modifier;
        let move_start = if moving
            && !self.pan_modifier
            && down
            && self.accepts_move_down()
            && !self.move_tool.control
            && !self.layer_pick_pending()
        {
            viewport.unbounded_document_point(&event).ok()
        } else {
            None
        };
        let recipe = if !transforming && gradient && down && !self.pan_modifier && !pick {
            Some(self.gradient_recipe()?)
        } else {
            None
        };
        let transform_start = if transforming && !moving && !self.pan_modifier && down {
            viewport
                .unbounded_document_point(&event)
                .ok()
                .and_then(|p| self.transform_hit(p).map(|h| (h, p)))
        } else {
            None
        };
        let tool = if self.pan_modifier {
            CaptureTool::Pan
        } else if move_layer_pick {
            CaptureTool::Pick
        } else if transforming || moving {
            CaptureTool::Transform
        } else if pick {
            CaptureTool::Pick
        } else if lasso {
            CaptureTool::Lasso
        } else if gradient {
            CaptureTool::Gradient(recipe.as_ref(), self.gradient.snap)
        } else if rectangle {
            CaptureTool::Rectangle
        } else {
            CaptureTool::Paint(self.brush.active())
        };
        let scoped_tool =
            transforming || moving || self.pan_modifier || rectangle || lasso || pick || gradient;
        let inside_round_down = !down
            || !matches!(tool, CaptureTool::Paint(Brush::Round(_)))
            || viewport.contains_document(&event, snap.size());
        let block = if self.feather.running() {
            Some(ContactBlock::SelectionFeather)
        } else if self.curves.is_some() || self.pressure_session.is_some() {
            Some(ContactBlock::CurvesModal)
        } else if !allow_new_contact {
            Some(ContactBlock::OutsideClient)
        } else if !self.pan_modifier
            && down
            && ((moving && !move_layer_pick && move_start.is_none())
                || (transforming && !moving && transform_start.is_none()))
        {
            Some(ContactBlock::TransformModal)
        } else if !inside_round_down {
            Some(ContactBlock::OutsideDocument)
        } else if !self.layer_editable
            && (transforming
                || (moving && !move_layer_pick)
                || !scoped_tool
                || (gradient && !self.pan_modifier && !pick))
        {
            Some(ContactBlock::LayerNotEditable)
        } else if (scoped_tool && self.engine.queue_len() != 0)
            || (!scoped_tool && self.engine.has_pending_discrete())
        {
            Some(ContactBlock::EditQueueBusy)
        } else {
            None
        };
        let trace = crate::input_diagnostics::Edge::begin(&event, self.engine.queue_len(), block);
        let routed = self.ingress.route(
            generation,
            event,
            viewport,
            snap.size(),
            tool,
            block.is_none(),
        );
        if let Some(trace) = trace {
            trace.end(&routed);
        }
        let route = match routed {
            Ok(route) => route,
            Err(error) => {
                self.cancel_transform_drag().map_err(HostError::Input)?;
                self.selection_modes.cancel();
                self.pick.clear();
                self.cursor_screen = None;
                return Err(HostError::Input(error));
            }
        };
        if !matches!(route, Route::Ignored) {
            self.cursor_screen = screen.into_iter().all(f32::is_finite).then_some(screen);
        }
        if down && matches!(route, Route::Buffered) {
            if matches!(tool, CaptureTool::Rectangle | CaptureTool::Lasso) {
                self.selection_modes.begin();
            }
            if let Some(p) = move_start {
                self.begin_move_capture(p);
            }
            if let Some((handle, p)) = transform_start {
                self.begin_transform_drag(handle, p);
            }
            self.pick.clear();
        }
        let stroke = match route {
            Route::Finished(stroke) => stroke,
            Route::GradientFinished(fill) => return self.finish_gradient(fill),
            Route::PickPoint(point) => {
                if self.tool != CanvasTool::Move || move_layer_pick {
                    self.record_pick(generation, viewport.revision, capture_ids, point);
                }
                return Ok(None);
            }
            Route::TransformMoved { position, finished } => {
                if moving || self.move_tool.pending() {
                    return Ok(self.advance_move_capture(position, finished));
                }
                self.advance_transform_drag(position, finished);
                return Ok(None);
            }
            Route::PanMoved(delta) => {
                for (i, d) in delta.into_iter().enumerate() {
                    self.pan_delta[i] += d;
                }
                return Ok(None);
            }
            Route::LassoFinished(points) => {
                let shape = match sutu_native_engine::polygon_selection(snap.size(), &points) {
                    Ok(shape) => shape,
                    Err(error) => {
                        self.selection_modes.cancel();
                        return Err(HostError::Engine(error));
                    }
                };
                self.finish_selection_shape(&snap, shape)?;
                return Ok(None);
            }
            Route::SelectionFinished(shape) => {
                self.finish_selection_shape(&snap, shape)?;
                return Ok(None);
            }
            _ => return Ok(None),
        };
        let id = self.next_edit;
        self.next_edit = id
            .checked_add(1)
            .ok_or(HostError::Engine(EngineError::IdentityExhausted))?;
        self.engine
            .submit_local(id, snap.revision(), stroke.stroke)
            .map_err(HostError::Engine)?;
        Ok(Some(id))
    }
}

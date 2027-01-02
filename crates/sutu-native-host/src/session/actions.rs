//! Versioned UI/local command dispatch; modal tool state remains owner-local.
use super::{move_tool::MoveFollowUp, *};
use sutu_native_engine::{transform::TransformSelection, LayerEdit};
use sutu_native_protocol::PanelLayerEdit;
impl<T: TileData> HostSession<T> {
    pub(super) fn apply(&mut self, action: PanelAction) -> Result<(), PanelError> {
        if self.move_follow_up.is_some()
            && !matches!(
                &action,
                PanelAction::Inspect | PanelAction::LayerPage { .. }
            )
        {
            return Err(PanelError::Busy);
        }
        if self.feather.running()
            && !matches!(
                &action,
                PanelAction::Inspect | PanelAction::CancelSelectionFeather { .. }
            )
        {
            return Err(PanelError::Busy);
        }
        if self.pressure_session.is_some()
            && !matches!(
                &action,
                PanelAction::Inspect | PanelAction::FinishPressureCurve { .. }
            )
        {
            return Err(PanelError::Busy);
        }
        if self.curves.is_some()
            && !matches!(
                &action,
                PanelAction::Inspect
                    | PanelAction::UpdateCurves { .. }
                    | PanelAction::FinishCurves { .. }
            )
        {
            return Err(PanelError::Busy);
        }
        if self.transform.is_some()
            && !matches!(
                &action,
                PanelAction::Inspect
                    | PanelAction::UpdateTransform { .. }
                    | PanelAction::FinishTransform { .. }
            )
            && !(self.idle_floating_move()
                && matches!(
                    &action,
                    PanelAction::SetTool { .. }
                        | PanelAction::BeginTransform { .. }
                        | PanelAction::SelectAll { .. }
                        | PanelAction::InvertSelection { .. }
                        | PanelAction::Deselect { .. }
                        | PanelAction::Undo { .. }
                        | PanelAction::Redo { .. }
                        | PanelAction::LayerPage { .. }
                        | PanelAction::LayerSelect { .. }
                ))
        {
            return Err(PanelError::Busy);
        }
        let is_undo = matches!(action, PanelAction::Undo { .. });
        match action {
            PanelAction::Inspect => Ok(()),
            PanelAction::BeginTransform {
                expected_doc_revision,
                layer,
            } => self.begin_transform(expected_doc_revision, layer),
            PanelAction::UpdateTransform {
                session,
                expected_sequence,
                settings,
            } => {
                if self.transform_drag_active() {
                    Err(PanelError::Busy)
                } else {
                    self.update_transform(session, expected_sequence, settings)
                }
            }
            PanelAction::FinishTransform {
                session,
                expected_sequence,
                apply,
            } => self.finish_transform(session, expected_sequence, apply),
            PanelAction::BeginPressureCurve {
                expected_config_revision,
            } => self.begin_pressure(expected_config_revision),
            PanelAction::FinishPressureCurve {
                session,
                expected_config_revision,
                points,
            } => self.finish_pressure(session, expected_config_revision, points),
            PanelAction::BeginCurves {
                expected_doc_revision,
                layer,
            } => self.begin_curves(expected_doc_revision, layer),
            PanelAction::UpdateCurves {
                session,
                expected_sequence,
                points,
                preview,
            } => self.update_curves(session, expected_sequence, points, preview),
            PanelAction::FinishCurves {
                session,
                expected_sequence,
                apply,
            } => self.finish_curves(session, expected_sequence, apply),
            PanelAction::SetGradient {
                expected_config_revision,
                settings,
            } => self.set_gradient(expected_config_revision, settings),
            PanelAction::SetTool {
                expected_config_revision,
                tool,
            } => {
                if self.idle_floating_move() {
                    self.switch_from_floating_move(expected_config_revision, tool)
                } else {
                    self.set_tool(expected_config_revision, tool)
                }
            }
            PanelAction::SetEyedropperSize {
                expected_config_revision,
                sample_size,
            } => self.set_pick_size(expected_config_revision, sample_size),
            PanelAction::FeatherSelection {
                expected_doc_revision,
                expected_selection_revision,
                radius,
            } => self.begin_selection_feather(
                expected_doc_revision,
                expected_selection_revision,
                radius,
            ),
            PanelAction::CancelSelectionFeather {
                expected_config_revision,
            } => self.cancel_selection_feather_request(expected_config_revision),
            PanelAction::SelectAll {
                expected_doc_revision,
                expected_selection_revision,
            } => {
                if self.idle_floating_move() {
                    self.anchor_floating_selection(
                        expected_doc_revision,
                        expected_selection_revision,
                        TransformSelection::SelectAll,
                    )
                } else {
                    self.select_all_or_invert(
                        expected_doc_revision,
                        expected_selection_revision,
                        false,
                    )
                }
            }
            PanelAction::InvertSelection {
                expected_doc_revision,
                expected_selection_revision,
            } => {
                if self.idle_floating_move() {
                    self.anchor_floating_selection(
                        expected_doc_revision,
                        expected_selection_revision,
                        TransformSelection::Invert,
                    )
                } else {
                    self.select_all_or_invert(
                        expected_doc_revision,
                        expected_selection_revision,
                        true,
                    )
                }
            }
            PanelAction::Deselect {
                expected_doc_revision,
                expected_selection_revision,
            } => {
                if self.idle_floating_move() {
                    return self.anchor_floating_selection(
                        expected_doc_revision,
                        expected_selection_revision,
                        TransformSelection::Deselect,
                    );
                }
                if self.snapshot().pixel_selection().revision != expected_selection_revision {
                    return Err(PanelError::RevisionConflict);
                }
                self.set_pixel_selection(expected_doc_revision, PixelSelection::Unrestricted)
                    .map_err(host_panel_error)?;
                Ok(())
            }
            PanelAction::DeleteSelection {
                expected_doc_revision,
                expected_selection_revision,
                layer,
            } => {
                let layer = LayerId::from_raw(layer).map_err(layer_error)?;
                self.admit_delete_selection(
                    expected_doc_revision,
                    layer,
                    expected_selection_revision,
                )
                .map_err(host_panel_error)?;
                Ok(())
            }
            PanelAction::SetBrushSize {
                expected_config_revision,
                diameter,
            } => self.set_brush_size(expected_config_revision, diameter),
            PanelAction::RequestBrushTip {
                expected_config_revision,
            } => self.request_brush_tip(expected_config_revision),
            PanelAction::ResetBrushTip {
                expected_config_revision,
            } => self.reset_brush_tip(expected_config_revision),
            PanelAction::EditRoundBrush {
                expected_config_revision,
                edit,
            } => self.edit_round_brush(expected_config_revision, edit),
            PanelAction::Undo {
                expected_doc_revision,
            }
            | PanelAction::Redo {
                expected_doc_revision,
            } => {
                if expected_doc_revision != self.engine.snapshot().revision() {
                    return Err(PanelError::RevisionConflict);
                }
                if self.ingress.held() || self.engine.queue_len() != 0 {
                    return Err(PanelError::Busy);
                }
                if self.idle_floating_move() {
                    return self.anchor_floating_then(is_undo.then_some(MoveFollowUp::Undo));
                }
                self.history_step(is_undo)
            }
            PanelAction::LayerPage {
                expected_doc_revision,
                expected_layer_view_revision,
                start,
            } => {
                self.check_layer_request(
                    expected_doc_revision,
                    expected_layer_view_revision,
                    false,
                )?;
                if start >= self.engine.snapshot().layer_count() || start % LAYER_PAGE_SIZE != 0 {
                    return Err(PanelError::Rejected);
                }
                if start != self.layer_page_start {
                    self.layer_view_revision = self.bump_layer_view()?;
                    self.layer_page_start = start;
                    self.refresh_layer_page();
                }
                Ok(())
            }
            PanelAction::LayerAdd {
                expected_doc_revision,
                expected_layer_view_revision,
                name,
            } => {
                self.check_layer_request(
                    expected_doc_revision,
                    expected_layer_view_revision,
                    true,
                )?;
                let next = self.bump_layer_view()?;
                self.engine.add_raster_layer(name).map_err(layer_error)?;
                self.layer_view_revision = next;
                self.layer_page_start = self.active_page();
                self.refresh_layer_page();
                Ok(())
            }
            PanelAction::LayerSelect {
                expected_doc_revision,
                expected_layer_view_revision,
                layer,
            } => {
                self.check_layer_request(
                    expected_doc_revision,
                    expected_layer_view_revision,
                    true,
                )?;
                let layer = LayerId::from_raw(layer).map_err(layer_error)?;
                if self.idle_floating_move() && layer != self.snapshot().layer_id() {
                    // Validate the destination and view budget before accepting
                    // the Move. Only its matching GPU result may switch layers.
                    self.snapshot().for_layer(layer).map_err(layer_error)?;
                    self.bump_layer_view()?;
                    return self.anchor_floating_then(Some(MoveFollowUp::SelectLayer(layer)));
                }
                self.select_layer_owner(layer).map(|_| ())
            }
            PanelAction::LayerEdit {
                expected_doc_revision,
                expected_layer_view_revision,
                layer,
                edit,
            } => {
                self.check_layer_request(
                    expected_doc_revision,
                    expected_layer_view_revision,
                    true,
                )?;
                let layer = LayerId::from_raw(layer).map_err(layer_error)?;
                let next = self.bump_layer_view()?;
                let active_before = (self.engine.snapshot().layer_id(), self.active_page());
                let edit = match edit {
                    PanelLayerEdit::Rename { name } => LayerEdit::Rename(name),
                    PanelLayerEdit::Opacity { value } => LayerEdit::Opacity(value),
                    PanelLayerEdit::Blend { value } => {
                        LayerEdit::Blend(crate::panel::engine_blend(value))
                    }
                    PanelLayerEdit::Visible { value } => LayerEdit::Visible(value),
                    PanelLayerEdit::Locked { value } => LayerEdit::Locked(value),
                    PanelLayerEdit::MoveTo { index } => LayerEdit::MoveTo(index),
                    PanelLayerEdit::Delete => LayerEdit::Delete,
                };
                if self
                    .engine
                    .edit_layer(expected_doc_revision, layer, edit)
                    .map_err(layer_error)?
                {
                    self.layer_view_revision = next;
                    let page = self.active_page();
                    if active_before != (self.engine.snapshot().layer_id(), page) {
                        self.layer_page_start = page;
                    }
                    self.refresh_layer_page();
                }
                Ok(())
            }
        }
    }
    pub(super) fn history_step(&mut self, undo: bool) -> Result<(), PanelError> {
        let active_before = (self.engine.snapshot().layer_id(), self.active_page());
        let result = if undo {
            self.engine.undo()
        } else {
            self.engine.redo()
        };
        result.map_err(|_| PanelError::Rejected)?;
        let page = self.active_page();
        if active_before != (self.engine.snapshot().layer_id(), page) {
            self.layer_page_start = page;
        }
        self.refresh_layer_page();
        Ok(())
    }
}

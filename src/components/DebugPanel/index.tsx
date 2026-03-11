import React from 'react';
import { Bug, X } from 'lucide-react';
import { GeneralTab, GpuTestsTab, ResultsSection } from './sections/DebugPanelSections';
import { useDebugPanelController } from './hooks/useDebugPanelController';
import type { DebugPanelProps } from './types';
import './DebugPanel.css';

export function DebugPanel({ canvas, onClose }: DebugPanelProps) {
  const controller = useDebugPanelController({ canvas });

  return (
    <div className="debug-panel" ref={controller.panelRef} style={controller.panelStyle}>
      <div
        className="debug-panel-header"
        onPointerDown={(e) =>
          controller.dragHandlers.handleDragStart(e, controller.panelRef.current)
        }
        onPointerMove={controller.dragHandlers.handleDragMove}
        onPointerUp={controller.dragHandlers.handleDragEnd}
        onPointerCancel={controller.dragHandlers.handleDragEnd}
      >
        <div className="debug-panel-title">
          <Bug size={18} />
          <span>Debug Panel</span>
        </div>
        <button
          className="debug-close-btn"
          onClick={onClose}
          title={`Close (${controller.sharedState.toggleDebugShortcut})`}
        >
          <X size={16} />
        </button>
      </div>

      <div className="debug-tabs" role="tablist" aria-label="Debug tabs">
        <button
          type="button"
          className={`debug-tab ${controller.sharedState.activeTab === 'gpu-tests' ? 'debug-tab-active' : ''}`}
          role="tab"
          aria-selected={controller.sharedState.activeTab === 'gpu-tests'}
          onClick={() => controller.sharedState.setActiveTab('gpu-tests')}
        >
          GPU Tests
        </button>
        <button
          type="button"
          className={`debug-tab ${controller.sharedState.activeTab === 'general' ? 'debug-tab-active' : ''}`}
          role="tab"
          aria-selected={controller.sharedState.activeTab === 'general'}
          onClick={() => controller.sharedState.setActiveTab('general')}
        >
          General
        </button>
      </div>

      <div
        className="debug-panel-content"
        ref={controller.panelContentScroll.containerRef}
        {...controller.panelContentScroll.events}
      >
        {controller.sharedState.activeTab === 'gpu-tests' && (
          <GpuTestsTab state={controller.sharedState} actions={controller.actions} />
        )}

        {controller.sharedState.runningTest && (
          <div className="debug-progress">
            <div className="debug-progress-label">
              Running: {controller.sharedState.runningTest}
              <span>{Math.round(controller.sharedState.progress * 100)}%</span>
            </div>
            <div className="debug-progress-bar">
              <div
                className="debug-progress-fill"
                style={{ width: `${controller.sharedState.progress * 100}%` }}
              />
            </div>
          </div>
        )}

        {controller.sharedState.activeTab === 'general' && (
          <GeneralTab state={controller.sharedState} actions={controller.actions} />
        )}

        <ResultsSection
          results={controller.sharedState.results}
          expandedResult={controller.sharedState.expandedResult}
          copiedResultIndex={controller.sharedState.copiedResultIndex}
          onToggleExpanded={(index) => {
            controller.sharedState.setExpandedResult((current) =>
              current === index ? null : index
            );
          }}
          onCopyReport={(event, index, result) => {
            void controller.actions.copyResultReport(event, index, result);
          }}
        />
      </div>

      <div
        className="resize-handle"
        onPointerDown={(e) =>
          controller.resizeHandlers.handleResizeStart(e, controller.panelRef.current)
        }
        onPointerMove={controller.resizeHandlers.handleResizeMove}
        onPointerUp={controller.resizeHandlers.handleResizeEnd}
        onPointerCancel={controller.resizeHandlers.handleResizeEnd}
        onMouseDown={(e) =>
          controller.resizeHandlers.handleResizeStart(
            e as unknown as React.PointerEvent,
            controller.panelRef.current
          )
        }
        onMouseMove={(e) =>
          controller.resizeHandlers.handleResizeMove(e as unknown as React.PointerEvent)
        }
        onMouseUp={(e) =>
          controller.resizeHandlers.handleResizeEnd(e as unknown as React.PointerEvent)
        }
      />

      <div className="debug-panel-footer">
        <span className="debug-hint">{`Press ${controller.sharedState.toggleDebugShortcut} to toggle`}</span>
      </div>
    </div>
  );
}

export default DebugPanel;

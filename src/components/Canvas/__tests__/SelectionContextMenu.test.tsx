import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { SelectionContextMenu } from '../SelectionContextMenu';
import { useSelectionStore } from '@/stores/selection';

const { executeCommandById } = vi.hoisted(() => ({
  executeCommandById: vi.fn(() => true),
}));

vi.mock('@/commands/runtime', () => ({
  executeCommandById,
}));

describe('SelectionContextMenu', () => {
  beforeEach(() => {
    executeCommandById.mockClear();
    useSelectionStore.setState({ showMarchingAnts: true });
  });

  it('runs selection commands and closes after click', () => {
    const onClose = vi.fn();

    render(<SelectionContextMenu open x={120} y={80} canDeselect canCancel onClose={onClose} />);

    fireEvent.click(screen.getByRole('button', { name: /select all/i }));
    expect(executeCommandById).toHaveBeenCalledWith('selection.selectAll');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('opens feather selection through the unified command and closes the menu', () => {
    const onClose = vi.fn();
    render(<SelectionContextMenu open x={120} y={80} canDeselect canCancel onClose={onClose} />);

    fireEvent.click(screen.getByRole('button', { name: /feather selection/i }));

    expect(executeCommandById).toHaveBeenCalledWith('selection.feather');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('runs hide selection action when marching ants are visible', () => {
    const onClose = vi.fn();

    render(<SelectionContextMenu open x={120} y={80} canDeselect canCancel onClose={onClose} />);

    fireEvent.click(screen.getByRole('button', { name: /hide selection/i }));
    expect(executeCommandById).toHaveBeenCalledWith('selection.toggleMarchingAnts');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows show selection action when marching ants are hidden', () => {
    useSelectionStore.setState({ showMarchingAnts: false });

    render(<SelectionContextMenu open x={120} y={80} canDeselect canCancel onClose={vi.fn()} />);

    expect(screen.getByRole('button', { name: /show selection/i })).toBeInTheDocument();
  });

  it('hides selection-only actions and keeps Free Transform enabled without a selection', () => {
    render(
      <SelectionContextMenu
        open
        x={120}
        y={80}
        canDeselect={false}
        canCancel={false}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByRole('button', { name: /free transform/i })).toBeEnabled();
    expect(screen.getByRole('button', { name: /select all/i })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /deselect/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /hide selection/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /cancel selection/i })).not.toBeInTheDocument();
  });
});

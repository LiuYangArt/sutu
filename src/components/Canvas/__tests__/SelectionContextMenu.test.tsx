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

    render(
      <SelectionContextMenu
        open
        x={120}
        y={80}
        canFreeTransform
        canDeselect
        canCancel
        onClose={onClose}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /select all/i }));
    expect(executeCommandById).toHaveBeenCalledWith('selection.selectAll');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('runs hide selection action when marching ants are visible', () => {
    const onClose = vi.fn();

    render(
      <SelectionContextMenu
        open
        x={120}
        y={80}
        canFreeTransform
        canDeselect
        canCancel
        onClose={onClose}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /hide selection/i }));
    expect(executeCommandById).toHaveBeenCalledWith('selection.toggleMarchingAnts');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows show selection action when marching ants are hidden', () => {
    useSelectionStore.setState({ showMarchingAnts: false });

    render(
      <SelectionContextMenu
        open
        x={120}
        y={80}
        canFreeTransform
        canDeselect
        canCancel
        onClose={vi.fn()}
      />
    );

    expect(screen.getByRole('button', { name: /show selection/i })).toBeInTheDocument();
  });

  it('disables commands that require an existing selection', () => {
    render(
      <SelectionContextMenu
        open
        x={120}
        y={80}
        canFreeTransform={false}
        canDeselect={false}
        canCancel={false}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByRole('button', { name: /free transform/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /deselect/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /hide selection/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /cancel selection/i })).toBeDisabled();
  });
});

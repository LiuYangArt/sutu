import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { SchemaPanel } from '../../packages/ui-kit';
import { luminanceTable, parseDisplayCube } from '../../packages/engine/displayLut';
import { pngColorInfo } from '../../packages/engine/pngColor';
it.each([17, 33, 65] as const)(
  'bakes a unit-domain %i cube with black and white endpoints',
  (edge) => {
    const t = luminanceTable(edge);
    expect(t.rgba).toHaveLength(edge ** 3 * 4);
    expect([...t.rgba.slice(0, 4)]).toEqual([0, 0, 0, 15360]);
    expect([...t.rgba.slice(-4)]).toEqual(Array(4).fill(15360));
  }
);
it('loads red-fastest RGB binary16 and rejects malformed or unbounded cubes', () => {
  const src =
    'TITLE "card"\r\nLUT_3D_SIZE 17\nDOMAIN_MIN 0 0 0\nDOMAIN_MAX 1 1 1\n0 0 0\n0.0625 0 0\n' +
    '1 0.5 0\n'.repeat(4911);
  expect([...parseDisplayCube(src).rgba.slice(4, 12)]).toEqual([
    11264, 0, 0, 15360, 15360, 14336, 0, 15360,
  ]);
  for (const s of [
    src.replace('17', '16'),
    src.replace('1 1 1', '2 1 1'),
    src + '0 0 0',
    src.slice(0, -9),
    src.replace('0.0625', 'NaN'),
    src.replace('0.0625', '1.1'),
  ])
    expect(() => parseDisplayCube(s)).toThrow();
});
it('reports ICC and 16-bit quantization before placement without claiming conversion', () => {
  const data = new Uint8Array(57);
  data.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
  data.set([73, 72, 68, 82], 12);
  data.set([105, 67, 67, 80], 37);
  data.set([73, 68, 65, 84], 49);
  data[24] = 16;
  expect(pngColorInfo(data)).toMatchObject({ depth: 16, profile: 'icc', requiresNotice: true });
  data[33] = 255;
  expect(() => pngColorInfo(data)).toThrow('INVALID_PNG');
});
it('preserves numeric focus and precision, linked state, cancel and busy semantics', () => {
  const submit = vi.fn(),
    cancel = vi.fn();
  const panel = (busy: boolean) => (
    <SchemaPanel
      busy={busy}
      fields={[
        { id: 'a', label: 'Opacity', min: 0, max: 1, step: 0.001, initial: 0.5 },
        { id: 'b', label: 'Size', min: 0, max: 100, step: 1, initial: 9, enabledBy: 'a' },
      ]}
      submit={submit}
      cancel={cancel}
      applyLabel="Apply"
      cancelLabel="Cancel"
      error={busy ? 'Busy' : undefined}
    />
  );
  const ui = render(panel(false));
  function enter(value: string, key: string) {
    fireEvent.click(screen.getByTitle('Opacity'));
    const box = screen.getByRole('textbox');
    expect(document.activeElement).toBe(box);
    fireEvent.change(box, { target: { value } });
    fireEvent.keyDown(box, { key });
  }
  enter('0', 'Enter');
  expect((screen.getByLabelText('Size') as HTMLInputElement).disabled).toBe(true);
  enter('.875', 'Enter');
  enter('.1', 'Escape');
  fireEvent.click(screen.getByText('Apply'));
  expect(submit).toHaveBeenCalledWith({ a: 0.875, b: 9 });
  ui.rerender(panel(true));
  fireEvent.click(screen.getByText('Apply'));
  expect(submit).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('alert').textContent).toBe('Busy');
  fireEvent.click(screen.getByText('Cancel'));
  expect(cancel).toHaveBeenCalledOnce();
});

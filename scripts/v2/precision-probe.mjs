// Vite dev probe only. This runs on the two analytic brushes of the synthetic tile fixture.
export function precisionProbe(mode, synthetic, firstTile) {
  if (!mode) return;
  if (!synthetic || !firstTile || !['primary', 'secondary', 'both'].includes(mode))
    throw Error('Precision probe requires --first-tile and primary, secondary or both');
  return (code, id) => {
    const primary = id.endsWith('/computeBrush.wgsl?raw');
    const secondary = id.endsWith('/computeDualMask.wgsl?raw');
    if (
      (!primary && !secondary) ||
      (primary && mode === 'secondary') ||
      (secondary && mode === 'primary')
    )
      return;
    const call = primary
      ? 'color = alpha_darken_blend(color, dab_color, src_alpha, ceiling);'
      : 'mask_value = alpha_darken_mask(mask_value, mask);';
    const v = primary ? 'color.a' : 'mask_value';
    if (code.split(call).length !== 2) throw Error('Precision probe shader drift');
    console.log('Precision probe', mode, primary ? 'primary' : 'secondary');
    return code.replace(
      call,
      call + ' ' + v + ' = unpack2x16float(pack2x16float(vec2<f32>(' + v + ', 0.0))).x;'
    );
  };
}

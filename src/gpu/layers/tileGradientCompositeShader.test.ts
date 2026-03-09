import { describe, expect, it } from 'vitest';
import gradientShaderSource from '../shaders/tileGradientComposite.wgsl?raw';
import layerShaderSource from '../shaders/tileLayerBlend.wgsl?raw';

function extractFunction(source: string, name: string): string {
  const match = source.match(new RegExp(`fn ${name}\\([\\s\\S]*?\\n\\}`, 'm'));
  if (!match) {
    throw new Error(`Failed to locate function ${name}`);
  }
  return match[0].replace(/\r\n/g, '\n').trim();
}

describe('tileGradientComposite shader blend parity', () => {
  it('keeps blend_rgb implementation identical to tileLayerBlend', () => {
    expect(extractFunction(gradientShaderSource, 'blend_rgb')).toBe(
      extractFunction(layerShaderSource, 'blend_rgb')
    );
  });

  it('uses the same dissolve alpha modulation as tileLayerBlend', () => {
    expect(gradientShaderSource).toContain(
      'src_alpha = clamp(channel_overlay(src_alpha, noise), 0.0, 1.0);'
    );
    expect(layerShaderSource).toContain(
      'src_alpha = clamp(channel_overlay(src_alpha, noise), 0.0, 1.0);'
    );
    expect(gradientShaderSource).not.toContain('src_alpha = select(0.0, 1.0, noise < src_alpha);');
  });
});

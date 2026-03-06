import { describe, expect, it } from 'vitest';
import { coerceBrushLibrarySnapshot } from '@/stores/brushLibraryShared';

describe('brushLibraryShared snapshot coercion', () => {
  it('flattens nested wasm preset and tip records into the frontend snapshot contract', () => {
    const coerced = coerceBrushLibrarySnapshot({
      presets: [
        {
          preset: {
            id: 'preset-1',
            sourceUuid: 'preset-source-1',
            name: 'Imported Preset',
            diameter: 42,
            spacing: 20,
            hardness: 75,
            angle: 15,
            roundness: 90,
            hasTexture: true,
            isComputed: false,
            textureWidth: 32,
            textureHeight: 16,
            sizePressure: true,
            opacityPressure: false,
          },
          tipId: 'tip-1',
          group: 'Imported',
          source: 'example.abr',
          contentHash: 'preset-hash-1',
        },
      ],
      tips: [
        {
          tip: {
            id: 'tip-1',
            sourceUuid: 'tip-source-1',
            name: 'Imported Tip',
            diameter: 42,
            spacing: 20,
            hardness: 75,
            angle: 15,
            roundness: 90,
            hasTexture: true,
            isComputed: false,
            textureWidth: 32,
            textureHeight: 16,
            sizePressure: true,
            opacityPressure: false,
          },
          source: 'example.abr',
          contentHash: 'tip-hash-1',
        },
      ],
      groups: [
        {
          name: 'Imported',
          preset_ids: ['preset-1'],
        },
      ],
    });

    expect(coerced).toEqual({
      presets: [
        {
          id: 'preset-1',
          sourceUuid: 'preset-source-1',
          name: 'Imported Preset',
          diameter: 42,
          spacing: 20,
          hardness: 75,
          angle: 15,
          roundness: 90,
          hasTexture: true,
          isComputed: false,
          textureWidth: 32,
          textureHeight: 16,
          sizePressure: true,
          opacityPressure: false,
          tipId: 'tip-1',
          group: 'Imported',
          source: 'example.abr',
          contentHash: 'preset-hash-1',
        },
      ],
      tips: [
        {
          id: 'tip-1',
          sourceUuid: 'tip-source-1',
          name: 'Imported Tip',
          diameter: 42,
          spacing: 20,
          hardness: 75,
          angle: 15,
          roundness: 90,
          hasTexture: true,
          isComputed: false,
          textureWidth: 32,
          textureHeight: 16,
          sizePressure: true,
          opacityPressure: false,
          source: 'example.abr',
          contentHash: 'tip-hash-1',
        },
      ],
      groups: [
        {
          name: 'Imported',
          presetIds: ['preset-1'],
        },
      ],
    });
  });

  it('returns null when a snapshot entry is missing required brush fields', () => {
    const coerced = coerceBrushLibrarySnapshot({
      presets: [{ preset: { id: 'preset-1', name: 'Broken Preset' } }],
      tips: [],
      groups: [],
    });

    expect(coerced).toBeNull();
  });

  it('stabilizes duplicate-name preset and tip ordering by id', () => {
    const coerced = coerceBrushLibrarySnapshot({
      presets: [
        {
          id: 'preset-b',
          sourceUuid: 'preset-b',
          name: 'Same Name',
          diameter: 42,
          spacing: 20,
          hardness: 75,
          angle: 15,
          roundness: 90,
          hasTexture: true,
          isComputed: false,
          textureWidth: 32,
          textureHeight: 16,
          sizePressure: true,
          opacityPressure: false,
          tipId: 'tip-b',
          group: 'Imported',
          source: 'example.abr',
          contentHash: 'preset-hash-b',
        },
        {
          id: 'preset-a',
          sourceUuid: 'preset-a',
          name: 'Same Name',
          diameter: 42,
          spacing: 20,
          hardness: 75,
          angle: 15,
          roundness: 90,
          hasTexture: true,
          isComputed: false,
          textureWidth: 32,
          textureHeight: 16,
          sizePressure: true,
          opacityPressure: false,
          tipId: 'tip-a',
          group: 'Imported',
          source: 'example.abr',
          contentHash: 'preset-hash-a',
        },
      ],
      tips: [
        {
          id: 'tip-b',
          sourceUuid: 'tip-b',
          name: 'Same Tip',
          diameter: 42,
          spacing: 20,
          hardness: 75,
          angle: 15,
          roundness: 90,
          hasTexture: true,
          isComputed: false,
          textureWidth: 32,
          textureHeight: 16,
          sizePressure: true,
          opacityPressure: false,
          source: 'example.abr',
          contentHash: 'tip-hash-b',
        },
        {
          id: 'tip-a',
          sourceUuid: 'tip-a',
          name: 'Same Tip',
          diameter: 42,
          spacing: 20,
          hardness: 75,
          angle: 15,
          roundness: 90,
          hasTexture: true,
          isComputed: false,
          textureWidth: 32,
          textureHeight: 16,
          sizePressure: true,
          opacityPressure: false,
          source: 'example.abr',
          contentHash: 'tip-hash-a',
        },
      ],
      groups: [
        {
          name: 'Imported',
          presetIds: ['preset-b', 'preset-a'],
        },
      ],
    });

    expect(coerced?.presets.map((preset) => preset.id)).toEqual(['preset-a', 'preset-b']);
    expect(coerced?.tips.map((tip) => tip.id)).toEqual(['tip-a', 'tip-b']);
    expect(coerced?.groups).toEqual([{ name: 'Imported', presetIds: ['preset-b', 'preset-a'] }]);
  });
});

import { beforeEach, describe, expect, it } from 'vitest';
import { getCommandDefinitionById } from '@/commands/registry';
import {
  evaluateCommandAvailability,
  readRecentCommandIds,
  recordRecentCommandId,
  scoreFuzzyMatch,
} from '../commandRanking';

describe('commandRanking', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('marks selection and artboard commands unavailable outside their active context', () => {
    const feather = getCommandDefinitionById('selection.feather')!;
    const artboardNew = getCommandDefinitionById('artboard.newCanvas')!;
    const mergeSelected = getCommandDefinitionById('layer.mergeSelected')!;

    expect(
      evaluateCommandAvailability(feather, {
        isArtboardBrowse: false,
        hasSelectedArtboardItem: false,
        hasSelection: false,
        selectedLayerCount: 1,
        isSkysphereDocument: false,
      })
    ).toEqual({
      available: false,
      reasonKey: 'commandPalette.unavailable.requiresSelection',
    });

    expect(
      evaluateCommandAvailability(artboardNew, {
        isArtboardBrowse: false,
        hasSelectedArtboardItem: false,
        hasSelection: false,
        selectedLayerCount: 1,
        isSkysphereDocument: false,
      })
    ).toEqual({
      available: false,
      reasonKey: 'commandPalette.unavailable.artboardOnly',
    });

    expect(
      evaluateCommandAvailability(mergeSelected, {
        isArtboardBrowse: false,
        hasSelectedArtboardItem: false,
        hasSelection: false,
        selectedLayerCount: 2,
        isSkysphereDocument: false,
      }).available
    ).toBe(true);
  });

  it('scores prefix higher than substring and supports ordered fuzzy matches', () => {
    const prefixScore = scoreFuzzyMatch('brush', 'Brush Settings');
    const substringScore = scoreFuzzyMatch('brush', 'Toggle Brush Library');
    const fuzzyScore = scoreFuzzyMatch('bs', 'Brush Settings');
    const noMatch = scoreFuzzyMatch('xyz', 'Brush Settings');

    expect(prefixScore).toBeGreaterThan(substringScore);
    expect(substringScore).toBeGreaterThan(fuzzyScore);
    expect(fuzzyScore).toBeGreaterThan(0);
    expect(noMatch).toBe(0);
  });

  it('persists and deduplicates MRU command IDs', () => {
    recordRecentCommandId('file.save');
    recordRecentCommandId('layer.create');
    recordRecentCommandId('file.save');
    expect(readRecentCommandIds()).toEqual(['file.save', 'layer.create']);
  });
});

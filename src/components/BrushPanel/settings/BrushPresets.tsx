import { useState } from 'react';
import { useToolStore } from '@/stores/tool';
import { useSettingsStore } from '@/stores/settings';
import { BrushPreset, DEFAULT_ROUND_BRUSH, ImportAbrResult, ImportAbrOptions } from '../types';
import { BrushPresetThumbnail } from '../BrushPresetThumbnail';
import { applyPresetToToolStore } from './applyPresetToToolStore';
import {
  formatAbrImportWarnings,
  importAbrFromSource,
  pickAbrImportSources,
} from '@/utils/abrImportService';

export { applyPresetToToolStore };

interface BrushPresetsProps {
  importedPresets: BrushPreset[];
  setImportedPresets: (presets: BrushPreset[]) => void;
  importedTips: BrushPreset[];
  setImportedTips: (tips: BrushPreset[]) => void;
}

function buildImportAbrOptions(): ImportAbrOptions {
  const cursorLodDebug = useSettingsStore.getState().brush.cursorLodDebug;
  return {
    cursorLod: {
      lod0PathLenSoftLimit: cursorLodDebug.lod0PathLenSoftLimit,
      lod1PathLenLimit: cursorLodDebug.lod1PathLenLimit,
      lod2PathLenLimit: cursorLodDebug.lod2PathLenLimit,
    },
  };
}

export function BrushPresets({
  importedPresets,
  setImportedPresets,
  importedTips,
  setImportedTips,
}: BrushPresetsProps): JSX.Element {
  const [selectedPresetId, setSelectedPresetId] = useState<string>(DEFAULT_ROUND_BRUSH.id);
  const [isImporting, setIsImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importWarning, setImportWarning] = useState<string | null>(null);

  /** Import ABR file (optimized: zero-encoding, LZ4 compression) */
  const handleImportABR = async () => {
    setIsImporting(true);
    setImportError(null);
    setImportWarning(null);

    try {
      const selectedSources = await pickAbrImportSources({ multiple: false });
      const source = selectedSources[0];
      if (!source) {
        return;
      }

      const options = buildImportAbrOptions();
      const execution = await importAbrFromSource(source, options);
      const result: ImportAbrResult = execution.result;

      // Add presets (dedupe by ID to prevent React key conflicts)
      const existingIds = new Set(importedPresets.map((p) => p.id));
      const newPresets = result.presets.filter((p) => !existingIds.has(p.id));
      setImportedPresets([...importedPresets, ...newPresets]);

      // Add tips (for Dual Brush selector; includes tip-only brushes)
      const existingTipIds = new Set(importedTips.map((p) => p.id));
      const newTips = result.tips.filter((p) => !existingTipIds.has(p.id));
      setImportedTips([...importedTips, ...newTips]);

      // Add patterns if any
      if (result.patterns && result.patterns.length > 0) {
        const existingPatternIds = new Set(useToolStore.getState().patterns.map((p) => p.id));
        const newPatterns = result.patterns.filter(
          (pattern) => !existingPatternIds.has(pattern.id)
        );
        if (newPatterns.length > 0) {
          useToolStore.getState().appendPatterns(newPatterns);
        }
      }

      const warningMessages = formatAbrImportWarnings(execution.warnings);
      if (warningMessages.length > 0) {
        setImportWarning(warningMessages.join(' '));
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setImportError(message);
      console.error('[ABR Import] Failed:', err);
    } finally {
      setIsImporting(false);
    }
  };

  /** Apply preset to current brush settings */
  const applyPreset = (preset: BrushPreset) => {
    // Update selected preset ID for visual feedback
    setSelectedPresetId(preset.id);

    applyPresetToToolStore(preset, importedTips);
  };

  return (
    <div className="brush-panel-section">
      <h4>Brush Presets</h4>
      <button className="abr-import-btn" onClick={handleImportABR} disabled={isImporting}>
        {isImporting ? 'Importing...' : 'Import ABR'}
      </button>

      {importError && <div className="abr-error">{importError}</div>}
      {importWarning && <div className="abr-warning">{importWarning}</div>}

      <div className="abr-preset-grid">
        {/* Default round brush - always first */}
        <button
          className={`abr-preset-item ${selectedPresetId === DEFAULT_ROUND_BRUSH.id ? 'selected' : ''}`}
          onClick={() => applyPreset(DEFAULT_ROUND_BRUSH)}
          title="Round Brush (Default)\nProcedural brush with soft edges"
        >
          <div className="abr-preset-round-icon" />
        </button>

        {/* Imported presets - using BrushThumbnail for texture display */}
        {importedPresets.map((preset, index) => {
          return (
            <button
              key={`${preset.id}-${index}`}
              className={`abr-preset-item ${selectedPresetId === preset.id ? 'selected' : ''}`}
              onClick={() => applyPreset(preset)}
              title={`${preset.name}\n${preset.diameter}px, ${preset.hardness}% hardness`}
            >
              <BrushPresetThumbnail preset={preset} size={48} className="abr-preset-texture" />
              <span className="abr-preset-name">{preset.name}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

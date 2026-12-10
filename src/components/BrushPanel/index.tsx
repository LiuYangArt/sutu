import { useEffect, useMemo, useState } from 'react';
import './BrushPanel.css';
import { BrushSettingsSidebar, TabConfig } from './BrushSettingsSidebar';
import { BrushTipShape } from './settings/BrushTipShape';
import { TransferSettings } from './settings/TransferSettings';
import { ShapeDynamicsSettings } from './settings/ShapeDynamicsSettings';
import { ScatterSettings } from './settings/ScatterSettings';
import { ColorDynamicsSettings } from './settings/ColorDynamicsSettings';
import { WetEdgeSettings } from './settings/WetEdgeSettings';
import { TextureSettings } from './settings/TextureSettings';
import { DualBrushSettings } from './settings/DualBrushSettings';
import { BuildupSettings } from './settings/BuildupSettings';
import { NoiseSettings } from './settings/NoiseSettings';
import { useBrushLibraryStore, useSelectedPresetIdForCurrentTool } from '@/stores/brushLibrary';
import { useI18n } from '@/i18n';
import { useStableScrollbarDrag } from '@/hooks/useStableScrollbarDrag';
import { InlinePromptModal } from '@/components/UI/InlinePromptModal';

interface SavePresetPromptState {
  defaultName: string;
  defaultGroup: string;
}

export function BrushPanel(): JSX.Element {
  const { t } = useI18n();
  const brushContentScroll = useStableScrollbarDrag<HTMLDivElement>();
  const [activeTab, setActiveTab] = useState('tip_shape');
  const [savePromptState, setSavePromptState] = useState<SavePresetPromptState | null>(null);
  const loadLibrary = useBrushLibraryStore((state) => state.loadLibrary);
  const presets = useBrushLibraryStore((state) => state.presets);
  const groups = useBrushLibraryStore((state) => state.groups);
  const selectedPresetId = useSelectedPresetIdForCurrentTool();
  const saveActivePreset = useBrushLibraryStore((state) => state.saveActivePreset);
  const saveActivePresetAs = useBrushLibraryStore((state) => state.saveActivePresetAs);
  const setSelectedPresetId = useBrushLibraryStore((state) => state.setSelectedPresetId);

  const activePreset = useMemo(
    () => presets.find((preset) => preset.id === selectedPresetId) ?? null,
    [presets, selectedPresetId]
  );
  const existingGroupNames = useMemo(
    () => groups.map((group) => group.name).filter((name) => name.trim().length > 0),
    [groups]
  );

  useEffect(() => {
    void loadLibrary();
  }, [loadLibrary]);

  // Tab Configuration - Renderer moved to Settings panel
  const tabs: TabConfig[] = [
    { id: 'tip_shape', label: t('brushPanel.tab.tipShape') },
    { id: 'shape_dynamics', label: t('brushPanel.tab.shapeDynamics') },
    { id: 'scattering', label: t('brushPanel.tab.scattering') },
    { id: 'texture', label: t('brushPanel.tab.texture') },
    { id: 'dual_brush', label: t('brushPanel.tab.dualBrush') },
    { id: 'color_dynamics', label: t('brushPanel.tab.colorDynamics') },
    { id: 'transfer', label: t('brushPanel.tab.transfer') },
    { id: 'brush_pose', label: t('brushPanel.tab.brushPose'), disabled: true },
    { id: 'noise', label: t('brushPanel.tab.noise') },
    { id: 'wet_edges', label: t('brushPanel.tab.wetEdges') },
    { id: 'build_up', label: t('brushPanel.tab.buildUp') },
    { id: 'smoothing', label: t('brushPanel.tab.smoothing'), disabled: true },
    { id: 'protect_texture', label: t('brushPanel.tab.protectTexture'), disabled: true },
  ];

  const tabContentMap: Record<string, JSX.Element> = {
    tip_shape: <BrushTipShape />,
    shape_dynamics: <ShapeDynamicsSettings />,
    scattering: <ScatterSettings />,
    texture: <TextureSettings />,
    dual_brush: <DualBrushSettings />,
    color_dynamics: <ColorDynamicsSettings />,
    wet_edges: <WetEdgeSettings />,
    build_up: <BuildupSettings />,
    transfer: <TransferSettings />,
    noise: <NoiseSettings />,
  };

  const renderContent = () => {
    const content = tabContentMap[activeTab];
    if (content) {
      return content;
    }

    return (
      <div className="p-4 text-gray-500 text-sm">
        {t('brushPanel.sectionComingSoon', {
          section: tabs.find((t) => t.id === activeTab)?.label ?? '',
        })}
      </div>
    );
  };

  const handleSave = async () => {
    try {
      const saved = await saveActivePreset();
      if (!saved) {
        setSavePromptState({
          defaultName: activePreset?.name ?? t('brushPanel.defaultNewBrushPreset'),
          defaultGroup: activePreset?.group ?? '',
        });
        return;
      }

      setSelectedPresetId(saved.id);
    } catch (err) {
      console.error('[BrushPanel] save failed', err);
    }
  };

  const handleSaveAs = () => {
    const defaultName = activePreset?.name
      ? `${activePreset.name} ${t('brushPanel.copySuffix')}`
      : t('brushPanel.defaultNewBrushPreset');
    setSavePromptState({
      defaultName,
      defaultGroup: activePreset?.group ?? '',
    });
  };

  const handleConfirmSavePresetAs = async (name: string, group?: string) => {
    try {
      await saveActivePresetAs(name, group?.trim() ? group.trim() : null);
      setSavePromptState(null);
    } catch (err) {
      console.error('[BrushPanel] save as failed', err);
    }
  };

  return (
    <div className="brush-panel-container">
      <BrushSettingsSidebar
        tabs={tabs}
        activeTabId={activeTab}
        onTabSelect={setActiveTab}
        onSave={() => void handleSave()}
        onSaveAs={handleSaveAs}
      />
      <div
        className="brush-content brush-panel"
        ref={brushContentScroll.containerRef}
        {...brushContentScroll.events}
      >
        {renderContent()}
      </div>
      <InlinePromptModal
        isOpen={savePromptState !== null}
        title={t('brushPanel.dialog.savePresetTitle')}
        label={t('brushPanel.prompt.presetName')}
        initialValue={savePromptState?.defaultName ?? ''}
        confirmLabel={t('common.save')}
        secondaryField={{
          label: t('brushPanel.prompt.groupNameOptional'),
          initialValue: savePromptState?.defaultGroup ?? '',
          suggestions: existingGroupNames,
        }}
        onConfirm={handleConfirmSavePresetAs}
        onCancel={() => setSavePromptState(null)}
      />
    </div>
  );
}

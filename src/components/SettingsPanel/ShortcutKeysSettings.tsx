import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, RotateCcw, Upload, Plus, Check, X, Redo2 } from 'lucide-react';
import { useStableRangeInput } from '@/hooks/useStableRangeInput';
import { useSettingsStore, RIGHT_CLICK_DRAG_THRESHOLD_RANGE } from '@/stores/settings';
import { EditableNumericValue } from '@/components/Toolbar/EditableNumericValue';
import { keyboardEventToBinding, uniqueNormalizedBindings } from '@/shortcuts/binding';
import { useShortcutStore } from '@/shortcuts/store';
import { useI18n } from '@/i18n';
import { save, writeTextFile } from '@/platform/adapter';
import { detectConflictsForCommand, type ShortcutConflict } from '@/shortcuts/conflict';
import './ShortcutKeysSettings.css';

interface CommandViewItem {
  id: string;
  title: string;
  category: string;
  categoryKey: string;
}

const CATEGORY_ORDER = [
  'file',
  'edit',
  'view',
  'tool',
  'layer',
  'panel',
  'settings',
  'debug',
] as const;

const EDIT_ICON_PROPS = {
  size: 15,
  strokeWidth: 2.35,
  absoluteStrokeWidth: true,
} as const;

function formatConflictMessage(
  conflicts: ShortcutConflict[],
  resolveTitle: (commandId: string) => string
): string {
  if (conflicts.length === 0) return '';
  const list = conflicts
    .map((conflict) => `${conflict.binding} -> ${resolveTitle(conflict.otherCommandId)}`)
    .join('; ');
  return list;
}

export function ShortcutKeysSettings(): JSX.Element {
  const { t } = useI18n();
  const commandDefinitions = useShortcutStore((state) => state.commandDefinitions);
  const bindings = useShortcutStore((state) => state.bindings);
  const setCommandBindings = useShortcutStore((state) => state.setCommandBindings);
  const resetCommandBindings = useShortcutStore((state) => state.resetCommandBindings);
  const resetAllBindings = useShortcutStore((state) => state.resetAllBindings);
  const importBindingsFromJson = useShortcutStore((state) => state.importBindingsFromJson);
  const exportBindingsToJson = useShortcutStore((state) => state.exportBindingsToJson);
  const setRecording = useShortcutStore((state) => state.setRecording);
  const rightClickDragThresholdPx = useSettingsStore(
    (state) => state.general.rightClickDragThresholdPx
  );
  const setRightClickDragThresholdPx = useSettingsStore(
    (state) => state.setRightClickDragThresholdPx
  );
  const rightClickThresholdRangeInput = useStableRangeInput({
    min: RIGHT_CLICK_DRAG_THRESHOLD_RANGE.min,
    max: RIGHT_CLICK_DRAG_THRESHOLD_RANGE.max,
    step: 1,
    onValueChange: setRightClickDragThresholdPx,
  });

  const inputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState('');
  const [activeCommandId, setActiveCommandId] = useState<string | null>(null);
  const [draftBindings, setDraftBindings] = useState<string[]>([]);
  const [captureMode, setCaptureMode] = useState<'replace' | 'append' | null>(null);
  const [statusText, setStatusText] = useState('');
  const [globalErrorText, setGlobalErrorText] = useState('');
  const [rowInlineErrorText, setRowInlineErrorText] = useState('');

  const commandDefinitionsById = useMemo(
    () => new Map(commandDefinitions.map((definition) => [definition.id, definition])),
    [commandDefinitions]
  );

  const resolveCommandTitle = useCallback(
    (commandId: string): string => {
      const definition = commandDefinitionsById.get(commandId);
      if (!definition) return commandId;
      return t(definition.titleKey);
    },
    [commandDefinitionsById, t]
  );

  function resolveCaptureHint(mode: 'replace' | 'append' | null): string {
    if (mode === 'replace') return t('shortcutKeys.captureHint.replace');
    if (mode === 'append') return t('shortcutKeys.captureHint.append');
    return t('shortcutKeys.editHint');
  }

  useEffect(() => {
    setRecording(Boolean(activeCommandId && captureMode));
    return () => setRecording(false);
  }, [activeCommandId, captureMode, setRecording]);

  const commandItems = useMemo<CommandViewItem[]>(() => {
    const keyword = query.trim().toLowerCase();
    return commandDefinitions
      .filter((definition) => definition.visibility === 'user')
      .map((definition) => {
        const title = t(definition.titleKey);
        const categoryKey = definition.category;
        return {
          id: definition.id,
          title,
          category: t(`command.category.${categoryKey}`),
          categoryKey,
        };
      })
      .filter((item) => {
        if (!keyword) return true;
        return (
          item.title.toLowerCase().includes(keyword) ||
          item.id.toLowerCase().includes(keyword) ||
          item.category.toLowerCase().includes(keyword)
        );
      })
      .sort((left, right) => left.title.localeCompare(right.title));
  }, [commandDefinitions, query, t]);

  const groupedItems = useMemo(() => {
    const groups = new Map<string, CommandViewItem[]>();
    for (const item of commandItems) {
      if (!groups.has(item.categoryKey)) {
        groups.set(item.categoryKey, []);
      }
      groups.get(item.categoryKey)?.push(item);
    }
    return CATEGORY_ORDER.map((categoryKey) => ({
      categoryKey,
      categoryLabel: t(`command.category.${categoryKey}`),
      items: groups.get(categoryKey) ?? [],
    })).filter((group) => group.items.length > 0);
  }, [commandItems, t]);

  const activeCommandTitle = useMemo(() => {
    if (!activeCommandId) return '';
    const definition = commandDefinitions.find((item) => item.id === activeCommandId);
    if (!definition) return activeCommandId;
    return t(definition.titleKey);
  }, [activeCommandId, commandDefinitions, t]);

  const liveConflictText = useMemo(() => {
    if (!activeCommandId) return '';
    const normalizedDraft = uniqueNormalizedBindings(draftBindings);
    const candidateBindings = {
      ...bindings,
      [activeCommandId]: normalizedDraft,
    };
    const conflicts = detectConflictsForCommand(
      activeCommandId,
      normalizedDraft,
      candidateBindings,
      commandDefinitionsById
    );
    return formatConflictMessage(conflicts, resolveCommandTitle);
  }, [activeCommandId, draftBindings, bindings, commandDefinitionsById, resolveCommandTitle]);

  useEffect(() => {
    setRowInlineErrorText('');
  }, [activeCommandId, draftBindings, captureMode]);

  useEffect(() => {
    if (!activeCommandId || !captureMode) return;

    const handleCapture = (event: KeyboardEvent): void => {
      event.preventDefault();
      event.stopPropagation();

      if (event.key === 'Escape') {
        setCaptureMode(null);
        return;
      }

      if (
        (event.key === 'Backspace' || event.key === 'Delete') &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey
      ) {
        if (captureMode === 'replace') {
          setDraftBindings([]);
        } else {
          setDraftBindings((prev) => prev.slice(0, -1));
        }
        setCaptureMode(null);
        return;
      }

      const binding = keyboardEventToBinding(event);
      if (!binding) return;
      if (captureMode === 'replace') {
        setDraftBindings([binding]);
      } else {
        setDraftBindings((prev) => uniqueNormalizedBindings([...prev, binding]));
      }
      setCaptureMode(null);
    };

    window.addEventListener('keydown', handleCapture, { capture: true });
    return () => {
      window.removeEventListener('keydown', handleCapture, { capture: true });
    };
  }, [activeCommandId, captureMode]);

  const startEditing = (commandId: string): void => {
    setActiveCommandId(commandId);
    setDraftBindings(bindings[commandId] ?? []);
    setCaptureMode(null);
    setGlobalErrorText('');
    setRowInlineErrorText('');
    setStatusText('');
  };

  const cancelEditing = (): void => {
    setActiveCommandId(null);
    setDraftBindings([]);
    setCaptureMode(null);
    setRowInlineErrorText('');
  };

  const handleSave = (): void => {
    if (!activeCommandId) return;
    const result = setCommandBindings(activeCommandId, draftBindings);
    if (!result.ok) {
      setStatusText('');
      if (result.conflicts) {
        // Conflicts are shown by liveConflictText.
        setRowInlineErrorText('');
      } else {
        setRowInlineErrorText(result.error ?? t('shortcutKeys.error.saveFailed'));
      }
      return;
    }
    setGlobalErrorText('');
    setRowInlineErrorText('');
    setStatusText(t('shortcutKeys.status.saved', { command: activeCommandTitle }));
    setActiveCommandId(null);
    setDraftBindings([]);
    setCaptureMode(null);
  };

  const handleResetCurrent = (): void => {
    if (!activeCommandId) return;
    resetCommandBindings(activeCommandId);
    setStatusText(t('shortcutKeys.status.resetSingle', { command: activeCommandTitle }));
    setActiveCommandId(null);
    setDraftBindings([]);
    setCaptureMode(null);
    setRowInlineErrorText('');
  };

  const handleResetAll = (): void => {
    resetAllBindings();
    setStatusText(t('shortcutKeys.status.resetAll'));
    setGlobalErrorText('');
    setRowInlineErrorText('');
    setActiveCommandId(null);
    setDraftBindings([]);
    setCaptureMode(null);
  };

  const handleExport = async (): Promise<void> => {
    const text = exportBindingsToJson();
    const defaultFileName = `shortcuts-${new Date().toISOString().slice(0, 10)}.json`;

    try {
      const path = await save({
        defaultPath: defaultFileName,
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (!path) {
        setGlobalErrorText('');
        setStatusText(t('shortcutKeys.status.exportCanceled'));
        return;
      }
      await writeTextFile(path, text);
      setGlobalErrorText('');
      setStatusText(t('shortcutKeys.status.exportedTo', { path }));
      return;
    } catch {
      // Fall through to browser download fallback.
    }

    try {
      const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = defaultFileName;
      anchor.click();
      URL.revokeObjectURL(url);
      setGlobalErrorText('');
      setStatusText(t('shortcutKeys.status.exportedFallback', { fileName: defaultFileName }));
    } catch {
      setGlobalErrorText(t('shortcutKeys.error.exportFailed'));
      setStatusText('');
    }
  };

  const handleImportClick = (): void => {
    inputRef.current?.click();
  };

  const handleImportFileChange = async (
    event: React.ChangeEvent<HTMLInputElement>
  ): Promise<void> => {
    const file = event.target.files?.[0];
    if (!file) return;

    try {
      const content = await file.text();
      const result = importBindingsFromJson(content);
      if (!result.ok) {
        setStatusText('');
        if (result.conflicts) {
          setGlobalErrorText(formatConflictMessage(result.conflicts, resolveCommandTitle));
        } else {
          setGlobalErrorText(result.error ?? t('shortcutKeys.error.importFailed'));
        }
        return;
      }
      setGlobalErrorText('');
      setRowInlineErrorText('');
      setStatusText(t('shortcutKeys.status.imported'));
    } catch {
      setGlobalErrorText(t('shortcutKeys.error.importFailed'));
      setStatusText('');
    } finally {
      event.target.value = '';
    }
  };

  return (
    <div className="settings-content shortcut-keys-settings">
      <h3 className="settings-section-title">{t('settings.tab.shortcutKeys')}</h3>
      <div className="settings-section shortcut-keys-pointer-section">
        <label className="settings-label" htmlFor="right-click-drag-threshold">
          {t('shortcutKeys.rightClickDragThreshold')}
        </label>
        <div className="shortcut-keys-pointer-row">
          <input
            id="right-click-drag-threshold"
            ref={rightClickThresholdRangeInput.inputRef}
            className="settings-slider-control shortcut-keys-pointer-slider"
            type="range"
            min={RIGHT_CLICK_DRAG_THRESHOLD_RANGE.min}
            max={RIGHT_CLICK_DRAG_THRESHOLD_RANGE.max}
            step={1}
            value={rightClickDragThresholdPx}
            onChange={(event) => setRightClickDragThresholdPx(Number(event.target.value))}
            {...rightClickThresholdRangeInput.events}
          />
          <EditableNumericValue
            value={rightClickDragThresholdPx}
            displayValue={`${rightClickDragThresholdPx}px`}
            min={RIGHT_CLICK_DRAG_THRESHOLD_RANGE.min}
            max={RIGHT_CLICK_DRAG_THRESHOLD_RANGE.max}
            editTitle={t('common.clickToEditValue')}
            inputAriaLabel={t('shortcutKeys.rightClickDragThreshold')}
            width="54px"
            onCommit={setRightClickDragThresholdPx}
          />
        </div>
        <span className="settings-description">
          {t('shortcutKeys.rightClickDragThresholdDesc')}
        </span>
      </div>

      <div className="settings-section">
        <label className="settings-label">{t('shortcutKeys.title')}</label>
        <div className="shortcut-keys-actions">
          <div className="shortcut-keys-toolbar">
            <button className="settings-btn" onClick={handleImportClick}>
              <Upload size={14} />
              <span>{t('shortcutKeys.import')}</span>
            </button>
            <button
              className="settings-btn"
              onClick={() => {
                void handleExport();
              }}
            >
              <Download size={14} />
              <span>{t('shortcutKeys.export')}</span>
            </button>
            <button className="settings-btn danger" onClick={handleResetAll}>
              <RotateCcw size={14} />
              <span>{t('shortcutKeys.resetAll')}</span>
            </button>
          </div>
        </div>

        <input
          ref={inputRef}
          className="shortcut-keys-import-input"
          type="file"
          accept=".json,application/json"
          onChange={(event) => {
            void handleImportFileChange(event);
          }}
        />
      </div>

      <div className="settings-section">
        <label className="settings-label">{t('shortcutKeys.search')}</label>
        <input
          className="settings-input shortcut-keys-search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t('shortcutKeys.searchPlaceholder')}
        />
      </div>

      {statusText && <div className="shortcut-keys-status">{statusText}</div>}
      {globalErrorText && <div className="shortcut-keys-global-error">{globalErrorText}</div>}

      <div className="shortcut-keys-table">
        {groupedItems.map((group) => (
          <section key={group.categoryKey} className="shortcut-keys-group">
            <h4>{group.categoryLabel}</h4>
            {group.items.map((item) => {
              const editing = activeCommandId === item.id;
              const currentBindings = editing ? draftBindings : (bindings[item.id] ?? []);
              return (
                <div key={item.id} className={`shortcut-keys-row ${editing ? 'editing' : ''}`}>
                  <div className="shortcut-keys-command">
                    <span className="shortcut-keys-command-title">{item.title}</span>
                    <span className="shortcut-keys-command-id">{item.id}</span>
                  </div>

                  <div className="shortcut-keys-binding">
                    <div className="shortcut-keys-binding-main">
                      <div className="shortcut-keys-chips">
                        {currentBindings.length === 0 ? (
                          <span className="shortcut-keys-empty">{t('shortcutKeys.unbound')}</span>
                        ) : (
                          currentBindings.map((binding) => (
                            <span
                              key={binding}
                              className={[
                                'shortcut-chip',
                                editing ? 'shortcut-chip-editable' : '',
                                editing && captureMode === 'replace'
                                  ? 'shortcut-chip-replacing'
                                  : '',
                              ]
                                .filter(Boolean)
                                .join(' ')}
                              onDoubleClick={() => {
                                if (!editing) return;
                                setRowInlineErrorText('');
                                setCaptureMode('replace');
                              }}
                              title={editing ? t('shortcutKeys.doubleClickToReplace') : undefined}
                            >
                              {binding}
                              {editing && (
                                <button
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    setDraftBindings((prev) =>
                                      prev.filter((value) => value !== binding)
                                    );
                                  }}
                                  title={t('common.close')}
                                >
                                  ×
                                </button>
                              )}
                            </span>
                          ))
                        )}
                      </div>

                      {!editing ? (
                        <button className="settings-btn" onClick={() => startEditing(item.id)}>
                          {t('shortcutKeys.edit')}
                        </button>
                      ) : (
                        <div className="shortcut-keys-inline-actions">
                          <button
                            className="settings-btn shortcut-keys-icon-btn"
                            onClick={() => {
                              setRowInlineErrorText('');
                              setCaptureMode('append');
                            }}
                            title={t('shortcutKeys.appendBinding')}
                            aria-label={t('shortcutKeys.appendBinding')}
                          >
                            <Plus {...EDIT_ICON_PROPS} />
                          </button>
                          <button
                            className="settings-btn primary shortcut-keys-icon-btn"
                            onClick={handleSave}
                            title={t('common.apply')}
                            aria-label={t('common.apply')}
                          >
                            <Check {...EDIT_ICON_PROPS} />
                          </button>
                          <button
                            className="settings-btn shortcut-keys-icon-btn"
                            onClick={cancelEditing}
                            title={t('common.cancel')}
                            aria-label={t('common.cancel')}
                          >
                            <X {...EDIT_ICON_PROPS} />
                          </button>
                          <button
                            className="settings-btn danger shortcut-keys-icon-btn"
                            onClick={handleResetCurrent}
                            title={t('shortcutKeys.reset')}
                            aria-label={t('shortcutKeys.reset')}
                          >
                            <Redo2 {...EDIT_ICON_PROPS} />
                          </button>
                        </div>
                      )}
                    </div>

                    {editing && (
                      <div className="shortcut-keys-edit-hint">
                        {resolveCaptureHint(captureMode)}
                      </div>
                    )}
                    {editing && (liveConflictText || rowInlineErrorText) && (
                      <div className="shortcut-keys-row-conflict">
                        {liveConflictText && (
                          <span className="shortcut-keys-row-conflict-title">
                            {t('shortcutKeys.conflict')}
                          </span>
                        )}
                        <span>{liveConflictText || rowInlineErrorText}</span>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </section>
        ))}
      </div>
    </div>
  );
}

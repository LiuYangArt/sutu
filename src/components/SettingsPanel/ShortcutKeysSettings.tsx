import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, RotateCcw, Upload, Keyboard } from 'lucide-react';
import { keyboardEventToBinding, uniqueNormalizedBindings } from '@/shortcuts/binding';
import { useShortcutStore } from '@/shortcuts/store';
import { useI18n } from '@/i18n';
import type { ShortcutConflict } from '@/shortcuts/conflict';
import type { ShortcutRoutingMode } from '@/commands/routingMode';
import './ShortcutKeysSettings.css';

interface CommandViewItem {
  id: string;
  title: string;
  category: string;
  categoryKey: string;
  shortcutLabel: string;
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
  const bindingLabels = useShortcutStore((state) => state.bindingLabels);
  const routingMode = useShortcutStore((state) => state.routingMode);
  const setRoutingMode = useShortcutStore((state) => state.setRoutingMode);
  const setCommandBindings = useShortcutStore((state) => state.setCommandBindings);
  const resetCommandBindings = useShortcutStore((state) => state.resetCommandBindings);
  const resetAllBindings = useShortcutStore((state) => state.resetAllBindings);
  const importBindingsFromJson = useShortcutStore((state) => state.importBindingsFromJson);
  const exportBindingsToJson = useShortcutStore((state) => state.exportBindingsToJson);
  const setRecording = useShortcutStore((state) => state.setRecording);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState('');
  const [activeCommandId, setActiveCommandId] = useState<string | null>(null);
  const [draftBindings, setDraftBindings] = useState<string[]>([]);
  const [captureMode, setCaptureMode] = useState<'replace' | 'append' | null>(null);
  const [statusText, setStatusText] = useState('');
  const [conflictText, setConflictText] = useState('');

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
          shortcutLabel: bindingLabels[definition.id] ?? '',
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
  }, [bindingLabels, commandDefinitions, query, t]);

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

  const resolveCommandTitle = (commandId: string): string => {
    const definition = commandDefinitions.find((item) => item.id === commandId);
    if (!definition) return commandId;
    return t(definition.titleKey);
  };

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
    setConflictText('');
    setStatusText('');
  };

  const cancelEditing = (): void => {
    setActiveCommandId(null);
    setDraftBindings([]);
    setCaptureMode(null);
    setConflictText('');
  };

  const handleSave = (): void => {
    if (!activeCommandId) return;
    const result = setCommandBindings(activeCommandId, draftBindings);
    if (!result.ok) {
      if (result.conflicts) {
        setConflictText(formatConflictMessage(result.conflicts, resolveCommandTitle));
      } else {
        setConflictText(result.error ?? t('shortcutKeys.error.saveFailed'));
      }
      return;
    }
    setConflictText('');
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
    setConflictText('');
  };

  const handleResetAll = (): void => {
    resetAllBindings();
    setStatusText(t('shortcutKeys.status.resetAll'));
    setConflictText('');
    setActiveCommandId(null);
    setDraftBindings([]);
    setCaptureMode(null);
  };

  const handleExport = (): void => {
    const text = exportBindingsToJson();
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'shortcuts.json';
    anchor.click();
    URL.revokeObjectURL(url);
    setStatusText(t('shortcutKeys.status.exported'));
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
        if (result.conflicts) {
          setConflictText(formatConflictMessage(result.conflicts, resolveCommandTitle));
        } else {
          setConflictText(result.error ?? t('shortcutKeys.error.importFailed'));
        }
        return;
      }
      setConflictText('');
      setStatusText(t('shortcutKeys.status.imported'));
    } catch {
      setConflictText(t('shortcutKeys.error.importFailed'));
    } finally {
      event.target.value = '';
    }
  };

  return (
    <div className="settings-content shortcut-keys-settings">
      <h3 className="settings-section-title">{t('settings.tab.shortcutKeys')}</h3>

      <div className="settings-section">
        <label className="settings-label">{t('shortcutKeys.title')}</label>
        <div className="shortcut-keys-actions">
          <div className="shortcut-keys-routing">
            <Keyboard size={14} />
            <span>{t('shortcutKeys.routingMode')}</span>
            <select
              className="settings-select"
              value={routingMode}
              onChange={(event) => setRoutingMode(event.target.value as ShortcutRoutingMode)}
            >
              <option value="legacy">{t('shortcutKeys.routingMode.legacy')}</option>
              <option value="hybrid">{t('shortcutKeys.routingMode.hybrid')}</option>
              <option value="unified">{t('shortcutKeys.routingMode.unified')}</option>
            </select>
          </div>

          <div className="shortcut-keys-toolbar">
            <button className="settings-btn" onClick={handleImportClick}>
              <Upload size={14} />
              <span>{t('shortcutKeys.import')}</span>
            </button>
            <button className="settings-btn" onClick={handleExport}>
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
      {conflictText && (
        <div className="shortcut-keys-conflict">
          <span>{t('shortcutKeys.conflict')}</span>
          <span>{conflictText}</span>
        </div>
      )}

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
                    <div className="shortcut-keys-chips">
                      {currentBindings.length === 0 ? (
                        <span className="shortcut-keys-empty">{t('shortcutKeys.unbound')}</span>
                      ) : (
                        currentBindings.map((binding) => (
                          <span key={binding} className="shortcut-chip">
                            {binding}
                            {editing && (
                              <button
                                onClick={() =>
                                  setDraftBindings((prev) =>
                                    prev.filter((value) => value !== binding)
                                  )
                                }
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
                        <button className="settings-btn" onClick={() => setCaptureMode('replace')}>
                          {t('shortcutKeys.record')}
                        </button>
                        <button className="settings-btn" onClick={() => setCaptureMode('append')}>
                          {t('shortcutKeys.addBinding')}
                        </button>
                        <button className="settings-btn primary" onClick={handleSave}>
                          {t('common.apply')}
                        </button>
                        <button className="settings-btn" onClick={cancelEditing}>
                          {t('common.cancel')}
                        </button>
                        <button className="settings-btn danger" onClick={handleResetCurrent}>
                          {t('shortcutKeys.reset')}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </section>
        ))}
      </div>

      {captureMode && (
        <div className="shortcut-keys-capture-hint">
          {captureMode === 'replace'
            ? t('shortcutKeys.captureHint.replace')
            : t('shortcutKeys.captureHint.append')}
        </div>
      )}
    </div>
  );
}

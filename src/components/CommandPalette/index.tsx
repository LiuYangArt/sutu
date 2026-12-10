import { useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { executeCommandById } from '@/commands/runtime';
import { useI18n } from '@/i18n';
import { useShortcutStore } from '@/shortcuts/store';
import { useArtboardStore } from '@/stores/artboard';
import { useDocumentStore } from '@/stores/document';
import { useSelectionStore } from '@/stores/selection';
import { useStableScrollbarDrag } from '@/hooks/useStableScrollbarDrag';
import {
  evaluateCommandAvailability,
  readRecentCommandIds,
  recordRecentCommandId,
  scoreFuzzyMatch,
} from './commandRanking';
import './CommandPalette.css';

interface CommandListItem {
  id: string;
  title: string;
  category: string;
  shortcut: string;
  available: boolean;
  unavailableReason: string | null;
  isRecent: boolean;
  score: number;
  recentOrder: number;
}

const MAX_RESULTS = 80;

export function CommandPalette(): JSX.Element | null {
  const { t } = useI18n();
  const isOpen = useShortcutStore((state) => state.paletteOpen);
  const setPaletteOpen = useShortcutStore((state) => state.setPaletteOpen);
  const commandDefinitions = useShortcutStore((state) => state.commandDefinitions);
  const bindings = useShortcutStore((state) => state.bindingLabels);
  const appMode = useArtboardStore((state) => state.appMode);
  const selectedItemId = useArtboardStore((state) => state.selectedItemId);
  const hasSelection = useSelectionStore((state) => state.hasSelection);
  const selectedLayerCount = useDocumentStore((state) => state.selectedLayerIds.length);
  const documentKind = useDocumentStore((state) => state.metadata.documentKind);

  const panelRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const resultsScroll = useStableScrollbarDrag<HTMLDivElement>();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [recentIds, setRecentIds] = useState<string[]>(() => readRecentCommandIds());

  const contextSnapshot = useMemo(
    () => ({
      isArtboardBrowse: appMode === 'artboard-browse',
      hasSelectedArtboardItem: selectedItemId !== null,
      hasSelection,
      selectedLayerCount,
      isSkysphereDocument: documentKind === 'skysphere',
    }),
    [appMode, documentKind, hasSelection, selectedItemId, selectedLayerCount]
  );

  const commandItems = useMemo<CommandListItem[]>(() => {
    const keyword = query.trim();
    const recentOrderMap = new Map(recentIds.map((id, index) => [id, index]));

    const items = commandDefinitions
      .filter((definition) => definition.visibility === 'user')
      .filter((definition) => definition.id !== 'palette.open')
      .map((definition) => {
        const title = t(definition.titleKey);
        const category = t(`command.category.${definition.category}`);
        const availability = evaluateCommandAvailability(definition, contextSnapshot);
        const recentOrder = recentOrderMap.get(definition.id) ?? Number.MAX_SAFE_INTEGER;
        const score = keyword
          ? Math.max(
              scoreFuzzyMatch(keyword, title) * 1.2,
              scoreFuzzyMatch(keyword, category),
              scoreFuzzyMatch(keyword, definition.id) * 0.9
            )
          : 1;

        return {
          id: definition.id,
          title,
          category,
          shortcut: bindings[definition.id] ?? '',
          available: availability.available,
          unavailableReason: availability.reasonKey ? t(availability.reasonKey) : null,
          isRecent: recentOrder !== Number.MAX_SAFE_INTEGER,
          score,
          recentOrder,
        };
      })
      .filter((item) => item.score > 0)
      .sort((left, right) => {
        if (left.available !== right.available) {
          return left.available ? -1 : 1;
        }
        if (keyword && left.score !== right.score) {
          return right.score - left.score;
        }
        if (!keyword && left.recentOrder !== right.recentOrder) {
          return left.recentOrder - right.recentOrder;
        }
        return left.title.localeCompare(right.title);
      });

    return items.slice(0, MAX_RESULTS);
  }, [bindings, commandDefinitions, contextSnapshot, query, recentIds, t]);

  useEffect(() => {
    if (!isOpen) return;
    setQuery('');
    setActiveIndex(0);
    setRecentIds(readRecentCommandIds());
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const handlePointerDown = (event: MouseEvent): void => {
      if (!panelRef.current) return;
      if (panelRef.current.contains(event.target as Node)) return;
      setPaletteOpen(false);
    };
    window.addEventListener('mousedown', handlePointerDown, { capture: true });
    return () => {
      window.removeEventListener('mousedown', handlePointerDown, { capture: true });
    };
  }, [isOpen, setPaletteOpen]);

  useEffect(() => {
    if (activeIndex < commandItems.length) return;
    setActiveIndex(commandItems.length > 0 ? commandItems.length - 1 : 0);
  }, [activeIndex, commandItems.length]);

  useEffect(() => {
    if (!isOpen) return;
    const activeButton = itemRefs.current[activeIndex];
    if (activeButton && typeof activeButton.scrollIntoView === 'function') {
      activeButton.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, isOpen]);

  if (!isOpen) return null;

  const runCommand = (item: CommandListItem): void => {
    if (!item.available) return;
    const executed = executeCommandById(item.id, 'palette');
    if (!executed) return;
    setRecentIds(recordRecentCommandId(item.id));
    setPaletteOpen(false);
  };

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setPaletteOpen(false);
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      if (commandItems.length === 0) return;
      setActiveIndex((index) => (index + 1) % commandItems.length);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      if (commandItems.length === 0) return;
      setActiveIndex((index) => (index - 1 + commandItems.length) % commandItems.length);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      const command = commandItems[activeIndex];
      if (!command) return;
      runCommand(command);
    }
  };

  return (
    <div className="command-palette-overlay" role="presentation">
      <div
        className="command-palette-panel mica-panel"
        role="dialog"
        aria-modal="true"
        aria-label={t('commands.palette.open')}
        ref={panelRef}
      >
        <div className="command-palette-search">
          <Search size={16} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleInputKeyDown}
            placeholder={t('commandPalette.searchPlaceholder')}
            aria-label={t('commandPalette.searchPlaceholder')}
          />
        </div>

        <div
          className="command-palette-results"
          ref={resultsScroll.containerRef}
          {...resultsScroll.events}
        >
          {commandItems.length === 0 ? (
            <div className="command-palette-empty">{t('commandPalette.noResults')}</div>
          ) : (
            commandItems.map((item, index) => (
              <button
                key={item.id}
                ref={(el) => {
                  itemRefs.current[index] = el;
                }}
                type="button"
                disabled={!item.available}
                className={`command-palette-item ${index === activeIndex ? 'active' : ''} ${
                  !item.available ? 'is-unavailable' : ''
                }`}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => runCommand(item)}
              >
                <span className="command-palette-title-group">
                  <span className="command-palette-title">{item.title}</span>
                  {item.isRecent && item.available && !query.trim() && (
                    <span className="command-palette-badge">
                      {t('commandPalette.badge.recent')}
                    </span>
                  )}
                  {!item.available && item.unavailableReason && (
                    <span className="command-palette-reason">{item.unavailableReason}</span>
                  )}
                </span>
                <span className="command-palette-meta">
                  <span className="command-palette-category">{item.category}</span>
                  {item.shortcut && (
                    <span className="command-palette-shortcut">{item.shortcut}</span>
                  )}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

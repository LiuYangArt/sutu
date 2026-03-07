import { useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { executeCommandById } from '@/commands/runtime';
import { useI18n } from '@/i18n';
import { useShortcutStore } from '@/shortcuts/store';
import { useStableScrollbarDrag } from '@/hooks/useStableScrollbarDrag';
import './CommandPalette.css';

interface CommandListItem {
  id: string;
  title: string;
  category: string;
  shortcut: string;
}

const MAX_RESULTS = 80;

export function CommandPalette(): JSX.Element | null {
  const { t } = useI18n();
  const isOpen = useShortcutStore((state) => state.paletteOpen);
  const setPaletteOpen = useShortcutStore((state) => state.setPaletteOpen);
  const commandDefinitions = useShortcutStore((state) => state.commandDefinitions);
  const bindings = useShortcutStore((state) => state.bindingLabels);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const resultsScroll = useStableScrollbarDrag<HTMLDivElement>();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  const commandItems = useMemo<CommandListItem[]>(() => {
    const keyword = query.trim().toLowerCase();
    const items = commandDefinitions
      .filter((definition) => definition.visibility === 'user')
      .filter((definition) => definition.id !== 'palette.open')
      .map((definition) => {
        const title = t(definition.titleKey);
        return {
          id: definition.id,
          title,
          category: t(`command.category.${definition.category}`),
          shortcut: bindings[definition.id] ?? '',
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

    return items.slice(0, MAX_RESULTS);
  }, [bindings, commandDefinitions, query, t]);

  useEffect(() => {
    if (!isOpen) return;
    setQuery('');
    setActiveIndex(0);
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

  if (!isOpen) return null;

  const runCommand = (commandId: string): void => {
    const executed = executeCommandById(commandId, 'palette');
    if (!executed) return;
    setPaletteOpen(false);
  };

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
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
      runCommand(command.id);
    }
  };

  return (
    <div className="command-palette-overlay" role="presentation">
      <div className="command-palette-panel mica-panel" ref={panelRef}>
        <div className="command-palette-search">
          <Search size={16} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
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
                className={`command-palette-item ${index === activeIndex ? 'active' : ''}`}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => runCommand(item.id)}
              >
                <span className="command-palette-title">{item.title}</span>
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

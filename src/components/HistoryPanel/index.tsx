import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { History } from 'lucide-react';
import { useHistoryStore, type HistoryEntry } from '@/stores/history';
import {
  buildHistoryTimeline,
  formatHistoryEntryLabel,
  getHistoryEntryKey,
} from './historyTimeline';
import { useI18n } from '@/i18n';
import './HistoryPanel.css';

type HistoryPanelWindow = Window & {
  __canvasHistoryJumpTo?: (targetIndex: number) => Promise<boolean>;
};

interface DisplayHistoryItem {
  entry: HistoryEntry;
  index: number;
  key: string;
  label: string;
  isCurrent: boolean;
  isFuture: boolean;
}

const PENDING_INDICATOR_DELAY_MS = 150;

export function HistoryPanel(): JSX.Element {
  const { t } = useI18n();
  const undoStack = useHistoryStore((s) => s.undoStack);
  const redoStack = useHistoryStore((s) => s.redoStack);
  const [optimisticIndex, setOptimisticIndex] = useState<number | null>(null);
  const [slowPendingIndex, setSlowPendingIndex] = useState<number | null>(null);
  const jumpingRef = useRef(false);
  const pendingTimerRef = useRef<ReturnType<typeof window.setTimeout> | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);

  const { entries, currentIndex } = useMemo(
    () => buildHistoryTimeline(undoStack, redoStack),
    [undoStack, redoStack]
  );

  const effectiveCurrentIndex = optimisticIndex ?? currentIndex;

  useEffect(() => {
    return () => {
      if (pendingTimerRef.current !== null) {
        window.clearTimeout(pendingTimerRef.current);
      }
    };
  }, []);

  const items = useMemo<DisplayHistoryItem[]>(() => {
    const mapped = entries.map((entry, index) => ({
      entry,
      index,
      key: getHistoryEntryKey(entry, index),
      label: formatHistoryEntryLabel(entry),
      isCurrent: index === effectiveCurrentIndex,
      isFuture: index > effectiveCurrentIndex,
    }));
    return mapped.reverse();
  }, [entries, effectiveCurrentIndex]);

  const handleJump = useCallback(
    async (targetIndex: number): Promise<void> => {
      if (jumpingRef.current) return;
      if (targetIndex === currentIndex) return;

      const jumpTo = (window as HistoryPanelWindow).__canvasHistoryJumpTo;
      if (typeof jumpTo !== 'function') return;

      jumpingRef.current = true;
      setOptimisticIndex(targetIndex);
      pendingTimerRef.current = window.setTimeout(() => {
        setSlowPendingIndex(targetIndex);
      }, PENDING_INDICATOR_DELAY_MS);
      try {
        await jumpTo(targetIndex);
      } finally {
        if (pendingTimerRef.current !== null) {
          window.clearTimeout(pendingTimerRef.current);
          pendingTimerRef.current = null;
        }
        jumpingRef.current = false;
        setOptimisticIndex(null);
        setSlowPendingIndex(null);
      }
    },
    [currentIndex]
  );

  const handleListKeyDown = (event: React.KeyboardEvent<HTMLUListElement>): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const buttons = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>('button.history-panel__button') ?? []
    );
    if (buttons.length === 0) return;
    event.preventDefault();
    const focusedIdx = buttons.findIndex((btn) => btn === document.activeElement);
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    const nextIdx = focusedIdx < 0 ? 0 : (focusedIdx + delta + buttons.length) % buttons.length;
    buttons[nextIdx]?.focus();
  };

  if (entries.length === 0) {
    return (
      <div className="history-panel__empty">
        <History size={28} strokeWidth={1.3} aria-hidden="true" />
        <div className="history-panel__empty-title">{t('historyPanel.empty')}</div>
        <div className="history-panel__empty-hint">{t('historyPanel.emptyHint')}</div>
      </div>
    );
  }

  return (
    <div className="history-panel">
      <ul className="history-panel__list" ref={listRef} onKeyDown={handleListKeyDown}>
        {items.map((item) => (
          <li
            key={item.key}
            data-testid={`history-item-${item.index}`}
            className={`history-panel__item${item.isCurrent ? ' history-panel__item--current' : ''}${item.isFuture ? ' history-panel__item--future' : ''}${slowPendingIndex === item.index ? ' history-panel__item--pending' : ''}`}
          >
            <button
              type="button"
              className="history-panel__button"
              disabled={slowPendingIndex !== null}
              onClick={() => void handleJump(item.index)}
            >
              <span className="history-panel__label">{item.label}</span>
              {item.isCurrent && (
                <span className="history-panel__status">{t('historyPanel.current')}</span>
              )}
              {!item.isCurrent && item.isFuture && (
                <span className="history-panel__status">{t('historyPanel.future')}</span>
              )}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

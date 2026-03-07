/**
 * Pattern Picker Component
 *
 * A dropdown-style component for selecting patterns from the Pattern Library.
 * Displays pattern thumbnails in a grid and supports search filtering.
 */

import { useState, useEffect, useRef } from 'react';
import { ChevronDown, Plus, Search } from 'lucide-react';
import { LZ4Image } from '@/components/common/LZ4Image';
import {
  usePatternLibraryStore,
  useFilteredPatterns,
  getPatternThumbnailUrl,
  PatternResource,
} from '@/stores/pattern';
import { patternManager } from '@/utils/patternManager';
import { useI18n } from '@/i18n';
import { useStableScrollbarDrag } from '@/hooks/useStableScrollbarDrag';
import './PatternPicker.css';

interface PatternPickerProps {
  /** Currently selected pattern ID */
  selectedId: string | null;
  /** Callback when pattern is selected */
  onSelect: (patternId: string | null) => void;
  /** Whether the picker is disabled */
  disabled?: boolean;
  /** Size of thumbnails (default: 48) */
  thumbnailSize?: number;
  /** Brush-attached pattern fallback (not yet in library) */
  fallbackPattern?: {
    id: string;
    name: string;
    width?: number;
    height?: number;
  } | null;
}

export function PatternPicker({
  selectedId,
  onSelect,
  disabled = false,
  thumbnailSize = 48,
  fallbackPattern = null,
}: PatternPickerProps): JSX.Element {
  const { t } = useI18n();
  const patternGridScroll = useStableScrollbarDrag<HTMLDivElement>();
  const [isOpen, setIsOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  const { loadPatterns, isLoading, setSearchQuery, searchQuery } = usePatternLibraryStore();
  const allPatterns = usePatternLibraryStore((s) => s.patterns);
  const filteredPatterns = useFilteredPatterns();

  // Load patterns on mount
  useEffect(() => {
    loadPatterns();
  }, [loadPatterns]);

  // Close dropdown when clicking outside
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    }
    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside);
      return () => document.removeEventListener('mousedown', handleClickOutside);
    }
  }, [isOpen]);

  const selectedPattern = allPatterns.find((p) => p.id === selectedId);
  const isUnlistedSelectedPattern = !!selectedId && !selectedPattern;
  const displayedPattern =
    selectedPattern ??
    (isUnlistedSelectedPattern
      ? {
          id: selectedId,
          name:
            fallbackPattern && fallbackPattern.id === selectedId
              ? fallbackPattern.name
              : t('brushPanel.patternPicker.currentPattern'),
          width:
            fallbackPattern && fallbackPattern.id === selectedId
              ? fallbackPattern.width
              : undefined,
          height:
            fallbackPattern && fallbackPattern.id === selectedId
              ? fallbackPattern.height
              : undefined,
        }
      : null);

  const handlePatternClick = (pattern: PatternResource) => {
    handlePatternSelectById(pattern.id);
  };

  const handleClear = () => {
    onSelect(null);
    setIsOpen(false);
  };

  const handleCurrentBrushPatternClick = () => {
    if (!displayedPattern) return;
    handlePatternSelectById(displayedPattern.id);
  };

  const shouldShowCurrentBrushPatternRow = isUnlistedSelectedPattern;

  return (
    <div className={`pattern-picker ${disabled ? 'disabled' : ''}`} ref={dropdownRef}>
      {/* Trigger button */}
      <button
        className="pattern-picker-trigger"
        onClick={() => !disabled && setIsOpen(!isOpen)}
        disabled={disabled}
        type="button"
      >
        <div
          className="pattern-picker-preview"
          style={{ width: thumbnailSize, height: thumbnailSize }}
        >
          {displayedPattern ? (
            <LZ4Image
              src={getPatternThumbnailUrl(displayedPattern.id, thumbnailSize)}
              alt={displayedPattern.name}
              style={{ width: '100%', height: '100%', objectFit: 'contain' }}
            />
          ) : (
            <span className="pattern-picker-empty">{t('brushPanel.patternPicker.none')}</span>
          )}
        </div>
        <span className="pattern-picker-name">
          {displayedPattern?.name || t('brushPanel.patternPicker.selectPattern')}
        </span>
        <ChevronDown size={14} className="pattern-picker-chevron" />
      </button>

      {/* Dropdown */}
      {isOpen && (
        <div className="pattern-picker-dropdown">
          {/* Search bar */}
          <div className="pattern-picker-search">
            <Search size={14} />
            <input
              type="text"
              placeholder={t('brushPanel.patternPicker.searchPatterns')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              autoFocus
            />
          </div>

          {/* Pattern grid */}
          <div
            className="pattern-picker-grid"
            ref={patternGridScroll.containerRef}
            {...patternGridScroll.events}
          >
            {/* Clear option */}
            <button
              className={`pattern-grid-item ${selectedId === null ? 'selected' : ''}`}
              onClick={handleClear}
              title={t('brushPanel.patternPicker.noPattern')}
            >
              <div className="pattern-grid-thumbnail empty">
                <span>×</span>
              </div>
            </button>

            {renderGridContent()}
          </div>

          {shouldShowCurrentBrushPatternRow && displayedPattern && (
            <div className="pattern-picker-current-row-wrap">
              <div className="pattern-picker-current-row-label">
                {t('brushPanel.patternPicker.currentBrushPattern')}
              </div>
              <button
                className={`pattern-picker-current-row ${selectedId === displayedPattern.id ? 'selected' : ''}`}
                onClick={handleCurrentBrushPatternClick}
                title={
                  displayedPattern.width && displayedPattern.height
                    ? `${displayedPattern.name} (${displayedPattern.width}×${displayedPattern.height})`
                    : displayedPattern.name
                }
              >
                <div
                  className="pattern-picker-current-thumb"
                  style={{ width: thumbnailSize, height: thumbnailSize }}
                >
                  <LZ4Image
                    src={getPatternThumbnailUrl(displayedPattern.id, thumbnailSize)}
                    alt={displayedPattern.name}
                    style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                  />
                </div>
                <span className="pattern-picker-current-name">{displayedPattern.name}</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );

  function handlePatternSelectById(patternId: string): void {
    onSelect(patternId);
    setIsOpen(false);
    // Pre-load pattern immediately to avoid delay on first stroke
    void patternManager.loadPattern(patternId);
  }

  function renderGridContent(): JSX.Element | JSX.Element[] {
    if (isLoading) {
      return <div className="pattern-picker-loading">{t('brushPanel.patternPicker.loading')}</div>;
    }

    if (filteredPatterns.length === 0) {
      return (
        <div className="pattern-picker-empty-state">
          {t('brushPanel.patternPicker.noPatternsFound')}
          <br />
          {t('brushPanel.patternPicker.importPatHint')}
        </div>
      );
    }

    return filteredPatterns.map((pattern) => (
      <button
        key={pattern.id}
        className={`pattern-grid-item ${pattern.id === selectedId ? 'selected' : ''}`}
        onClick={() => handlePatternClick(pattern)}
        title={`${pattern.name} (${pattern.width}×${pattern.height})`}
      >
        <div className="pattern-grid-thumbnail">
          <LZ4Image
            src={getPatternThumbnailUrl(pattern.id, thumbnailSize)}
            alt={pattern.name}
            style={{ width: '100%', height: '100%', objectFit: 'contain' }}
          />
        </div>
      </button>
    ));
  }
}

/**
 * Compact pattern preview button (shows thumbnail + dropdown chevron)
 * For use in tight spaces like the Texture Settings header
 */
interface PatternPreviewButtonProps {
  patternId: string | null;
  onClick: () => void;
  size?: number;
}

export function PatternPreviewButton({
  patternId,
  onClick,
  size = 40,
}: PatternPreviewButtonProps): JSX.Element {
  const { t } = useI18n();
  const patternUrl = patternId ? getPatternThumbnailUrl(patternId, size) : null;

  return (
    <button
      className="pattern-preview-button"
      onClick={onClick}
      title={
        patternId
          ? t('brushPanel.patternPicker.clickToChangePattern')
          : t('brushPanel.patternPicker.selectAPattern')
      }
      style={{ width: size, height: size }}
    >
      {patternUrl ? (
        <LZ4Image
          src={patternUrl}
          alt={t('brushPanel.texture.pattern')}
          style={{ width: '100%', height: '100%', objectFit: 'contain' }}
        />
      ) : (
        <Plus size={16} className="pattern-preview-add-icon" />
      )}
    </button>
  );
}

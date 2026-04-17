import { useCallback, useEffect, useState } from 'react';
import type { AppMode } from '@/artboard/types';
import type { NewFileCreateValues } from '@/components/NewFilePanel';
import { useArtboardStore } from '@/stores/artboard';

export function useArtboardCanvasCreateDialog(appMode: AppMode) {
  const createCanvasFromBoardWithOptions = useArtboardStore(
    (s) => s.createCanvasFromBoardWithOptions
  );
  const [showArtboardNewCanvasPanel, setShowArtboardNewCanvasPanel] = useState(false);

  const handleRequestArtboardCreateCanvas = useCallback(() => {
    setShowArtboardNewCanvasPanel(true);
  }, []);

  const handleCreateArtboardCanvas = useCallback(
    (payload: NewFileCreateValues) => {
      void createCanvasFromBoardWithOptions(payload).then((ok) => {
        if (ok) {
          setShowArtboardNewCanvasPanel(false);
        }
      });
    },
    [createCanvasFromBoardWithOptions]
  );

  useEffect(() => {
    if (appMode !== 'artboard-browse') {
      setShowArtboardNewCanvasPanel(false);
    }
  }, [appMode]);

  return {
    showArtboardNewCanvasPanel,
    setShowArtboardNewCanvasPanel,
    handleRequestArtboardCreateCanvas,
    handleCreateArtboardCanvas,
  };
}

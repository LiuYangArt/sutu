import { useRef } from 'react';
import { Check, Grid3x3 } from 'lucide-react';
import { useI18n } from '@/i18n';
import { useToastStore } from '@/stores/toast';
import { displayTarget } from '@/document/displayActions';
import { documentTarget, sameDocument } from '@/document/transactions';
import { parseDisplayCube, luminanceTable } from '../../../packages/engine/displayLut';

export function ProofMenu({ close }: { close: () => void }) {
  const { t } = useI18n();
  const file = useRef<HTMLInputElement>(null);
  const target = displayTarget();
  if (!target) return null;
  const active = target.active();
  const failure = () =>
    useToastStore.getState().pushToast(t('toolbar.menu.proofError'), { variant: 'error' });
  const owner = documentTarget();
  async function load(item?: File) {
    close();
    if (!item) return;
    try {
      if (item.size > 16 * 1024 * 1024 || !item.name.toLowerCase().endsWith('.cube'))
        throw Error('INVALID_FORMAT');
      const table = parseDisplayCube(await item.text());
      if (!sameDocument(owner) || target !== displayTarget()) throw Error('STALE_DOCUMENT');
      target?.set(table);
    } catch {
      failure();
    }
  }
  return (
    <>
      <button
        type="button"
        data-testid="proof-gray"
        aria-pressed={active}
        className="menu-item"
        onClick={() => {
          try {
            target.set(active ? null : luminanceTable());
          } catch {
            failure();
          }
          close();
        }}
      >
        <Check size={16} />
        <span>{t(active ? 'toolbar.menu.proofOff' : 'toolbar.menu.proofGray')}</span>
      </button>
      <input
        ref={file}
        data-testid="proof-file"
        type="file"
        hidden
        accept=".cube"
        onChange={(event) => void load(event.currentTarget.files?.[0])}
      />
      <button type="button" className="menu-item" onClick={() => file.current?.click()}>
        <Grid3x3 size={16} />
        <span>{t('toolbar.menu.proofLoad')}</span>
      </button>
    </>
  );
}

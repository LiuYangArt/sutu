import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ImagePlus } from 'lucide-react';
import { useI18n } from '@/i18n';
import { createApproval } from '@/document/patchApproval';
import { useSelectionStore } from '@/stores/selection';
import './PatchDialog.css';

type Preview = Awaited<ReturnType<ReturnType<typeof createApproval>['preview']>>;
function Sample({ pixels, label }: { pixels: ImageData; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    ref.current?.getContext('2d')?.putImageData(pixels, 0, 0);
  }, [pixels]);
  return (
    <figure>
      <figcaption>{label}</figcaption>
      <canvas ref={ref} width={pixels.width} height={pixels.height} aria-label={label} />
    </figure>
  );
}
function PatchDialog({ close }: { close: () => void }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [session] = useState(createApproval);
  const [reference, setReference] = useState<{ result: ImageData; expiresAt: number }>();
  const [file, setFile] = useState<File>();
  const [opacity, setOpacity] = useState(100);
  const [newLayer, setNewLayer] = useState(false);
  const [fit, setFit] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const closed = useRef(false);
  const { region } = session;
  const cancel = () => {
    closed.current = true;
    session.revoke();
    close();
  };
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    // React Strict Mode rehearses effects. Only a detached node ends the grant.
    return () => {
      node.close();
      queueMicrotask(() => {
        if (!node.isConnected) session.revoke();
      });
    };
  }, [session]);
  useEffect(() => {
    if (error || busy) return;
    const timer = setInterval(() => {
      if (
        !session.valid() ||
        (reference && performance.now() >= reference.expiresAt) ||
        (preview && performance.now() >= preview.expiresAt)
      ) {
        session.revoke('expired');
        setReference(undefined);
        setPreview(undefined);
        setFile(undefined);
        setError('patch.stale');
      }
    }, 250);
    return () => clearInterval(timer);
  }, [reference, preview, busy, session, error]);
  async function inspectComposite() {
    if (busy || error) return;
    setBusy(true);
    try {
      const ref = await session.composite();
      if (!closed.current) setReference(ref);
    } catch {
      session.revoke('rejected');
      if (!closed.current) setError('patch.failure');
    } finally {
      if (!closed.current) setBusy(false);
    }
  }
  async function proceed() {
    if (!file || busy || error) return;
    setBusy(true);
    try {
      if (preview) {
        await preview.apply();
        close();
      } else {
        const result = await session.preview(file, fit ? 'fit' : 'cover', newLayer, opacity);
        if (!closed.current) setPreview(result);
      }
    } catch (e) {
      session.revoke('rejected');
      if (!closed.current) {
        const message = e instanceof Error ? e.message : '';
        setFile(undefined);
        setPreview(undefined);
        setError(
          message === 'LIMIT'
            ? 'patch.limit'
            : message === 'NO_CHANGE'
              ? 'patch.same'
              : message === 'STALE_SNAPSHOT'
                ? 'patch.stale'
                : 'patch.failure'
        );
      }
    } finally {
      if (!closed.current) setBusy(false);
    }
  }
  const job = session.job();
  return createPortal(
    <dialog
      className="patch-dialog mica-panel"
      ref={dialog}
      aria-labelledby="patch-title"
      data-testid="patch-dialog"
      data-job-id={job.jobId}
      data-job-phase={job.phase}
      data-generation={job.generation}
      onCancel={(e) => {
        e.preventDefault();
        cancel();
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <h2 id="patch-title">{t('patch.title')}</h2>
      <p>
        {session.layer} · {region?.width} × {region?.height} px · ({region?.x}, {region?.y}) · v
        {session.revision}
      </p>
      {error ? (
        <p role="alert">{t(error)}</p>
      ) : reference ? (
        <Sample pixels={reference.result} label={t('patch.compositeLabel')} />
      ) : preview ? (
        <>
          {preview.color.requiresNotice && (
            <p role="status" data-testid="proof-conversion">
              {t('patch.profileNotice')}
            </p>
          )}
          <div className="patch-compare">
            <Sample pixels={preview.before} label={t('patch.before')} />
            <Sample pixels={preview.after} label={t('patch.after')} />
          </div>
          <p>
            {t(newLayer ? 'patch.layerHint' : 'patch.commitHint')}
            {newLayer && ' · ' + t('patch.opacity') + ' ' + opacity + '%'}
          </p>
        </>
      ) : (
        <>
          <button
            type="button"
            disabled={busy}
            data-testid="patch-composite"
            onClick={() => void inspectComposite()}
          >
            {t('patch.composite')}
          </button>
          <p>{t('patch.scope')}</p>
          <input
            type="file"
            aria-label={t('patch.png')}
            accept="image/png"
            disabled={busy}
            onChange={(e) => setFile(e.target.files?.[0])}
          />
          <label>
            <input
              type="checkbox"
              disabled={busy}
              checked={fit}
              onChange={(e) => setFit(e.target.checked)}
            />
            {t('patch.fit')}
          </label>
          <label>
            <input
              type="checkbox"
              data-testid="patch-layer"
              checked={newLayer}
              disabled={busy}
              onChange={(e) => setNewLayer(e.target.checked)}
            />
            {t('patch.layer')}
          </label>
          {newLayer && (
            <label>
              {t('patch.opacity')}{' '}
              <input
                type="range"
                min={1}
                max={100}
                disabled={busy}
                data-testid="patch-opacity"
                value={opacity}
                onChange={(e) => setOpacity(Number(e.target.value))}
              />
              {opacity}%
            </label>
          )}
        </>
      )}
      <footer>
        <button type="button" data-testid="patch-cancel" onClick={cancel}>
          {t(error ? 'patch.close' : 'patch.cancel')}
        </button>
        {!error && !reference && (
          <button
            type="button"
            className="patch-primary"
            data-testid={preview ? 'patch-apply' : 'patch-preview'}
            disabled={!file || busy}
            onClick={() => void proceed()}
          >
            {t(busy ? 'patch.busy' : preview ? 'patch.apply' : 'patch.read')}
          </button>
        )}
      </footer>
    </dialog>,
    document.body
  );
}
export function PatchButton({ editable }: { editable: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const ready = useSelectionStore((s) => s.hasSelection && !s.selectionMaskPending && !!s.bounds);
  return (
    <>
      <button
        type="button"
        data-testid="patch-open"
        className="toolbar-btn"
        aria-label={t('patch.title')}
        title={t(editable && ready ? 'patch.title' : 'patch.needs')}
        disabled={!editable || !ready}
        onClick={() => setOpen(true)}
      >
        <ImagePlus size={16} />
      </button>
      {open && <PatchDialog close={() => setOpen(false)} />}
    </>
  );
}

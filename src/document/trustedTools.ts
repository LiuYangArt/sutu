import type { Authority } from '../../packages/contracts/access';
import type { createLocalApi } from './localApi';
import { useDocumentStore } from '@/stores/document';
import { useSelectionStore } from '@/stores/selection';
import { documentTarget, sameDocument } from './transactions';
import { onDocumentRetired } from '@/stores/desktopWorkspaceState';
import { useAppExitStore, isAppExitBlockingInput } from '@/stores/appExit';

// Compiled-in code only. This manifest cannot supply a path or an executable.
const builtin = {
  id: 'builtin.local-png',
  sdkVersion: 1,
  permissions: ['canvas:read', 'canvas:write'],
  capabilities: ['document.inspect', 'layer.snapshot', 'image.stage', 'image.commit'],
  load: () => import('./localApi'),
} as const;
type Request = ReturnType<typeof createLocalApi>;
type Call = (input: unknown) => ReturnType<Request>;
let serial = 0;
export function trustedToolHost(report: (event: string, generation: number) => void = () => {}) {
  let current: Authority | undefined, pending: Promise<Call> | undefined;
  let dispose: (() => void) | undefined;
  let lifetime: AbortController | undefined;
  let grant: 'none' | 'snapshot' | 'allowed' | 'staged' | 'spent' = 'none';
  let leaseTimer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let detach: (() => void) | undefined;
  function deactivate(reason = 'REVOKED') {
    const subject = current;
    if (!subject) return;
    clearTimeout(leaseTimer);
    grant = 'none';
    current = undefined;
    pending = undefined;
    subject.trusted = false;
    subject.granted = [];
    clearTimeout(timer);
    detach?.();
    detach = undefined;
    dispose?.();
    dispose = undefined;
    busy = false;
    const closed = lifetime;
    lifetime = undefined;
    closed?.abort(Error(reason));
    report(reason, subject.generation);
  }
  // Limit every host operation, including the local decoder, to its original grant.
  async function run<T>(work: (signal: AbortSignal) => Promise<T>) {
    const owner = current,
      signal = lifetime?.signal;
    if (!owner || !signal) throw Error('REVOKED');
    if (busy) throw Error('BUSY');
    busy = true;
    let stop!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
    });
    timer = setTimeout(() => {
      if (current === owner) deactivate('TIMEOUT');
    }, 30000);
    try {
      const value = await Promise.race([work(signal), cancelled]);
      signal.throwIfAborted();
      return value;
    } finally {
      signal.removeEventListener('abort', stop);
      if (current === owner) {
        clearTimeout(timer);
        busy = false;
      }
    }
  }
  function activate(id: string, version: number, composite = false) {
    if (id !== builtin.id || version !== builtin.sdkVersion) throw Error('UNSUPPORTED_TOOL');
    if (isAppExitBlockingInput()) throw Error('CLOSING');
    if (pending) {
      if (current?.capabilities.includes('composite.snapshot') !== composite)
        throw Error('SCOPE_CONFLICT');
      return pending;
    }
    const origin = documentTarget();
    const layerId = useDocumentStore.getState().activeLayerId;
    const selection = useSelectionStore.getState();
    let captured = false;
    const principal: Authority = {
      pluginId: id,
      generation: ++serial,
      trusted: true,
      declared: builtin.permissions,
      capabilities: composite
        ? ['document.inspect', 'layer.snapshot', 'composite.snapshot']
        : builtin.capabilities,
      granted: ['canvas:read'],
    };
    current = principal;
    lifetime = new AbortController();
    const retire = onDocumentRetired(() => deactivate('REVOKED'));
    const exit = useAppExitStore.subscribe((s) => {
      if (s.phase !== 'idle') deactivate('CLOSING');
    });
    detach = () => {
      retire();
      exit();
    };
    report(composite ? 'allow-composite' : 'allow-read', principal.generation);
    const guard = () => {
      if (current !== principal || !sameDocument(origin) || isAppExitBlockingInput())
        throw Error('REVOKED');
      return principal;
    };
    pending = run(() => builtin.load())
      .then((module) => {
        guard();
        const request = module.createLocalApi(guard);
        dispose = request.dispose;
        request.watch();
        return async (input: unknown) => {
          guard();
          if (busy) throw Error('BUSY');
          const args = input as { op?: unknown; source?: unknown; scope?: unknown };
          if (args?.op === 'layer.snapshot') {
            const live = useSelectionStore.getState();
            if (captured || composite !== (args.source === 'composite')) throw Error('DENIED');
            if (
              !live.hasSelection ||
              !live.bounds ||
              live.bounds.width * live.bounds.height > 1048576 ||
              (args.scope !== 'selection' && !live.compactSelectionMask?.isFullCanvasSolid)
            )
              throw Error('DENIED');
            if (
              live.revision !== selection.revision ||
              live.selectionMaskBuildId !== selection.selectionMaskBuildId ||
              layerId !== useDocumentStore.getState().activeLayerId ||
              origin.expectedRevision !== documentTarget().expectedRevision
            )
              throw Error('STALE_SNAPSHOT');
            captured = true;
          }
          const op = args?.op;
          const writing = op === 'image.stage' || op === 'image.commit';
          if (writing && grant !== (op === 'image.stage' ? 'allowed' : 'staged'))
            throw Error('DENIED');
          let staged = false;
          try {
            const result = await run(() => request(input));
            guard();
            if (op === 'layer.snapshot' && 'image' in result) {
              if (!composite) grant = 'snapshot';
              leaseTimer = setTimeout(
                () => {
                  if (current === principal) deactivate('EXPIRED');
                },
                Math.max(0, result.image.expiresAt - performance.now())
              );
            }
            if (op === 'image.stage') {
              grant = 'staged';
              staged = true;
            }
            return result;
          } finally {
            if (writing && !staged && current === principal) {
              grant = 'spent';
              principal.granted = ['canvas:read'];
            }
          }
        };
      })
      .catch((error) => {
        if (current === principal) deactivate();
        throw error;
      });
    return pending;
  }
  function allowWrite() {
    if (!current || !current.capabilities.includes('image.commit')) throw Error('REVOKED');
    if (busy || grant !== 'snapshot') throw Error('DENIED');
    grant = 'allowed';
    current.granted = ['canvas:read', 'canvas:write'];
  }
  return { activate, allowWrite, deactivate, run, active: () => !!current };
}

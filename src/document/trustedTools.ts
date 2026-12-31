import type { Authority } from '../../packages/contracts/access';
import type { createLocalApi } from './localApi';

// Compiled-in tools only. No manifest-supplied paths, worker or network permissions.
const builtin = {
  id: 'builtin.local-png',
  sdkVersion: 1,
  permissions: ['canvas:read', 'canvas:write'],
  capabilities: ['document.inspect', 'layer.snapshot', 'image.stage', 'image.commit'],
  load: () => import('./localApi'),
} as const;
type Request = ReturnType<typeof createLocalApi>;
export function trustedToolHost() {
  let generation = 0;
  let current: Authority | undefined;
  let pending: Promise<Request> | undefined;
  function deactivate() {
    if (!current) return;
    current.generation = ++generation;
    current.granted = [];
    current.trusted = false;
    current = undefined;
    pending = undefined;
  }
  function activate(id: string, version: number) {
    if (id !== builtin.id || version !== builtin.sdkVersion) throw Error('UNSUPPORTED_TOOL');
    if (pending) return pending;
    const principal: Authority = {
      pluginId: id,
      generation: ++generation,
      trusted: true,
      declared: builtin.permissions,
      capabilities: builtin.capabilities,
      granted: ['canvas:read'],
    };
    current = principal;
    pending = builtin
      .load()
      .then((module) => {
        if (current !== principal) throw Error('REVOKED');
        return module.createLocalApi(() => principal);
      })
      .catch((error) => {
        if (current === principal) deactivate();
        throw error;
      });
    return pending;
  }
  function allowWrite() {
    if (!current) throw Error('REVOKED');
    current.granted = ['canvas:read', 'canvas:write'];
  }
  return { activate, allowWrite, deactivate, active: () => !!current };
}

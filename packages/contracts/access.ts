// Host-issued grants for trusted code. This is not process isolation.
export type Grant = 'canvas:read' | 'canvas:write';
export type Capability =
  | 'document.batch'
  | 'document.inspect'
  | 'layer.snapshot'
  | 'composite.snapshot'
  | 'selection.clear'
  | 'image.stage'
  | 'image.commit';
export interface Authority {
  pluginId: string;
  generation: number;
  trusted: boolean;
  declared: readonly Grant[];
  granted: readonly Grant[];
  capabilities: readonly Capability[];
}
export function authorize(host: Authority, operation: Capability) {
  if (
    !host.trusted ||
    !host.pluginId ||
    !Number.isSafeInteger(host.generation) ||
    host.generation < 1
  )
    throw Error('UNTRUSTED');
  const needs: Grant[] =
    operation === 'document.batch' ||
    operation === 'selection.clear' ||
    operation === 'image.commit' ||
    operation === 'image.stage'
      ? ['canvas:read', 'canvas:write']
      : ['canvas:read'];
  if (needs.some((p) => !host.declared.includes(p) || !host.granted.includes(p)))
    throw Error('DENIED');
  if (!host.capabilities.includes(operation)) throw Error('UNSUPPORTED_CAPABILITY');
}

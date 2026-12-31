// The idle tick describes the live head. A background job owns the immutable version it captured.
export function durable(job) {
  const receipt = job.receipt;
  return (
    !job.error &&
    !!receipt?.checkpointId &&
    Number.isSafeInteger(receipt.target?.contentVersion) &&
    !!receipt.target.docId &&
    job.persistStart >= job.start &&
    receipt.persistedAt >= job.persistStart &&
    job.end >= receipt.persistedAt &&
    ((job.current === true && receipt.binding === 'current') ||
      (job.current === false && receipt.binding === 'superseded' && job.stroke < 100))
  );
}
export function confirmedBatch(jobs, requireReadback) {
  const saves = jobs.filter((j) => j.kind === 'autoSave');
  return (
    saves.length === 10 &&
    saves.every(
      (j, i) =>
        j.ok &&
        j.stroke === (i + 1) * 10 &&
        durable(j) &&
        j.receipt.target.docId === saves[0].receipt.target.docId &&
        (!requireReadback ||
          (/^[0-9a-f]{64}$/.test(j.originalHash) && j.originalHash === j.recoveredHash))
    ) &&
    new Set(saves.map((j) => j.receipt.checkpointId)).size === 10
  );
}
export async function projectHash(project) {
  if (project?.width !== 8192 || project.height !== 8192 || project.layers.length !== 1)
    throw Error('Unexpected recovery shape');
  const layer = project.layers[0];
  const bytes = new Uint8Array(layer.layerPngBytes);
  if (layer.type !== 'raster' || bytes.length < 33 || bytes[0] !== 137)
    throw Error('Missing recovery raster');
  const metadata = [
    'id',
    'name',
    'type',
    'visible',
    'locked',
    'opacity',
    'blendMode',
    'offsetX',
    'offsetY',
  ].map((k) => layer[k]);
  const raster = await crypto.subtle.digest('SHA-256', bytes);
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(
      JSON.stringify([
        project.width,
        project.height,
        project.dpi,
        metadata,
        Array.from(new Uint8Array(raster)),
      ])
    )
  );
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}

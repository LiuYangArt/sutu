import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { it, expect } from 'vitest';
import {
  canCommitSnapshot,
  patchToSource,
} from '../../docs/plans/v2-architecture/snapshot-example.ts';

it('type-checks the SDK and both examples together, without executing Markdown', () => {
  const dir = path.resolve('docs/plans/v2-architecture');
  const md = readFileSync(path.join(dir, 'sutu-plugin-sdk-draft.md'), 'utf8');
  const blocks = [...md.matchAll(/^```ts\r?\n([\s\S]*?)^```/gm)].map((m) => m[1]);
  expect(blocks).toHaveLength(3);
  const options = {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    types: [],
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
  const file = path.join(dir, 'sdk-draft.virtual.ts').replaceAll('\\', '/');
  const host = ts.createCompilerHost(options);
  const read = host.readFile;
  host.readFile = (name) => (name.replaceAll('\\', '/') === file ? blocks.join('\n') : read(name));
  const program = ts.createProgram([file], options, host);
  const errors = ts.getPreEmitDiagnostics(program);
  expect(ts.formatDiagnostics(errors, host)).toBe('');
}, 15000);

const base = {
  workspaceId: 'w',
  docId: 'a',
  documentEpoch: 1,
  selectionRevision: 2,
  baseRevision: 3,
};
const active = { ...base, revision: 3, writeState: 'idle' };

it('checks identity and write state at commit time', () => {
  expect(canCommitSnapshot(base, active)).toBe('OK');
  for (const change of [
    { workspaceId: 'x' },
    { docId: 'b' },
    { documentEpoch: 2 },
    { revision: 4 },
    { selectionRevision: 3 },
  ]) {
    expect(canCommitSnapshot(base, { ...active, ...change })).toBe('STALE_SNAPSHOT');
  }
  for (const writeState of ['stroke', 'transform', 'committing', 'closing']) {
    expect(canCommitSnapshot(base, { ...active, writeState })).toBe('BUSY');
  }
});

it('maps patch pixels through the export offset, crop and resampling exactly once', () => {
  const source = { a: 2, b: 0, c: 0, d: 2, tx: -20, ty: -40 };
  const image = { a: 0.5, b: 0, c: 0, d: 0.5, tx: 60, ty: 80 };
  expect(patchToSource(source, image)).toEqual({ a: 0.25, b: 0, c: 0, d: 0.25, tx: 40, ty: 60 });
  expect(() => patchToSource({ ...source, d: 0 }, image)).toThrow();
});

import { checkPlacement } from '../../packages/contracts/snapshot.ts';
it('revalidates the lease, outer target, plugin and device at publication', () => {
  const lease = Object.freeze({
    ...base,
    snapshotId: 's',
    pluginId: 'trusted',
    generation: 1,
    deviceEpoch: 4,
    expiresAt: 100,
  });
  const request = {
    snapshotId: 's',
    target: { workspaceId: 'w', docId: 'a', documentEpoch: 1, expectedRevision: 3 },
  };
  const context = {
    ...active,
    docKind: 'canvas',
    deviceLost: false,
    deviceEpoch: 4,
    pluginId: 'trusted',
    generation: 1,
  };
  expect(checkPlacement(lease, request, context, 1)).toBe('OK');
  for (const [change, code] of [
    [{ writeState: 'committing' }, 'BUSY'],
    [{ generation: 2 }, 'REVOKED'],
    [{ pluginId: 'other' }, 'REVOKED'],
    [{ deviceLost: true }, 'DEVICE_LOST'],
    [{ deviceEpoch: 5 }, 'DEVICE_LOST'],
    [{ docKind: 'skysphere' }, 'UNSUPPORTED_DOC_KIND'],
    [{ selectionRevision: 3 }, 'STALE_SNAPSHOT'],
  ])
    expect(checkPlacement(lease, request, { ...context, ...change }, 2)).toBe(code);
  expect(checkPlacement(lease, request, context, 100)).toBe('STALE_SNAPSHOT');
  expect(
    checkPlacement(lease, { ...request, target: { ...request.target, docId: 'b' } }, context, 2)
  ).toBe('STALE_SNAPSHOT');
});

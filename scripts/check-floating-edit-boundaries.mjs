import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

const allowDirectStoreAccess = new Set([
  'src/components/Canvas/floatingEdit/public.ts',
  'src/components/Canvas/moveTool/finalizeMoveFloatingSelectionSession.ts',
  'src/components/Canvas/moveTool/persistSharedSelectionSession.ts',
  'src/components/Canvas/moveTool/sessionPreparation.ts',
  'src/components/Canvas/useMoveTool.ts',
  'src/components/Canvas/moveTool/floatingSelectionTransformHandoff.ts',
]);

const canvasDirectory = 'src/components/Canvas';
const files = (await readdir(canvasDirectory, { recursive: true }))
  .map((file) => path.join(canvasDirectory, file))
  .filter((file) => file.endsWith('.ts') || file.endsWith('.tsx'))
  .filter(
    (file) =>
      !file.includes('__tests__') && !file.endsWith('.test.ts') && !file.endsWith('.test.tsx')
  );

const violations = [];
for (const file of files) {
  const normalized = file.replaceAll('\\', '/');
  if (allowDirectStoreAccess.has(normalized)) continue;
  const source = await readFile(file, 'utf8');
  if (source.includes('@/stores/floatingSelectionSession')) violations.push(normalized);
}

if (violations.length > 0) {
  console.error(`Floating edit boundary violations:\n${violations.join('\n')}`);
  process.exitCode = 1;
} else {
  console.log('Floating edit boundaries: ok');
}

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const ALLOWED_KEYDOWN_FILES = new Set([
  'src/App.tsx',
  'src/commands/runtime.ts',
  'src/components/Artboard/ArtboardWorkspace.tsx',
  'src/components/Canvas/BrushQuickPanel.tsx',
  'src/components/Canvas/canvasUi/useCanvasUiInteractions.ts',
  'src/components/Canvas/ColorQuickPanel.tsx',
  'src/components/Canvas/inputSession/classicShiftSession.ts',
  'src/components/Canvas/LassoSplineAnchorContextMenu.tsx',
  'src/components/Canvas/SelectionContextMenu.tsx',
  'src/components/Canvas/SelectionFeatherDialog.tsx',
  'src/components/Canvas/StrokeSplineOverlay.tsx',
  'src/components/Canvas/useAltEyedropper.ts',
  'src/components/Canvas/useCursor.ts',
  'src/components/Canvas/useFreeTransformTool.ts',
  'src/components/Canvas/useKeyboardShortcuts.ts',
  'src/components/Canvas/useSelectionHandler.ts',
  'src/components/Canvas/useShiftLineMode.ts',
  'src/components/CurveEditor/useSingleChannelCurveEditor.ts',
  'src/components/CurvesPanel/index.tsx',
  'src/components/LayerPanel/index.tsx',
  'src/components/SettingsPanel/ShortcutKeysSettings.tsx',
  'src/components/Toolbar/ToolbarSelect.tsx',
  'src/web-entry/WebLandingPage.tsx',
]);

const KEYDOWN_LISTENER_PATTERN = /addEventListener\s*\(\s*['"]keydown['"]/;
const DEFAULT_BINDINGS_ACCESS_PATTERN = /\.defaultBindings\b/;

function walkTsFiles(dirPath, output = []) {
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'test') continue;
      walkTsFiles(fullPath, output);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!/\.(ts|tsx)$/.test(entry.name)) continue;
    if (/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) continue;
    output.push(fullPath.replaceAll('\\', '/'));
  }
  return output;
}

const files = walkTsFiles('src');
const keydownViolations = [];
const defaultBindingsViolations = [];

for (const file of files) {
  const source = readFileSync(file, 'utf8');
  if (KEYDOWN_LISTENER_PATTERN.test(source) && !ALLOWED_KEYDOWN_FILES.has(file)) {
    keydownViolations.push(file);
  }
  if (file.startsWith('src/components/') && DEFAULT_BINDINGS_ACCESS_PATTERN.test(source)) {
    defaultBindingsViolations.push(file);
  }
}

if (keydownViolations.length > 0 || defaultBindingsViolations.length > 0) {
  if (keydownViolations.length > 0) {
    console.error(
      `[check-shortcut-boundaries] New parallel keydown listeners are forbidden (route via src/commands/registry.ts + runtime.ts):\n${keydownViolations.join('\n')}`
    );
  }
  if (defaultBindingsViolations.length > 0) {
    console.error(
      `[check-shortcut-boundaries] UI components must use useShortcutLabel() instead of reading .defaultBindings directly:\n${defaultBindingsViolations.join('\n')}`
    );
  }
  process.exitCode = 1;
} else {
  console.log('[check-shortcut-boundaries] OK: shortcut dispatch and label boundaries respected.');
}

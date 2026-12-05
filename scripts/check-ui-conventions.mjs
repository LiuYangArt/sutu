import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

// 1. Toolbar native <select> ban
const toolbarDirectory = 'src/components/Toolbar';
const toolbarFiles = readdirSync(toolbarDirectory, { recursive: true })
  .map((file) => path.join(toolbarDirectory, file))
  .filter((file) => file.endsWith('.tsx'))
  .filter((file) => !file.includes('__tests__') && !file.endsWith('.test.tsx'));

const selectViolations = toolbarFiles.filter((file) =>
  /<select(?:\s|>)/u.test(readFileSync(file, 'utf8'))
);

// 2. CSS token ratchet for src/components/**/*.css (blocks any new raw hex colors or numeric z-index)
const LEGACY_CSS_HEX_MAX = {
  'src/components/AIGeneratorPanel/AIGeneratorPanel.css': 5,
  'src/components/Artboard/ArtboardWorkspace.css': 3,
  'src/components/BrushLibrary/BrushLibraryPanel.css': 1,
  'src/components/BrushPanel/BrushPanel.css': 1,
  'src/components/Canvas/StrokeSplineOverlay.css': 2,
  'src/components/ColorPanel/SaturationSquare.css': 2,
  'src/components/ColorPanel/VerticalHueSlider.css': 7,
  'src/components/CurvesPanel/CurvesPanel.css': 10,
  'src/components/DebugPanel/DebugPanel.css': 60,
  'src/components/GradientEditor/GradientEditor.css': 3,
  'src/components/NewFilePanel/NewFilePanel.css': 1,
  'src/components/QuickExportPanel/QuickExportPanel.css': 1,
  'src/components/SettingsPanel/SettingsPanel.css': 15,
  'src/components/SettingsPanel/ShortcutKeysSettings.css': 2,
  'src/components/UI/ToastLayer.css': 5,
};

const LEGACY_CSS_ZINDEX_MAX = {
  'src/components/AIGeneratorPanel/AIGeneratorPanel.css': 2,
  'src/components/Artboard/ArtboardWorkspace.css': 1,
  'src/components/BrushLibrary/BrushLibraryPanel.css': 1,
  'src/components/BrushPanel/settings/PatternPicker.css': 1,
  'src/components/Canvas/Canvas.css': 7,
  'src/components/Canvas/StrokeSplineOverlay.css': 1,
  'src/components/Canvas/TransformOverlay.css': 1,
  'src/components/ColorPanel/ColorPanel.css': 1,
  'src/components/ColorPanel/SaturationSquare.css': 1,
  'src/components/ColorPanel/VerticalHueSlider.css': 1,
  'src/components/DebugPanel/DebugPanel.css': 1,
  'src/components/PatternLibrary/PatternLibraryPanel.css': 1,
  'src/components/UI/ToastLayer.css': 1,
};

const componentsDir = 'src/components';
const cssFiles = readdirSync(componentsDir, { recursive: true })
  .map((file) => path.join(componentsDir, file).replaceAll('\\', '/'))
  .filter((file) => file.endsWith('.css'));

const cssViolations = [];
for (const file of cssFiles) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  const hexCount = lines.filter(
    (line) => /#[0-9a-fA-F]{3,8}\b/.test(line) && !line.trim().startsWith('/*')
  ).length;
  const zCount = lines.filter(
    (line) => /z-index\s*:\s*\d+/.test(line) && !line.trim().startsWith('/*')
  ).length;

  const hexCap = LEGACY_CSS_HEX_MAX[file] ?? 0;
  const zCap = LEGACY_CSS_ZINDEX_MAX[file] ?? 0;

  if (hexCount > hexCap) {
    cssViolations.push(
      `${file}: ${hexCount} hardcoded hex color(s) exceeds cap ${hexCap} (use tokens from src/styles/global.css)`
    );
  }
  if (zCount > zCap) {
    cssViolations.push(
      `${file}: ${zCount} numeric z-index value(s) exceeds cap ${zCap} (use --z-* tokens from src/styles/global.css)`
    );
  }
}

if (selectViolations.length > 0 || cssViolations.length > 0) {
  if (selectViolations.length > 0) {
    console.error(
      `[check-ui-conventions] Toolbar dropdowns must use ToolbarSelect:\n${selectViolations.join('\n')}`
    );
  }
  if (cssViolations.length > 0) {
    console.error(
      `[check-ui-conventions] Component CSS must use design tokens from src/styles/global.css:\n${cssViolations.join('\n')}`
    );
  }
  process.exitCode = 1;
} else {
  console.log('[check-ui-conventions] OK: toolbar dropdowns and CSS token ratchets pass.');
}

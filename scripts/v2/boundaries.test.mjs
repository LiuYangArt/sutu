import { expect, it } from 'vitest';
import { inspectFile, increases } from './boundaries.mjs';

it.each([
  ['packages/ui-kit/modal.tsx', "export * from '@sutu/engine'"],
  ['plugins/test/tool.ts', "import('@sutu/ui-kit/NumberInput')"],
  ['plugins/test/tool.ts', "import '../../packages/ui-kit/NumberInput'"],
  ['src/gpu/pipeline.ts', "import '../../plugins/tool'"],
  ['src/engine/tool.ts', "import '@sutu/ui-kit'"],
  ['packages/ui-kit/modal.tsx', "import '@/stores/tool'"],
  ['packages/engine/draw.ts', "export {useState} from 'react'"],
  ['packages/contracts/types.ts', "import type {BrowserWindow} from 'electron'"],
  ['plugins/artboard/load.ts', "import('../../packages/engine/internal')"],
  ['packages/ui-core/slider.tsx', '<input type="range" />'],
  ['plugins/artboard/panel.css', ''],
  ['crates/sutu-core-formats/src/io.rs', 'use tauri::App;'],
  ['crates/sutu-abr-wasm/src/io.rs', '#[path = "../../../src-tauri/src/more.rs"]'],
  ['src/stores/new.ts', 'if (isTauriRuntime()) run();'],
  ['e2e/new.spec.ts', 'window.__canvasFillLayer()'],
])('rejects a new violation in %s', (file, source) => {
  const current = { [file]: inspectFile(file, source) };
  expect(increases(current, {})).toHaveLength(1);
  expect(increases(current, current)).toEqual([]);
});

it('permits the SDK and platform adapter and detects growth per caller', () => {
  expect(inspectFile('plugins/quick/main.ts', "import {api} from '@sutu/plugin-sdk'")).toEqual({});
  expect(inspectFile('packages/mcp-cli/main.ts', "import { readFile } from 'node:fs'")).toEqual({});
  expect(inspectFile('src/platform/runtime.ts', 'isTauriRuntime()')).toEqual({});
  expect(increases({ a: { x: 2 } }, { a: { x: 1 }, b: { x: 2 } })).toHaveLength(1);
});

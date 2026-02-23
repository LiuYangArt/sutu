import { BaseDirectory, exists, mkdir, readTextFile, writeTextFile } from '@tauri-apps/plugin-fs';
import type { ShortcutsFileV1 } from '@/shortcuts/schema';
import { parseShortcutsFile } from '@/shortcuts/schema';

export const SHORTCUTS_FILE_NAME = 'shortcuts.json';

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export interface LoadShortcutsResult {
  file: ShortcutsFileV1 | null;
  warnings: string[];
}

export async function loadShortcutsFile(
  knownCommandIds: Set<string>
): Promise<LoadShortcutsResult> {
  if (!isTauriRuntime()) {
    return { file: null, warnings: [] };
  }

  try {
    const fileExists = await exists(SHORTCUTS_FILE_NAME, { baseDir: BaseDirectory.AppConfig });
    if (!fileExists) {
      return { file: null, warnings: [] };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { file: null, warnings: [`shortcuts.json exists() failed: ${message}`] };
  }

  try {
    const raw = await readTextFile(SHORTCUTS_FILE_NAME, { baseDir: BaseDirectory.AppConfig });
    return parseShortcutsFile(raw, knownCommandIds);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { file: null, warnings: [`shortcuts.json read failed: ${message}`] };
  }
}

export async function saveShortcutsFile(file: ShortcutsFileV1): Promise<boolean> {
  if (!isTauriRuntime()) {
    return false;
  }

  try {
    await mkdir('', { baseDir: BaseDirectory.AppConfig, recursive: true });
    await writeTextFile(SHORTCUTS_FILE_NAME, JSON.stringify(file, null, 2), {
      baseDir: BaseDirectory.AppConfig,
    });
    return true;
  } catch (error) {
    console.warn('[shortcuts] Failed to save shortcuts.json', error);
    return false;
  }
}

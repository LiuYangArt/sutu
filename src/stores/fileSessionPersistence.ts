import {
  BaseDirectory,
  exists,
  join,
  mkdir,
  readTextFile,
  tempDir,
  writeTextFile,
} from '@/platform/adapter';
import { appHyphenStorageKey } from '@/constants/appMeta';

const SESSION_FILE = 'autosave-session.json';
const TEMP_AUTOSAVE_FILE_NAME = `${appHyphenStorageKey('autosave')}.ora`;

export interface AutosaveSessionData {
  lastSavedPath: string | null;
  hasUnsavedTemp: boolean;
}

const DEFAULT_SESSION: AutosaveSessionData = {
  lastSavedPath: null,
  hasUnsavedTemp: false,
};

function parseSessionData(raw: string, fallback: AutosaveSessionData): AutosaveSessionData {
  try {
    const parsed = JSON.parse(raw) as Partial<AutosaveSessionData>;
    return {
      lastSavedPath: typeof parsed.lastSavedPath === 'string' ? parsed.lastSavedPath : null,
      hasUnsavedTemp: parsed.hasUnsavedTemp === true,
    };
  } catch {
    return { ...fallback };
  }
}

async function ensureAppConfigDir(): Promise<void> {
  await mkdir('', { baseDir: BaseDirectory.AppConfig, recursive: true });
}

export async function readAutosaveSessionData(): Promise<AutosaveSessionData> {
  try {
    const sessionExists = await exists(SESSION_FILE, { baseDir: BaseDirectory.AppConfig });
    if (!sessionExists) return { ...DEFAULT_SESSION };
    const raw = await readTextFile(SESSION_FILE, { baseDir: BaseDirectory.AppConfig });
    return parseSessionData(raw, DEFAULT_SESSION);
  } catch {
    return { ...DEFAULT_SESSION };
  }
}

export async function writeAutosaveSessionData(data: AutosaveSessionData): Promise<void> {
  await ensureAppConfigDir();
  await writeTextFile(SESSION_FILE, JSON.stringify(data, null, 2), {
    baseDir: BaseDirectory.AppConfig,
  });
}

export async function updateAutosaveSessionData(
  updater: (prev: AutosaveSessionData) => AutosaveSessionData
): Promise<AutosaveSessionData> {
  const prev = await readAutosaveSessionData();
  const next = updater(prev);
  if (next.lastSavedPath === prev.lastSavedPath && next.hasUnsavedTemp === prev.hasUnsavedTemp) {
    return next;
  }
  await writeAutosaveSessionData(next);
  return next;
}

export async function getLegacyTempAutosavePath(): Promise<string> {
  const tempRoot = await tempDir();
  return join(tempRoot, TEMP_AUTOSAVE_FILE_NAME);
}

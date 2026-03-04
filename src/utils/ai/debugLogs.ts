import { appConfigDir, join } from '@tauri-apps/api/path';
import { BaseDirectory, mkdir, writeTextFile } from '@tauri-apps/plugin-fs';
import { openPath, revealItemInDir } from '@tauri-apps/plugin-opener';
import type { AiClientDebugEvent } from '@/ai/aiImageClient';
import type { ProviderKind } from '@/types/ai';

export const AI_DEBUG_LOG_DIR_RELATIVE_PATH = 'debug-data/ai-generator';

function sanitizePathToken(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '_');
}

function toTimestampToken(value: string): string {
  const date = Number.isFinite(Date.parse(value)) ? new Date(value) : new Date();
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  const second = String(date.getSeconds()).padStart(2, '0');
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${year}${month}${day}_${hour}${minute}${second}_${ms}`;
}

function buildRunId(): string {
  const now = toTimestampToken(new Date().toISOString());
  const random = Math.random().toString(36).slice(2, 8);
  return `${now}_${random}`;
}

export function createAiDebugRunId(): string {
  return buildRunId();
}

export function getAiDebugDirectoryHint(): string {
  return `AppConfig/${AI_DEBUG_LOG_DIR_RELATIVE_PATH}`;
}

async function ensureAiDebugDirectory(): Promise<void> {
  await mkdir(AI_DEBUG_LOG_DIR_RELATIVE_PATH, {
    baseDir: BaseDirectory.AppConfig,
    recursive: true,
  });
}

function buildEventFileName(
  runId: string,
  providerKind: ProviderKind,
  event: AiClientDebugEvent
): string {
  const stageToken = sanitizePathToken(event.stage.replace(/\./g, '-'));
  const providerToken = sanitizePathToken(providerKind);
  const timestampToken = toTimestampToken(event.at);
  return `${runId}_${providerToken}_${stageToken}_${timestampToken}.json`;
}

export async function persistAiDebugEvent(params: {
  runId: string;
  providerKind: ProviderKind;
  event: AiClientDebugEvent;
}): Promise<string> {
  await ensureAiDebugDirectory();
  const fileName = buildEventFileName(params.runId, params.providerKind, params.event);
  const relativePath = `${AI_DEBUG_LOG_DIR_RELATIVE_PATH}/${fileName}`;
  const payload = {
    runId: params.runId,
    ...params.event,
  };
  await writeTextFile(relativePath, JSON.stringify(payload, null, 2), {
    baseDir: BaseDirectory.AppConfig,
    create: true,
  });
  return relativePath;
}

export async function openAiDebugDirectory(): Promise<string> {
  await ensureAiDebugDirectory();
  const appConfigPath = await appConfigDir();
  const absolutePath = await join(appConfigPath, ...AI_DEBUG_LOG_DIR_RELATIVE_PATH.split('/'));
  try {
    await revealItemInDir(absolutePath);
  } catch {
    await openPath(absolutePath);
  }
  return absolutePath;
}

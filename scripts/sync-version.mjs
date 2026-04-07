#!/usr/bin/env node
/**
 * Version sync script.
 * Sync the package.json version into tauri.conf.json and Cargo.toml.
 */

import { readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');

const { version } = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf-8'));

function writeTextIfChanged(path, nextContent) {
  const currentContent = readFileSync(path, 'utf-8');
  if (currentContent === nextContent) {
    return false;
  }

  writeFileSync(path, nextContent);
  return true;
}

console.log(`📦 同步版本号: ${version}`);

// 同步到 tauri.conf.json
const tauriConfPath = join(rootDir, 'src-tauri', 'tauri.conf.json');
const tauriConf = JSON.parse(readFileSync(tauriConfPath, 'utf-8'));
const oldTauriVersion = tauriConf.version;
tauriConf.version = version;
const tauriWritten = writeTextIfChanged(tauriConfPath, JSON.stringify(tauriConf, null, 2) + '\n');
console.log(
  tauriWritten
    ? `   ✅ tauri.conf.json: ${oldTauriVersion} → ${version}`
    : `   ↷ tauri.conf.json already synced: ${version}`,
);

// 同步到 Cargo.toml
const cargoPath = join(rootDir, 'src-tauri', 'Cargo.toml');
const cargoContent = readFileSync(cargoPath, 'utf-8');
const oldCargoVersion = cargoContent.match(/^version\s*=\s*"([^"]+)"/m)?.[1] ?? 'unknown';
const newCargoContent = cargoContent.replace(/^version\s*=\s*"[^"]+"/m, `version = "${version}"`);
const cargoWritten = writeTextIfChanged(cargoPath, newCargoContent);
console.log(
  cargoWritten
    ? `   ✅ Cargo.toml: ${oldCargoVersion} → ${version}`
    : `   ↷ Cargo.toml already synced: ${version}`,
);

console.log('\n🎉 版本同步完成！');

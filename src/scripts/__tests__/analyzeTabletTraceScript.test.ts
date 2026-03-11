import { describe, expect, it } from 'vitest';

declare const process: {
  cwd(): string;
};

interface NodeChildProcessLike {
  execFileSync(
    file: string,
    args: string[],
    options: {
      cwd: string;
      encoding: 'utf8';
      maxBuffer?: number;
    }
  ): string;
}

interface NodeFsLike {
  mkdtempSync(prefix: string): string;
  rmSync(path: string, options: { recursive: boolean; force: boolean }): void;
  writeFileSync(path: string, data: string, encoding: 'utf8'): void;
}

interface NodeOsLike {
  tmpdir(): string;
}

interface NodePathLike {
  join(...segments: string[]): string;
  resolve(...segments: string[]): string;
}

function importNodeModule<T>(specifier: string): Promise<T> {
  return import(/* @vite-ignore */ specifier) as Promise<T>;
}

async function runAnalyzer(rows: Array<Record<string, unknown>>): Promise<string> {
  const [childProcess, fs, os, path] = await Promise.all([
    importNodeModule<NodeChildProcessLike>('node:child_process'),
    importNodeModule<NodeFsLike>('node:fs'),
    importNodeModule<NodeOsLike>('node:os'),
    importNodeModule<NodePathLike>('node:path'),
  ]);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablet-trace-test-'));
  const tracePath = path.join(tempDir, 'tablet-input-trace.ndjson');
  const scriptPath = path.resolve(process.cwd(), 'scripts/debug/analyze-tablet-trace.mjs');
  try {
    const content = rows.map((row) => JSON.stringify(row)).join('\n');
    fs.writeFileSync(tracePath, `${content}\n`, 'utf8');
    return childProcess.execFileSync('node', [scriptPath, '--file', tracePath, '--tail', '500'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

describe('analyze-tablet-trace recovery aggregation', () => {
  it('counts pressure-guaranteed recovery as recovered continuation', async () => {
    const output = await runAnalyzer([
      {
        scope: 'frontend.anomaly.input_without_dabs',
        input_pressure_0_1: 0.05,
        recovered_by_pressure_input_guarantees_dab: true,
        session_owner: 'native_fallback',
        ingress_path: 'native_tick',
      },
    ]);

    expect(output).toContain('[InputWithoutDabs] summary:');
    expect(output).toContain('unrecovered=0');
    expect(output).toContain('recovered_by_continuation: 1');
  });

  it('keeps truly unrecovered input_without_dabs in unrecovered bucket', async () => {
    const output = await runAnalyzer([
      {
        scope: 'frontend.anomaly.input_without_dabs',
        input_pressure_0_1: 0.05,
        session_owner: 'native_fallback',
        ingress_path: 'native_tick',
      },
    ]);

    expect(output).toContain('[InputWithoutDabs] summary:');
    expect(output).toContain('unrecovered=1');
    expect(output).toContain('unrecovered: 1');
  });
});

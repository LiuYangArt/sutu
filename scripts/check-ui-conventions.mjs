import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const toolbarFiles = execFileSync('rg', ['--files', 'src/components/Toolbar'], {
  encoding: 'utf8',
})
  .split(/\r?\n/u)
  .filter((file) => file.endsWith('.tsx'))
  .filter((file) => !file.includes('__tests__') && !file.endsWith('.test.tsx'));

const violations = toolbarFiles.filter((file) =>
  /<select(?:\s|>)/u.test(readFileSync(file, 'utf8'))
);

if (violations.length > 0) {
  console.error(
    `[check-ui-conventions] Toolbar dropdowns must use ToolbarSelect:\n${violations.join('\n')}`
  );
  process.exitCode = 1;
} else {
  console.log('[check-ui-conventions] OK: toolbar dropdowns use the shared component.');
}

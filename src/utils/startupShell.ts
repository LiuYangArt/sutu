const STARTUP_SHELL_ID = 'startup-shell';
const STARTUP_SHELL_HIDDEN_ATTR = 'data-startup-shell-hidden';

export function dismissStartupShell(): void {
  if (typeof document === 'undefined') {
    return;
  }

  const root = document.documentElement;
  if (root.getAttribute(STARTUP_SHELL_HIDDEN_ATTR) === '1') {
    return;
  }

  const shell = document.getElementById(STARTUP_SHELL_ID);
  if (!shell) {
    root.setAttribute(STARTUP_SHELL_HIDDEN_ATTR, '1');
    return;
  }

  root.setAttribute(STARTUP_SHELL_HIDDEN_ATTR, '1');
  window.setTimeout(() => {
    shell.remove();
  }, 240);
}

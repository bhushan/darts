// Opening a URL in the user's default browser, one platform at a time.
// Detached and unref'd: a browser that lives longer than darts must not
// hold the parent's event loop hostage (the same rule MCP children follow).

import { spawn } from 'node:child_process';

export function openBrowser(url: string): boolean {
  let file: string;
  let args: string[];
  switch (process.platform) {
    case 'darwin':
      file = 'open';
      args = [url];
      break;
    case 'win32':
      // start is a cmd builtin; the URL goes through cmd so & is safe.
      file = 'cmd';
      args = ['/c', 'start', '', url];
      break;
    default:
      file = 'xdg-open';
      args = [url];
      break;
  }
  const child = spawn(file, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {
    // no opener on this box; nothing to do but let the caller's timeout run
  });
  child.unref();
  return true;
}
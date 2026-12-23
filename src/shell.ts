// `!command` support: run a command through script(1), which gives it its
// own pseudo-terminal (so it can prompt, hidden sudo passwords included)
// and logs what it printed, never what was typed with echo off. The log is
// cleaned up and handed to the model as a note.

export interface Spawnable {
  file: string;
  args: string[];
}

// script(1)'s flags differ between BSD (macOS) and util-linux. null: no
// known recipe, run the command without capturing its output.
export function scriptCommand(
  platform: NodeJS.Platform,
  logPath: string,
  shell: string,
  cmd: string,
): Spawnable | null {
  if (platform === 'darwin' || platform === 'freebsd' || platform === 'openbsd') {
    return { file: 'script', args: ['-q', logPath, shell, '-c', cmd] };
  }
  // util-linux runs -c through $SHELL; -e returns the command's exit code
  if (platform === 'linux') return { file: 'script', args: ['-q', '-e', '-c', cmd, logPath] };
  return null;
}

// Terminal output as plain text: escapes gone, CRLF as LF, a line redrawn
// with \r (progress bars) reduced to its last state, backspaces applied.
export function cleanOutput(raw: string): string {
  const text = raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC (titles, links)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '') // CSI (colours, cursor moves)
    .replace(/\x1b[@-_]/g, '') // other two-byte escapes
    .replace(/\r+\n/g, '\n');
  const lines = text.split('\n').map((line) => {
    let s = line.slice(line.lastIndexOf('\r') + 1);
    while (/[^\x08]\x08/.test(s)) s = s.replace(/[^\x08]\x08/, '');
    return s.replace(/\x08/g, '').trimEnd();
  });
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}

// What the model reads. Long output keeps its end (where errors and
// summaries are) and says how much was cut.
export function shellNote(cmd: string, code: number, output: string, max = 20_000): string {
  let shown = output;
  let cut = '';
  if (output.length > max) {
    shown = output.slice(output.length - max);
    cut = `(output too long: the first ${output.length - max} characters cut)\n`;
  }
  const body = shown ? `${cut}\`\`\`\n${shown}\n\`\`\`` : '(no output)';
  return `I ran a shell command myself in this folder:\n$ ${cmd}\nexit code ${code}\n${body}`;
}

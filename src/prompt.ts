// The system prompt: base rules, the environment, and AGENTS.md files.

import { access, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const BASE_PROMPT = `You are a coding agent working inside a repository.
- Use tools to inspect before editing.
- Prefer edit_file over write_file for changes to existing files.
- Verify your work (read back, run tests) before finishing.
- Answer concisely.`;

export interface Instructions {
  path: string;
  content: string;
}

// From the repo root down to cwd; just cwd when it isn't in a git repo, so a
// stray AGENTS.md higher up the disk is never picked up.
async function repoDirs(cwd: string): Promise<string[]> {
  const dirs: string[] = [];
  let dir = path.resolve(cwd);
  for (;;) {
    dirs.unshift(dir);
    try {
      await access(path.join(dir, '.git'));
      return dirs;
    } catch {
      // keep climbing
    }
    const parent = path.dirname(dir);
    if (parent === dir) return [path.resolve(cwd)];
    dir = parent;
  }
}

/** ~/.darts/AGENTS.md, then the repo's files; the most specific comes last. */
export async function findInstructions(cwd: string, home = os.homedir()): Promise<Instructions[]> {
  const files = [path.join(home, '.darts'), ...(await repoDirs(cwd))].map((d) => path.join(d, 'AGENTS.md'));
  const found: Instructions[] = [];
  for (const file of new Set(files)) {
    try {
      const content = (await readFile(file, 'utf8')).trim();
      if (content) found.push({ path: file, content });
    } catch {
      // no file here
    }
  }
  return found;
}

export function buildSystemPrompt(cwd: string, instructions: Instructions[]): string {
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const parts = [
    BASE_PROMPT,
    `# Environment\nWorking directory: ${cwd}\nPlatform: ${process.platform}\nDate: ${date}`,
  ];
  if (instructions.length > 0) {
    parts.push(
      `# Instructions
Follow these files. If they conflict, the later one wins, and the user's messages win over all of them. A subfolder may have its own AGENTS.md: read it before you work there.`,
      ...instructions.map((f) => `## ${f.path}\n${f.content}`),
    );
  }
  return parts.join('\n\n');
}

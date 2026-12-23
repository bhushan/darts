import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RunContext, Settings } from '../src/types.js';

export const TEMP_PREFIX = 'darts-test-';

export async function makeTempDir(prefix = TEMP_PREFIX): Promise<string> {
  return mkdtemp(path.join(tmpdir(), prefix));
}

export async function withTempDir(fn: (cwd: string) => Promise<void>): Promise<void> {
  const cwd = await makeTempDir();
  try {
    await fn(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export function makeSettings(cwd: string, overrides: Partial<Settings> = {}): Settings {
  return {
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'test-key',
    model: 'test-model',
    maxTurns: 10,
    yolo: false,
    fresh: false,
    trust: false,
    compactAt: 16_000,
    cwd,
    ...overrides,
  };
}

export interface ConfirmCall {
  action: string;
  preview: string;
}

export interface ConfirmSpy {
  calls: ConfirmCall[];
  answer: boolean;
  fn: RunContext['confirm'];
}

export function makeConfirm(answer = true): ConfirmSpy {
  const spy: ConfirmSpy = {
    calls: [],
    answer,
    fn: async (action, preview) => {
      spy.calls.push({ action, preview });
      return spy.answer;
    },
  };
  return spy;
}

export function makeCtx(
  cwd: string,
  opts: { yolo?: boolean; answer?: boolean } = {},
): { ctx: RunContext; confirm: ConfirmSpy } {
  const confirm = makeConfirm(opts.answer ?? true);
  const ctx: RunContext = {
    settings: makeSettings(cwd, { yolo: opts.yolo ?? false }),
    confirm: confirm.fn,
  };
  return { ctx, confirm };
}
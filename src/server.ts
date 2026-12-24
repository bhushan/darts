// What the model server says when it can't answer: errors as something to act
// on, and a wait while it starts.

import { setTimeout as sleep } from 'node:timers/promises';

const LABELS: Record<number, string> = { 401: 'Not signed in', 402: 'Payment required', 403: 'Access denied' };
const ACTIONS: Record<number, string> = {
  401: 'Check OPENAI_API_KEY in ~/.darts/.env, and that OPENAI_BASE_URL is the server the key is for.',
  402: 'Add credit with the provider, or use another one with OPENAI_BASE_URL and AGENT_MODEL.',
  403: 'Check that your account or key may use this server and model.',
};

interface ServerError {
  status?: number;
  message: string;
  error?: { message?: unknown; action?: unknown };
}

/** The server's own words where it sent some, never its HTML. */
export function explainError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const { status, message, error } = err as ServerError;
  const page = /<html|<!doctype/i.test(message);
  const label = status === undefined ? undefined : LABELS[status];
  if (status === undefined || (!label && !page)) return message;
  const said = typeof error?.message === 'string' ? error.message : page ? 'the server sent a web page instead of an answer.' : message;
  const action = typeof error?.action === 'string' ? error.action : (ACTIONS[status] ?? 'Check OPENAI_BASE_URL, then try again.');
  return `${label ?? 'Error'} (${status}): ${said}\nWhat to do: ${action}`;
}

type Fetch = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

async function isStarting(res: Response): Promise<boolean> {
  if (res.status !== 503 || !res.headers.get('content-type')?.startsWith('application/json')) return false;
  const body = (await res.clone().json().catch(() => null)) as { error?: { code?: unknown } } | null;
  return body?.error?.code === 'model_starting';
}

export interface WaitOptions {
  /** true each time the server says it is still starting, false once it answers */
  onWaiting?: (waiting: boolean) => void;
  everyMs?: number;
  /** under the client's own 10-minute timeout, so the server's words are what the user sees */
  limitMs?: number;
}

/** A fetch that sends the request again while the server answers 503 `model_starting`. */
export function waitWhileStarting(fetch: Fetch, { onWaiting, everyMs = 3000, limitMs = 9 * 60_000 }: WaitOptions = {}): Fetch {
  return async (url, init) => {
    const deadline = Date.now() + limitMs;
    for (let waited = false; ; waited = true) {
      const res = await fetch(url, init);
      const starting = await isStarting(res);
      if (starting) onWaiting?.(true);
      else if (waited) onWaiting?.(false);
      if (!starting || Date.now() >= deadline) return res;
      await sleep(everyMs, undefined, { signal: init?.signal ?? undefined });
    }
  };
}

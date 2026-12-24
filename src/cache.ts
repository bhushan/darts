// Provider prompt caches reuse the longest unchanged prefix of a request.
// The loop keeps that prefix stable (same tools in the same order, messages
// only appended); this adds the hints some providers need on top.

import { createHash } from 'node:crypto';
import type { Settings } from './types.js';

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return '';
  }
}

/**
 * Extra request fields. Only for endpoints that document them: a strict
 * server rejects a request with fields it doesn't know.
 */
export function cacheHints(settings: Settings): object {
  const host = hostOf(settings.baseUrl);
  if (host !== 'api.openai.com' && host !== 'openrouter.ai') return {};
  // Sends one folder's requests to the machine that holds its cache.
  const key = `darts-${createHash('sha256').update(settings.cwd).digest('hex').slice(0, 24)}`;
  return {
    prompt_cache_key: key,
    // Claude caches nothing unless asked to.
    ...(host === 'openrouter.ai' && /^~?anthropic\//.test(settings.model) ? { cache_control: { type: 'ephemeral' } } : {}),
  };
}

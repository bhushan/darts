import type OpenAI from 'openai';
import { waitWhileStarting } from './server.js';
import type { Settings } from './types.js';

// The SDK is by far the slowest import, so it loads when first needed.
export async function createClient(settings: Settings, onWaiting?: (waiting: boolean) => void): Promise<OpenAI> {
  const { default: Client } = await import('openai');
  return new Client({
    baseURL: settings.baseUrl,
    apiKey: settings.apiKey,
    fetch: waitWhileStarting(fetch, { onWaiting }),
  });
}

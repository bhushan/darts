import type OpenAI from 'openai';
import type { Settings } from './types.js';

// The SDK is by far the slowest import, so it loads when first needed.
export async function createClient(settings: Settings): Promise<OpenAI> {
  const { default: Client } = await import('openai');
  return new Client({
    baseURL: settings.baseUrl,
    apiKey: settings.apiKey,
  });
}
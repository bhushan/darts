import OpenAI from 'openai';
import type { Settings } from './types.js';

export function createClient(settings: Settings): OpenAI {
  return new OpenAI({
    baseURL: settings.baseUrl,
    apiKey: settings.apiKey,
  });
}
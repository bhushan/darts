import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import OpenAI from 'openai';
import { createClient } from '../src/client.js';
import { makeSettings } from './test-utils.js';

describe('createClient', () => {
  it('builds an OpenAI client pointed at the configured endpoint', async () => {
    const client = await createClient(
      makeSettings(process.cwd(), { baseUrl: 'http://gateway.test/v1', apiKey: 'sk-gateway' }),
    );
    assert.ok(client instanceof OpenAI);
    assert.equal(client.baseURL, 'http://gateway.test/v1');
    assert.equal(client.apiKey, 'sk-gateway');
  });

  it('exposes the chat completions surface the loop uses', async () => {
    const client = await createClient(makeSettings(process.cwd()));
    assert.ok(client.chat?.completions?.create);
  });
});
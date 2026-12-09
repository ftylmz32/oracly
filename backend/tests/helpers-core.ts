/**
 * D-219 Z1 — server-free test helpers.
 *
 * The bodies below are moved VERBATIM from tests/helpers.ts (testConfig: former lines 15-34,
 * signHs256: 236-253, fakeJpeg: 255-261). tests/helpers.ts re-exports them, so every existing
 * importer keeps the same functions. This module must never import src/server.ts or anything on
 * the review chain; it only needs src/config.js and node:crypto.
 */
import { createHmac } from 'node:crypto';
import { loadConfig, type AppConfig } from '../src/config.js';

export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({
    APP_ENV: 'development',
    OPENAI_API_KEY: 'sk-test-server-only',
    OPENAI_MODEL: 'gpt-4o',
    OPENAI_ALLOWED_MODELS: 'gpt-4o,gpt-4o-mini,gpt-5.6-sol',
    OPENAI_READING_VISION_MODEL: 'gpt-5.6-sol',
    OPENAI_READING_WRITER_MODEL: 'gpt-5.6-sol',
    OPENAI_READING_REASONING_EFFORT: 'low',
    OPENAI_TIMEOUT_SECONDS: '45',
    OPENAI_VISION: 'true',
    AI_AUTH_REQUIRED: 'true',
    AI_DEV_AUTH_BYPASS: 'false',
    AI_RATE_LIMIT_MAX: '20',
    AI_RATE_LIMIT_WINDOW_MS: '900000',
    AI_MAX_CONCURRENT: '2',
    READING_TASK_AUDIENCE: 'https://oracly-test.example',
    ...overrides,
  });
}

export function signHs256(
  secret: string,
  claims: Record<string, unknown> = {},
): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString(
    'base64url',
  );
  const payload = Buffer.from(
    JSON.stringify({
      sub: 'user-1',
      exp: Math.floor(Date.now() / 1000) + 3600,
      ...claims,
    }),
  ).toString('base64url');
  const data = `${header}.${payload}`;
  const sig = createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function fakeJpeg(bytes = 9000): Buffer {
  const buf = Buffer.alloc(bytes, 0x41);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  return buf;
}

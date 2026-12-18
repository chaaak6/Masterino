// @vitest-environment node
import { MicrosoftSpeechTTS } from '@lobehub/tts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { auth } from '@/auth';
import * as redis from '@/libs/redis';

import { POST } from './route';

vi.mock('@/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));

const body = { input: 'Hello', options: { voice: 'en-US-JennyNeural' } };
const post = (data: unknown) =>
  POST(
    new Request('https://app.test/webapi/tts/microsoft', {
      body: typeof data === 'string' ? data : JSON.stringify(data),
      method: 'POST',
    }),
    { params: Promise.resolve({}) },
  );

beforeEach(() => {
  vi.mocked(auth.api.getSession).mockResolvedValue({
    session: {} as any,
    user: { id: crypto.randomUUID() } as any,
  });
  vi.spyOn(redis, 'initializeRedis').mockResolvedValue(null);
  vi.spyOn(MicrosoftSpeechTTS, 'createRequest').mockImplementation(
    async () => new Response('audio', { headers: { 'Content-Type': 'audio/mpeg' } }),
  );
});

afterEach(() => vi.restoreAllMocks());

describe('Microsoft speech', () => {
  it('requires a session before contacting the provider', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(null);
    expect((await post(body)).status).toBe(401);
    expect(MicrosoftSpeechTTS.createRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['invalid JSON', 400],
    [' '.repeat(33_000), 413],
    [{ ...body, input: 'a'.repeat(5001) }, 400],
    [{ input: 'missing options' }, 400],
  ] as const)('rejects invalid input (case %#)', async (data, status) => {
    expect((await post(data)).status).toBe(status);
    expect(MicrosoftSpeechTTS.createRequest).not.toHaveBeenCalled();
  });

  it('sends plain text and returns audio', async () => {
    const response = await post({ ...body, input: 'A & B' });
    expect(await response.text()).toBe('audio');
    expect(MicrosoftSpeechTTS.createRequest).toHaveBeenCalledWith({
      payload: { ...body, input: 'A &amp; B' },
    });
  });

  it('enforces the local character budget without Redis', async () => {
    const long = { ...body, input: 'a'.repeat(5000) };
    for (let i = 0; i < 4; i++) expect((await post(long)).status).toBe(200);
    expect((await post(long)).status).toBe(429);
    expect(MicrosoftSpeechTTS.createRequest).toHaveBeenCalledTimes(4);
  });

  it('respects the shared budget across replicas', async () => {
    vi.mocked(redis.initializeRedis).mockResolvedValue({
      eval: vi.fn().mockResolvedValue(0),
    } as any);
    expect((await post(body)).status).toBe(429);
    expect(MicrosoftSpeechTTS.createRequest).not.toHaveBeenCalled();
  });
});

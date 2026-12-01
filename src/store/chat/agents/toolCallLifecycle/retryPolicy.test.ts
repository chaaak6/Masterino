import { describe, expect, it, vi } from 'vitest';

import { lambdaClient } from '@/libs/trpc/client';

import { isRetryableToolCallTransportError } from './retryPolicy';

vi.mock('@/services/_auth', () => ({ createHeaderWithAuth: async () => ({}) }));

const commitResult = () =>
  lambdaClient.message.commitToolResult.mutate({
    executionAttemptId: 'attempt',
    id: 'tool-message',
    result: { success: true },
  });

it.each([
  [502, '<html>gateway failure</html>', 'text/html'],
  [503, '{"message":"Unavailable"}', 'application/json'],
  [504, null, undefined],
  [502, '{broken JSON', 'application/json'],
])('retries a gateway HTTP %s with an unstructured response', async (status, body, contentType) => {
  const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValue(
    new Response(body, {
      headers: contentType ? { 'Content-Type': contentType } : undefined,
      status,
    }),
  );
  try {
    const error = await commitResult().catch((error: unknown) => error);
    expect(isRetryableToolCallTransportError(error)).toBe(true);
  } finally {
    fetchSpy.mockRestore();
  }
});

it.each([
  [409, 'CONFLICT', -32009, false],
  [503, 'SERVICE_UNAVAILABLE', -32603, true],
])('preserves a typed tRPC HTTP %s error', async (status, code, number, retryable) => {
  const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValue(
    Response.json(
      [
        {
          error: {
            json: { code: number, data: { code, httpStatus: status }, message: 'Typed error' },
          },
        },
      ],
      { status },
    ),
  );
  try {
    const error = await commitResult().catch((error: unknown) => error);
    expect(error).toMatchObject({ data: { code, httpStatus: status }, message: 'Typed error' });
    expect(isRetryableToolCallTransportError(error)).toBe(retryable);
  } finally {
    fetchSpy.mockRestore();
  }
});

it('preserves a successful typed tool result acknowledgement', async () => {
  const acknowledgement = { disposition: 'committed', id: 'tool-message' };
  const fetchSpy = vi
    .spyOn(window, 'fetch')
    .mockResolvedValue(Response.json([{ result: { data: { json: acknowledgement } } }]));
  try {
    await expect(commitResult()).resolves.toEqual(acknowledgement);
  } finally {
    fetchSpy.mockRestore();
  }
});

describe('isRetryableToolCallTransportError', () => {
  it.each([408, 429, 502, 503, 504])('retries transient HTTP %s failures', (httpStatus) => {
    expect(isRetryableToolCallTransportError({ data: { httpStatus } })).toBe(true);
  });

  it.each([400, 401, 403, 404, 409, 413, 422])(
    'does not retry permanent HTTP %s failures',
    (httpStatus) => {
      expect(isRetryableToolCallTransportError({ data: { httpStatus } })).toBe(false);
    },
  );

  it('retries connection resets but never retries cancellation', () => {
    expect(isRetryableToolCallTransportError({ cause: { code: 'ECONNRESET' } })).toBe(true);
    expect(
      isRetryableToolCallTransportError(
        Object.assign(new Error('cancelled'), { name: 'AbortError' }),
      ),
    ).toBe(false);
    expect(
      isRetryableToolCallTransportError({
        cause: new DOMException('cancelled', 'AbortError'),
        meta: { response: { status: 503 } },
      }),
    ).toBe(false);
  });
});

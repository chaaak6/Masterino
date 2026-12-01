import { describe, expect, it, vi } from 'vitest';

import { lambdaClient } from '@/libs/trpc/client';

import { isRetryableToolCallTransportError } from './retryPolicy';

vi.mock('@/services/_auth', () => ({ createHeaderWithAuth: async () => ({}) }));

it.each([502, 503, 504])('retries a gateway HTTP %s with a non-JSON response', async (status) => {
  const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValue(
    new Response('<html>gateway failure</html>', {
      headers: { 'Content-Type': 'text/html' },
      status,
    }),
  );
  const error = await lambdaClient.message.commitToolResult
    .mutate({
      executionAttemptId: 'attempt',
      id: 'tool-message',
      result: { success: true },
    })
    .catch((error: unknown) => error);
  fetchSpy.mockRestore();
  expect(isRetryableToolCallTransportError(error)).toBe(true);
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
  });
});

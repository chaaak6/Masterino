import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  callWithUpstreamTimeouts,
  isRetryableProviderError,
  resetProviderCircuitForTest,
  runWithTransientRetry,
  UpstreamCircuitOpenError,
} from './resilience';

afterEach(() => resetProviderCircuitForTest());

describe('NewAPI resilience', () => {
  it('marks the total timeout as a distinct abort source', async () => {
    const requestController = new AbortController();
    const totalController = new AbortController();
    let combinedSignal: AbortSignal | undefined;
    let totalSignal: AbortSignal | undefined;

    await callWithUpstreamTimeouts({
      operation: async (signal, sources) => {
        combinedSignal = signal;
        totalSignal = sources.totalSignal;
        return 'started';
      },
      requestSignal: requestController.signal,
      totalSignal: totalController.signal,
    });

    totalController.abort();

    expect(combinedSignal?.reason).toBe(totalSignal?.reason);
  });

  it('keeps the default 300-second timeout active after the stream starts', async () => {
    vi.useFakeTimers();
    const totalController = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) => {
      setTimeout(
        () => totalController.abort(new DOMException('Timed out', 'TimeoutError')),
        milliseconds,
      );
      return totalController.signal;
    });
    try {
      const upstream = await callWithUpstreamTimeouts({
        operation: async (signal) => signal,
        requestSignal: new AbortController().signal,
      });

      expect(timeout).toHaveBeenCalledExactlyOnceWith(300_000);
      await vi.advanceTimersByTimeAsync(299_999);
      expect(upstream.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(upstream.reason).toMatchObject({ name: 'TimeoutError' });
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it('preserves user cancellation when it happens before the total timeout', async () => {
    const requestController = new AbortController();
    const totalController = new AbortController();
    const userAbort = new DOMException('The user aborted the request', 'AbortError');
    let combinedSignal: AbortSignal | undefined;

    await callWithUpstreamTimeouts({
      operation: async (signal) => {
        combinedSignal = signal;
        return 'started';
      },
      requestSignal: requestController.signal,
      totalSignal: totalController.signal,
    });

    requestController.abort(userAbort);
    totalController.abort();

    expect(combinedSignal?.reason).toBe(userAbort);
  });

  it.each([
    [{ code: 'ECONNRESET' }, true],
    [{ status: 502 }, true],
    [{ status: 503 }, true],
    [{ status: 504 }, true],
    [{ status: 401 }, false],
    [{ status: 403 }, false],
    [{ status: 429 }, false],
  ])('classifies retryable errors', (error, expected) => {
    expect(isRetryableProviderError(error)).toBe(expected);
  });

  it('retries twice and returns the successful response', async () => {
    const operation = vi
      .fn()
      .mockRejectedValueOnce({ code: 'ECONNRESET' })
      .mockRejectedValueOnce({ status: 503 })
      .mockResolvedValue('ok');

    await expect(
      runWithTransientRetry({
        operation,
        provider: 'newapi',
        random: () => 0,
        sleep: vi.fn().mockResolvedValue(undefined),
      }),
    ).resolves.toBe('ok');
    expect(operation).toHaveBeenCalledTimes(3);
  });

  it('does not retry non-transient failures', async () => {
    const operation = vi.fn().mockRejectedValue({ status: 401 });

    await expect(
      runWithTransientRetry({ operation, provider: 'newapi', sleep: vi.fn() }),
    ).rejects.toEqual({ status: 401 });
    expect(operation).toHaveBeenCalledOnce();
  });

  it('opens the circuit after repeated failed requests', async () => {
    let now = 1_000;
    const failure = { code: 'ECONNRESET' };

    for (let index = 0; index < 5; index++) {
      await expect(
        runWithTransientRetry({
          maxAttempts: 1,
          now: () => now++,
          operation: vi.fn().mockRejectedValue(failure),
          provider: 'newapi',
        }),
      ).rejects.toBe(failure);
    }

    await expect(
      runWithTransientRetry({
        maxAttempts: 1,
        now: () => now,
        operation: vi.fn(),
        provider: 'newapi',
      }),
    ).rejects.toBeInstanceOf(UpstreamCircuitOpenError);
  });
});

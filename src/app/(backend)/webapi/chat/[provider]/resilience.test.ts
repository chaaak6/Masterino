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

  it('keeps active reasoning past five minutes and times out a stalled stream', async () => {
    vi.useFakeTimers();
    let upstream!: AbortSignal;
    let source!: ReadableStreamDefaultController<Uint8Array>;
    try {
      const response = await callWithUpstreamTimeouts({
        operation: async (signal) => {
          upstream = signal;
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                source = controller;
              },
            }),
          );
        },
        requestSignal: new AbortController().signal,
      });
      const reader = response.body!.getReader();
      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(60_000);
        source.enqueue(new Uint8Array([i]));
        await reader.read();
      }
      expect(upstream.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(upstream.reason).toMatchObject({ name: 'TimeoutError' });
      source.close();
      await reader.read();
    } finally {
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

it('does not time out buffered output when the reader pauses', async () => {
  vi.useFakeTimers();
  try {
    let signal!: AbortSignal;
    const response = await callWithUpstreamTimeouts({
      requestSignal: new AbortController().signal,
      operation: async (s) => {
        signal = s;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new Uint8Array([1]));
              c.enqueue(new Uint8Array([2]));
              c.close();
            },
          }),
        );
      },
    });
    const reader = response.body!.getReader();
    expect((await reader.read()).value?.[0]).toBe(1);
    await vi.advanceTimersByTimeAsync(150000);
    expect(signal.aborted).toBe(false);
    expect((await reader.read()).value?.[0]).toBe(2);
    expect((await reader.read()).done).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

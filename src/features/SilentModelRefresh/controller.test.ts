import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getCatalogCheckStatus,
  MANUAL_MODEL_REFRESH_EVENT,
  SILENT_MODEL_REFRESH_INTERVAL,
  SILENT_MODEL_REFRESH_TIMEOUT,
  SilentModelRefreshController,
} from './controller';

let stop: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
});
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
});
describe('silent refresh scheduling and races', () => {
  it('checks the popup catalog on refocus even during the panel cooldown', async () => {
    const serviceModels = { active: true, revision: '2:0' };
    const check = vi
      .fn()
      .mockResolvedValueOnce({ status: 'unchanged', revision: 'a', stale: false })
      .mockResolvedValue({
        status: 'changed',
        revision: 'b',
        models: [],
        serviceModels,
        stale: false,
      });
    const apply = vi.fn();
    const applyServiceModels = vi.fn();
    const controller = new SilentModelRefreshController({
      apply,
      applyServiceModels,
      check,
      clear: vi.fn(),
      refreshCatalogOnFocus: true,
    });
    stop = controller.start();
    await vi.advanceTimersByTimeAsync(1001);
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenLastCalledWith('a', expect.any(AbortSignal));
    expect(applyServiceModels).toHaveBeenCalledTimes(1);
    expect(applyServiceModels).toHaveBeenCalledWith(serviceModels);
    expect(apply).toHaveBeenCalledWith(
      expect.objectContaining({ revision: 'b' }),
      expect.any(AbortSignal),
    );
  });

  it('keeps the prior revision for an overtaken result without reporting a failure', async () => {
    const check = vi
      .fn()
      .mockResolvedValueOnce({ status: 'unchanged', revision: 'current', stale: false })
      .mockResolvedValueOnce({ status: 'changed', revision: 'overtaken', models: [], stale: false })
      .mockResolvedValue({ status: 'unchanged', revision: 'current', stale: false });
    const controller = new SilentModelRefreshController({
      check,
      apply: () => 'superseded',
      clear: () => {},
    });
    stop = controller.start();
    await vi.advanceTimersByTimeAsync(1001);

    controller.requestCheck('retry');
    await vi.advanceTimersByTimeAsync(1);
    expect(getCatalogCheckStatus()).toBe('idle');

    controller.requestCheck('retry');
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenNthCalledWith(3, 'current', expect.any(AbortSignal));
  });

  it('discards a late response when a manual refresh starts', async () => {
    let resolve!: (value: any) => void;
    const sink = { apply: () => {}, clear: () => {} };
    const apply = vi.spyOn(sink, 'apply');
    const controller = new SilentModelRefreshController({
      check: () =>
        new Promise((r) => {
          resolve = r;
        }),
      apply: sink.apply,
      clear: sink.clear,
    });
    stop = controller.start();
    await vi.advanceTimersByTimeAsync(1001);
    window.dispatchEvent(new CustomEvent(MANUAL_MODEL_REFRESH_EVENT, { detail: true }));
    resolve({ status: 'changed', revision: 'old', models: [] });
    await vi.advanceTimersByTimeAsync(1);
    expect(apply).not.toHaveBeenCalled();
  });
  it('does not duplicate an in-flight probe when the window resumes repeatedly', async () => {
    let resolve!: (value: any) => void;
    const source = {
      check: () =>
        new Promise<any>((r) => {
          resolve = r;
        }),
    };
    const check = vi.spyOn(source, 'check');
    const controller = new SilentModelRefreshController({
      check: source.check,
      apply: () => {},
      clear: () => {},
    });
    stop = controller.start();
    await vi.advanceTimersByTimeAsync(1001);
    await vi.advanceTimersByTimeAsync(SILENT_MODEL_REFRESH_INTERVAL);
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    expect(check).toHaveBeenCalledTimes(1);
    resolve({ status: 'unchanged', revision: 'same', stale: false });
    await vi.advanceTimersByTimeAsync(1);
  });
  it('checks both catalog and service assignments once on focus', async () => {
    const check = vi.fn().mockResolvedValue({
      status: 'unchanged',
      revision: 'current',
      serviceModels: { active: true, revision: '2:0' },
    });
    const applyServiceModels = vi.fn();
    const clear = vi.fn();
    const controller = new SilentModelRefreshController({
      apply: vi.fn(),
      applyServiceModels,
      check,
      clear,
    });
    stop = controller.start();
    await vi.advanceTimersByTimeAsync(121_001);
    expect(check).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(1);
    window.dispatchEvent(new Event('focus'));
    expect(check).toHaveBeenCalledTimes(2);
    expect(applyServiceModels).toHaveBeenCalledWith({ active: true, revision: '2:0' });
    expect(clear).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(SILENT_MODEL_REFRESH_INTERVAL);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('aborts outstanding work and never applies responses after unmount', async () => {
    let signal!: AbortSignal;
    let resolve!: (value: any) => void;
    const sink = { apply: () => {} };
    const apply = vi.spyOn(sink, 'apply');
    const controller = new SilentModelRefreshController({
      check: (_, s) => {
        signal = s;
        return new Promise((r) => {
          resolve = r;
        });
      },
      apply: sink.apply,
      clear: () => {},
    });
    stop = controller.start();
    await vi.advanceTimersByTimeAsync(1001);
    controller.stop();
    expect(signal.aborted).toBe(true);
    resolve({ status: 'changed', revision: 'late', models: [] });
    await vi.advanceTimersByTimeAsync(1);
    expect(apply).not.toHaveBeenCalled();
  });
  it('keeps the last catalog and offers retry when a timed-out check resolves late', async () => {
    let resolve!: (value: any) => void;
    const source = {
      check: () =>
        new Promise<any>((r) => {
          resolve = r;
        }),
      clear: () => {},
    };
    const clear = vi.spyOn(source, 'clear');
    const controller = new SilentModelRefreshController({
      check: source.check,
      apply: () => {},
      clear: source.clear,
    });
    stop = controller.start();
    await vi.advanceTimersByTimeAsync(1001);
    await vi.advanceTimersByTimeAsync(SILENT_MODEL_REFRESH_TIMEOUT);
    resolve({ status: 'unchanged', revision: 'late', stale: false });
    await vi.advanceTimersByTimeAsync(1);
    expect(getCatalogCheckStatus()).toBe('error');
    expect(clear).not.toHaveBeenCalled();
  });
  it('does not poll an idle window every two minutes or keep retrying a sustained outage', async () => {
    const check = vi
      .fn()
      .mockResolvedValueOnce({ status: 'unchanged', revision: 'ok' })
      .mockRejectedValue(new Error('offline'));
    stop = new SilentModelRefreshController({ check, apply: vi.fn(), clear: vi.fn() }).start();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(61_001);
    expect(check).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(check).toHaveBeenCalledTimes(3);
  });
  it('recovers after a temporary outage without requiring a focus or panel event', async () => {
    const check = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
      status: 'unchanged',
      revision: 'latest',
      stale: false,
    });
    const controller = new SilentModelRefreshController({
      check,
      apply: () => {},
      clear: () => {},
    });
    stop = controller.start();
    await vi.advanceTimersByTimeAsync(1001);
    expect(check).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_001);
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(2);
    expect(getCatalogCheckStatus()).toBe('idle');
  });
  it('retries after a panel check fails even when an earlier successful check is recent', async () => {
    const check = vi
      .fn()
      .mockResolvedValueOnce({ status: 'unchanged', revision: 'old', stale: false })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ status: 'unchanged', revision: 'new', stale: false });
    const controller = new SilentModelRefreshController({
      check,
      apply: () => {},
      clear: () => {},
    });
    stop = controller.start();
    await vi.advanceTimersByTimeAsync(1001);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    controller.requestCheck('panel');
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_001);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(3);
  });
});

it('applies function model updates even when the model catalog is unchanged or disabled', async () => {
  const first = { assignments: {}, revision: '1:0' };
  const second = { assignments: {}, revision: '2:0' };
  const applyServiceModels = vi.fn();
  const apply = vi.fn();
  const controller = new SilentModelRefreshController({
    apply,
    applyServiceModels,
    check: vi
      .fn()
      .mockResolvedValueOnce({ revision: 'catalog', status: 'unchanged', serviceModels: first })
      .mockResolvedValueOnce({ status: 'disabled', serviceModels: second }),
    clear: () => {},
  });
  stop = controller.start();
  await vi.advanceTimersByTimeAsync(1001);
  controller.requestCheck('retry');
  await vi.advanceTimersByTimeAsync(1);
  expect(applyServiceModels.mock.calls.map(([value]) => value)).toEqual([first, second]);
  expect(apply).not.toHaveBeenCalled();
});

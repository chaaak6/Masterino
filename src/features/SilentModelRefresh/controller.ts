import type { ManagedServiceModelProjection, SilentModelCatalogResponse } from '@lobechat/types';

export const SILENT_MODEL_REFRESH_TIMEOUT = 45_000;
export const SILENT_MODEL_REFRESH_INTERVAL = 30 * 60_000;
export const PANEL_MODEL_REFRESH_COOLDOWN = 2 * 60_000;
const RETRY_DELAY = 60_000;
export const MODEL_CATALOG_RESET_EVENT = 'masterino:model-catalog-reset';
export const MANUAL_MODEL_REFRESH_EVENT = 'masterino:manual-model-refresh';

type CatalogCheckStatus = 'idle' | 'checking' | 'error';
let catalogCheckStatus: CatalogCheckStatus = 'idle';
const statusListeners = new Set<() => void>();
const setCatalogCheckStatus = (status: CatalogCheckStatus) => {
  if (catalogCheckStatus === status) return;
  catalogCheckStatus = status;
  for (const listener of statusListeners) listener();
};
export const getCatalogCheckStatus = () => catalogCheckStatus;
export const subscribeCatalogCheckStatus = (listener: () => void) => {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
};

interface RefreshOptions {
  apply: (
    response: Extract<SilentModelCatalogResponse, { status: 'changed' }>,
    signal: AbortSignal,
  ) => Promise<boolean | 'superseded' | void> | boolean | 'superseded' | void;
  applyServiceModels?: (data: ManagedServiceModelProjection) => void;
  check: (
    knownRevision: string | undefined,
    signal: AbortSignal,
  ) => Promise<SilentModelCatalogResponse>;
  clear: (refreshRuntime?: boolean) => void;
  refreshCatalogOnFocus?: boolean;
}

/** One scheduler per mounted main interface. Does not wait for chat/CPU idleness. */
export class SilentModelRefreshController {
  private lastSuccess = 0;
  private lastFailure = 0;
  private disabled = false;
  private revision?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private request?: AbortController;
  private epoch = 0;
  private manual = false;
  private stopped = true;
  constructor(private options: RefreshOptions) {}
  start() {
    this.stopped = false;
    setActiveController(this);
    setCatalogCheckStatus('idle');
    document.addEventListener('visibilitychange', this.onResume);
    window.addEventListener('online', this.onResume);
    window.addEventListener('focus', this.onResume);
    window.addEventListener(MANUAL_MODEL_REFRESH_EVENT, this.onManual);
    window.addEventListener(MODEL_CATALOG_RESET_EVENT, this.onReset);
    this.schedule(1000);
    return () => this.stop();
  }
  stop() {
    this.stopped = true;
    if (activeController === this) {
      activeController = undefined;
      setCatalogCheckStatus('idle');
    }
    this.epoch++;
    this.request?.abort();
    clearTimeout(this.timer);
    document.removeEventListener('visibilitychange', this.onResume);
    window.removeEventListener('online', this.onResume);
    window.removeEventListener('focus', this.onResume);
    window.removeEventListener(MANUAL_MODEL_REFRESH_EVENT, this.onManual);
    window.removeEventListener(MODEL_CATALOG_RESET_EVENT, this.onReset);
  }
  private schedule(delay = SILENT_MODEL_REFRESH_INTERVAL) {
    clearTimeout(this.timer);
    if (!this.stopped) this.timer = setTimeout(() => void this.check(), delay);
  }
  private onResume = (event: Event) => {
    // Quick chat can stay hidden while the account's model catalog changes.
    if (event.type === 'focus' && this.options.refreshCatalogOnFocus && !this.lastFailure) {
      void this.check();
      return;
    }
    this.requestCheck('resume');
  };
  private onManual = (event: Event) => {
    this.manual = (event as CustomEvent<boolean>).detail;
    if (this.manual) {
      this.request?.abort();
      this.epoch++;
      clearTimeout(this.timer);
      setCatalogCheckStatus('idle');
    } else {
      this.options.clear(false);
      this.onReset();
    }
  };
  private onReset = () => {
    if (this.manual) return;
    this.epoch++;
    this.request?.abort();
    this.request = undefined;
    this.revision = undefined;
    this.lastSuccess = this.lastFailure = 0;
    setCatalogCheckStatus('idle');
    this.schedule(1000);
  };
  requestCheck(reason: 'panel' | 'resume' | 'retry' | 'scheduled' = 'scheduled') {
    if (reason === 'panel' || reason === 'resume') {
      const elapsed = Date.now() - (this.lastFailure || this.lastSuccess);
      if (elapsed < (this.lastFailure ? RETRY_DELAY : PANEL_MODEL_REFRESH_COOLDOWN)) return;
    }
    void this.check();
  }
  isAvailable() {
    return !this.stopped && !this.disabled;
  }
  private async check() {
    if (this.stopped || this.manual) return;
    if (this.request) return;
    if (document.visibilityState !== 'visible' || !navigator.onLine) return this.schedule();

    const request = new AbortController();
    this.request = request;
    const epoch = this.epoch;
    setCatalogCheckStatus('checking');
    const deadline = setTimeout(() => request.abort(), SILENT_MODEL_REFRESH_TIMEOUT);
    try {
      const response = await this.options.check(this.revision, request.signal);
      if (this.stopped || epoch !== this.epoch || request.signal.aborted) return;
      if (response.serviceModels) this.options.applyServiceModels?.(response.serviceModels);
      this.disabled = response.status === 'disabled';
      if (response.status === 'disabled') {
        this.revision = undefined;
        setCatalogCheckStatus('idle');
        this.options.clear();
      } else if (response.status === 'changed' || response.status === 'unchanged') {
        const applied =
          response.status === 'changed' ? await this.options.apply(response, request.signal) : true;
        if (this.stopped || epoch !== this.epoch || request.signal.aborted || applied === false)
          return;
        if (applied !== 'superseded') this.revision = response.revision;
        if (response.stale) return;
      } else return;
      this.lastSuccess = Date.now();
      this.lastFailure = 0;
      setCatalogCheckStatus('idle');
    } catch {
      // Keep the last usable catalog until a background retry succeeds.
    } finally {
      clearTimeout(deadline);
      if (this.request === request) this.request = undefined;
      if (!this.stopped && epoch === this.epoch) {
        const retry = catalogCheckStatus === 'checking' && !this.lastFailure;
        if (catalogCheckStatus === 'checking') {
          this.lastFailure = Date.now();
          setCatalogCheckStatus('error');
        }
        this.schedule(retry ? RETRY_DELAY : SILENT_MODEL_REFRESH_INTERVAL);
      }
    }
  }
}

let activeController: SilentModelRefreshController | undefined;
const setActiveController = (controller: SilentModelRefreshController) => {
  activeController = controller;
};

/** Returns false when the independent catalog chain is unavailable, preserving the old panel path. */
export const requestPanelModelCatalogCheck = () => {
  if (!activeController?.isAvailable()) return false;
  activeController.requestCheck('panel');
  return true;
};

export const retryPanelModelCatalogCheck = () => activeController?.requestCheck('retry');

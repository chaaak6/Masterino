import type { ManagedServiceModelProjection, SilentModelCatalogResponse } from '@lobechat/types';

export const SILENT_MODEL_REFRESH_TIMEOUT = 45_000;
export const SILENT_MODEL_REFRESH_INTERVAL = 30 * 60_000;
export const PANEL_MODEL_REFRESH_COOLDOWN = 2 * 60_000;
const SERVICE_FOCUS_COOLDOWN = 30_000;
const FAILED_PANEL_RETRY_COOLDOWN = 60_000;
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
  checkServiceModels?: (signal: AbortSignal) => Promise<SilentModelCatalogResponse>;
  clear: (refreshRuntime?: boolean) => void;
  refreshCatalogOnFocus?: boolean;
}

/** One scheduler per mounted main interface. Does not wait for chat/CPU idleness. */
export class SilentModelRefreshController {
  private lastSuccess = 0;
  private lastServiceFocus = 0;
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
    window.addEventListener('focus', this.onFocus);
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
    window.removeEventListener('focus', this.onFocus);
    window.removeEventListener(MANUAL_MODEL_REFRESH_EVENT, this.onManual);
    window.removeEventListener(MODEL_CATALOG_RESET_EVENT, this.onReset);
  }
  private schedule(delay = SILENT_MODEL_REFRESH_INTERVAL) {
    clearTimeout(this.timer);
    if (!this.stopped) this.timer = setTimeout(() => void this.check(), delay);
  }
  private onFocus = () => {
    // A hidden quick chat has its own renderer and can outlive a catalog change.
    // Other windows only refresh the service assignments when regaining focus.
    if (this.options.refreshCatalogOnFocus) {
      if (!this.request) void this.check();
      return;
    }
    if (
      !this.options.checkServiceModels ||
      this.request ||
      Date.now() - this.lastServiceFocus < SERVICE_FOCUS_COOLDOWN
    )
      return;
    void this.check(true);
  };
  private onResume = () => {
    if (
      this.lastFailure ||
      !this.lastSuccess ||
      Date.now() - this.lastSuccess >= SILENT_MODEL_REFRESH_INTERVAL
    )
      this.requestCheck('resume');
  };
  private onReset = () => {
    if (this.manual) return;
    this.epoch++;
    this.request?.abort();
    this.revision = undefined;
    this.lastSuccess = 0;
    this.lastFailure = 0;
    setCatalogCheckStatus('idle');
    this.schedule();
  };
  private onManual = (event: Event) => {
    this.manual = (event as CustomEvent<boolean>).detail;
    this.epoch++;
    this.request?.abort();
    this.revision = undefined;
    this.options.clear(false);
    this.lastSuccess = 0;
    this.lastFailure = 0;
    setCatalogCheckStatus('idle');
    this.schedule();
  };
  requestCheck(reason: 'panel' | 'resume' | 'retry' | 'scheduled' = 'scheduled') {
    if (reason === 'panel') {
      if (this.lastFailure && Date.now() - this.lastFailure < FAILED_PANEL_RETRY_COOLDOWN) return;
      if (
        catalogCheckStatus !== 'error' &&
        this.lastSuccess &&
        Date.now() - this.lastSuccess < PANEL_MODEL_REFRESH_COOLDOWN
      )
        return;
    }
    if (reason === 'resume') {
      if (this.lastFailure) {
        if (Date.now() - this.lastFailure < FAILED_PANEL_RETRY_COOLDOWN) return;
      } else if (this.lastSuccess && Date.now() - this.lastSuccess < SILENT_MODEL_REFRESH_INTERVAL)
        return;
    }
    void this.check();
  }
  isAvailable() {
    return !this.stopped && !this.disabled;
  }
  private async check(serviceOnly = false) {
    if (
      this.stopped ||
      this.manual ||
      this.request ||
      document.visibilityState !== 'visible' ||
      !navigator.onLine
    ) {
      // Do not miss a scheduled catalog refresh that overlapped a focus probe.
      if (!serviceOnly) this.schedule(this.request ? 1000 : SILENT_MODEL_REFRESH_INTERVAL);
      return;
    }
    const request = new AbortController();
    this.request = request;
    if (!serviceOnly) setCatalogCheckStatus('checking');
    const deadline = setTimeout(() => request.abort(), SILENT_MODEL_REFRESH_TIMEOUT);
    const epoch = this.epoch;
    try {
      if (serviceOnly && this.options.checkServiceModels) {
        this.lastServiceFocus = Date.now();
        const response = await this.options.checkServiceModels(request.signal);
        if (
          !this.stopped &&
          epoch === this.epoch &&
          !request.signal.aborted &&
          response.serviceModels
        )
          this.options.applyServiceModels?.(response.serviceModels);
        return;
      }
      const response = await this.options.check(this.revision, request.signal);
      if (this.stopped || epoch !== this.epoch) return;
      if (request.signal.aborted) {
        this.lastFailure = Date.now();
        setCatalogCheckStatus('error');
        return;
      }
      if (response.serviceModels) this.options.applyServiceModels?.(response.serviceModels);
      if (response.status === 'changed') {
        const applied = await this.options.apply(response, request.signal);
        if (this.stopped || epoch !== this.epoch) return;
        if (applied === false) {
          this.lastFailure = Date.now();
          setCatalogCheckStatus('error');
          return;
        }
        if (applied === 'superseded') {
          this.lastFailure = 0;
          setCatalogCheckStatus('idle');
          return;
        }
        this.revision = response.revision;
        if (!response.stale) this.lastSuccess = Date.now();
        this.disabled = false;
      } else if (response.status === 'unchanged') {
        this.revision = response.revision;
        if (!response.stale) this.lastSuccess = Date.now();
        this.disabled = false;
      } else if (response.status === 'disabled') {
        this.disabled = true;
        this.revision = undefined;
        this.options.clear();
      }
      if (response.status === 'unavailable' || ('stale' in response && response.stale)) {
        this.lastFailure = Date.now();
        setCatalogCheckStatus('error');
      } else {
        this.lastFailure = 0;
        setCatalogCheckStatus('idle');
      }
    } catch {
      // Keep last successful data. Retry at the next scheduled check or overdue resume.
      if (!serviceOnly && !this.stopped && epoch === this.epoch) {
        this.lastFailure = Date.now();
        setCatalogCheckStatus('error');
      }
    } finally {
      clearTimeout(deadline);
      if (this.request === request) this.request = undefined;
      if (!serviceOnly) this.schedule();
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

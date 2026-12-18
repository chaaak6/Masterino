import type {
  FocusTopicPopupParams,
  InterceptRouteParams,
  OpenSettingsWindowOptions,
  WindowMinimumSizeParams,
  WindowSizeParams,
} from '@lobechat/electron-client-ipc';

import type { AppBrowsersIdentifiers, WindowTemplateIdentifiers } from '@/appBrowsers';
import { isMac } from '@/const/env';
import { QUICK_CHAT_ID } from '@/core/browser/quickChat';
import { getIpcContext } from '@/utils/ipc';
import { findMatchingRoute } from '~common/routes';

import { ControllerModule, IpcMethod, shortcut } from './index';

export default class BrowserWindowsCtr extends ControllerModule {
  static override readonly groupName = 'windows';

  @shortcut('showApp')
  toggleMainWindow() {
    const mainWindow = this.app.browserManager.getMainWindow();
    mainWindow.toggleVisible();
  }

  @shortcut('quickComposer')
  async openQuickComposer() {
    if (isMac) this.app.browserManager.openQuickChatPopup(undefined, true);
    else await this.app.screenCaptureManager.startSession();
  }

  @shortcut('quickChat')
  openQuickChat() {
    this.app.browserManager.openQuickChatPopup();
  }

  @IpcMethod()
  takeQuickChatCaptureRequest() {
    return this.withSenderIdentifier(
      (id) => id === QUICK_CHAT_ID && this.app.browserManager.takeCaptureRequest(),
    );
  }

  @IpcMethod()
  async captureForQuickChat() {
    return this.withSenderIdentifier(async (id) => {
      if (id !== QUICK_CHAT_ID || !isMac) return;
      const popup = this.app.browserManager.retrieveByIdentifier(id).browserWindow;
      if (!popup.isVisible() || this.app.screenCaptureManager.isActive) return;
      popup.hide();
      try {
        return await this.app.screenCaptureManager.pickImage();
      } finally {
        if (!popup.isDestroyed()) {
          popup.show();
          popup.focus();
        }
      }
    });
  }

  @IpcMethod()
  hideQuickChat(target?: { agentId: string; topicId?: string }) {
    this.withSenderIdentifier((id) => {
      if (id !== QUICK_CHAT_ID) return;
      this.app.browserManager.retrieveByIdentifier(id).hide();
      if (!target) return;
      const topic = target.topicId ? '/' + encodeURIComponent(target.topicId) : '';
      this.app.browserManager.showMainWindow();
      this.app.browserManager.getMainWindow().broadcast('navigate', {
        path: '/agent/' + encodeURIComponent(target.agentId) + topic,
      });
    });
  }

  @IpcMethod()
  async openSettingsWindow(options?: string | OpenSettingsWindowOptions) {
    const normalizedOptions: OpenSettingsWindowOptions =
      typeof options === 'string' || options === undefined
        ? { tab: typeof options === 'string' ? options : undefined }
        : options;

    console.info('[BrowserWindowsCtr] Received request to open settings', normalizedOptions);

    try {
      let fullPath: string;

      // If direct path is provided, use it directly
      if (normalizedOptions.path) {
        fullPath = normalizedOptions.path;
      } else {
        // Legacy support for tab and searchParams
        const tab = normalizedOptions.tab;
        fullPath = tab ? `/settings/${tab}` : '/settings/common';
      }

      const mainWindow = this.app.browserManager.getMainWindow();
      mainWindow.show();
      mainWindow.broadcast('navigate', { path: fullPath });

      return { success: true };
    } catch (error) {
      console.error('[BrowserWindowsCtr] Failed to open settings:', error);
      return { error: error.message, success: false };
    }
  }

  @IpcMethod()
  closeWindow() {
    this.withSenderIdentifier((identifier) => {
      this.app.browserManager.closeWindow(identifier);
    });
  }

  @IpcMethod()
  minimizeWindow() {
    this.withSenderIdentifier((identifier) => {
      this.app.browserManager.minimizeWindow(identifier);
    });
  }

  @IpcMethod()
  maximizeWindow() {
    this.withSenderIdentifier((identifier) => {
      this.app.browserManager.maximizeWindow(identifier);
    });
  }

  @IpcMethod()
  isWindowMaximized() {
    return this.withSenderIdentifier((identifier) => {
      return this.app.browserManager.isWindowMaximized(identifier);
    });
  }

  @IpcMethod()
  isWindowFullScreen() {
    return this.withSenderIdentifier((identifier) => {
      return this.app.browserManager.isWindowFullScreen(identifier);
    });
  }

  @IpcMethod()
  setWindowAlwaysOnTop(flag: boolean) {
    this.withSenderIdentifier((identifier) => {
      this.app.browserManager.setWindowAlwaysOnTop(identifier, flag);
    });
  }

  @IpcMethod()
  isWindowAlwaysOnTop() {
    return this.withSenderIdentifier((identifier) => {
      return this.app.browserManager.isWindowAlwaysOnTop(identifier);
    });
  }

  @IpcMethod()
  listTopicPopups() {
    return this.app.browserManager.listTopicPopups();
  }

  @IpcMethod()
  focusTopicPopup(params: FocusTopicPopupParams) {
    return this.app.browserManager.focusTopicPopup(params.identifier);
  }

  @IpcMethod()
  setWindowSize(params: WindowSizeParams) {
    this.withSenderIdentifier((identifier) => {
      this.app.browserManager.setWindowSize(identifier, params);
    });
  }

  @IpcMethod()
  setWindowMinimumSize(params: WindowMinimumSizeParams) {
    this.withSenderIdentifier((identifier) => {
      const currentSize = this.app.browserManager.getWindowSize(identifier);
      const nextWindowSize = {
        ...currentSize,
      };
      if (params.height) {
        nextWindowSize.height = Math.max(currentSize.height, params.height);
      }
      if (params.width) {
        nextWindowSize.width = Math.max(currentSize.width, params.width);
      }

      this.app.browserManager.setWindowSize(identifier, nextWindowSize);
      this.app.browserManager.setWindowMinimumSize(identifier, params);
    });
  }

  /**
   * Handle route interception requests
   * Responsible for handling route interception requests from the renderer process
   */
  @IpcMethod()
  async interceptRoute(params: InterceptRouteParams) {
    const { path, source } = params;
    console.info(
      `[BrowserWindowsCtr] Received route interception request: ${path}, source: ${source}`,
    );

    // Find matching route configuration
    const matchedRoute = findMatchingRoute(path);

    // If no matching route found, return not intercepted
    if (!matchedRoute) {
      console.info(`[BrowserWindowsCtr] No matching route configuration found: ${path}`);
      return { intercepted: false, path, source };
    }

    console.info(
      `[BrowserWindowsCtr] Intercepted route: ${path}, target window: ${matchedRoute.targetWindow}`,
    );

    try {
      await this.openTargetWindow(matchedRoute.targetWindow as AppBrowsersIdentifiers);

      return {
        intercepted: true,
        path,
        source,
        targetWindow: matchedRoute.targetWindow,
      };
    } catch (error) {
      console.error('[BrowserWindowsCtr] Error while processing route interception:', error);
      return {
        error: error.message,
        intercepted: false,
        path,
        source,
      };
    }
  }

  /**
   * Create a new multi-instance window
   */
  @IpcMethod()
  async createMultiInstanceWindow(params: {
    path: string;
    templateId: WindowTemplateIdentifiers;
    uniqueId?: string;
  }) {
    try {
      console.info('[BrowserWindowsCtr] Creating multi-instance window:', params);

      const result = this.app.browserManager.createMultiInstanceWindow(
        params.templateId,
        params.path,
        params.uniqueId,
      );

      // Show the window
      result.browser.show();

      return {
        success: true,
        windowId: result.identifier,
      };
    } catch (error) {
      console.error('[BrowserWindowsCtr] Failed to create multi-instance window:', error);
      return {
        error: error.message,
        success: false,
      };
    }
  }

  /**
   * Get all windows by template
   */
  @IpcMethod()
  async getWindowsByTemplate(templateId: string) {
    try {
      const windowIds = this.app.browserManager.getWindowsByTemplate(templateId);
      return {
        success: true,
        windowIds,
      };
    } catch (error) {
      console.error('[BrowserWindowsCtr] Failed to get windows by template:', error);
      return {
        error: error.message,
        success: false,
      };
    }
  }

  /**
   * Close all windows by template
   */
  @IpcMethod()
  async closeWindowsByTemplate(templateId: string) {
    try {
      this.app.browserManager.closeWindowsByTemplate(templateId);
      return { success: true };
    } catch (error) {
      console.error('[BrowserWindowsCtr] Failed to close windows by template:', error);
      return {
        error: error.message,
        success: false,
      };
    }
  }

  /**
   * Open target window and navigate to specified sub-path
   */
  private async openTargetWindow(targetWindow: AppBrowsersIdentifiers) {
    // Ensure the window can always be created or reopened
    const browser = this.app.browserManager.retrieveByIdentifier(targetWindow);
    browser.show();
  }

  private withSenderIdentifier<T>(fn: (identifier: string) => T): T | undefined {
    const context = getIpcContext();
    if (!context) return undefined;
    const identifier = this.app.browserManager.getIdentifierByWebContents(context.sender);
    if (!identifier) return undefined;
    return fn(identifier);
  }
}

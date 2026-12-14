import { app as electronApp } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Import after mocks are set up
import { App } from '../App';

const mockPathExistsSync = vi.fn();
const { mockAppOn } = vi.hoisted(() => ({
  mockAppOn:
    vi.fn<(event: string, listener: (event: { preventDefault: () => void }) => void) => void>(),
}));

// Mock electron modules
vi.mock('electron', () => ({
  app: {
    getAppPath: vi.fn(() => '/mock/app/path'),
    getLocale: vi.fn(() => 'en-US'),
    getPath: vi.fn(() => '/mock/user/path'),
    requestSingleInstanceLock: vi.fn(() => true),
    isReady: vi.fn(() => true),
    whenReady: vi.fn(() => Promise.resolve()),
    on: mockAppOn,
    commandLine: {
      appendSwitch: vi.fn(),
    },
    dock: {
      setIcon: vi.fn(),
    },
    exit: vi.fn(),
    quit: vi.fn(),
  },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
  },
  nativeTheme: {
    on: vi.fn(),
    themeSource: 'system',
  },
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn(),
  },
  session: {
    defaultSession: {
      cookies: {
        get: vi.fn(async () => []),
      },
    },
  },
}));

// electron-devtools-installer accesses electron.app.getPath at import-time in node env;
// mock it to avoid side effects in unit tests
vi.mock('@/controllers/HeterogeneousAgentCtr', () => ({ default: class HeterogeneousAgentCtr {} }));
vi.mock('@/libs/mcp/client', () => ({
  MCPClient: { cleanupAll: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock('@/services/gatewayConnectionSrv', () => ({
  default: class GatewayConnectionService {
    disconnect = vi.fn().mockResolvedValue(undefined);
  },
}));
vi.mock('@/modules/updater/installUpdate', () => ({
  acknowledgeInstalledUpdate: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@lobechat/local-file-shell', () => ({
  createRecentPlatformTaskProcesses: () => ({ getStatus: vi.fn(), remember: vi.fn() }),
  ShellProcessManager: class {
    cleanupAll = vi.fn();
  },
  createContentSearchImpl: vi.fn(() => ({})),
  createFileSearchModule: vi.fn(() => ({})),
}));
vi.mock('@lobechat/device-control', () => ({}));
vi.mock('electron-devtools-installer', () => ({
  REACT_DEVELOPER_TOOLS: 'REACT_DEVELOPER_TOOLS',
  default: vi.fn(),
}));

vi.mock('fs-extra', () => ({
  pathExistsSync: (...args: any[]) => mockPathExistsSync(...args),
}));

// Mock logger
vi.mock('@/utils/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

// Mock common/routes
vi.mock('~common/routes', () => ({
  findMatchingRoute: vi.fn(),
  extractSubPath: vi.fn(),
}));

// Mock other dependencies
vi.mock('electron-is', () => ({
  macOS: vi.fn(() => false),
  windows: vi.fn(() => false),
}));

vi.mock('fix-path', () => ({
  default: vi.fn(),
}));

vi.mock('@/const/env', () => ({
  isDev: false,
}));

vi.mock('@/env', () => ({
  getDesktopEnv: vi.fn(() => ({ DESKTOP_RENDERER_STATIC: false })),
}));

vi.mock('@/const/dir', () => ({
  binDir: '/mock/bin',
  buildDir: '/mock/build',
  rendererDir: '/mock/export/out',
  appStorageDir: '/mock/storage/path',
  userDataDir: '/mock/user/data',
  FILE_STORAGE_DIR: 'file-storage',
  INSTALL_PLUGINS_DIR: 'plugins',
  LOCAL_STORAGE_URL_PREFIX: '/lobe-desktop-file',
}));

vi.mock('@lobechat/electron-server-ipc', () => ({
  ElectronIPCServer: vi.fn().mockImplementation(() => ({
    start: vi.fn().mockResolvedValue(undefined),
  })),
}));

// Mock all infrastructure managers
vi.mock('../infrastructure/I18nManager', () => ({
  I18nManager: vi.fn().mockImplementation(() => ({
    init: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../infrastructure/StoreManager', () => ({
  StoreManager: vi.fn().mockImplementation(() => ({
    get: vi.fn((_key, defaultValue) => {
      if (_key === 'storagePath') return '/mock/storage/path';
      return defaultValue;
    }),
    set: vi.fn(),
  })),
}));

vi.mock('../infrastructure/StaticFileServerManager', () => ({
  StaticFileServerManager: vi.fn().mockImplementation(() => ({
    initialize: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn(),
  })),
}));

vi.mock('../infrastructure/UpdaterManager', () => ({
  UpdaterManager: vi.fn().mockImplementation(() => ({
    initialize: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../infrastructure/ProtocolManager', () => ({
  ProtocolManager: vi.fn().mockImplementation(() => ({
    initialize: vi.fn(),
    processPendingUrls: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../browser/BrowserManager', () => ({
  BrowserManager: vi.fn().mockImplementation(() => ({
    initializeBrowsers: vi.fn(),
    getIdentifierByWebContents: vi.fn(),
  })),
}));

vi.mock('../ui/MenuManager', () => ({
  MenuManager: vi.fn().mockImplementation(() => ({
    initialize: vi.fn(),
  })),
}));

vi.mock('../ui/ShortcutManager', () => ({
  ShortcutManager: vi.fn().mockImplementation(() => ({
    initialize: vi.fn(),
  })),
}));

vi.mock('../ui/TrayManager', () => ({
  TrayManager: vi.fn().mockImplementation(() => ({
    initializeTrays: vi.fn(),
    destroyAll: vi.fn(),
  })),
}));

// Mock controllers and services
vi.mock('../../controllers/*Ctr.ts', () => ({}));
vi.mock('../../services/*Srv.ts', () => ({}));

describe('App', () => {
  let appInstance: App;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPathExistsSync.mockReset();

    // Mock glob imports to return empty arrays
    import.meta.glob = vi.fn(() => ({}));
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('waits for both command and document cleanup before completing an application quit', async () => {
    appInstance = new App();
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const cleanup = vi.fn(() => pending);
    let completeDocuments!: () => void;
    const cleanupDocumentJobs = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          completeDocuments = resolve;
        }),
    );
    vi.spyOn(appInstance, 'getController').mockReturnValue({
      cleanup,
      cleanupDocumentJobs,
    } as never);
    const handler = mockAppOn.mock.calls.find(([event]) => event === 'before-quit')![1];
    const event = { preventDefault: vi.fn() };
    handler(event);
    expect(event.preventDefault).toHaveBeenCalled();
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalled());
    expect(cleanupDocumentJobs).toHaveBeenCalledOnce();
    expect(electronApp.quit).not.toHaveBeenCalled();
    complete();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(electronApp.quit).not.toHaveBeenCalled();
    completeDocuments();
    await vi.waitFor(() => expect(electronApp.quit).toHaveBeenCalledOnce());
  });

  it('waits for every cleanup even if another fails, then keeps the App open', async () => {
    appInstance = new App();
    const reconnect = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(appInstance, 'getService').mockReturnValue({
      connect: reconnect,
      disconnect: vi.fn().mockResolvedValue(undefined),
    } as never);
    let complete!: () => void;
    const documents = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const cleanup = vi.fn().mockRejectedValue(new Error('process still alive'));
    vi.spyOn(appInstance, 'getController').mockReturnValue({
      cleanup,
      cleanupDocumentJobs: () => documents,
    } as never);
    const preparation = appInstance.prepareForQuit();
    let rejected = false;
    void preparation.catch(() => {
      rejected = true;
    });
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalled());
    expect(rejected).toBe(false);
    expect(appInstance.isQuiting).toBe(true);
    complete();
    await expect(preparation).rejects.toThrow('Managed task cleanup failed');
    expect(electronApp.quit).not.toHaveBeenCalled();
    expect(appInstance.isQuiting).toBe(false);
    expect(reconnect).toHaveBeenCalledOnce();
  });

  describe('appStoragePath', () => {
    it('should return storage path from store manager', () => {
      appInstance = new App();

      const storagePath = appInstance.appStoragePath;

      expect(storagePath).toBe('/mock/storage/path');
    });
  });
});

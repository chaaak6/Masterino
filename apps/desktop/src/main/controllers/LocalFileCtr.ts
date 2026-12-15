import { constants } from 'node:fs';
import { access, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  bindLocalAttachment,
  type LocalAttachmentLifecycleInput,
  type LocalAttachmentRecord,
  LocalAttachmentTransfers,
  manageLocalAttachment,
  prepareLocalAttachment,
  receiveLocalAttachment,
  resolveLocalAttachment,
} from '@lobechat/device-control';
import { prepareSkillPackage } from '@lobechat/device-control';
import {
  type AuditSafePathsParams,
  type AuditSafePathsResult,
  type EditLocalFileParams,
  type EditLocalFileResult,
  type GlobFilesParams,
  type GlobFilesResult,
  type GrepContentParams,
  type GrepContentResult,
  type ListLocalFileParams,
  type LocalFilePreviewResult,
  type LocalFilePreviewUrlParams,
  type LocalFilePreviewUrlResult,
  type LocalMoveFilesResultItem,
  type LocalReadFileParams,
  type LocalReadFileResult,
  type LocalReadFilesParams,
  type LocalSearchFilesParams,
  type MoveLocalFilesParams,
  type OpenLocalFileParams,
  type OpenLocalFolderParams,
  type PickFileParams,
  type PickFileResult,
  type PrepareSkillDirectoryParams,
  type PrepareSkillDirectoryResult,
  type ProjectFileIndexEntry,
  type ProjectFileIndexParams,
  type ProjectFileIndexResult,
  type RenameLocalFileResult,
  type ResolveRealPathParams,
  type ResolveRealPathResult,
  type ResolveSkillResourcePathParams,
  type ResolveSkillResourcePathResult,
  type ShowOpenDialogParams,
  type ShowOpenDialogResult,
  type ShowSaveDialogParams,
  type ShowSaveDialogResult,
  type WriteLocalFileParams,
} from '@lobechat/electron-client-ipc';
import {
  editLocalFile,
  expandTilde,
  type FileResult,
  listLocalFiles,
  moveLocalFiles,
  readLocalFile,
  renameLocalFile,
  type SearchOptions,
  writeLocalFile,
} from '@lobechat/local-file-shell';
import { clipboard, dialog, nativeImage, shell } from 'electron';
import { execa } from 'execa';

import ContentSearchService from '@/services/contentSearchSrv';
import FileSearchService from '@/services/fileSearchSrv';
import GatewayConnectionService from '@/services/gatewayConnectionSrv';
import { createLogger } from '@/utils/logger';
import { netFetch } from '@/utils/net-fetch';

import { ControllerModule, IpcMethod } from './index';

// Create logger
const logger = createLogger('controllers:LocalFileCtr');

const PROJECT_STAT_BATCH_SIZE = 32;
const SAFE_PATH_PREFIXES = ['/tmp', '/var/tmp'] as const;

const TEXT_PREVIEW_MIME_TYPES = new Set([
  'application/graphql',
  'application/javascript',
  'application/json',
  'application/markdown',
  'application/toml',
  'application/xml',
  'application/yaml',
  'text/markdown',
  'text/mdx',
  'text/x-markdown',
]);

const normalizeAbsolutePath = (inputPath: string): string =>
  path.normalize(path.isAbsolute(inputPath) ? inputPath : `/${inputPath}`);

const resolvePathWithScope = (inputPath: string, scope: string): string =>
  path.isAbsolute(inputPath) ? inputPath : path.join(scope, inputPath);

const isWithinSafePathPrefixes = (targetPath: string, prefixes: readonly string[]): boolean =>
  prefixes.some((prefix) => targetPath === prefix || targetPath.startsWith(`${prefix}${path.sep}`));

const resolveNearestExistingRealPath = async (targetPath: string): Promise<string | undefined> => {
  let currentPath = targetPath;

  while (true) {
    try {
      await access(currentPath, constants.F_OK);
      return normalizeAbsolutePath(await realpath(currentPath));
    } catch {
      const parentPath = path.dirname(currentPath);
      if (parentPath === currentPath) return undefined;
      currentPath = parentPath;
    }
  }
};

const toPosixRelativePath = (filePath: string) => filePath.split(path.sep).join('/');

const normalizeContentType = (contentType: string): string =>
  contentType.split(';')[0].trim().toLowerCase();

const isTextPreviewMimeType = (mimeType: string): boolean =>
  mimeType.startsWith('text/') || TEXT_PREVIEW_MIME_TYPES.has(mimeType);

const isLegacyAttachmentImage = (ref: LocalAttachmentRecord) =>
  (!ref.mime || ref.mime === 'application/octet-stream') &&
  /\.(?:png|jpe?g|webp|gif)$/i.test(ref.name);

const serializePreviewFile = ({
  buffer,
  contentType,
}: {
  buffer: Buffer;
  contentType: string;
}): NonNullable<LocalFilePreviewResult['preview']> => {
  const normalizedContentType = normalizeContentType(contentType);

  if (normalizedContentType.startsWith('image/')) {
    return {
      base64: buffer.toString('base64'),
      contentType: normalizedContentType,
      type: 'image',
    };
  }

  if (isTextPreviewMimeType(normalizedContentType)) {
    return {
      content: buffer.toString('utf8'),
      contentType: normalizedContentType,
      type: 'text',
    };
  }

  if (normalizedContentType === 'application/pdf') {
    return { contentType: normalizedContentType, type: 'pdf' };
  }

  if (normalizedContentType.startsWith('video/')) {
    return { contentType: normalizedContentType, type: 'video' };
  }

  return { contentType: normalizedContentType, type: 'binary' };
};

const createProjectFileEntry = (
  root: string,
  absolutePath: string,
  isDirectory: boolean,
): ProjectFileIndexEntry => {
  const relativePath = toPosixRelativePath(path.relative(root, absolutePath));

  return {
    isDirectory,
    name: path.basename(absolutePath),
    path: absolutePath,
    relativePath: isDirectory ? `${relativePath}/` : relativePath,
  };
};

const collectProjectDirectories = (files: string[], root: string): ProjectFileIndexEntry[] => {
  const directories = new Set<string>();

  for (const filePath of files) {
    let current = path.dirname(filePath);
    while (current && current !== root && current.startsWith(`${root}${path.sep}`)) {
      if (directories.has(current)) break;
      directories.add(current);
      current = path.dirname(current);
    }
  }

  return [...directories].map((directory) => createProjectFileEntry(root, directory, true));
};

const createDetectedProjectFileEntry = async (
  root: string,
  absolutePath: string,
): Promise<ProjectFileIndexEntry> => {
  try {
    const stats = await stat(absolutePath);
    return createProjectFileEntry(root, absolutePath, stats.isDirectory());
  } catch {
    return createProjectFileEntry(root, absolutePath, false);
  }
};

const resolveSafePathRealPrefixes = async (): Promise<string[]> => {
  const prefixes = new Set<string>(SAFE_PATH_PREFIXES);

  for (const safePrefix of SAFE_PATH_PREFIXES) {
    try {
      prefixes.add(normalizeAbsolutePath(await realpath(safePrefix)));
    } catch {
      // Keep the lexical prefix if the platform does not expose this directory.
    }
  }

  return [...prefixes];
};

const areAllPathsSafeOnDisk = async (
  paths: string[],
  resolveAgainstScope: string,
): Promise<boolean> => {
  if (paths.length === 0) return false;

  const safeRealPrefixes = await resolveSafePathRealPrefixes();

  for (const currentPath of paths) {
    const normalizedPath = normalizeAbsolutePath(
      resolvePathWithScope(currentPath, resolveAgainstScope),
    );

    if (!isWithinSafePathPrefixes(normalizedPath, SAFE_PATH_PREFIXES)) {
      return false;
    }

    const realPath = await resolveNearestExistingRealPath(normalizedPath);
    if (!realPath || !isWithinSafePathPrefixes(realPath, safeRealPrefixes)) {
      return false;
    }
  }

  return true;
};

export default class LocalFileCtr extends ControllerModule {
  static override readonly groupName = 'localSystem';
  private readonly attachmentImageCache = new Map<string, string>();
  private get searchService() {
    return this.app.getService(FileSearchService);
  }

  private get contentSearchService() {
    return this.app.getService(ContentSearchService);
  }

  @IpcMethod()
  async manageAttachment(input: LocalAttachmentLifecycleInput) {
    const result = await manageLocalAttachment(
      path.join(this.app.appStoragePath, 'scratch-workspaces'),
      this.app.getService(GatewayConnectionService).getDeviceId(),
      input,
    );
    if (result.removed)
      for (const key of this.attachmentImageCache.keys()) {
        if (key.startsWith(`${input.ref.localResourceId}:`)) this.attachmentImageCache.delete(key);
      }
    return result;
  }

  private attachmentTransfersInstance?: LocalAttachmentTransfers;
  private get attachmentTransfers() {
    return (this.attachmentTransfersInstance ??= new LocalAttachmentTransfers(
      path.join(this.app.appStoragePath, 'scratch-workspaces'),
      this.app.getService(GatewayConnectionService).getDeviceId(),
    ));
  }
  @IpcMethod()
  async beginAttachmentTransfer(input: {
    draftId: string;
    name: string;
    mime: string;
    size: number;
  }) {
    return this.attachmentTransfers.begin(input);
  }
  @IpcMethod()
  async appendAttachmentTransfer(input: { transferId: string; offset: number; data: Uint8Array }) {
    return this.attachmentTransfers.append(input.transferId, input.offset, input.data);
  }
  @IpcMethod()
  async finishAttachmentTransfer(input: { transferId: string }) {
    return this.attachmentTransfers.finish(input.transferId);
  }
  @IpcMethod()
  async cancelAttachmentTransfer(input: { transferId: string }) {
    return this.attachmentTransfers.cancel(input.transferId);
  }

  @IpcMethod()
  async receiveAttachment(input: {
    draftId: string;
    name: string;
    mime: string;
    originalPath?: string;
    data?: Uint8Array;
  }) {
    if (input.mime.startsWith('image/')) {
      if (!input.data || input.data.byteLength > 10 * 1024 * 1024)
        throw new Error('LOCAL_IMAGE_TOO_LARGE');
      const image = nativeImage.createFromBuffer(Buffer.from(input.data));
      const { width, height } = image.getSize();
      if (image.isEmpty() || width > 8192 || height > 8192 || width * height > 40_000_000)
        throw new Error(
          image.isEmpty() ? 'LOCAL_IMAGE_INVALID' : 'LOCAL_IMAGE_RESOLUTION_EXCEEDED',
        );
    }
    return receiveLocalAttachment(
      path.join(this.app.appStoragePath, 'scratch-workspaces'),
      this.app.getService(GatewayConnectionService).getDeviceId(),
      input,
    );
  }

  @IpcMethod()
  async imageAttachmentAction(input: { action: 'copy' | 'reveal'; ref: LocalAttachmentRecord }) {
    if (
      !['copy', 'reveal'].includes(input.action) ||
      (!input.ref.mime.startsWith('image/') && !isLegacyAttachmentImage(input.ref))
    )
      throw new Error('Unsupported attachment image action');
    const resolved = await resolveLocalAttachment(
      path.join(this.app.appStoragePath, 'scratch-workspaces'),
      this.app.getService(GatewayConnectionService).getDeviceId(),
      input.ref,
      input.action === 'copy',
    );
    if (input.action === 'copy') {
      const image = nativeImage.createFromBuffer(resolved.bytes);
      if (image.isEmpty()) throw new Error('Attachment image unavailable');
      clipboard.writeImage(image);
    } else shell.showItemInFolder(resolved.path);
    logger.info('Attachment image action completed', {
      action: input.action,
      attachmentId: input.ref.attachmentId,
    });
  }

  @IpcMethod()
  async resolveAttachment(input: {
    ref: LocalAttachmentRecord;
    topicId?: string;
    image?: boolean;
  }) {
    const root = path.join(this.app.appStoragePath, 'scratch-workspaces');
    const deviceId = this.app.getService(GatewayConnectionService).getDeviceId();
    if (input.image) {
      const legacyMime = isLegacyAttachmentImage(input.ref);
      if (!legacyMime && !/^image\/(?:png|jpe?g|webp|gif)$/.test(input.ref.mime))
        throw new Error('Unsupported image type');
      if (input.ref.size > 10 * 1024 * 1024) throw new Error('LOCAL_IMAGE_TOO_LARGE');
      const resolved = await resolveLocalAttachment(root, deviceId, input.ref);
      const key = `${input.ref.localResourceId}:${input.ref.version}`;
      let dataUrl = this.attachmentImageCache.get(key);
      if (!dataUrl && legacyMime) {
        const image = nativeImage.createFromBuffer(resolved.bytes);
        const { width, height } = image.getSize();
        if (image.isEmpty()) throw new Error('LOCAL_IMAGE_INVALID');
        if (width > 8192 || height > 8192 || width * height > 40_000_000)
          throw new Error('LOCAL_IMAGE_RESOLUTION_EXCEEDED');
        dataUrl = image.toDataURL();
      }
      dataUrl ??= `data:${input.ref.mime};base64,${resolved.bytes.toString('base64')}`;
      if (this.attachmentImageCache.size >= 2)
        this.attachmentImageCache.delete(this.attachmentImageCache.keys().next().value!);
      this.attachmentImageCache.set(key, dataUrl);
      return { dataUrl };
    }
    return prepareLocalAttachment(root, deviceId, input.ref, input.topicId ?? 'active');
  }

  @IpcMethod()
  async bindAttachment(input: { ref: LocalAttachmentRecord; topicId: string }) {
    return bindLocalAttachment(
      path.join(this.app.appStoragePath, 'scratch-workspaces'),
      this.app.getService(GatewayConnectionService).getDeviceId(),
      input.ref,
      input.topicId,
    );
  }

  // ==================== File Operation ====================

  @IpcMethod()
  async handleOpenLocalFile({ path: filePath }: OpenLocalFileParams): Promise<{
    error?: string;
    success: boolean;
  }> {
    if (
      !filePath.trim() ||
      [...filePath].some(
        (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      )
    ) {
      return { error: 'Invalid local file path', success: false };
    }
    const resolvedPath = expandTilde(filePath) ?? filePath;
    logger.debug('Attempting to open file:', { filePath: resolvedPath });

    try {
      const error = await shell.openPath(resolvedPath);
      if (error) return { error, success: false };
      logger.debug('File opened successfully:', { filePath: resolvedPath });
      return { success: true };
    } catch (error) {
      logger.error(`Failed to open file ${resolvedPath}:`, error);
      return { error: (error as Error).message, success: false };
    }
  }

  @IpcMethod()
  async openWorkspaceMp4({
    path: filePath,
    workingDirectory,
  }: {
    path: string;
    workingDirectory: string;
  }): Promise<{ error?: string; success: boolean }> {
    try {
      const approvedPath = await this.app.localFileProtocolManager.resolveWorkspaceMp4Path(
        filePath,
        workingDirectory,
      );
      if (!approvedPath) return { error: 'Workspace MP4 is unavailable', success: false };

      const error = await shell.openPath(approvedPath);
      if (error) return { error, success: false };
      return { success: true };
    } catch (error) {
      logger.warn('Could not open workspace MP4:', error);
      return { error: 'Workspace MP4 is unavailable', success: false };
    }
  }

  @IpcMethod()
  async handleOpenLocalFolder({ path: targetPath, isDirectory }: OpenLocalFolderParams): Promise<{
    error?: string;
    success: boolean;
  }> {
    if (
      !targetPath.trim() ||
      [...targetPath].some(
        (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      )
    ) {
      return { error: 'Invalid local file path', success: false };
    }
    const resolvedTarget = expandTilde(targetPath) ?? targetPath;
    const folderPath = isDirectory ? resolvedTarget : path.dirname(resolvedTarget);
    logger.debug('Attempting to open folder:', {
      folderPath,
      isDirectory,
      targetPath: resolvedTarget,
    });

    try {
      const error = await shell.openPath(folderPath);
      if (error) return { error, success: false };
      logger.debug('Folder opened successfully:', { folderPath });
      return { success: true };
    } catch (error) {
      logger.error(`Failed to open folder ${folderPath}:`, error);
      return { error: (error as Error).message, success: false };
    }
  }

  @IpcMethod()
  async handleShowOpenDialog({
    filters,
    multiple,
    title,
  }: ShowOpenDialogParams): Promise<ShowOpenDialogResult> {
    logger.debug('Showing open dialog:', { filters, multiple, title });

    const result = await dialog.showOpenDialog({
      filters,
      properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
      title,
    });

    logger.debug('Open dialog result:', { canceled: result.canceled, filePaths: result.filePaths });

    return {
      canceled: result.canceled,
      filePaths: result.filePaths,
    };
  }

  @IpcMethod()
  async handlePickFile({ filters, title }: PickFileParams): Promise<PickFileResult> {
    logger.debug('Picking file:', { filters, title });

    const result = await dialog.showOpenDialog({
      filters,
      properties: ['openFile'],
      title,
    });

    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true };
    }

    const filePath = result.filePaths[0];
    const data = await readFile(filePath);
    const name = path.basename(filePath);
    const ext = path.extname(filePath).toLowerCase().slice(1);

    const MIME_MAP: Record<string, string> = {
      avif: 'image/avif',
      gif: 'image/gif',
      jpeg: 'image/jpeg',
      jpg: 'image/jpeg',
      png: 'image/png',
      svg: 'image/svg+xml',
      webp: 'image/webp',
    };

    return {
      canceled: false,
      file: {
        data: new Uint8Array(data),
        mimeType: MIME_MAP[ext] || 'application/octet-stream',
        name,
      },
    };
  }

  @IpcMethod()
  async handleShowSaveDialog({
    defaultPath,
    filters,
    title,
  }: ShowSaveDialogParams): Promise<ShowSaveDialogResult> {
    logger.debug('Showing save dialog:', { defaultPath, filters, title });

    const result = await dialog.showSaveDialog({
      defaultPath,
      filters,
      title,
    });

    logger.debug('Save dialog result:', { canceled: result.canceled, filePath: result.filePath });

    return {
      canceled: result.canceled,
      filePath: result.filePath,
    };
  }

  @IpcMethod()
  async readFiles({ paths }: LocalReadFilesParams): Promise<LocalReadFileResult[]> {
    logger.debug('Starting batch file reading:', { count: paths.length });

    const results: LocalReadFileResult[] = [];

    for (const filePath of paths) {
      logger.debug('Reading single file:', { filePath });
      const result = await readLocalFile({ path: filePath });
      results.push(result);
    }

    logger.debug('Batch file reading completed', { count: results.length });
    return results;
  }

  @IpcMethod()
  async readFile(params: LocalReadFileParams): Promise<LocalReadFileResult> {
    logger.debug('Starting to read file:', {
      filePath: params.path,
      fullContent: params.fullContent,
      loc: params.loc,
    });
    return readLocalFile(params);
  }

  @IpcMethod()
  async listLocalFiles(
    params: ListLocalFileParams,
  ): Promise<{ files: FileResult[]; totalCount: number }> {
    logger.debug('Listing directory contents:', params);
    return listLocalFiles(params) as any;
  }

  @IpcMethod()
  async handleMoveFiles({ items }: MoveLocalFilesParams): Promise<LocalMoveFilesResultItem[]> {
    logger.debug('Starting batch file move:', { itemsCount: items?.length });
    return moveLocalFiles({ items });
  }

  @IpcMethod()
  async handleRenameFile({
    path: currentPath,
    newName,
  }: {
    newName: string;
    path: string;
  }): Promise<RenameLocalFileResult> {
    logger.debug(`Renaming ${currentPath} -> ${newName}`);
    return renameLocalFile({ newName, path: currentPath });
  }

  @IpcMethod()
  async handleWriteFile({ path: filePath, content, temporary }: WriteLocalFileParams) {
    logger.debug(`Writing file ${filePath}`, { contentLength: content?.length });
    return writeLocalFile({ content, path: filePath, temporary });
  }

  @IpcMethod()
  async auditSafePaths({
    paths,
    resolveAgainstScope,
  }: AuditSafePathsParams): Promise<AuditSafePathsResult> {
    logger.debug('Auditing safe paths', { count: paths.length, resolveAgainstScope });

    return {
      allSafe: await areAllPathsSafeOnDisk(paths, resolveAgainstScope),
    };
  }

  /** Canonicalize a user-approved root in the trusted main process before consent is persisted. */
  @IpcMethod()
  async resolveRealPath({
    path: requestedPath,
  }: ResolveRealPathParams): Promise<ResolveRealPathResult> {
    const expanded = expandTilde(requestedPath) ?? requestedPath;
    if (!path.isAbsolute(expanded)) {
      return {
        error: 'Path must be absolute',
        errorCode: 'PATH_NOT_ABSOLUTE',
        success: false,
      };
    }

    try {
      return { path: normalizeAbsolutePath(await realpath(expanded)), success: true };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return { error: 'Path does not exist', errorCode: 'PATH_NOT_FOUND', success: false };
      }
      if (code === 'EACCES' || code === 'EPERM') {
        return { error: 'Path access denied', errorCode: 'PATH_ACCESS_DENIED', success: false };
      }
      return {
        error: 'Unable to resolve path',
        errorCode: 'PATH_UNRESOLVABLE',
        success: false,
      };
    }
  }

  @IpcMethod()
  async getLocalFilePreviewUrl({
    accept,
    allowExternalFile,
    path: filePath,
    workingDirectory,
    workspaceOnly,
  }: LocalFilePreviewUrlParams): Promise<LocalFilePreviewUrlResult> {
    try {
      const url = await this.app.localFileProtocolManager.createPreviewUrl({
        accept,
        allowExternalFile,
        filePath,
        workspaceRoot: workingDirectory,
        ...(workspaceOnly ? { workspaceOnly } : {}),
      });

      if (!url) {
        return { error: 'File is outside the approved workspace', success: false };
      }

      return { success: true, url };
    } catch (error) {
      logger.error('Failed to create local file preview URL:', error);
      return { error: (error as Error).message, success: false };
    }
  }

  @IpcMethod()
  async getLocalFilePreview({
    accept,
    allowExternalFile,
    path: filePath,
    workingDirectory,
    workspaceOnly,
  }: LocalFilePreviewUrlParams): Promise<LocalFilePreviewResult> {
    try {
      const preview = await this.app.localFileProtocolManager.readPreviewFile({
        accept,
        allowExternalFile,
        filePath,
        workspaceRoot: workingDirectory,
        ...(workspaceOnly ? { workspaceOnly } : {}),
      });

      if (!preview) {
        return { error: 'File is outside the approved workspace', success: false };
      }

      return {
        preview: serializePreviewFile(preview),
        success: true,
        ...(workspaceOnly ? { workspaceScoped: true } : {}),
      };
    } catch (error) {
      logger.error('Failed to read local file preview:', error);
      return { error: (error as Error).message, success: false };
    }
  }

  @IpcMethod()
  async handlePrepareSkillDirectory({
    forceRefresh,
    url,
    zipHash,
  }: PrepareSkillDirectoryParams): Promise<PrepareSkillDirectoryResult> {
    return prepareSkillPackage(
      { forceRefresh, url, zipHash },
      path.join(this.app.appStoragePath, 'file-storage', 'skills'),
      netFetch,
    );
  }

  @IpcMethod()
  async handleResolveSkillResourcePath({
    path: resourcePath,
    url,
    zipHash,
  }: ResolveSkillResourcePathParams): Promise<ResolveSkillResourcePathResult> {
    const prepared = await this.handlePrepareSkillDirectory({ url, zipHash });

    if (!prepared.success) {
      return { error: prepared.error, success: false };
    }

    const normalizedRoot = path.resolve(prepared.extractedDir);
    const fullPath = path.resolve(normalizedRoot, resourcePath);

    if (fullPath !== normalizedRoot && !fullPath.startsWith(`${normalizedRoot}${path.sep}`)) {
      return {
        error: `Unsafe skill resource path: ${resourcePath}`,
        success: false,
      };
    }

    return {
      fullPath,
      success: true,
    };
  }

  // ==================== Search & Find ====================

  @IpcMethod()
  async getProjectFileIndex(params: ProjectFileIndexParams = {}): Promise<ProjectFileIndexResult> {
    const requestedScope = params.scope || process.cwd();
    const startedAt = Date.now();

    try {
      const rootResult = await execa(
        'git',
        ['-C', requestedScope, 'rev-parse', '--show-toplevel'],
        {
          reject: false,
          timeout: 5000,
        },
      );
      const root = rootResult.exitCode === 0 ? rootResult.stdout.trim() : requestedScope;

      if (rootResult.exitCode === 0) {
        const [trackedResult, untrackedResult] = await Promise.all([
          execa(
            'git',
            ['-C', root, '-c', 'core.quotepath=false', 'ls-files', '--recurse-submodules'],
            {
              reject: false,
              timeout: 10_000,
            },
          ),
          execa(
            'git',
            [
              '-C',
              root,
              '-c',
              'core.quotepath=false',
              'ls-files',
              '--others',
              '--exclude-standard',
            ],
            { reject: false, timeout: 10_000 },
          ),
        ]);

        if (trackedResult.exitCode !== 0) {
          throw new Error(trackedResult.stderr || 'git ls-files failed');
        }

        const files = [
          ...trackedResult.stdout.split('\n'),
          ...(untrackedResult.exitCode === 0 ? untrackedResult.stdout.split('\n') : []),
        ]
          .map((item) => item.trim())
          .filter(Boolean)
          .map((relativePath) => path.resolve(root, relativePath));

        const seen = new Set<string>();
        const fileEntries = files
          .filter((filePath) => {
            if (seen.has(filePath)) return false;
            seen.add(filePath);
            return true;
          })
          .map((filePath) => createProjectFileEntry(root, filePath, false));

        const entries = [...collectProjectDirectories(files, root), ...fileEntries];
        logger.debug('Project file index built from git', {
          duration: Date.now() - startedAt,
          entries: entries.length,
          files: fileEntries.length,
          requestedScope,
          root,
        });
        await this.approveProjectRootForPreview(root);

        return {
          entries,
          indexedAt: new Date().toISOString(),
          root,
          source: 'git',
          totalCount: entries.length,
        };
      }
    } catch (error) {
      logger.debug('Git project file index failed, falling back to glob', {
        error,
        requestedScope,
      });
    }

    const fallback = await this.searchService.glob({ pattern: '**/*', scope: requestedScope });
    // Keep pending filesystem requests bounded even for a large non-Git directory.
    const entries: ProjectFileIndexEntry[] = [];
    for (let i = 0; i < fallback.files.length; i += PROJECT_STAT_BATCH_SIZE) {
      const batch = fallback.files.slice(i, i + PROJECT_STAT_BATCH_SIZE);
      const detected = await Promise.all(
        batch.map((file) => createDetectedProjectFileEntry(requestedScope, path.resolve(file))),
      );
      entries.push(...detected);
    }

    logger.debug('Project file index built from glob', {
      duration: Date.now() - startedAt,
      entries: entries.length,
      engine: fallback.engine,
      requestedScope,
    });
    await this.approveProjectRootForPreview(requestedScope);

    return {
      entries,
      indexedAt: new Date().toISOString(),
      root: requestedScope,
      source: 'glob',
      totalCount: entries.length,
    };
  }

  /**
   * Handle IPC event for local file search
   */
  @IpcMethod()
  async handleLocalFilesSearch(params: LocalSearchFilesParams): Promise<FileResult[]> {
    const effectiveDirectory = expandTilde(params.directory ?? params.scope);

    logger.debug('Received file search request:', {
      directory: params.directory,
      effectiveDirectory,
      limit: params.limit,
      keywords: params.keywords,
      scope: params.scope,
    });

    // Build search options from params, mapping directory to onlyIn
    const options: SearchOptions = {
      contentContains: params.contentContains,
      createdAfter: params.createdAfter ? new Date(params.createdAfter) : undefined,
      createdBefore: params.createdBefore ? new Date(params.createdBefore) : undefined,
      detailed: params.detailed,
      exclude: params.exclude,
      fileTypes: params.fileTypes,
      keywords: params.keywords,
      limit: params.limit || 30,
      liveUpdate: params.liveUpdate,
      modifiedAfter: params.modifiedAfter ? new Date(params.modifiedAfter) : undefined,
      modifiedBefore: params.modifiedBefore ? new Date(params.modifiedBefore) : undefined,
      onlyIn: effectiveDirectory,
      sortBy: params.sortBy,
      sortDirection: params.sortDirection,
    };

    try {
      const results = await this.searchService.search(options.keywords, options);
      logger.debug('File search completed', {
        count: results.length,
        directory: params.directory,
        effectiveDirectory,
        results: results.slice(0, 5).map((result) => ({
          engine: result.engine,
          isDirectory: result.isDirectory,
          name: result.name,
          path: result.path,
        })),
        scope: params.scope,
      });
      return results;
    } catch (error) {
      logger.error('File search failed:', error);
      return [];
    }
  }

  @IpcMethod()
  async handleGrepContent(params: GrepContentParams): Promise<GrepContentResult> {
    return this.contentSearchService.grep(params);
  }

  @IpcMethod()
  async handleGlobFiles(params: GlobFilesParams): Promise<GlobFilesResult> {
    return this.searchService.glob(params);
  }

  // ==================== File Editing ====================

  @IpcMethod()
  async handleEditFile(params: EditLocalFileParams): Promise<EditLocalFileResult> {
    logger.debug(`Editing file ${params.file_path}`, { replace_all: params.replace_all });
    return editLocalFile(params);
  }

  private async approveProjectRootForPreview(root: string) {
    try {
      await this.app.localFileProtocolManager.approveIndexedProjectRoot(root);
    } catch (error) {
      logger.error(`Failed to approve project preview root ${root}:`, error);
    }
  }
}

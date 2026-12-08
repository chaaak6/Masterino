import { execFileSync, execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  type DeviceControlDeps,
  executeDeviceRpc as runDeviceRpc,
  getExistingScratchWorkspace,
  materializeSkillsForCli,
  prepareLocalAttachmentById,
  validatePreparedLocalAttachment,
} from '@lobechat/device-control';
import type {
  AgentRunRequestMessage,
  GatewayMcpStdioParams,
  GatewayToolCallExecutionContext,
  LocalToolCallRequest,
} from '@lobechat/device-gateway-client';
import type {
  EditLocalFileParams,
  GatewayConnectionState,
  GetCommandOutputParams,
  GlobFilesParams,
  GrepContentParams,
  KillCommandParams,
  ListLocalFileParams,
  LocalReadFileParams,
  LocalReadFilesParams,
  LocalSearchFilesParams,
  MoveLocalFilesParams,
  RenameLocalFileParams,
  RunCommandParams,
  WriteLocalFileParams,
} from '@lobechat/electron-client-ipc';
import {
  batchOfficeDocument,
  composeChildProcessEnv,
  createOfficeDocument,
  createPresentation,
  type CreatePresentationParams,
  type CreateSpreadsheetParams,
  ExecutionBoundaryError,
  type ExecutionBoundaryTrace,
  createRecentPlatformTaskProcesses,
  inspectOfficeDocument,
  inspectPresentation,
  type InspectPresentationParams,
  loadWorkspaceEnvFiles,
  mergeOfficeTemplate,
  type OfficeBatchParams,
  type OfficeReadParams,
  type OfficeTemplateParams,
  type PreparedToolCallExecution,
  prepareToolCallExecution,
  readOfficeDocument,
  renderPresentationPreview,
  type RenderPresentationPreviewParams,
  resolveLoginShellPath,
  resolveNewFileConsentDirectory,
  revisePresentation,
  type RevisePresentationParams,
  signalDetachedPlatformTask,
  toolNeedsDefaultCwd,
  validateOfficeDocument,
  validatePresentation,
  type ValidatePresentationParams,
  waitForPlatformTaskStatus,
} from '@lobechat/local-file-shell';
import { type ILocalSystemService, LocalSystemExecutionRuntime } from '@lobechat/tool-runtime';

import { DocumentJobs } from '@/modules/documentJobs';
import ExecutionEnvService from '@/services/executionEnvSrv';
import GatewayConnectionService from '@/services/gatewayConnectionSrv';
import ImessageBridgeService from '@/services/imessageBridgeSrv';
import { createLogger } from '@/utils/logger';

import HeterogeneousAgentCtr from './HeterogeneousAgentCtr';
import { ControllerModule, IpcMethod } from './index';
import LocalFileCtr from './LocalFileCtr';
import McpCtr from './McpCtr';
import RemoteServerConfigCtr from './RemoteServerConfigCtr';
import ShellCommandCtr from './ShellCommandCtr';

const logger = createLogger('controllers:GatewayConnectionCtr');

/**
 * Inject the lh-notify protocol into the first turn of a new hetero-agent session.
 * Tells the agent binary how to push results back to the Masterino chat UI via `lh notify`.
 * Ported directly from apps/cli/src/tools/heteroTask.ts so desktop and CLI stay in sync.
 */
function buildNotifyProtocol(lhPath: string, topicId: string): string {
  return (
    `## Context: This task was dispatched by Masterino\n\n` +
    `This conversation / task was sent to you by the **Masterino platform** on behalf of a user. You are running as a background agent; the user is waiting for your response inside the Masterino chat interface.\n\n` +
    `**When to call notify**: any time you have something meaningful to tell the user — a key finding, a decision you made, a result, a question, or your final answer.\n\n` +
    `**What to hide**: internal work details such as tool call sequences, file reads, intermediate command output, retries, or low-level reasoning steps.\n\n` +
    `## Sending messages back to the user\n\n` +
    `Use the \`${lhPath} notify\` command. All your updates appear as a **single message bubble** in the UI — create it once and update it in place.\n\n` +
    `**Step 1 — Open the bubble on your first meaningful update** (captures the messageId):\n` +
    `\`\`\`\n` +
    `MSG_ID=$(${lhPath} notify --topic ${topicId} --role assistant --content "Starting..." --json | grep -o '"messageId":"[^"]*"' | cut -d'"' -f4)\n` +
    `\`\`\`\n\n` +
    `**Step 2 — Update the same bubble as you make progress**:\n` +
    `\`\`\`\n` +
    `${lhPath} notify --topic ${topicId} --role assistant --message-id "$MSG_ID" --content "Still working..."\n` +
    `\`\`\`\n\n` +
    `**Step 3 — Replace with your complete, final response when done**:\n` +
    `\`\`\`\n` +
    `${lhPath} notify --topic ${topicId} --role assistant --message-id "$MSG_ID" --content "<your full response here>"\n` +
    `\`\`\`\n\n` +
    `Rules:\n` +
    `- Always use \`--json\` on the first call and capture \`messageId\` from the output.\n` +
    `- Always pass \`--message-id\` on every subsequent call so updates overwrite the same bubble.\n` +
    `- Call notify at least once when the task is done, even if there were no intermediate updates.`
  );
}

interface PlatformTaskEntry {
  agentId?: string;
  agentType: string;
  operationId: string;
  pid: number;
  topicId: string;
}

/**
 * Local mirror of `@lobechat/types`' `BuiltinServerRuntimeOutput`. Inlined
 * because the desktop tsconfig doesn't expose `@lobechat/types`, and the shape
 * is tiny + stable.
 */
interface BuiltinServerRuntimeOutput {
  content: string;
  error?: unknown;
  state?: unknown;
  success: boolean;
}

/**
 * Legacy API name aliases used by older gateway versions. Normalized to the
 * current `LocalSystemApiEnum` names before dispatch. `renameLocalFile` is
 * intentionally absent — it has no equivalent on the new surface and is
 * handled by a dedicated branch below.
 */
const LEGACY_API_ALIASES: Record<string, string> = {
  editLocalFile: 'editFile',
  globLocalFiles: 'globFiles',
  listLocalFiles: 'listFiles',
  moveLocalFiles: 'moveFiles',
  readLocalFile: 'readFile',
  searchLocalFiles: 'searchFiles',
  writeLocalFile: 'writeFile',
};

/**
 * Parse a JSON string, returning `undefined` on failure. Used to surface the
 * structured shape of platform-agent tool results (which return pre-stringified
 * JSON) as `state` for the renderer, without crashing on malformed input.
 */
const safeJsonParse = (input: string): unknown => {
  try {
    return JSON.parse(input);
  } catch {
    return undefined;
  }
};

/**
 * Resolve a relative path against a scope (CWD). Mirrors the renderer-side
 * `resolveArgsWithScope` helper in `@lobechat/builtin-tool-local-system` — kept
 * here as a small inline copy to avoid pulling the renderer-side `./client`
 * subpath (which transitively requires React + antd) into the main process.
 */
const resolveArgsWithScope = <T extends { scope?: string }>(args: T, pathField: string): T => {
  const scope = args.scope;
  const bag = args as Record<PropertyKey, unknown>;
  const currentPath = typeof bag[pathField] === 'string' ? (bag[pathField] as string) : undefined;
  if (!scope) return args;
  if (!currentPath) return { ...args, [pathField]: scope };
  if (path.isAbsolute(currentPath)) return args;
  return { ...args, [pathField]: path.join(scope, currentPath) };
};

/**
 * GatewayConnectionCtr
 *
 * Thin IPC layer that delegates to GatewayConnectionService.
 */
export default class GatewayConnectionCtr extends ControllerModule {
  static override readonly groupName = 'gatewayConnection';

  private static readonly localToolReceiptRetentionMs = 30 * 60_000;

  /** In-memory registry for running platform agent tasks (openclaw / hermes). */
  private readonly platformTasks = new Map<string, PlatformTaskEntry>();
  private readonly recentlyClosedPlatformTasks = createRecentPlatformTaskProcesses();

  /** Maps topicId → hermes session_id for multi-turn conversation continuity. */
  private readonly hermesSessionMap = new Map<string, string>();

  private readonly localScratchExecutions = new Map<
    string,
    { at: number; deviceId: string; root: string; output: BuiltinServerRuntimeOutput }
  >();

  private readonly pendingLocalToolCalls = new Map<string, Promise<BuiltinServerRuntimeOutput>>();
  private readonly recoverableLocalToolCalls = new Map<
    string,
    { expiresAt: number; result: Promise<BuiltinServerRuntimeOutput> }
  >();
  private readonly localOfficeReads = new Map<string, AbortController>();

  private localSystemRuntime: LocalSystemExecutionRuntime | null = null;

  // ─── Service Accessor ───

  private get service() {
    return this.app.getService(GatewayConnectionService);
  }

  private get remoteServerConfigCtr() {
    return this.app.getController(RemoteServerConfigCtr);
  }

  private get localFileCtr() {
    return this.app.getController(LocalFileCtr);
  }

  private get shellCommandCtr() {
    return this.app.getController(ShellCommandCtr);
  }

  private get imessageBridgeSrv() {
    return this.app.getService(ImessageBridgeService);
  }

  private get heterogeneousAgentCtr() {
    return this.app.getController(HeterogeneousAgentCtr);
  }

  private get mcpCtr() {
    return this.app.getController(McpCtr);
  }

  // ─── Lifecycle ───

  afterAppReady() {
    const srv = this.service;

    srv.loadOrCreateDeviceId();

    // Wire up the auth context for the central gateway. The gateway URL and
    // application server URL are intentionally different in production.
    srv.setTokenProvider(() => this.remoteServerConfigCtr.getAccessToken());
    srv.setServerUrlProvider(() => this.remoteServerConfigCtr.getRemoteServerUrl());
    srv.setTokenRefresher(() => this.remoteServerConfigCtr.refreshAccessToken());

    // Wire up tool call handler
    srv.setToolCallHandler((apiName, args, request) =>
      this.executeToolCall(apiName, args, request.executionContext, {
        deviceId: request.deviceId,
        operationId: request.operationId,
        toolCallId: request.toolCallId ?? request.requestId,
        topicId: request.topicId,
      }),
    );

    // Wire up MCP call handler (tunneled stdio MCP calls from the cloud server)
    srv.setMcpCallHandler((mcpCall) => this.executeMcpCall(mcpCall));

    // Wire up message API handler
    srv.setMessageApiHandler((platform, apiName, payload) =>
      this.executeMessageApi(platform, apiName, payload),
    );

    // Wire up agent run handler
    srv.setAgentRunHandler((request) => this.executeAgentRun(request));

    // Wire up generic device RPC handler (server-internal method forwarding,
    // e.g. workspace-init scans — never surfaced to the agent)
    srv.setRpcHandler((method, params) => this.executeDeviceRpc(method, params));

    // Wire up device registrar (persists this device to the server registry)
    srv.setDeviceRegistrar((info) => this.registerDevice(info));

    // Auto-connect if already logged in
    this.tryAutoConnect();
  }

  // ─── IPC Methods (Renderer → Main) ───

  @IpcMethod()
  async connect(): Promise<{ error?: string; success: boolean }> {
    this.app.storeManager.set('gatewayEnabled', true);
    return this.service.connect();
  }

  @IpcMethod()
  async disconnect(): Promise<{ success: boolean }> {
    this.app.storeManager.set('gatewayEnabled', false);
    return this.service.disconnect();
  }

  @IpcMethod()
  async getConnectionStatus(): Promise<GatewayConnectionState> {
    return this.service.getState();
  }

  @IpcMethod()
  async getDeviceInfo(): Promise<{
    description: string;
    deviceId: string;
    hostname: string;
    identityVerified: boolean;
    name: string;
    platform: string;
  }> {
    return this.service.getDeviceInfo();
  }

  @IpcMethod()
  async setDeviceName(params: { name: string }): Promise<{ success: boolean }> {
    this.service.setDeviceName(params.name);
    return { success: true };
  }

  @IpcMethod()
  async setDeviceDescription(params: { description: string }): Promise<{ success: boolean }> {
    this.service.setDeviceDescription(params.description);
    return { success: true };
  }

  /**
   * Standalone desktop conversations execute client tools through this IPC
   * boundary. Keep the same fail-closed preparation used by gateway calls so
   * the renderer cannot bypass frozen-workspace or path-consent checks.
   */
  @IpcMethod()
  async cancelLocalOfficeRead(trace: ExecutionBoundaryTrace): Promise<{ cancelled: boolean }> {
    if (
      !trace.topicId ||
      !trace.operationId ||
      !trace.toolCallId ||
      trace.deviceId !== this.service.getDeviceId()
    )
      return { cancelled: false };
    const controller = this.localOfficeReads.get(
      JSON.stringify([trace.deviceId, trace.topicId, trace.operationId, trace.toolCallId]),
    );
    controller?.abort(new Error('Office read cancelled'));
    return { cancelled: !!controller };
  }

  @IpcMethod()
  async executeLocalToolCall(params: LocalToolCallRequest): Promise<BuiltinServerRuntimeOutput> {
    const { trace } = params;
    // IPC is local-only. Gateway dispatch uses executeToolCall separately.
    if (trace && trace.deviceId !== this.service.getDeviceId()) {
      return {
        content: 'DEVICE_MISMATCH: This project belongs to another device.',
        success: false,
      };
    }
    const unavailable = { content: 'LOCAL_TOOL_RECEIPT_UNAVAILABLE', success: false };
    if (!trace?.topicId || !trace.operationId || !trace.toolCallId) {
      return params.recoverOnly ? unavailable : this.executeLocalToolCallOnce(params);
    }
    const key = JSON.stringify([
      trace.deviceId,
      trace.topicId,
      trace.operationId,
      trace.toolCallId,
    ]);
    const recoveryKey = params.recoveryId ? JSON.stringify([key, params.recoveryId]) : undefined;
    const logExecution =
      (params.recoveryId || params.apiName === 'runCommand') &&
      [trace.topicId, trace.operationId, trace.toolCallId, params.recoveryId ?? '-'].every((id) =>
        /^[\w.:-]{1,160}$/.test(id),
      );
    const logHandoff = (
      event: string,
      fields?: Record<string, boolean | number | string | undefined>,
    ) => {
      if (!logExecution) return;
      logger.info(
        '[chat-tool-lifecycle]',
        JSON.stringify({
          event,
          executionAttemptId: params.recoveryId,
          operationId: trace.operationId,
          toolCallId: trace.toolCallId,
          topicId: trace.topicId,
          ...fields,
        }),
      );
    };
    if (recoveryKey) {
      const recovery = this.recoverableLocalToolCalls.get(recoveryKey);
      if (recovery && recovery.expiresAt > Date.now()) {
        if (!params.recoverOnly) return recovery.result;
        logHandoff('native_recovery_found', { inFlight: recovery.expiresAt === Infinity });
        return recovery.result.catch(() => {
          logHandoff('native_recovery_unavailable', { reason: 'execution_rejected' });
          return unavailable;
        });
      }
      if (recovery) this.recoverableLocalToolCalls.delete(recoveryKey);
    }
    if (params.recoverOnly) {
      logHandoff('native_recovery_unavailable', { reason: 'receipt_absent' });
      return unavailable;
    }
    const pending = this.pendingLocalToolCalls.get(key);
    if (pending) return pending;
    // Local read cancellation does not apply to file publication or remote gateway calls.
    const cancellable = [
      'inspectOfficeDocument',
      'readOfficeDocument',
      'inspectFile',
      'readPdfPages',
    ].includes(params.apiName);
    const controller = cancellable ? new AbortController() : undefined;
    if (controller) this.localOfficeReads.set(key, controller);
    const timer = controller
      ? setTimeout(
          () => controller.abort(new Error('Office read timed out after 120 seconds')),
          120_000,
        )
      : undefined;
    const startedAt = performance.now();
    logHandoff('native_started');
    const execution = this.executeLocalToolCallOnce(params, controller?.signal);
    this.pendingLocalToolCalls.set(key, execution);
    const receipt = { expiresAt: Infinity, result: execution };
    if (recoveryKey) this.recoverableLocalToolCalls.set(recoveryKey, receipt);
    try {
      const output = await execution;
      const state = output.state && typeof output.state === 'object' ? output.state : undefined;
      logHandoff('native_finished', {
        elapsedMs: Math.round(performance.now() - startedAt),
        exitCode:
          state && 'exitCode' in state && typeof state.exitCode === 'number'
            ? state.exitCode
            : undefined,
        isBackground:
          state && 'isBackground' in state && typeof state.isBackground === 'boolean'
            ? state.isBackground
            : undefined,
        success: output.success,
      });
      if (recoveryKey) {
        const retentionMs = GatewayConnectionCtr.localToolReceiptRetentionMs;
        receipt.expiresAt = Date.now() + retentionMs;
        setTimeout(() => {
          if (this.recoverableLocalToolCalls.get(recoveryKey) === receipt) {
            this.recoverableLocalToolCalls.delete(recoveryKey);
          }
        }, retentionMs).unref();
      }
      return output;
    } catch (error) {
      if (recoveryKey) this.recoverableLocalToolCalls.delete(recoveryKey);
      logHandoff('native_failed', { elapsedMs: Math.round(performance.now() - startedAt) });
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      this.localOfficeReads.delete(key);
      this.pendingLocalToolCalls.delete(key);
    }
  }

  private async executeLocalToolCallOnce(
    params: Parameters<GatewayConnectionCtr['executeLocalToolCall']>[0],
    signal?: AbortSignal,
  ): Promise<BuiltinServerRuntimeOutput> {
    const { trace } = params;
    let context = params.executionContext;
    const key = JSON.stringify([trace?.topicId, trace?.operationId, trace?.toolCallId]);
    const previous = this.localScratchExecutions.get(key);
    if (
      previous &&
      previous.deviceId === trace?.deviceId &&
      previous.deviceId === this.service.getDeviceId()
    ) {
      // Replaying a known success renews its evidence without running the command again.
      previous.at = Date.now();
      return previous.output;
    }
    let scratchRoot: string | undefined;
    // Attachment preparation may already have materialized this topic's scratch.
    // Discover only that managed root; external absolute paths gain no authority.
    const existingScratch =
      context && !context.cwd && !params.purpose && trace?.topicId
        ? await getExistingScratchWorkspace(
            trace.topicId,
            path.join(this.app.appStoragePath, 'scratch-workspaces'),
          ).catch(() => undefined)
        : undefined;
    if (
      context &&
      !context.cwd &&
      !params.purpose &&
      toolNeedsDefaultCwd(params.apiName, params.args, existingScratch?.root)
    ) {
      if (
        !trace?.topicId ||
        !trace.operationId ||
        !trace.toolCallId ||
        trace.deviceId !== this.service.getDeviceId()
      ) {
        return { content: 'WORKSPACE_REQUIRED', success: false };
      }
      const prepared = (await this.executeDeviceRpc('ensureScratchWorkspace', {
        topicId: trace.topicId,
      })) as { root: string };
      scratchRoot = prepared.root;
      context = {
        ...context,
        cwd: scratchRoot,
        workspaceKind: 'scratch',
        workspaceRootPath: scratchRoot,
        accessRoots: [
          ...(context.accessRoots ?? []).filter((root) => root.scope !== 'primary'),
          {
            rootPath: scratchRoot,
            modes: ['read', 'write', 'exec'],
            scope: 'primary',
            source: 'workspace',
          },
        ],
      };
    }
    const result = await this.executeToolCall(
      params.apiName,
      params.args,
      context,
      trace,
      params.purpose,
      signal,
    );
    const commandFailed =
      result.state &&
      typeof result.state === 'object' &&
      'success' in result.state &&
      result.state.success === false;
    if (!scratchRoot || !result.success || commandFailed) return result;
    const output = {
      ...result,
      state: {
        ...(typeof result.state === 'object' && result.state
          ? result.state
          : { result: result.state }),
        localScratch: { root: scratchRoot },
      },
    };
    // Retain unacknowledged successes for this main-process lifetime. Evicting
    // one on another topic's activity could replay a command with side effects.
    this.localScratchExecutions.set(key, {
      at: Date.now(),
      deviceId: this.service.getDeviceId(),
      root: scratchRoot,
      output,
    });
    return output;
  }

  // ─── Auto Connect ───

  private async tryAutoConnect() {
    const gatewayEnabled = this.app.storeManager.get('gatewayEnabled');
    if (!gatewayEnabled) return;

    const isConfigured = await this.remoteServerConfigCtr.isRemoteServerConfigured();
    if (!isConfigured) return;

    const token = await this.remoteServerConfigCtr.getAccessToken();
    if (!token) return;

    await this.service.connect();
  }

  // ─── Agent Run Routing ───

  private async executeAgentRun(
    request: AgentRunRequestMessage,
  ): Promise<{ reason?: string; status: 'accepted' | 'rejected' }> {
    try {
      const cwd = request.executionContext?.cwd ?? request.cwd;
      const fileEnv = await loadWorkspaceEnvFiles({
        envFiles: request.executionContext?.envFiles,
        workspaceRootPath: request.executionContext?.workspaceRootPath ?? cwd,
      });
      const env = {
        ...fileEnv,
        ...(request.executionContext?.env ?? request.env),
      };
      if (!cwd?.trim()) {
        return { reason: 'WORKSPACE_REQUIRED', status: 'rejected' };
      }
      if (request.modelRef && request.modelRef.operationId !== request.operationId) {
        return { reason: 'MODEL_REFERENCE_OPERATION_MISMATCH', status: 'rejected' };
      }
      const materialization = await materializeSkillsForCli({
        agentType: request.agentType,
        cwd,
        policy: request.skillPolicy,
        skills: request.skills,
      });
      if (materialization.errors.length > 0) {
        return {
          reason: `SKILL_MATERIALIZATION_FAILED: ${materialization.errors
            .map(({ message }) => message)
            .join('; ')}`,
          status: 'rejected',
        };
      }
      const serverUrl = await this.remoteServerConfigCtr.getRemoteServerUrl();
      if (!serverUrl) {
        return { reason: 'Remote server URL not configured', status: 'rejected' };
      }

      // Fire-and-forget: lh hetero exec handles spawn -> adapt ->
      // BatchIngester -> heteroIngest/heteroFinish -> server -> Gateway -> clients.
      // Same command as spawnHeteroSandbox() on the server side.
      await this.heterogeneousAgentCtr.spawnLhHeteroExec({
        agentType: request.agentType,
        cwd,
        env,
        imageList: request.imageList,
        jwt: request.jwt,
        operationId: request.operationId,
        prompt: request.prompt,
        resumeSessionId: request.resumeSessionId,
        serverUrl,
        systemContext: request.modelRef
          ? `<frozen_model_ref>${JSON.stringify(request.modelRef)}</frozen_model_ref>\n\n${request.systemContext ?? ''}`
          : request.systemContext,
        topicId: request.topicId,
      });

      return { status: 'accepted' };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return { reason, status: 'rejected' };
    }
  }

  // ─── Tool Call Routing ───

  /**
   * Lazy-construct the LocalSystemExecutionRuntime backed by a thin service
   * adapter over the existing controllers. The runtime is the same one the
   * renderer uses, so remote tool calls produce identical
   * `{ content, state, success }` envelopes — `content` is the LLM-facing
   * prompt text, `state` is the structured payload, both flow downstream
   * intact (the gateway / DeviceGateway / RuntimeExecutors paths preserve them
   * and write `state` to the tool message's `pluginState`).
   */
  private getLocalSystemRuntime(): LocalSystemExecutionRuntime {
    if (!this.localSystemRuntime) {
      const local = this.localFileCtr;
      const shell = this.shellCommandCtr;
      const service: ILocalSystemService = {
        editLocalFile: (p) => local.handleEditFile(p),
        getCommandOutput: (p) => shell.handleGetCommandOutput(p),
        globFiles: (p) => local.handleGlobFiles(p),
        grepContent: (p) => local.handleGrepContent(p),
        killCommand: (p) => shell.handleKillCommand(p),
        listLocalFiles: (p) => local.listLocalFiles(p),
        moveLocalFiles: (p) => local.handleMoveFiles(p),
        readLocalFile: (p) => local.readFile(p),
        readLocalFiles: (p) => local.readFiles(p),
        renameLocalFile: (p) => local.handleRenameFile(p),
        runCommand: (p) => shell.handleRunCommand(p),
        searchLocalFiles: (p) => local.handleLocalFilesSearch(p),
        writeFile: (p) => local.handleWriteFile(p),
      };
      this.localSystemRuntime = new LocalSystemExecutionRuntime(service);
    }
    return this.localSystemRuntime;
  }

  /**
   * Platform-specific handlers the shared `@lobechat/device-control` dispatcher
   * delegates to. Git + workspace-scan methods run inside device-control over
   * `@lobechat/local-file-shell`; only file preview / index (and preview
   * approval) are desktop-specific and routed back to the controllers here.
   */
  private get deviceControlDeps(): DeviceControlDeps {
    return {
      approveProjectRoot: async (root) => {
        try {
          await this.app.localFileProtocolManager.approveIndexedProjectRoot(root);
        } catch (error) {
          logger.error(`Failed to approve project preview root ${root}:`, error);
        }
      },
      getLocalScratchExecution: ({ topicId, operationId, toolCallId }) => {
        const entry = this.localScratchExecutions.get(
          JSON.stringify([topicId, operationId, toolCallId]),
        );
        return entry && entry.deviceId === this.service.getDeviceId()
          ? { root: entry.root }
          : undefined;
      },
      getLocalFilePreview: (params) => this.localFileCtr.getLocalFilePreview(params),
      getProjectFileIndex: (params) => this.localFileCtr.getProjectFileIndex(params),
      runHeterogeneousAgent: (request) =>
        this.executeAgentRun({ ...request, type: 'agent_run_request' }),
      scratchRoot: path.join(this.app.appStoragePath, 'scratch-workspaces'),
      skillCacheRoot: path.join(this.app.appStoragePath, 'file-storage', 'skills'),
    };
  }

  /**
   * Dispatch a generic server-internal device RPC (not an agent tool call) by
   * method name. The dispatch logic lives in `@lobechat/device-control` so the
   * desktop main process and the CLI daemon share one device RPC surface.
   */
  private async executeDeviceRpc(method: string, params: unknown): Promise<unknown> {
    if (this.app.isQuiting) throw new Error('Application is shutting down');
    return runDeviceRpc(method, params, this.deviceControlDeps);
  }

  private documentJobsInstance?: DocumentJobs;
  async cleanupDocumentJobs(): Promise<void> {
    const jobs = this.documentJobsInstance;
    await jobs?.cleanup();
    if (this.documentJobsInstance === jobs) this.documentJobsInstance = undefined;
  }
  private get documentJobs() {
    return (this.documentJobsInstance ??= new DocumentJobs(
      path.join(this.app.appStoragePath, 'document-cache'),
    ));
  }

  private attachmentShellPaths = new Map<string, { path: string; id: string }>();

  private async executeToolCall(
    apiName: string,
    args: unknown,
    executionContext?: GatewayToolCallExecutionContext,
    trace?: ExecutionBoundaryTrace,
    purpose?: 'skill-command' | 'skill-script',
    signal?: AbortSignal,
  ): Promise<BuiltinServerRuntimeOutput> {
    const normalized = LEGACY_API_ALIASES[apiName] ?? apiName;
    const input = (args ?? {}) as Record<string, unknown>;
    const shellKey = (id: unknown) => JSON.stringify([trace?.deviceId, trace?.topicId, id]);
    let attachment = this.attachmentShellPaths.get(shellKey(input.shell_id));
    let resolvedArgs = args;
    if (input.attachmentId !== undefined) {
      if (
        typeof input.attachmentId !== 'string' ||
        input.path !== undefined ||
        purpose ||
        !executionContext ||
        !trace?.topicId ||
        !trace.operationId ||
        !trace.toolCallId ||
        trace.deviceId !== this.service.getDeviceId() ||
        ![
          'readFile',
          'inspectFile',
          'analyzeSpreadsheet',
          'readPdfPages',
          'searchPdf',
          'renderPdfPages',
          'inspectOfficeDocument',
          'readOfficeDocument',
          'validateOfficeDocument',
          'batchOfficeDocument',
          'mergeOfficeTemplate',
          'runCommand',
        ].includes(normalized)
      )
        return { success: false, content: 'INVALID_ATTACHMENT_TOOL_REQUEST' };
      try {
        const prepared = await prepareLocalAttachmentById(
          path.join(this.app.appStoragePath, 'scratch-workspaces'),
          trace.deviceId,
          trace.topicId,
          input.attachmentId,
        );
        attachment = { path: prepared.path, id: input.attachmentId };
        const { attachmentId: _id, ...rest } = input;
        resolvedArgs = normalized === 'runCommand' ? rest : { ...rest, path: prepared.path };
      } catch {
        // Never serialize device index/source paths from filesystem errors.
        return {
          success: false,
          content: 'ATTACHMENT_NOT_AVAILABLE: select the file again in this conversation.',
        };
      }
    }
    const attachments = attachment ? [attachment] : [];
    const redact = (value: unknown): unknown => {
      if (attachments.length === 0) return value;
      if (typeof value === 'string') {
        // Replace full paths before shared parent directories, so a multi-file
        // read keeps each attachment's own identity.
        const paths = attachments
          .flatMap(({ path: filename, id }) =>
            [filename, path.dirname(filename), path.dirname(path.dirname(filename))].map(
              (candidate) => ({ candidate, id }),
            ),
          )
          .sort((a, b) => b.candidate.length - a.candidate.length);
        let result = value;
        for (const { candidate, id } of paths)
          for (const variant of new Set([
            candidate,
            JSON.stringify(candidate).slice(1, -1),
            encodeURI(candidate),
            encodeURIComponent(candidate),
          ]))
            result = result.split(variant).join(`attachment:${id}`);
        return result;
      }
      if (Array.isArray(value)) return value.map(redact);
      if (value instanceof Error) return { name: value.name, message: redact(value.message) };
      if (value && typeof value === 'object')
        return Object.fromEntries(
          Object.entries(value).map(([key, entry]) => [key, redact(entry)]),
        );
      return value;
    };
    try {
      const result = await this.executeResolvedToolCall(
        apiName,
        resolvedArgs,
        executionContext,
        trace,
        purpose,
        signal,
        normalized === 'runCommand' ? attachment?.path : undefined,
        (resolved) => attachments.push(resolved),
      );
      const state = result.state as { commandId?: string } | undefined;
      if (attachment && state?.commandId)
        this.attachmentShellPaths.set(shellKey(state.commandId), attachment);
      return redact(result) as BuiltinServerRuntimeOutput;
    } catch (error) {
      if (attachments.length === 0) throw error;
      return {
        success: false,
        content: String(redact(error instanceof Error ? error.message : String(error))),
      };
    }
  }

  private async executeResolvedToolCall(
    apiName: string,
    args: unknown,
    executionContext?: GatewayToolCallExecutionContext,
    trace?: ExecutionBoundaryTrace,
    purpose?: 'skill-command' | 'skill-script',
    signal?: AbortSignal,
    attachmentPath?: string,
    onAttachmentResolved?: (attachment: { path: string; id: string }) => void,
  ): Promise<BuiltinServerRuntimeOutput> {
    const runtime = this.getLocalSystemRuntime();
    const normalized = LEGACY_API_ALIASES[apiName] ?? apiName;
    let resolvedExecutionContext = executionContext?.envRef
      ? {
          ...executionContext,
          // A renderer may carry only the reference. If it also supplied
          // values, ignore them: the authenticated server response is the
          // sole authority for managed environment values.
          env: await this.app.getService(ExecutionEnvService).resolve(executionContext.envRef),
        }
      : executionContext;
    if (attachmentPath && resolvedExecutionContext)
      resolvedExecutionContext = {
        ...resolvedExecutionContext,
        env: { ...resolvedExecutionContext.env, ATTACHMENT_FILE: attachmentPath },
      };
    const requestedSkillDir = executionContext?.env?.SKILL_DIR;
    if (
      resolvedExecutionContext &&
      (purpose || (normalized === 'runCommand' && typeof requestedSkillDir === 'string'))
    ) {
      const workspaceDir =
        resolvedExecutionContext.workspaceRootPath ?? resolvedExecutionContext.cwd;
      const skillDirectory =
        typeof requestedSkillDir === 'string'
          ? requestedSkillDir
          : purpose === 'skill-script'
            ? resolvedExecutionContext.cwd
            : undefined;
      if (skillDirectory && workspaceDir)
        await this.executeDeviceRpc('verifySkillPaths', {
          skillDir: skillDirectory,
          workspaceRoot: workspaceDir,
        });
      resolvedExecutionContext = {
        ...resolvedExecutionContext,
        env: {
          ...resolvedExecutionContext.env,
          ...(skillDirectory ? { SKILL_DIR: skillDirectory } : {}),
          ...(workspaceDir ? { WORKSPACE_DIR: workspaceDir } : {}),
        },
      };
    }
    // Only device-owned, version-checked attachment copies receive a precise
    // read grant. A renderer path or a parent directory is never sufficient.
    if (
      resolvedExecutionContext &&
      trace?.topicId &&
      trace.operationId &&
      [
        'readFile',
        'readFiles',
        'inspectFile',
        'analyzeSpreadsheet',
        'readPdfPages',
        'searchPdf',
        'renderPdfPages',
        'inspectOfficeDocument',
        'readOfficeDocument',
        'validateOfficeDocument',
        'batchOfficeDocument',
        'mergeOfficeTemplate',
      ].includes(normalized)
    ) {
      const input = args as { path?: unknown; paths?: unknown[] };
      const candidates = normalized === 'readFiles' ? (input.paths ?? []) : [input.path];
      for (const candidate of candidates) {
        if (
          typeof candidate !== 'string' ||
          !candidate.includes(`${path.sep}.attachments${path.sep}`)
        )
          continue;
        const attachment = await validatePreparedLocalAttachment(
          path.join(this.app.appStoragePath, 'scratch-workspaces'),
          this.app.getService(GatewayConnectionService).getDeviceId(),
          trace.topicId,
          candidate,
        ).catch(() => undefined);
        if (!attachment) continue;
        onAttachmentResolved?.({ path: attachment.path, id: attachment.ref.attachmentId });
        resolvedExecutionContext = {
          ...resolvedExecutionContext,
          accessRoots: [
            ...(resolvedExecutionContext.accessRoots ?? []),
            {
              target: 'file',
              rootPath: attachment.path,
              modes: ['read'],
              scope: 'operation',
              source: 'user-approval',
              operationId: trace.operationId,
              deviceId: trace.deviceId,
              topicId: trace.topicId,
            },
          ],
        };
      }
    }
    let prepared: PreparedToolCallExecution;
    try {
      prepared = await prepareToolCallExecution({
        // This list is populated only after a native folder-picker approval and
        // stored on the device. Keep it out of the server-authored context so a
        // remote caller cannot nominate its own mount allowlist.
        allowedMountRoots: this.app.storeManager.get('localFileWorkspaceRoots', []),
        apiName: normalized,
        args: args as Record<string, any>,
        context: resolvedExecutionContext,
        trace,
      });
    } catch (error) {
      if (error instanceof ExecutionBoundaryError) {
        const authorizationRootPath =
          error.code === 'INTERVENTION_REQUIRED' &&
          error.scopeAudit.length === 1 &&
          error.scopeAudit[0]!.mode === 'write'
            ? await resolveNewFileConsentDirectory(normalized, error.scopeAudit[0]!.path)
            : undefined;
        const pathConsent =
          error.code === 'INTERVENTION_REQUIRED' &&
          resolvedExecutionContext &&
          trace?.deviceId &&
          trace.operationId &&
          trace.topicId &&
          error.scopeAudit.length > 0
            ? {
                actualCwd: resolvedExecutionContext.cwd ?? '',
                deviceId: trace.deviceId,
                modes: [...new Set(error.scopeAudit.map(({ mode }) => mode))],
                operationId: trace.operationId,
                primaryCwd:
                  resolvedExecutionContext.workspaceRootPath ?? resolvedExecutionContext.cwd ?? '',
                requestedPath: authorizationRootPath ?? error.scopeAudit[0]!.path,
                ...(authorizationRootPath ? { requestedFilePath: error.scopeAudit[0]!.path } : {}),
                topicId: trace.topicId,
                version: 1 as const,
              }
            : undefined;
        return {
          content: error.code,
          error,
          state: {
            code: error.code,
            scopeAudit: error.scopeAudit,
            ...(pathConsent && { workspacePathConsent: pathConsent }),
          },
          success: false,
        };
      }
      throw error;
    }
    args = prepared.args;
    const executionStartedAt = performance.now();
    const finish = (output: BuiltinServerRuntimeOutput): BuiltinServerRuntimeOutput => {
      const measure =
        normalized.endsWith('OfficeDocument') ||
        normalized.endsWith('Presentation') ||
        normalized === 'renderPresentationPreview' ||
        normalized === 'writeFile';
      if (!measure && prepared.scopeAudit.length === 0 && prepared.warnings.length === 0)
        return output;
      return {
        ...output,
        state: {
          ...(typeof output.state === 'object' && output.state
            ? output.state
            : { result: output.state }),
          ...(measure && {
            executionMetrics: {
              durationMs: Math.round((performance.now() - executionStartedAt) * 100) / 100,
              outputBytes: Buffer.byteLength(output.content ?? '', 'utf8'),
              toolName: normalized,
            },
          }),
          scopeAudit: prepared.scopeAudit,
          workspaceWarnings: prepared.warnings,
        },
      };
    };

    // Each case narrows `args` to its IPC param type — the manifest guarantees
    // the gateway sends params matching the apiName. The `as never` casts on
    // runtime calls are legitimate widenings: the runtime's typed signatures
    // (e.g. `ListFilesParams`) are narrower than what the IPC layer accepts
    // (`limit`, `run_in_background`, etc.), and the same casts exist in the
    // renderer-side `LocalSystemExecutor`.
    switch (normalized) {
      case 'prepareProjectSkillSnapshot':
      case 'createProjectSkill':
      case 'updateProjectSkill':
      case 'renameProjectSkill':
      case 'deleteProjectSkill':
      case 'validateProjectSkill':
      case 'packProjectSkill': {
        try {
          const result = await this.executeDeviceRpc(normalized, args);
          const valid =
            normalized !== 'validateProjectSkill' ||
            (result as { valid?: boolean })?.valid === true;
          const content =
            normalized === 'packProjectSkill'
              ? `Packed project skill (${(result as { size: number }).size} bytes).`
              : JSON.stringify(result ?? { success: true });
          return finish({ content, state: { result }, success: valid });
        } catch (error) {
          return finish({
            content: error instanceof Error ? error.message : String(error),
            success: false,
          });
        }
      }
      case 'listFiles': {
        const p = args as ListLocalFileParams;
        return finish(
          await runtime.listFiles({
            directoryPath: p.path,
            limit: p.limit,
            sortBy: p.sortBy,
            sortOrder: p.sortOrder,
          } as never),
        );
      }

      case 'batchOfficeDocument':
      case 'mergeOfficeTemplate':
      case 'validateOfficeDocument': {
        try {
          const state =
            normalized === 'batchOfficeDocument'
              ? await batchOfficeDocument(args as unknown as OfficeBatchParams)
              : normalized === 'mergeOfficeTemplate'
                ? await mergeOfficeTemplate(args as unknown as OfficeTemplateParams)
                : await validateOfficeDocument(args as unknown as OfficeReadParams);
          return finish({ content: JSON.stringify(state), state, success: true });
        } catch (error) {
          return finish({
            content: error instanceof Error ? error.message : String(error),
            success: false,
          });
        }
      }
      case 'createOfficeDocument': {
        try {
          const state = await createOfficeDocument(args as unknown as CreateSpreadsheetParams);
          return finish({ content: JSON.stringify(state), state, success: true });
        } catch (error) {
          return finish({
            content: error instanceof Error ? error.message : String(error),
            success: false,
          });
        }
      }
      case 'createPresentation':
      case 'revisePresentation':
      case 'inspectPresentation':
      case 'renderPresentationPreview':
      case 'validatePresentation': {
        try {
          const state =
            normalized === 'createPresentation'
              ? await createPresentation(args as unknown as CreatePresentationParams)
              : normalized === 'revisePresentation'
                ? await revisePresentation(args as unknown as RevisePresentationParams)
                : normalized === 'inspectPresentation'
                  ? await inspectPresentation(args as unknown as InspectPresentationParams)
                  : normalized === 'renderPresentationPreview'
                    ? await renderPresentationPreview(
                        args as unknown as RenderPresentationPreviewParams,
                      )
                    : await validatePresentation(args as unknown as ValidatePresentationParams);
          return finish({ content: JSON.stringify(state), state, success: true });
        } catch (error) {
          return finish({
            content: error instanceof Error ? error.message : String(error),
            success: false,
          });
        }
      }
      case 'inspectFile':
      case 'analyzeSpreadsheet':
      case 'querySpreadsheet':
      case 'readPdfPages':
      case 'searchPdf':
      case 'renderPdfPages':
      case 'exportDocumentReport':
      case 'getDocumentJob':
      case 'cancelDocumentJob': {
        try {
          if (!trace?.deviceId || !trace.topicId)
            throw new Error('DOCUMENT_EXECUTION_CONTEXT_REQUIRED');
          const state = await this.documentJobs.execute(
            normalized,
            args as Record<string, any>,
            JSON.stringify([trace.deviceId, trace.topicId]),
            signal,
          );
          if (state.operation === 'renderPdfPages' && state.status === 'completed') {
            for (const page of state.result.pages) {
              // Only completed, conversation-owned worker outputs receive exact-file tokens.
              page.previewUrl = await this.app.localFileProtocolManager.createPreviewUrl({
                accept: 'image',
                allowExternalFile: true,
                filePath: page.path,
                workspaceRoot:
                  resolvedExecutionContext?.workspaceRootPath ??
                  resolvedExecutionContext?.cwd ??
                  '',
              });
            }
          }
          return finish({ content: JSON.stringify(state), state, success: true });
        } catch (error) {
          return finish({
            content: error instanceof Error ? error.message : String(error),
            success: false,
          });
        }
      }
      case 'inspectOfficeDocument':
      case 'readOfficeDocument': {
        try {
          const state = await (
            normalized === 'inspectOfficeDocument' ? inspectOfficeDocument : readOfficeDocument
          )(args as unknown as OfficeReadParams, { signal });
          return finish({ content: JSON.stringify(state), state, success: true });
        } catch (error) {
          return finish({
            content: error instanceof Error ? error.message : String(error),
            success: false,
          });
        }
      }
      case 'readFile': {
        const p = args as LocalReadFileParams;
        return finish(
          await runtime.readFile({
            endLine: p.loc?.[1],
            path: p.path,
            startLine: p.loc?.[0],
          }),
        );
      }

      case 'readFiles': {
        return finish(await runtime.readFiles(args as LocalReadFilesParams));
      }

      case 'searchFiles': {
        const resolved = resolveArgsWithScope(args as LocalSearchFilesParams, 'directory');
        return finish(
          await runtime.searchFiles({
            ...resolved,
            directory: resolved.directory || '',
          }),
        );
      }

      case 'moveFiles': {
        const p = args as MoveLocalFilesParams;
        return finish(
          await runtime.moveFiles({
            operations: p.items?.map((item) => ({
              destination: item.newPath,
              source: item.oldPath,
            })),
          }),
        );
      }

      case 'writeFile': {
        return finish(await runtime.writeFile(args as WriteLocalFileParams));
      }

      case 'editFile': {
        const p = args as EditLocalFileParams;
        return finish(
          await runtime.editFile({
            all: p.replace_all,
            path: p.file_path,
            replace: p.new_string,
            search: p.old_string,
          }),
        );
      }

      case 'runCommand': {
        // ComputerRuntime's RunCommandState reads `args.background`; the manifest
        // exposes `run_in_background`. Without this normalize the state would
        // always show foreground even for background commands.
        const p = args as RunCommandParams;
        return finish(
          await runtime.runCommand({
            ...p,
            background: p.run_in_background,
          } as never),
        );
      }

      case 'getCommandOutput': {
        const p = args as GetCommandOutputParams;
        return finish(
          await runtime.getCommandOutput({
            commandId: p.shell_id,
            filter: p.filter,
          } as never),
        );
      }

      case 'killCommand': {
        const p = args as KillCommandParams;
        return finish(
          await runtime.killCommand({
            commandId: p.shell_id,
          }),
        );
      }

      case 'grepContent': {
        const resolved = resolveArgsWithScope(args as GrepContentParams, 'path');
        return finish(await runtime.grepContent(resolved as never));
      }

      case 'globFiles': {
        const p = args as GlobFilesParams;
        return finish(
          await runtime.globFiles({
            directory: p.scope,
            pattern: p.pattern,
          }),
        );
      }

      case 'renameLocalFile': {
        // ComputerRuntime has no public rename method — new surface uses
        // `moveFiles`. Legacy gateway versions may still emit this name, so we
        // call the IPC handler directly and wrap the raw result into the
        // BuiltinServerRuntimeOutput shape so `state` still flows downstream.
        const raw = await this.localFileCtr.handleRenameFile(args as RenameLocalFileParams);
        return finish({
          content: raw.success
            ? `Renamed to ${raw.newPath}`
            : `Rename failed: ${raw.error ?? 'unknown error'}`,
          state: raw,
          success: raw.success,
        });
      }

      // ─── Platform agent tools (openclaw / hermes) ───
      // These don't go through LocalSystemExecutionRuntime — they return raw
      // domain payloads that we envelope into BuiltinServerRuntimeOutput here.
      // `content` is the JSON-serialized payload (what the LLM reads); `state`
      // carries the parsed object so the renderer can render structured UI.

      case 'checkPlatformCapability': {
        const result = await this.checkPlatformCapability(args as { platform: string });
        return finish({ content: JSON.stringify(result), state: result, success: true });
      }

      case 'getAgentProfile': {
        const result = await this.getAgentProfile(args as { agentId?: string; platform: string });
        return finish({ content: JSON.stringify(result), state: result, success: true });
      }

      case 'runHeteroTask': {
        // runHeteroTask returns a pre-stringified JSON payload — pass it through
        // as `content` and surface the parsed shape as `state`.
        const json = await this.runHeteroTask(
          args as {
            agentId?: string;
            agentType: string;
            cwd?: string;
            env?: Record<string, string>;
            operationId: string;
            prompt: string;
            taskId: string;
            topicId: string;
          },
        );
        return finish({ content: json, state: safeJsonParse(json), success: true });
      }

      case 'cancelHeteroTask': {
        const json = await this.cancelHeteroTask(args as { signal?: string; taskId: string });
        return finish({ content: json, state: safeJsonParse(json), success: true });
      }

      case 'getHeteroTaskStatus': {
        const { pid, taskId, waitMs } = args as { pid?: number; taskId: string; waitMs?: number };
        const trackedPid =
          this.platformTasks.get(taskId)?.pid ??
          this.recentlyClosedPlatformTasks.get(taskId) ??
          pid;
        const state = {
          status: await waitForPlatformTaskStatus(trackedPid, waitMs),
          taskId,
        };
        return finish({ content: JSON.stringify(state), state, success: true });
      }

      default: {
        throw new Error(
          `Tool "${apiName}" is not available on this device. It may not be supported in the current desktop version. Please skip this tool and try alternative approaches.`,
        );
      }
    }
  }

  /**
   * Execute a stdio MCP tool call tunneled from the cloud server. The server
   * can't spawn the user's local MCP binary, so it forwards the connection
   * params (command/args/env); we run the call through the local MCP client,
   * which spawns the stdio server on this machine.
   */
  private async executeMcpCall(mcpCall: {
    apiName: string;
    arguments: string;
    identifier: string;
    params: GatewayMcpStdioParams;
  }): Promise<BuiltinServerRuntimeOutput> {
    const { apiName, arguments: args, params: stdioParams } = mcpCall;

    return this.mcpCtr.runStdioMcpTool({
      args,
      env: stdioParams.env,
      params: {
        args: stdioParams.args,
        command: stdioParams.command,
        name: stdioParams.name,
      },
      toolName: apiName,
    });
  }

  private async executeMessageApi(
    platform: string,
    apiName: string,
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    if (platform === 'imessage') {
      return this.imessageBridgeSrv.handleGatewayMessageApi(apiName, payload);
    }

    throw new Error(
      `Message API "${platform}/${apiName}" is not available on this device. It may not be supported in the current desktop version.`,
    );
  }

  // ─── Platform Capability Probing ───

  private async checkPlatformCapability(args: {
    platform: string;
  }): Promise<{ available: boolean; reason?: string; version?: string }> {
    const { platform } = args;

    const binaryMap: Record<string, string> = {
      hermes: 'hermes',
      openclaw: 'openclaw',
    };

    const binary = binaryMap[platform];
    if (!binary) {
      return { available: false, reason: `Unknown platform: ${platform}` };
    }

    const whichCmd = process.platform === 'win32' ? `where ${binary}` : `which ${binary}`;

    try {
      execSync(whichCmd, { stdio: 'pipe' });
    } catch {
      return { available: false, reason: `${platform} is not installed on this device` };
    }

    try {
      const raw = execSync(`${binary} --version`, {
        encoding: 'utf8',
        stdio: 'pipe',
      }).trim();
      return { available: true, version: raw };
    } catch {
      return { available: true };
    }
  }

  private async getAgentProfile(args: { agentId?: string; platform: string }): Promise<{
    avatar?: string;
    description?: string;
    title?: string;
  }> {
    const { platform, agentId } = args;

    if (platform === 'openclaw') {
      return this.getOpenClawProfile(agentId);
    }

    if (platform === 'hermes') {
      return this.getHermesProfile();
    }

    return {};
  }

  private getHermesProfile(): { avatar?: string; description?: string; title?: string } {
    // Find the active profile (marked with ◆ in `hermes profile list`).
    let profileName: string | undefined;
    try {
      const listOutput = execFileSync('hermes', ['profile', 'list'], {
        encoding: 'utf8',
        timeout: 5000,
      });
      profileName = listOutput.match(/◆(\S+)/)?.[1];
    } catch {
      return {};
    }
    if (!profileName) return {};

    // Get the profile's filesystem path.
    let profilePath: string | undefined;
    try {
      const showOutput = execFileSync('hermes', ['profile', 'show', profileName], {
        encoding: 'utf8',
        timeout: 5000,
      });
      const raw = showOutput.match(/^Path:\s+(.+)/m)?.[1]?.trim();
      profilePath = raw?.replace(/^~(?=\/|$)/, os.homedir());
    } catch {
      // Profile path unavailable — still return name + avatar.
    }

    const description = profilePath
      ? this.readHermesSoulDescription(path.join(profilePath, 'SOUL.md'))
      : undefined;

    return { avatar: '⚡', description, title: profileName };
  }

  private readHermesSoulDescription(soulPath: string): string | undefined {
    try {
      const content = fs.readFileSync(soulPath, 'utf8');
      // Loop until stable to handle any malformed/nested comment sequences.
      let stripped = content;
      let previous: string;
      do {
        previous = stripped;
        stripped = stripped
          .replaceAll(/<!--[\s\S]*?-->/g, '') // strip complete HTML comments
          .replaceAll(/[<>]/g, '') // strip any remaining HTML delimiter chars
          .replaceAll(/^#+\s.*$/gm, ''); // strip Markdown headings
      } while (stripped !== previous);
      return (
        stripped
          .split('\n')
          .map((l) => l.trim())
          .find((l) => l.length > 0) || undefined
      );
    } catch {
      return undefined;
    }
  }

  private getOpenClawProfile(agentId?: string): {
    avatar?: string;
    description?: string;
    title?: string;
  } {
    let output: string;
    try {
      output = execFileSync('openclaw', ['agents', 'list', '--json'], {
        encoding: 'utf8',
        timeout: 5000,
      });
    } catch {
      return {};
    }

    let agents: Array<{
      id: string;
      identityEmoji?: string;
      identityName?: string;
      isDefault?: boolean;
      workspace?: string;
    }>;
    try {
      agents = JSON.parse(output) as typeof agents;
    } catch {
      return {};
    }

    const agent = agentId
      ? agents.find((a) => a.id === agentId)
      : (agents.find((a) => a.isDefault) ?? agents[0]);

    if (!agent) return {};

    const title = agent.identityName || undefined;
    const avatar = agent.identityEmoji || '🦞';
    const description = agent.workspace
      ? this.readDescriptionFromWorkspace(agent.workspace)
      : undefined;

    return { avatar, description, title };
  }

  private readDescriptionFromWorkspace(workspacePath: string): string | undefined {
    for (const filename of ['IDENTITY.md', 'SOUL.md']) {
      const filePath = path.join(workspacePath, filename);
      if (!fs.existsSync(filePath)) continue;

      const content = fs.readFileSync(filePath, 'utf8');
      const match = content.match(/\*{0,2}(?:Creature|Vibe|Description):?\*{0,2}\s*(.+)/i);
      if (!match) continue;

      const value = match[1].trim();
      if (/^[_*(（].*[）)*_]$|^(?:tbd|todo|n\/?a|none|待定|未定)$/i.test(value)) continue;
      return value;
    }
  }

  // ─── Platform Agent Task Execution ───
  //
  // Ported from apps/cli/src/tools/heteroTask.ts so that devices connected via
  // the desktop gateway can execute openclaw/hermes tasks without requiring `lh connect`.

  private async runHeteroTask(args: {
    agentId?: string;
    agentType: string;
    cwd?: string;
    env?: Record<string, string>;
    operationId: string;
    prompt: string;
    taskId: string;
    topicId: string;
  }): Promise<string> {
    const { agentId, agentType, cwd, env, operationId, prompt, taskId, topicId } = args;
    const workDir = cwd?.trim();
    if (!workDir) throw new Error('WORKSPACE_REQUIRED');

    const [serverUrl, accessToken] = await Promise.all([
      this.remoteServerConfigCtr.getRemoteServerUrl(),
      this.remoteServerConfigCtr.getAccessToken(),
    ]);

    // Inject auth into child env so `lh notify` can authenticate without CLI config.
    const childEnv: NodeJS.ProcessEnv = composeChildProcessEnv({
      hostEnv: process.env,
      loginShellPath: await resolveLoginShellPath(),
      resolvedEnv: env,
      runtimeEnv: {
        ...(accessToken && { LOBEHUB_JWT: accessToken }),
        ...(serverUrl && { LOBEHUB_SERVER: serverUrl }),
      },
    });

    if (agentType === 'openclaw') {
      const lhPath = this.resolveLhPath();
      const openclawAgent = process.env['OPENCLAW_AGENT_ID'] ?? 'main';

      // Always inject the notify protocol so openclaw knows how to report results
      // back to the Masterino UI — even if the previous turn failed and the session
      // history was not cleanly committed.
      const enrichedPrompt = `${prompt}\n\n${buildNotifyProtocol(lhPath, topicId)}`;

      // Kill any existing openclaw process for this topicId before spawning a new one.
      // openclaw serialises session writes; a concurrent process holding the session
      // lock will cause the new one to exit with code 1.
      for (const [existingTaskId, entry] of this.platformTasks) {
        if (entry.topicId === topicId && entry.agentType === 'openclaw') {
          try {
            process.kill(entry.pid, 'SIGTERM');
          } catch {
            // Already exited — nothing to do.
          }
          this.platformTasks.delete(existingTaskId);
        }
      }

      const child = spawn(
        'openclaw',
        [
          'agent',
          '--agent',
          openclawAgent,
          '--session-id',
          topicId,
          '--message',
          enrichedPrompt,
          '--local',
        ],
        { cwd: workDir, detached: true, env: childEnv, stdio: 'ignore' },
      );

      const pid = child.pid;
      if (pid === undefined) throw new Error('Failed to get PID for openclaw process');
      child.unref();

      this.platformTasks.set(taskId, { agentId, agentType, operationId, pid, topicId });

      child.on('close', (code, signal) => {
        this.recentlyClosedPlatformTasks.remember(taskId, pid);
        this.platformTasks.delete(taskId);
        if (code !== 0 || signal !== null) {
          const text = signal
            ? `Task cancelled (signal: ${signal})`
            : `Task failed (exit code: ${code})`;
          void this.sendNotify({ agentId, content: text, role: 'assistant', topicId }).finally(() =>
            this.sendNotify({ agentId, content: '', done: true, role: 'assistant', topicId }),
          );
        } else {
          void this.sendNotify({ agentId, content: '', done: true, role: 'assistant', topicId });
        }
      });

      return JSON.stringify({ pid, taskId });
    }

    if (agentType === 'hermes') {
      // Kill any existing hermes process for this topicId before spawning a new one.
      for (const [existingTaskId, entry] of this.platformTasks) {
        if (entry.topicId === topicId && entry.agentType === 'hermes') {
          try {
            process.kill(entry.pid, 'SIGTERM');
          } catch {
            // Already exited — nothing to do.
          }
          this.platformTasks.delete(existingTaskId);
        }
      }

      // Resume the previous session for this topic if one exists.
      const existingSessionId = this.hermesSessionMap.get(topicId);
      const hermesArgs: string[] = ['chat', '--query', prompt, '--quiet', '--accept-hooks'];
      if (existingSessionId) {
        hermesArgs.push('--resume', existingSessionId);
      }

      // Hermes prints "session_id: <id>\n<response>" to stdout in --quiet mode.
      const child = spawn('hermes', hermesArgs, {
        cwd: workDir,
        detached: true,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'ignore'],
      });

      const pid = child.pid;
      if (pid === undefined) throw new Error('Failed to get PID for hermes process');
      child.unref();

      this.platformTasks.set(taskId, { agentId, agentType, operationId, pid, topicId });

      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });

      child.on('close', (code, signal) => {
        this.recentlyClosedPlatformTasks.remember(taskId, pid);
        this.platformTasks.delete(taskId);

        if (code !== 0 || signal !== null) {
          const text = signal
            ? `Task cancelled (signal: ${signal})`
            : `Task failed (exit code: ${code})`;
          void this.sendNotify({ agentId, content: text, role: 'assistant', topicId }).finally(() =>
            this.sendNotify({ agentId, content: '', done: true, role: 'assistant', topicId }),
          );
          return;
        }

        // Parse "session_id: <id>" from the first line, response from the rest.
        const sessionIdMatch = stdout.match(/^session_id:\s*(\S+)/m);
        const sessionId = sessionIdMatch?.[1];
        const response = stdout.replace(/^session_id:[^\n]*\n?/, '').trim();

        if (sessionId) this.hermesSessionMap.set(topicId, sessionId);

        if (response) {
          void this.sendNotify({ agentId, content: response, role: 'assistant', topicId }).finally(
            () => this.sendNotify({ agentId, content: '', done: true, role: 'assistant', topicId }),
          );
        } else {
          void this.sendNotify({ agentId, content: '', done: true, role: 'assistant', topicId });
        }
      });

      return JSON.stringify({ pid, taskId });
    }

    throw new Error(`Unsupported agentType: ${agentType}`);
  }

  private async cancelHeteroTask(args: { signal?: string; taskId: string }): Promise<string> {
    const { signal = 'SIGINT', taskId } = args;
    const entry = this.platformTasks.get(taskId);

    if (!entry) {
      return JSON.stringify({ message: `No task found with taskId: ${taskId}`, success: false });
    }

    // Signal the detached task and its descendants. The close handler sends the done event.
    try {
      signalDetachedPlatformTask(entry.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      this.platformTasks.delete(taskId);
      await this.sendNotify({
        agentId: entry.agentId,
        content: 'Task already completed or cancelled',
        role: 'assistant',
        topicId: entry.topicId,
      });
    }

    return JSON.stringify({ pid: entry.pid, signal, taskId });
  }

  /**
   * Send a notify message to the server so the frontend receives agent output or
   * a completion signal. Uses the tRPC agentNotify.notify endpoint directly —
   * this is the desktop counterpart to `lh notify` used by the CLI path.
   */
  private async sendNotify(params: {
    agentId?: string;
    content: string;
    done?: boolean;
    role: string;
    topicId: string;
  }): Promise<void> {
    try {
      const [serverUrl, token] = await Promise.all([
        this.remoteServerConfigCtr.getRemoteServerUrl(),
        this.remoteServerConfigCtr.getAccessToken(),
      ]);
      if (!serverUrl || !token) return;

      await fetch(`${serverUrl}/trpc/lambda/agentNotify.notify`, {
        body: JSON.stringify({ json: params }),
        headers: {
          'Content-Type': 'application/json',
          'Oidc-Auth': token,
        },
        method: 'POST',
      });
    } catch {
      // Fire-and-forget: openclaw's own `lh notify` calls are the primary channel.
    }
  }

  /**
   * Persist this device to the server registry via `device.register`.
   * Fire-and-forget from the connect path: a failure must not block the WS
   * connection, the device just won't appear in the offline list until the
   * next successful connect.
   */
  private async registerDevice(info: {
    deviceId: string;
    hostname: string;
    identitySource: string;
    platform: string;
  }): Promise<void> {
    const [serverUrl, token] = await Promise.all([
      this.remoteServerConfigCtr.getRemoteServerUrl(),
      this.remoteServerConfigCtr.getAccessToken(),
    ]);
    if (!serverUrl || !token) return;

    await fetch(`${serverUrl}/trpc/lambda/device.register`, {
      body: JSON.stringify({ json: info }),
      headers: {
        'Content-Type': 'application/json',
        'Oidc-Auth': token,
      },
      method: 'POST',
    });
  }

  // ─── Platform Agent Helpers ───

  private resolveLhPath(): string {
    try {
      return execFileSync('which', ['lh'], { encoding: 'utf8' }).trim();
    } catch {
      return 'lh';
    }
  }
}

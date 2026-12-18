import { INBOX_SESSION_ID } from '@lobechat/const';
import type { Message } from '@lobechat/conversation-flow';
import { parse, projectConversationHistory } from '@lobechat/conversation-flow';
import type {
  ChatFileItem,
  ChatImageItem,
  ChatToolPayload,
  ChatTranslate,
  ChatTTS,
  ChatVideoItem,
  CommitToolResultInput,
  CommitToolResultResult,
  CompressionGroupMetadata,
  CreateMessageParams,
  DBMessageItem,
  EnsureToolMessageInput,
  EnsureToolMessageResult,
  IThreadType,
  MessageAttachments,
  MessageHistoryCursor,
  MessageHistoryPage,
  MessagePluginItem,
  ModelRankItem,
  ModelUsage,
  NewMessageQueryParams,
  QueryMessageParams,
  TaskDetail,
  ThreadStatus,
  ToolMessageIntentLifecycleMetadata,
  ToolResultLifecycleMetadata,
  UIChatMessage,
  UpdateMessageParams,
  UpdateMessageRAGParams,
} from '@lobechat/types';
import { MessageGroupType, normalizeMessageAttachments, ThreadType } from '@lobechat/types';
import type { TimingSink } from '@lobechat/utils';
import {
  getDurationMs,
  logTimingSink as logTiming,
  runTimedSinkStage as runTimedStage,
} from '@lobechat/utils';
import type { HeatmapsProps } from '@lobehub/charts';
import dayjs from 'dayjs';
import type { SQL } from 'drizzle-orm';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  not,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';

import { merge } from '@/utils/merge';
import { sanitizeNullBytes } from '@/utils/sanitizeNullBytes';
import { today } from '@/utils/time';

import {
  agentsToSessions,
  chunks,
  documents,
  embeddings,
  fileChunks,
  files,
  messageGroups,
  messagePlugins,
  messageQueries,
  messageQueryChunks,
  messages,
  messagesFiles,
  messageTranslates,
  messageTTS,
  threads,
} from '../schemas';
import type { LobeChatDatabase, Transaction } from '../type';
import { sanitizeBm25Query } from '../utils/bm25';
import { genEndDateWhere, genRangeWhere, genStartDateWhere, genWhere } from '../utils/genWhere';
import { idGenerator } from '../utils/idGenerator';
import { buildWorkspacePayload, buildWorkspaceWhere } from '../utils/workspace';
import { recomputeTopicUsage } from './topicUsage';

/**
 * Options for querying messages with relations
 */
export interface QueryMessagesOptions {
  compactSummaries?: boolean;
  /**
   * Current page number (0-indexed)
   */
  current?: number;
  /**
   * Number of messages per page
   */
  pageSize?: number;
  /**
   * Post-process function for file URLs
   */
  postProcessUrl?: (
    path: string | null,
    file: { fileType: string; id?: string | null },
  ) => Promise<string>;
  restrictMessageGroupsToMatches?: boolean;
  skipMessageGroups?: boolean;
  timing?: ModelTimingContext;
  /**
   * Topic ID for MessageGroup aggregation queries
   */
  topicId?: string;
  /**
   * Custom where condition for message filtering
   */
  where?: SQL;
}

export interface ModelTimingContext extends TimingSink {}

interface MessageRelatedFile {
  fileType: string | null;
  id: string;
  messageId: string;
  name: string | null;
  size: number | null;
  url: string;
}

interface MessageChunkRelation {
  fileId: string;
  filename: string | null;
  fileType: string | null;
  fileUrl: string | null;
  id: string | null;
  messageId: string | null;
  similarity: string | null;
  text: string | null;
}

interface MessageQueryRelation {
  id: string;
  messageId: string;
  rewriteQuery: string | null;
  userQuery: string | null;
}

interface MessageThreadRelation {
  metadata: unknown;
  sourceMessageId: string | null;
  status: string | null;
  threadId: string;
  title: string | null;
}

interface MessageFileRelations {
  documentsMap: Record<string, string>;
  relatedFileList: MessageRelatedFile[];
}

interface CreateUserAndAssistantMessagesParams {
  assistantMessage: CreateMessageParams;
  userMessage: CreateMessageParams;
}

interface CreateUserAndAssistantMessagesOptions {
  timing?: ModelTimingContext;
}

interface CreateMessageInsertParams {
  createdAt?: CreateMessageParams['createdAt'];
  fromModel?: CreateMessageParams['model'];
  fromProvider?: CreateMessageParams['provider'];
  message: Omit<
    CreateMessageParams,
    | 'createdAt'
    | 'fileChunks'
    | 'files'
    | 'model'
    | 'plugin'
    | 'pluginIntervention'
    | 'pluginState'
    | 'provider'
    | 'ragQueryId'
    | 'updatedAt'
  >;
  updatedAt?: CreateMessageParams['updatedAt'];
}

interface CreateMessageRelationParams {
  fileChunks?: CreateMessageParams['fileChunks'];
  files?: CreateMessageParams['files'];
  plugin?: CreateMessageParams['plugin'];
  pluginIntervention?: CreateMessageParams['pluginIntervention'];
  pluginState?: CreateMessageParams['pluginState'];
  ragQueryId?: CreateMessageParams['ragQueryId'];
}

interface SplitCreateMessageParams {
  insert: CreateMessageInsertParams;
  relations: CreateMessageRelationParams;
}

export class ToolMessageIntentConflictError extends Error {
  constructor(id: string) {
    super(`Tool message intent conflicts with the existing message: ${id}`);
    this.name = 'ToolMessageIntentConflictError';
  }
}

export class ToolResultCommitConflictError extends Error {
  constructor(id: string) {
    super(`Tool result conflicts with the result already committed for message: ${id}`);
    this.name = 'ToolResultCommitConflictError';
  }
}

export type ToolResultCommitTargetErrorReason =
  | 'message-not-found'
  | 'not-tool-message'
  | 'plugin-not-found';

export class ToolResultCommitTargetError extends Error {
  readonly reason: ToolResultCommitTargetErrorReason;

  constructor(id: string, reason: ToolResultCommitTargetErrorReason) {
    super(`Cannot commit tool result for message ${id}: ${reason}`);
    this.name = 'ToolResultCommitTargetError';
    this.reason = reason;
  }
}

const normalizeForCanonicalJson = (value: unknown): unknown => {
  if (value === null || typeof value !== 'object') return value;

  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return normalizeForCanonicalJson((value as { toJSON: () => unknown }).toJSON());
  }

  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : normalizeForCanonicalJson(item)));
  }

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => [key, normalizeForCanonicalJson(item)]),
  );
};

const callerOwnedMetadata = (metadata: unknown): Record<string, unknown> => {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return {};

  const { toolLifecycle: _serverOwned, ...callerOwned } = metadata as Record<string, unknown>;
  return callerOwned;
};

const fingerprintCanonicalValue = async (value: unknown): Promise<string> => {
  const canonicalValue = JSON.stringify(normalizeForCanonicalJson(value));
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(canonicalValue),
  );

  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

const sanitizeToolResult = (
  result: CommitToolResultInput['result'],
): CommitToolResultInput['result'] => {
  const sanitized = sanitizeNullBytes(result);
  const { metadata: resultMetadata, ...resultWithoutMetadata } = sanitized;
  const metadata = callerOwnedMetadata(resultMetadata);

  return Object.keys(metadata).length > 0
    ? { ...resultWithoutMetadata, metadata }
    : resultWithoutMetadata;
};

const fingerprintToolResult = async (result: CommitToolResultInput['result']): Promise<string> => {
  const { metadata: resultMetadata, ...resultWithoutMetadata } = result;
  const metadata = callerOwnedMetadata(resultMetadata);
  const fingerprintPayload =
    Object.keys(metadata).length > 0
      ? { ...resultWithoutMetadata, metadata }
      : resultWithoutMetadata;

  return fingerprintCanonicalValue(fingerprintPayload);
};

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

type StoredToolLifecycleMetadata = Partial<ToolResultLifecycleMetadata> &
  Partial<ToolMessageIntentLifecycleMetadata> & {
    // Read defensively so a partially written/older experimental marker is never treated as an
    // unexecuted message. Exact replays rely only on the server-owned attempt/result identity.
    resultProjectionFingerprint?: string;
  };

const readToolLifecycle = (metadata: unknown): StoredToolLifecycleMetadata | undefined => {
  const lifecycle = asRecord(metadata).toolLifecycle;
  if (lifecycle === null || typeof lifecycle !== 'object' || Array.isArray(lifecycle)) return;

  const { executionAttemptId, intentFingerprint, resultFingerprint, resultProjectionFingerprint } =
    lifecycle as Record<string, unknown>;

  return {
    executionAttemptId: typeof executionAttemptId === 'string' ? executionAttemptId : undefined,
    intentFingerprint: typeof intentFingerprint === 'string' ? intentFingerprint : undefined,
    resultFingerprint: typeof resultFingerprint === 'string' ? resultFingerprint : undefined,
    resultProjectionFingerprint:
      typeof resultProjectionFingerprint === 'string' ? resultProjectionFingerprint : undefined,
  };
};

export class MessageModel {
  private userId: string;
  private db: LobeChatDatabase | Transaction;
  private workspaceId?: string;

  constructor(db: LobeChatDatabase | Transaction, userId: string, workspaceId?: string) {
    this.userId = userId;
    this.db = db;
    this.workspaceId = workspaceId;
  }

  private ownership = () =>
    buildWorkspaceWhere({ userId: this.userId, workspaceId: this.workspaceId }, messages);

  private pluginsOwnership = () =>
    buildWorkspaceWhere({ userId: this.userId, workspaceId: this.workspaceId }, messagePlugins);

  private filesOwnership = () =>
    buildWorkspaceWhere({ userId: this.userId, workspaceId: this.workspaceId }, messagesFiles);

  /**
   * Lock the message row before merging metadata so a stale caller snapshot cannot overwrite
   * server-owned lifecycle markers written by ensureToolMessage or commitToolResult.
   */
  private selectMessageMetadataForUpdate = async (trx: Transaction, id: string) => {
    const [message] = await trx
      .select({ metadata: messages.metadata })
      .from(messages)
      .where(and(eq(messages.id, id), this.ownership()))
      .for('update');

    return message;
  };

  private translatesOwnership = () =>
    buildWorkspaceWhere({ userId: this.userId, workspaceId: this.workspaceId }, messageTranslates);

  private ttsOwnership = () =>
    buildWorkspaceWhere({ userId: this.userId, workspaceId: this.workspaceId }, messageTTS);

  private agentsToSessionsOwnership = () =>
    buildWorkspaceWhere({ userId: this.userId, workspaceId: this.workspaceId }, agentsToSessions);

  // **************** Query *************** //

  /**
   * Query messages by params (high-level API)
   *
   * This is the main query method that handles common query patterns.
   * For custom queries, use `queryWithWhere` directly.
   */
  query = async (
    {
      agentId,
      current = 0,
      pageSize: requestedPageSize,
      sessionId,
      topicId,
      groupId,
      historyHeadId,
      threadId,
      messageIds,
    }: QueryMessageParams = {},
    options: {
      postProcessUrl?: (
        path: string | null,
        file: { fileType: string; id?: string | null },
      ) => Promise<string>;
      compactSummaries?: boolean;
      complete?: boolean;
      timing?: ModelTimingContext;
    } = {},
  ) => {
    const pageSize = requestedPageSize ?? 1000;
    const queryStartedAt = Date.now();
    const timing = options.timing;
    logTiming(timing, 'db.message.query:start', {
      current,
      hasAgentId: !!agentId,
      hasGroupId: !!groupId,
      hasSessionId: !!sessionId,
      hasThreadId: !!threadId,
      hasTopicId: !!topicId,
      pageSize,
    });

    const read = (query: QueryMessagesOptions) =>
      options.complete && current === 0 && requestedPageSize === undefined
        ? this.db.transaction(
            (transaction) =>
              new MessageModel(transaction, this.userId, this.workspaceId).queryConversationPages({
                ...query,
                compactSummaries: options.compactSummaries,
                historyHeadId,
              }),
            { accessMode: 'read only', isolationLevel: 'repeatable read' },
          )
        : this.queryWithWhere(query);

    // Build agent condition (handles legacy sessionId lookup)
    let agentCondition: SQL | undefined;
    if (agentId) {
      agentCondition = await runTimedStage(
        timing,
        'db.message.query.buildAgentCondition',
        () => this.buildAgentCondition(agentId),
        { hasAgentId: true },
      );
    } else if (sessionId) {
      agentCondition = this.matchSession(sessionId);
    }

    const idCondition = messageIds && inArray(messages.id, messageIds);
    const messageGroupOptions = messageIds ? { restrictMessageGroupsToMatches: true } : {};

    // For thread queries, we need to fetch complete thread data (parent + thread messages)
    if (threadId) {
      const threadCondition = await runTimedStage(
        timing,
        'db.message.query.buildThreadCondition',
        () => this.buildThreadQueryCondition(threadId),
        { hasThreadId: true },
      );
      const messageItems = await read({
        current,
        pageSize,
        postProcessUrl: options.postProcessUrl,
        timing,
        topicId: topicId ?? undefined,
        restrictMessageGroupsToMatches: true,
        // Thread queries optionally add agent/session scope if provided
        where: and(agentCondition, threadCondition, idCondition),
      });
      logTiming(timing, 'db.message.query:done', {
        messageCount: messageItems.length,
        stageMs: getDurationMs(queryStartedAt),
      });
      return messageItems;
    }

    // For Group Chat queries: filter by groupId only (not agentId)
    // In Group Chat, all messages (user, supervisor, workers) should have groupId
    // and may have different agentIds, so we only filter by groupId + topicId
    if (groupId) {
      const whereCondition = and(
        idCondition,
        eq(messages.groupId, groupId),
        this.matchTopic(topicId),
        this.matchThread(threadId),
      );

      const messageItems = await read({
        current,
        ...messageGroupOptions,
        pageSize,
        postProcessUrl: options.postProcessUrl,
        timing,
        topicId: topicId ?? undefined,
        where: whereCondition,
      });
      logTiming(timing, 'db.message.query:done', {
        messageCount: messageItems.length,
        stageMs: getDurationMs(queryStartedAt),
      });
      return messageItems;
    }

    // Standard query with session/topic/group filters
    const whereCondition = and(
      idCondition,
      agentCondition ?? (historyHeadId ? undefined : this.matchSession(sessionId)),
      this.matchTopic(topicId),
      this.matchGroup(groupId),
      this.matchThread(threadId),
    );

    const messageItems = await read({
      current,
      ...messageGroupOptions,
      pageSize,
      postProcessUrl: options.postProcessUrl,
      timing,
      topicId: topicId ?? undefined,
      where: whereCondition,
    });
    logTiming(timing, 'db.message.query:done', {
      messageCount: messageItems.length,
      stageMs: getDurationMs(queryStartedAt),
    });
    return messageItems;
  };

  /**
   * Query messages with full relations (files, plugins, translations, etc.)
   *
   * This is the low-level query method that accepts a custom where condition.
   * Use this for building custom query scenarios.
   *
   * Features:
   * - Filters out messages that belong to MessageGroups (compression/parallel)
   * - Includes MessageGroup nodes (compressedGroup/compareGroup) in the result
   * - compressedGroup nodes include pinnedMessages array (favorite=true messages)
   * - compareGroup nodes include children array (parallel messages)
   *
   * @param options - Query options including where condition and pagination
   * @returns Messages with all related data, including MessageGroup nodes
   */
  queryHistoryPage = async (
    {
      cursor,
      groupId,
      topicId,
    }: { cursor?: MessageHistoryCursor; groupId?: string | null; topicId: string },
    postProcessUrl?: QueryMessagesOptions['postProcessUrl'],
  ): Promise<MessageHistoryPage> => {
    const pageSize = 50;
    return this.db.transaction(
      async (transaction) => {
        const scope = and(
          this.ownership(),
          eq(messages.topicId, topicId),
          this.matchGroup(groupId),
          isNull(messages.threadId),
        );
        const forks = await transaction
          .select({ parentId: messages.parentId })
          .from(messages)
          .where(and(scope, isNotNull(messages.parentId), sql`${messages.role} <> 'tool'`))
          .groupBy(messages.parentId)
          .having(sql`count(*) > 1`);
        let branchKey = 'linear';
        let branchFilter: SQL | undefined;
        const branches = new Map<string, NonNullable<UIChatMessage['branch']>>();
        const forkParents = forks.flatMap(({ parentId }) => (parentId ? [parentId] : []));
        const [complexRow] = forkParents.length
          ? await transaction
              .select({ id: messages.id })
              .from(messages)
              .where(
                and(
                  scope,
                  or(
                    notInArray(messages.role, ['user', 'assistant']),
                    sql`case when jsonb_typeof(${messages.tools}) = 'array' then jsonb_array_length(${messages.tools}) > 0 else false end`,
                    sql`${messages.metadata}->>'isSupervisor' = 'true'`,
                    sql`${messages.metadata}->>'compare' = 'true'`,
                    sql`${messages.metadata}->>'agentCouncil' = 'true'`,
                  ),
                ),
              )
              .limit(1)
          : [];
        if (forkParents.length && !complexRow) {
          // In ordinary chat, resolve only the rows adjacent to forks. Keep
          // excluded subtrees inside PostgreSQL; only page payloads cross the wire.
          const parents = await transaction
            .select({ id: messages.id, metadata: messages.metadata })
            .from(messages)
            .where(and(scope, inArray(messages.id, forkParents)));
          const children = await transaction
            .select({
              hasChildren: sql<boolean>`exists (select 1 from messages descendant
                where descendant.parent_id = ${messages.id}
                  and descendant.topic_id = ${messages.topicId}
                  and descendant.thread_id is null
                  and descendant.user_id = ${messages.userId})`,
              id: messages.id,
              parentId: messages.parentId,
            })
            .from(messages)
            .where(
              and(scope, inArray(messages.parentId, forkParents), sql`${messages.role} <> 'tool'`),
            )
            .orderBy(asc(messages.createdAt), asc(messages.id));
          const childrenByParent = new Map<string | null, typeof children>();
          for (const child of children) {
            const siblings = childrenByParent.get(child.parentId) ?? [];
            siblings.push(child);
            childrenByParent.set(child.parentId, siblings);
          }
          const excluded: string[] = [];
          for (const parent of parents) {
            const siblings = childrenByParent.get(parent.id)!;
            const index = (parent.metadata as { activeBranchIndex?: unknown } | null)
              ?.activeBranchIndex;
            const active =
              typeof index === 'number' &&
              Number.isInteger(index) &&
              index >= 0 &&
              index < siblings.length
                ? index
                : Math.max(
                    0,
                    siblings.findIndex(({ hasChildren }) => hasChildren),
                  );
            const selected = siblings[active];
            if (selected)
              branches.set(selected.id, {
                activeBranchIndex: active,
                count: siblings.length,
                parentMessageId: parent.id,
              });
            for (const child of siblings) {
              if (child !== selected) excluded.push(child.id);
            }
          }
          if (excluded.length)
            branchFilter = sql`${messages.id} not in (
            with recursive excluded(id) as (
              select unnest(${sql.param(excluded)}::text[])
              union
              select ${messages.id} from ${messages} join excluded on ${messages.parentId} = excluded.id
              where ${scope}
            ) select id from excluded
          )`;
        } else if (forkParents.length) {
          // Follow the renderer's branch, tool, compare and task traversal using
          // link metadata only. Inactive payloads and joined media are never hydrated.
          const graph = await transaction
            .select({
              agentId: messages.agentId,
              createdAt: messages.createdAt,
              id: messages.id,
              metadata: sql<Message['metadata']>`jsonb_strip_nulls(jsonb_build_object(
                'activeBranchIndex', ${messages.metadata}->'activeBranchIndex',
                'agentCouncil', ${messages.metadata}->'agentCouncil',
                'compare', ${messages.metadata}->'compare',
                'isSupervisor', ${messages.metadata}->'isSupervisor',
                'scope', ${messages.metadata}->'scope',
                'signal', ${messages.metadata}->'signal',
                'subAgentId', ${messages.metadata}->'subAgentId'
              ))`,
              parentId: messages.parentId,
              role: messages.role,
              tool_call_id: messagePlugins.toolCallId,
              tools: sql<Message['tools']>`case when jsonb_typeof(${messages.tools}) = 'array' then
                (select jsonb_agg(jsonb_build_object('id', item->>'id'))
                 from jsonb_array_elements(${messages.tools}) item)
              end`,
            })
            .from(messages)
            .leftJoin(messagePlugins, eq(messagePlugins.id, messages.id))
            .where(scope)
            .orderBy(asc(messages.createdAt), asc(messages.id));
          const childCounts = new Map<string, number>();
          for (const row of graph) {
            if (row.parentId && row.role !== 'tool')
              childCounts.set(row.parentId, (childCounts.get(row.parentId) ?? 0) + 1);
          }
          const projection = projectConversationHistory(
            graph.map(
              (row) =>
                ({
                  ...row,
                  metadata: {
                    ...row.metadata,
                    activeBranchIndex:
                      Number.isInteger(row.metadata?.activeBranchIndex) &&
                      row.metadata!.activeBranchIndex! >= 0 &&
                      row.metadata!.activeBranchIndex! < (childCounts.get(row.id) ?? 0)
                        ? row.metadata!.activeBranchIndex
                        : undefined,
                  },
                  content: '',
                  createdAt: +row.createdAt,
                  updatedAt: +row.createdAt,
                }) as Message,
            ),
          );
          branchFilter = sql`${messages.id} = any(${sql.param([...projection.messageIds])}::text[])`;
          for (const row of projection.flatList) {
            if (row.branch && row.parentId)
              branches.set(row.id, { ...row.branch, parentMessageId: row.parentId });
          }
        }
        if (forkParents.length) {
          branchKey = Array.from(
            new Uint8Array(
              await crypto.subtle.digest(
                'SHA-256',
                new TextEncoder().encode(JSON.stringify([...branches].sort())),
              ),
            ),
            (byte) => byte.toString(16).padStart(2, '0'),
          ).join('');
        }
        const before = cursor?.branchKey && cursor.branchKey !== branchKey ? undefined : cursor;
        const rows = await transaction
          .select({
            createdAt: sql<string>`to_char(${messages.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
            id: messages.id,
            messageGroupId: messages.messageGroupId,
          })
          .from(messages)
          .where(
            and(
              scope,
              branchFilter,
              before &&
                sql`(${messages.createdAt}, ${messages.id}) < (${before.createdAt}::timestamptz, ${before.id})`,
            ),
          )
          .orderBy(desc(messages.createdAt), desc(messages.id))
          .limit(pageSize + 1);
        const page = rows.slice(0, pageSize);
        const model = new MessageModel(transaction, this.userId, this.workspaceId);
        const hydrated = await model.queryByIds(
          page.map(({ id }) => id),
          { postProcessUrl },
        );
        const byId = new Map(hydrated.map((entry) => [entry.id, entry]));
        const groups = [
          ...new Set(
            page.flatMap(({ messageGroupId }) => (messageGroupId ? [messageGroupId] : [])),
          ),
        ];
        const checkpoints = groups.length
          ? await transaction
              .select({ description: messageGroups.description })
              .from(messageGroups)
              .where(
                and(
                  eq(messageGroups.topicId, topicId),
                  eq(messageGroups.type, MessageGroupType.Compression),
                  inArray(messageGroups.id, groups),
                ),
              )
          : [];
        const boundaries = new Set(
          checkpoints.flatMap(({ description }) => {
            try {
              const record: CompressionGroupMetadata = JSON.parse(description ?? '{}');
              return record.compressionStatus === 'completed' && record.endMessageId
                ? [record.endMessageId]
                : [];
            } catch {
              return [];
            }
          }),
        );
        return {
          branchKey,
          ...(!before && {
            branchSelections: Object.fromEntries(
              [...branches].map(([id, { parentMessageId }]) => [parentMessageId, id]),
            ),
          }),
          messages: page.reverse().flatMap(({ id }) => {
            const entry = byId.get(id);
            return entry
              ? [
                  {
                    ...entry,
                    ...(branches.has(id) && { branch: branches.get(id) }),
                    ...(boundaries.has(id) && { compressionBoundary: true }),
                  },
                ]
              : [];
          }),
          nextCursor:
            rows.length > pageSize
              ? { branchKey, createdAt: page[0].createdAt, id: page[0].id }
              : undefined,
        };
      },
      { accessMode: 'read only', isolationLevel: 'repeatable read' },
    );
  };

  /** Read persisted changes from a single Gateway run, using its initial assistant as the root. */
  queryGatewayHistory = async (
    {
      assistantMessageId,
      cursor,
      topicId,
    }: { assistantMessageId: string; cursor?: MessageHistoryCursor; topicId: string },
    postProcessUrl?: QueryMessagesOptions['postProcessUrl'],
  ): Promise<MessageHistoryPage & { cursor?: MessageHistoryCursor }> => {
    const pageSize = 50;
    return this.db.transaction(
      async (transaction) => {
        const scope = and(
          this.ownership(),
          eq(messages.topicId, topicId),
          isNull(messages.groupId),
          isNull(messages.threadId),
        );
        const ids = sql`with recursive run(id) as (
          select ${messages.id} from ${messages}
          where ${scope} and ${messages.id} = ${assistantMessageId} and ${messages.role} = 'assistant'
          union
          select ${messages.id} from ${messages} join run on ${messages.parentId} = run.id
          where ${scope} and ${messages.role} <> 'user'
        )
        select id from run
        union
        select ${messages.parentId} from ${messages} join run on ${messages.id} = run.id
        where ${messages.id} = ${assistantMessageId}`;
        const rows = await transaction
          .select({
            id: messages.id,
            updatedAt: sql<string>`to_char(${messages.updatedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
          })
          .from(messages)
          .where(
            and(
              scope,
              sql`${messages.id} in (${ids})`,
              cursor &&
                sql`(${messages.updatedAt}, ${messages.id}) > (${cursor.createdAt}::timestamptz, ${cursor.id})`,
            ),
          )
          .orderBy(asc(messages.updatedAt), asc(messages.id))
          .limit(pageSize + 1);
        const page = rows.slice(0, pageSize);
        const last = page.at(-1);
        const model = new MessageModel(transaction, this.userId, this.workspaceId);
        return {
          messages: await model.queryByIds(
            page.map(({ id }) => id),
            { postProcessUrl },
          ),
          ...(last && { cursor: { createdAt: last.updatedAt, id: last.id } }),
          ...(last &&
            rows.length > pageSize && {
              nextCursor: { createdAt: last.updatedAt, id: last.id },
            }),
        };
      },
      { accessMode: 'read only', isolationLevel: 'repeatable read' },
    );
  };

  private async selectHistoryPath(where: SQL | undefined, headId: string): Promise<Set<string>> {
    const rows = await this.db
      .select({
        createdAt: sql<string>`extract(epoch from ${messages.createdAt})::text`,
        id: messages.id,
        parentId: messages.parentId,
        role: messages.role,
      })
      .from(messages)
      .where(and(this.ownership(), where))
      .orderBy(asc(messages.createdAt), asc(messages.id));
    const byId = new Map(rows.map((row) => [row.id, row]));
    let current = byId.get(headId);
    if (!current) throw new Error('History head is not in the requested conversation');

    const selected = new Set<string>();
    let root = current;
    while (current && !selected.has(current.id)) {
      selected.add(current.id);
      root = current;
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }

    // Older Gateway clients created each user turn as a separate root.
    // Keep the earlier forest when walking a head in one of those turns.
    const rootTime = Number(root.createdAt);
    for (const row of rows) {
      if (
        Number(row.createdAt) < rootTime ||
        (row.role === 'tool' && row.parentId && selected.has(row.parentId))
      ) {
        selected.add(row.id);
      }
    }
    // Preserve chronological membership for prefix validation, including parallel tool siblings.
    return new Set(rows.filter(({ id }) => selected.has(id)).map(({ id }) => id));
  }

  private async queryConversationPages(
    options: QueryMessagesOptions & { historyHeadId?: string },
  ): Promise<UIChatMessage[]> {
    const pages: UIChatMessage[][] = [];
    const pageSize = 500;
    let cursor: { createdAt: string; id: string } | undefined;
    const selected = options.historyHeadId
      ? await this.selectHistoryPath(options.where, options.historyHeadId)
      : undefined;
    const scope = and(
      this.ownership(),
      isNull(messages.messageGroupId),
      options.where,
      selected && sql`${messages.id} = any(${sql.param([...selected])}::text[])`,
    );

    for (;;) {
      // Keep PostgreSQL's full timestamp precision. The cursor remains valid
      // even if the anchor message gets deleted between batches.
      const ids: { createdAt: string; id: string }[] = await this.db
        .select({ createdAt: sql<string>`${messages.createdAt}::text`, id: messages.id })
        .from(messages)
        .where(
          and(
            scope,
            cursor &&
              sql`(${messages.createdAt}, ${messages.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id})`,
          ),
        )
        .orderBy(desc(messages.createdAt), desc(messages.id))
        .limit(pageSize);
      if (!ids.length) break;

      const page = await this.queryWithWhere({
        ...options,
        pageSize,
        skipMessageGroups: true,
        where: and(
          options.where,
          inArray(
            messages.id,
            ids.map(({ id }) => id),
          ),
        ),
      });
      pages.push(page);
      if (ids.length < pageSize) break;
      cursor = ids.at(-1);
    }

    const rows = pages.reverse().flat();
    if (!options.topicId) return rows;
    const groups = await this.queryMessageGroupNodes(
      options.topicId,
      undefined,
      options.postProcessUrl,
      options.timing,
      options.compactSummaries,
      selected,
      options.where,
    );
    const combined = options.compactSummaries ? [...groups, ...rows] : [...rows, ...groups];
    return combined.sort(
      (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    );
  }

  queryWithWhere = async (options: QueryMessagesOptions = {}): Promise<UIChatMessage[]> => {
    const {
      current = 0,
      pageSize = 1000,
      postProcessUrl,
      restrictMessageGroupsToMatches,
      skipMessageGroups,
      timing,
      topicId,
      where,
    } = options;
    const totalStartedAt = Date.now();
    const offset = current * pageSize;

    // 1. get basic messages with joins, excluding messages that belong to MessageGroups
    const result = await runTimedStage(
      timing,
      'db.message.queryWithWhere.baseSelect',
      () =>
        this.db
          .select({
            id: messages.id,
            role: messages.role,
            content: messages.content,
            editorData: messages.editorData,
            attachments: messages.attachments,
            reasoning: messages.reasoning,
            search: messages.search,
            metadata: messages.metadata,
            usage: messages.usage,
            error: messages.error,

            model: messages.model,
            provider: messages.provider,

            createdAt: messages.createdAt,
            updatedAt: messages.updatedAt,

            sessionId: messages.sessionId,
            topicId: messages.topicId,
            parentId: messages.parentId,
            threadId: messages.threadId,

            // Group chat fields
            groupId: messages.groupId,
            agentId: messages.agentId,
            targetId: messages.targetId,

            tools: messages.tools,
            tool_call_id: messagePlugins.toolCallId,

            plugin: {
              apiName: messagePlugins.apiName,
              arguments: messagePlugins.arguments,
              identifier: messagePlugins.identifier,
              type: messagePlugins.type,
            },
            pluginError: messagePlugins.error,
            pluginIntervention: messagePlugins.intervention,
            pluginState: messagePlugins.state,

            translate: {
              content: messageTranslates.content,
              from: messageTranslates.from,
              to: messageTranslates.to,
            },

            ttsId: messageTTS.id,
            ttsContentMd5: messageTTS.contentMd5,
            ttsFile: messageTTS.fileId,
            ttsVoice: messageTTS.voice,
          })
          .from(messages)
          .where(
            and(
              this.ownership(),
              // Filter out messages that belong to MessageGroups
              isNull(messages.messageGroupId),
              where,
            ),
          )
          .leftJoin(messagePlugins, eq(messagePlugins.id, messages.id))
          .leftJoin(messageTranslates, eq(messageTranslates.id, messages.id))
          .leftJoin(messageTTS, eq(messageTTS.id, messages.id))
          .orderBy(asc(messages.createdAt), asc(messages.id))
          .limit(pageSize)
          .offset(offset),
      { current, pageSize },
    );
    logTiming(timing, 'db.message.queryWithWhere.baseSelect:rows', { rowCount: result.length });

    const messageIds = result.map((message) => message.id as string);

    const messageGroupNodesPromise = skipMessageGroups
      ? Promise.resolve([])
      : restrictMessageGroupsToMatches
        ? current === 0 && where
          ? this.queryMessageGroupNodes(
              topicId,
              undefined,
              postProcessUrl,
              timing,
              false,
              undefined,
              where,
            )
          : Promise.resolve([])
        : this.queryMessageGroupNodesForPage({
            current,
            postProcessUrl,
            result,
            timing,
            topicId,
            where,
          });

    const taskMessageIds = result
      .filter((message) => message.role === 'task')
      .map((message) => {
        return message.id as string;
      });

    const [
      messageGroupNodes,
      { documentsMap, relatedFileList },
      chunksList,
      messageQueriesList,
      threadData,
    ] = await Promise.all([
      messageGroupNodesPromise,
      this.queryMessageFileRelations(messageIds, postProcessUrl, timing),
      this.queryMessageChunkRelations(messageIds, timing),
      this.queryMessageQueryRelations(messageIds, timing),
      this.queryMessageThreadRelations(taskMessageIds, timing),
    ]);

    if (messageIds.length === 0 && messageGroupNodes.length === 0) {
      logTiming(timing, 'db.message.queryWithWhere:done', {
        messageGroupCount: 0,
        rowCount: 0,
        stageMs: getDurationMs(totalStartedAt),
      });
      return [];
    }

    const imageList = relatedFileList.filter((i) => (i.fileType || '').startsWith('image'));
    const videoList = relatedFileList.filter((i) => (i.fileType || '').startsWith('video'));
    const fileList = relatedFileList.filter(
      (i) => !(i.fileType || '').startsWith('image') && !(i.fileType || '').startsWith('video'),
    );

    const threadMap = this.createThreadMap(threadData);

    // 6. Transform regular messages
    const transformedMessages = await runTimedStage(
      timing,
      'db.message.queryWithWhere.transform',
      () =>
        result.map(
          ({ model, provider, translate, ttsId, ttsFile, ttsContentMd5, ttsVoice, ...item }) => {
            const messageQuery = messageQueriesList.find(
              (relation) => relation.messageId === item.id,
            );
            return {
              ...item,
              chunksList: chunksList
                .filter((relation) => relation.messageId === item.id)
                .map((c) => ({
                  ...c,
                  similarity: c.similarity === null ? undefined : Number(c.similarity),
                })),

              extra: {
                model,
                provider,
                translate,
                tts: ttsId
                  ? {
                      contentMd5: ttsContentMd5,
                      file: ttsFile,
                      voice: ttsVoice,
                    }
                  : undefined,
              },
              fileList: fileList
                .filter((relation) => relation.messageId === item.id)

                .map<ChatFileItem>(({ id, url, size, fileType, name }) => ({
                  content: documentsMap[id],
                  fileType: fileType!,
                  id,
                  name: name!,
                  size: size!,
                  url,
                })),
              imageList: imageList
                .filter((relation) => relation.messageId === item.id)

                .map<ChatImageItem>(({ id, url, name }) => ({ alt: name!, id, url })),

              model,

              provider,
              ragQuery: messageQuery?.rewriteQuery,
              ragQueryId: messageQuery?.id,
              ragRawQuery: messageQuery?.userQuery,
              // Add taskDetail for task messages
              taskDetail: item.role === 'task' ? threadMap.get(item.id as string) : undefined,
              // Prefer the dedicated `usage` column, falling back to legacy
              // `metadata.usage` for rows written before the migration.
              usage: item.usage ?? (item.metadata as { usage?: ModelUsage } | null)?.usage,
              videoList: videoList
                .filter((relation) => relation.messageId === item.id)

                .map<ChatVideoItem>(({ id, url, name }) => ({ alt: name!, id, url })),
            } as unknown as UIChatMessage;
          },
        ),
      {
        chunkCount: chunksList.length,
        fileCount: relatedFileList.length,
        messageQueryCount: messageQueriesList.length,
        rowCount: result.length,
      },
    );

    // 7. Merge regular messages with MessageGroup nodes and sort by createdAt
    const allItems = [...transformedMessages, ...messageGroupNodes];
    allItems.sort((a, b) => {
      const aTime = new Date(a.createdAt).getTime();
      const bTime = new Date(b.createdAt).getTime();
      return aTime - bTime;
    });

    logTiming(timing, 'db.message.queryWithWhere:done', {
      messageGroupCount: messageGroupNodes.length,
      resultCount: allItems.length,
      rowCount: result.length,
      stageMs: getDurationMs(totalStartedAt),
    });

    return allItems;
  };

  private queryMessageGroupNodesForPage = async ({
    current,
    postProcessUrl,
    result,
    timing,
    topicId,
    where,
  }: {
    current: number;
    postProcessUrl?: (
      path: string | null,
      file: { fileType: string; id?: string | null },
    ) => Promise<string>;
    result: { createdAt: Date }[];
    timing?: ModelTimingContext;
    topicId?: string;
    where?: SQL;
  }): Promise<UIChatMessage[]> => {
    if (!topicId) return [];

    if (current === 0) {
      return runTimedStage(
        timing,
        'db.message.queryWithWhere.messageGroups',
        () =>
          this.queryMessageGroupNodes(
            topicId,
            undefined,
            postProcessUrl,
            timing,
            false,
            undefined,
            where,
          ),
        { current, hasMessages: result.length > 0, topicId },
      );
    }
    if (!result.length) return [];

    const firstMessageTime = result[0].createdAt;
    const lastMessageTime = result.at(-1)!.createdAt;

    return runTimedStage(
      timing,
      'db.message.queryWithWhere.messageGroups',
      () =>
        this.queryMessageGroupNodes(
          topicId,
          {
            endTime: lastMessageTime,
            startTime: firstMessageTime,
          },
          postProcessUrl,
          timing,
          false,
          undefined,
          where,
        ),
      { current, hasMessages: true, topicId },
    );
  };

  private queryMessageFileRelations = async (
    messageIds: string[],
    postProcessUrl: QueryMessagesOptions['postProcessUrl'],
    timing?: ModelTimingContext,
  ): Promise<MessageFileRelations> => {
    if (messageIds.length === 0) return { documentsMap: {}, relatedFileList: [] };

    const rawRelatedFileList = await runTimedStage(
      timing,
      'db.message.queryWithWhere.relatedFiles.select',
      () =>
        this.db
          .select({
            fileType: files.fileType,
            id: messagesFiles.fileId,
            messageId: messagesFiles.messageId,
            name: files.name,
            size: files.size,
            url: files.url,
          })
          .from(messagesFiles)
          .leftJoin(files, eq(files.id, messagesFiles.fileId))
          .where(inArray(messagesFiles.messageId, messageIds)),
      { messageCount: messageIds.length },
    );
    logTiming(timing, 'db.message.queryWithWhere.relatedFiles.select:rows', {
      rowCount: rawRelatedFileList.length,
    });

    const relatedFileList = await runTimedStage(
      timing,
      'db.message.queryWithWhere.relatedFiles.postProcess',
      () =>
        Promise.all(
          rawRelatedFileList.map(async (file) => ({
            ...file,
            url: postProcessUrl
              ? await postProcessUrl(
                  file.url,
                  file as unknown as { fileType: string; id?: string | null },
                )
              : (file.url as string),
          })),
        ),
      { fileCount: rawRelatedFileList.length },
    );

    const fileIds = relatedFileList.map((file) => file.id).filter(Boolean);

    if (fileIds.length === 0) return { documentsMap: {}, relatedFileList };

    const documentsList = await runTimedStage(
      timing,
      'db.message.queryWithWhere.documents.select',
      () =>
        this.db
          .select({
            content: documents.content,
            fileId: documents.fileId,
          })
          .from(documents)
          .where(inArray(documents.fileId, fileIds)),
      { fileCount: fileIds.length },
    );

    const documentsMap = documentsList.reduce(
      (acc, doc) => {
        if (doc.fileId) acc[doc.fileId] = doc.content as string;
        return acc;
      },
      {} as Record<string, string>,
    );

    return { documentsMap, relatedFileList };
  };

  private queryMessageChunkRelations = async (
    messageIds: string[],
    timing?: ModelTimingContext,
  ): Promise<MessageChunkRelation[]> => {
    if (messageIds.length === 0) return [];

    const chunksList = await runTimedStage(
      timing,
      'db.message.queryWithWhere.chunks.select',
      () =>
        this.db
          .select({
            fileId: files.id,
            fileType: files.fileType,
            fileUrl: files.url,
            filename: files.name,
            id: chunks.id,
            messageId: messageQueryChunks.messageId,
            similarity: messageQueryChunks.similarity,
            text: chunks.text,
          })
          .from(messageQueryChunks)
          .leftJoin(chunks, eq(chunks.id, messageQueryChunks.chunkId))
          .leftJoin(fileChunks, eq(fileChunks.chunkId, chunks.id))
          .innerJoin(files, eq(fileChunks.fileId, files.id))
          .where(inArray(messageQueryChunks.messageId, messageIds)),
      { messageCount: messageIds.length },
    );
    logTiming(timing, 'db.message.queryWithWhere.chunks.select:rows', {
      rowCount: chunksList.length,
    });

    return chunksList;
  };

  private queryMessageQueryRelations = async (
    messageIds: string[],
    timing?: ModelTimingContext,
  ): Promise<MessageQueryRelation[]> => {
    if (messageIds.length === 0) return [];

    const messageQueriesList = await runTimedStage(
      timing,
      'db.message.queryWithWhere.messageQueries.select',
      () =>
        this.db
          .select({
            id: messageQueries.id,
            messageId: messageQueries.messageId,
            rewriteQuery: messageQueries.rewriteQuery,
            userQuery: messageQueries.userQuery,
          })
          .from(messageQueries)
          .where(inArray(messageQueries.messageId, messageIds)),
      { messageCount: messageIds.length },
    );
    logTiming(timing, 'db.message.queryWithWhere.messageQueries.select:rows', {
      rowCount: messageQueriesList.length,
    });

    return messageQueriesList;
  };

  private queryMessageThreadRelations = async (
    taskMessageIds: string[],
    timing?: ModelTimingContext,
  ): Promise<MessageThreadRelation[]> => {
    if (taskMessageIds.length === 0) return [];

    return runTimedStage(
      timing,
      'db.message.queryWithWhere.taskThreads.select',
      () =>
        this.db
          .select({
            metadata: threads.metadata,
            sourceMessageId: threads.sourceMessageId,
            status: threads.status,
            threadId: threads.id,
            title: threads.title,
          })
          .from(threads)
          .where(
            and(
              buildWorkspaceWhere({ userId: this.userId, workspaceId: this.workspaceId }, threads),
              inArray(threads.sourceMessageId, taskMessageIds),
            ),
          ),
      { taskMessageCount: taskMessageIds.length },
    );
  };

  private createThreadMap = (threadData: MessageThreadRelation[]) =>
    new Map<string, TaskDetail>(
      threadData.map((thread) => {
        const metadata = thread.metadata as Record<string, unknown> | null;
        return [
          thread.sourceMessageId!,
          {
            clientMode: metadata?.clientMode as boolean | undefined,
            duration: metadata?.duration as number | undefined,
            status: thread.status as ThreadStatus,
            threadId: thread.threadId,
            title: thread.title ?? undefined,
            totalCost: metadata?.totalCost as number | undefined,
            totalMessages: metadata?.totalMessages as number | undefined,
            totalTokens: metadata?.totalTokens as number | undefined,
            totalToolCalls: metadata?.totalToolCalls as number | undefined,
          },
        ];
      }),
    );

  async queryToolResults(
    assistantMessageId: string,
    toolCallIds: string[],
    postProcessUrl?: QueryMessagesOptions['postProcessUrl'],
  ): Promise<UIChatMessage[]> {
    if (!toolCallIds.length) return [];
    const records = await this.db
      .select({ id: messages.id })
      .from(messages)
      .innerJoin(messagePlugins, eq(messagePlugins.id, messages.id))
      .where(
        and(
          this.ownership(),
          eq(messages.parentId, assistantMessageId),
          eq(messages.role, 'tool'),
          inArray(messagePlugins.toolCallId, toolCallIds),
        ),
      );
    return this.queryByIds(
      records.map(({ id }) => id),
      { postProcessUrl },
    );
  }

  /**
   * Query messages by their IDs with full relations
   *
   * This is useful for getting full message data when you already have the IDs.
   * It reuses the same transformation logic as queryWithWhere.
   *
   * @param messageIds - Array of message IDs to query
   * @param options - Query options (postProcessUrl for file URL transformation)
   * @returns Messages with all related data (files, plugins, translations, etc.)
   */
  queryByIds = async (
    messageIds: string[],
    options: {
      postProcessUrl?: (
        path: string | null,
        file: { fileType: string; id?: string | null },
      ) => Promise<string>;
    } = {},
  ): Promise<UIChatMessage[]> => {
    if (messageIds.length === 0) return [];

    const { postProcessUrl } = options;

    // 1. Query messages with joins
    const result = await this.db
      .select({
        id: messages.id,
        role: messages.role,
        content: messages.content,
        editorData: messages.editorData,
        attachments: messages.attachments,
        reasoning: messages.reasoning,
        search: messages.search,
        metadata: messages.metadata,
        usage: messages.usage,
        error: messages.error,

        model: messages.model,
        provider: messages.provider,

        createdAt: messages.createdAt,
        updatedAt: messages.updatedAt,

        sessionId: messages.sessionId,
        topicId: messages.topicId,
        parentId: messages.parentId,
        threadId: messages.threadId,

        // Group chat fields
        groupId: messages.groupId,
        agentId: messages.agentId,
        targetId: messages.targetId,

        tools: messages.tools,
        tool_call_id: messagePlugins.toolCallId,

        plugin: {
          apiName: messagePlugins.apiName,
          arguments: messagePlugins.arguments,
          identifier: messagePlugins.identifier,
          type: messagePlugins.type,
        },
        pluginError: messagePlugins.error,
        pluginIntervention: messagePlugins.intervention,
        pluginState: messagePlugins.state,

        translate: {
          content: messageTranslates.content,
          from: messageTranslates.from,
          to: messageTranslates.to,
        },

        ttsId: messageTTS.id,
        ttsContentMd5: messageTTS.contentMd5,
        ttsFile: messageTTS.fileId,
        ttsVoice: messageTTS.voice,
      })
      .from(messages)
      .where(and(this.ownership(), inArray(messages.id, messageIds)))
      .leftJoin(messagePlugins, eq(messagePlugins.id, messages.id))
      .leftJoin(messageTranslates, eq(messageTranslates.id, messages.id))
      .leftJoin(messageTTS, eq(messageTTS.id, messages.id))
      .orderBy(asc(messages.createdAt));

    if (result.length === 0) return [];

    // 2. Run parallel queries for better performance
    const taskMessageIds = result.filter((m) => m.role === 'task').map((m) => m.id as string);

    const [rawRelatedFileList, chunksList, messageQueriesList, threadData] = await Promise.all([
      // 2a. Get related files
      this.db
        .select({
          fileType: files.fileType,
          id: messagesFiles.fileId,
          messageId: messagesFiles.messageId,
          name: files.name,
          size: files.size,
          url: files.url,
        })
        .from(messagesFiles)
        .leftJoin(files, eq(files.id, messagesFiles.fileId))
        .where(inArray(messagesFiles.messageId, messageIds)),

      // 2b. Get related file chunks
      this.db
        .select({
          fileId: files.id,
          fileType: files.fileType,
          fileUrl: files.url,
          filename: files.name,
          id: chunks.id,
          messageId: messageQueryChunks.messageId,
          similarity: messageQueryChunks.similarity,
          text: chunks.text,
        })
        .from(messageQueryChunks)
        .leftJoin(chunks, eq(chunks.id, messageQueryChunks.chunkId))
        .leftJoin(fileChunks, eq(fileChunks.chunkId, chunks.id))
        .innerJoin(files, eq(fileChunks.fileId, files.id))
        .where(inArray(messageQueryChunks.messageId, messageIds)),

      // 2c. Get related message queries (RAG)
      this.db
        .select({
          id: messageQueries.id,
          messageId: messageQueries.messageId,
          rewriteQuery: messageQueries.rewriteQuery,
          userQuery: messageQueries.userQuery,
        })
        .from(messageQueries)
        .where(inArray(messageQueries.messageId, messageIds)),

      // 2d. Get thread info for task messages
      taskMessageIds.length > 0
        ? this.db
            .select({
              metadata: threads.metadata,
              sourceMessageId: threads.sourceMessageId,
              status: threads.status,
              threadId: threads.id,
              title: threads.title,
            })
            .from(threads)
            .where(
              and(
                buildWorkspaceWhere(
                  { userId: this.userId, workspaceId: this.workspaceId },
                  threads,
                ),
                inArray(threads.sourceMessageId, taskMessageIds),
              ),
            )
        : Promise.resolve([]),
    ]);

    // 3. Process file results
    const relatedFileList = await Promise.all(
      rawRelatedFileList.map(async (file) => ({
        ...file,
        url: postProcessUrl
          ? await postProcessUrl(
              file.url,
              file as unknown as { fileType: string; id?: string | null },
            )
          : (file.url as string),
      })),
    );

    // Get associated document content
    const fileIds = relatedFileList.map((file) => file.id).filter(Boolean);

    let documentsMap: Record<string, string> = {};

    if (fileIds.length > 0) {
      const documentsList = await this.db
        .select({
          content: documents.content,
          fileId: documents.fileId,
        })
        .from(documents)
        .where(inArray(documents.fileId, fileIds));

      documentsMap = documentsList.reduce(
        (acc, doc) => {
          if (doc.fileId) acc[doc.fileId] = doc.content as string;
          return acc;
        },
        {} as Record<string, string>,
      );
    }

    const imageList = relatedFileList.filter((i) => (i.fileType || '').startsWith('image'));
    const videoList = relatedFileList.filter((i) => (i.fileType || '').startsWith('video'));
    const fileList = relatedFileList.filter(
      (i) => !(i.fileType || '').startsWith('image') && !(i.fileType || '').startsWith('video'),
    );

    // 4. Build thread map
    const threadMap = new Map(
      threadData.map((t) => {
        const metadata = t.metadata as Record<string, unknown> | null;
        return [
          t.sourceMessageId!,
          {
            clientMode: metadata?.clientMode as boolean | undefined,
            duration: metadata?.duration as number | undefined,
            status: t.status as ThreadStatus,
            threadId: t.threadId,
            title: t.title ?? undefined,
            totalCost: metadata?.totalCost as number | undefined,
            totalMessages: metadata?.totalMessages as number | undefined,
            totalTokens: metadata?.totalTokens as number | undefined,
            totalToolCalls: metadata?.totalToolCalls as number | undefined,
          },
        ];
      }),
    );

    // 6. Transform messages to UIChatMessage format
    return result.map(
      ({ model, provider, translate, ttsId, ttsFile, ttsContentMd5, ttsVoice, ...item }) => {
        const messageQuery = messageQueriesList.find((relation) => relation.messageId === item.id);
        return {
          ...item,
          chunksList: chunksList
            .filter((relation) => relation.messageId === item.id)
            .map((c) => ({
              ...c,
              similarity: c.similarity === null ? undefined : Number(c.similarity),
            })),

          extra: {
            model,
            provider,
            translate,
            tts: ttsId
              ? {
                  contentMd5: ttsContentMd5,
                  file: ttsFile,
                  voice: ttsVoice,
                }
              : undefined,
          },
          fileList: fileList
            .filter((relation) => relation.messageId === item.id)
            .map<ChatFileItem>(({ id, url, size, fileType, name }) => ({
              content: documentsMap[id],
              fileType: fileType!,
              id,
              name: name!,
              size: size!,
              url,
            })),
          imageList: imageList
            .filter((relation) => relation.messageId === item.id)
            .map<ChatImageItem>(({ id, url, name }) => ({ alt: name!, id, url })),

          model,

          provider,
          ragQuery: messageQuery?.rewriteQuery,
          ragQueryId: messageQuery?.id,
          ragRawQuery: messageQuery?.userQuery,
          // Add taskDetail for task messages
          taskDetail: item.role === 'task' ? threadMap.get(item.id as string) : undefined,
          // Prefer the dedicated `usage` column, falling back to legacy
          // `metadata.usage` for rows written before the migration.
          usage: item.usage ?? (item.metadata as { usage?: ModelUsage } | null)?.usage,
          videoList: videoList
            .filter((relation) => relation.messageId === item.id)
            .map<ChatVideoItem>(({ id, url, name }) => ({ alt: name!, id, url })),
        } as unknown as UIChatMessage;
      },
    );
  };

  /**
   * Query MessageGroup nodes for a topic
   * - compressedGroup: includes pinnedMessages and compressedMessages arrays
   * - compareGroup: includes children array
   *
   * @param topicId - The topic ID to query groups for
   * @param timeRange - Optional time range to filter groups (for pagination support)
   */
  private queryMessageGroupNodes = async (
    topicId: string | undefined,
    timeRange?: { endTime: Date; startTime: Date },
    postProcessUrl?: (
      path: string | null,
      file: { fileType: string; id?: string | null },
    ) => Promise<string>,
    timing?: ModelTimingContext,
    compactSummaries = false,
    selected?: Set<string>,
    matchingMessages?: SQL,
  ): Promise<UIChatMessage[]> => {
    // 1. Query MessageGroups for this topic, optionally filtered by time range
    const whereConditions = [
      buildWorkspaceWhere({ userId: this.userId, workspaceId: this.workspaceId }, messageGroups),
    ];
    if (topicId) whereConditions.push(eq(messageGroups.topicId, topicId));
    if (matchingMessages) {
      const matchingGroups = this.db
        .select({ id: messages.messageGroupId })
        .from(messages)
        .where(and(this.ownership(), matchingMessages));
      whereConditions.push(inArray(messageGroups.id, matchingGroups));
    }

    // Add time range filter if provided (for pagination)
    if (timeRange) {
      whereConditions.push(
        gte(messageGroups.createdAt, timeRange.startTime),
        lte(messageGroups.createdAt, timeRange.endTime),
      );
    }

    const queriedGroups = await runTimedStage(
      timing,
      'db.message.messageGroups.groups.select',
      () =>
        this.db
          .select()
          .from(messageGroups)
          .where(and(...whereConditions))
          .orderBy(asc(messageGroups.createdAt)),
      { hasTimeRange: !!timeRange, topicId },
    );
    logTiming(timing, 'db.message.messageGroups.groups.select:rows', {
      rowCount: queriedGroups.length,
    });

    // Failed compression attempts remain in message_groups for audit/retry diagnosis, but their
    // original messages have been restored and the failed placeholder must not enter the visible
    // conversation trajectory.
    const checkpoints = new Map<string, CompressionGroupMetadata>();
    const groups = queriedGroups.filter((group) => {
      if (!group.description) return true;
      try {
        const metadata = JSON.parse(group.description) as CompressionGroupMetadata;
        if (metadata.compressionStatus === 'failed' || metadata.stagedSources) return false;
        checkpoints.set(group.id, metadata);
        return true;
      } catch {
        return true;
      }
    });

    if (groups.length === 0) return [];

    const groupIds = groups.map((g) => g.id);

    // 2. Get all message IDs that belong to these groups (using messageGroupId relation)
    const groupMessageRecords = await runTimedStage(
      timing,
      'db.message.messageGroups.messages.select',
      () =>
        this.db
          .select({
            createdAt: messages.createdAt,
            favorite: messages.favorite,
            hasToolCalls: sql<boolean>`case
              when jsonb_typeof(${messages.tools}) = 'array' then jsonb_array_length(${messages.tools}) > 0
              else false
            end`,
            id: messages.id,
            messageGroupId: messages.messageGroupId,
            parentId: messages.parentId,
            role: messages.role,
            threadId: messages.threadId,
            updatedAt: messages.updatedAt,
          })
          .from(messages)
          .where(and(this.ownership(), inArray(messages.messageGroupId, groupIds)))
          .orderBy(asc(messages.createdAt), asc(messages.id)),
      { groupCount: groupIds.length },
    );
    logTiming(timing, 'db.message.messageGroups.messages.select:rows', {
      rowCount: groupMessageRecords.length,
    });

    const groupRecords = new Map<string, (typeof groupMessageRecords)[number][]>();
    for (const record of groupMessageRecords) {
      if (!record.messageGroupId) continue;
      const members = groupRecords.get(record.messageGroupId) ?? [];
      members.push(record);
      groupRecords.set(record.messageGroupId, members);
    }

    // Keep every verified prefix shared by the selected continuation. When an
    // edit or an alternate child makes a later group ambiguous, load its originals.
    const compactGroupIds = new Set<string>();
    const replacedGroupIds = new Set<string>();
    const compactParents = new Map<string, string | null>();
    if (compactSummaries) {
      const path = selected && new Map([...selected].map((id, index) => [id, index]));
      let covered = 0;
      const active: { id: string; updatedAt: string }[] = [];
      let previousBoundary: (typeof groupMessageRecords)[number] | undefined;
      for (const group of groups) {
        const boundary = previousBoundary?.id ?? null;
        if (group.type !== MessageGroupType.Compression) continue;
        const rows = groupRecords.get(group.id) ?? [];
        if (!rows.length || !group.content) continue;
        const { coverage, previousSummaries } = checkpoints.get(group.id) ?? {};
        if (!Array.isArray(coverage?.ids) || coverage.ids.length !== rows.length) continue;
        const byId = new Map(rows.map((row) => [row.id, row]));
        const orderedIds = coverage.ids;
        if (
          new Set(orderedIds).size !== rows.length ||
          orderedIds.some((id) => byId.get(id)?.updatedAt.toISOString() !== coverage.updatedAt)
        )
          continue;
        const members = orderedIds.map((id) => byId.get(id)!);
        const first = members[0];
        const last = members.at(-1)!;
        if (first.role !== 'user' || last.role !== 'assistant' || last.hasToolCalls) continue;
        const predecessors = previousSummaries?.length ? previousSummaries : [];
        const replacing = predecessors.length ? active.slice(-predecessors.length) : [];
        if (
          predecessors.length !== replacing.length ||
          predecessors.some(
            (summary, index) =>
              summary.id !== replacing[index].id ||
              summary.updatedAt !== replacing[index].updatedAt,
          )
        )
          continue;
        if (path) {
          // Retained rows (e.g. pinned messages) stay in the request. Every
          // summary member must still belong to this path after the prior group.
          let end = covered;
          for (const row of rows) {
            const position = path.get(row.id);
            if (position === undefined || position < covered) {
              end = covered;
              break;
            }
            end = Math.max(end, position + 1);
          }
          if (end === covered) continue;
          covered = end;
        } else {
          const earlierIds = new Set<string>();
          const verified = members.every((row, index) => {
            const prior = members[index - 1];
            // Older Gateway turns start at their own user root after a complete
            // previous turn. These are chronological continuations, not forks.
            const legacyRoot =
              row.role === 'user' &&
              row.parentId === null &&
              (!prior || (prior.role === 'assistant' && !prior.hasToolCalls));
            // After parallel calls, either speaker can resume from the caller
            // or a sibling result, regardless of the order results arrived.
            const parent = row.parentId && byId.get(row.parentId);
            const resumesBatch =
              prior?.role === 'tool' &&
              prior.parentId &&
              (row.role === 'assistant' || row.role === 'user') &&
              (row.parentId === prior.parentId ||
                (parent && parent.role === 'tool' && parent.parentId === prior.parentId));
            const parentMatches =
              row.parentId === (index === 0 ? boundary : orderedIds[index - 1]) ||
              legacyRoot ||
              resumesBatch ||
              (row.role === 'tool' && !!row.parentId && earlierIds.has(row.parentId));
            earlierIds.add(row.id);
            return parentMatches;
          });
          if (!verified) continue;

          // At the boundary, a sibling may lead to a different answer. Shared
          // ancestors remain compact while the ambiguous suffix is read normally.
          const [alternate] = await this.db
            .select({ id: messages.id })
            .from(messages)
            .where(
              and(
                this.ownership(),
                this.matchTopic(topicId),
                this.matchThread(last.threadId),
                notInArray(messages.id, orderedIds),
                or(
                  boundary ? eq(messages.parentId, boundary) : undefined,
                  and(
                    isNull(messages.parentId),
                    sql`(${messages.createdAt}, ${messages.id}) <= (${last.createdAt}, ${last.id})`,
                    previousBoundary &&
                      sql`(${messages.createdAt}, ${messages.id}) > (${previousBoundary.createdAt}, ${previousBoundary.id})`,
                  ),
                  inArray(messages.parentId, orderedIds.slice(0, -1)),
                ),
              ),
            )
            .limit(1);
          if (alternate) continue;
        }
        groupRecords.set(group.id, members);
        compactGroupIds.add(group.id);
        const parent = replacing.length
          ? (compactParents.get(replacing[0].id) ?? null)
          : (first.parentId ?? boundary);
        compactParents.set(group.id, parent);
        for (const previous of replacing) replacedGroupIds.add(previous.id);
        active.splice(active.length - replacing.length, replacing.length, {
          id: group.id,
          updatedAt: group.updatedAt.toISOString(),
        });
        previousBoundary = last;
      }
    } else {
      // The timeline expands original messages. Fold earlier checkpoints into
      // the replacement so expanding it still shows the complete conversation.
      const revisions = new Map(groups.map((group) => [group.id, group.updatedAt.toISOString()]));
      for (const group of groups) {
        if (group.type !== MessageGroupType.Compression) continue;
        const previous = checkpoints.get(group.id)?.previousSummaries;
        if (
          !Array.isArray(previous) ||
          !previous.length ||
          !previous.every((ref) => revisions.get(ref.id) === ref.updatedAt)
        )
          continue;
        const earlier = previous.flatMap((ref) => groupRecords.get(ref.id) ?? []);
        for (const ref of previous) replacedGroupIds.add(ref.id);
        groupRecords.set(group.id, [...earlier, ...(groupRecords.get(group.id) ?? [])]);
      }
    }

    // 3. Query full message data using queryByIds (reuses all transformation logic)
    const allMessageIds = groupMessageRecords
      .filter((row) => !selected || selected.has(row.id))
      .filter((row) => !compactGroupIds.has(row.messageGroupId ?? '') || row.favorite)
      .map((row) => row.id as string);
    const fullMessages = await runTimedStage(
      timing,
      'db.message.messageGroups.queryByIds',
      async () => {
        const rows: UIChatMessage[] = [];
        for (let offset = 0; offset < allMessageIds.length; offset += 500) {
          rows.push(
            ...(await this.queryByIds(allMessageIds.slice(offset, offset + 500), {
              postProcessUrl,
            })),
          );
        }
        return rows;
      },
      { messageCount: allMessageIds.length },
    );

    // Create a map for quick lookup
    const messageMap = new Map(fullMessages.map((m) => [m.id, m]));
    const favoriteMap = new Map(groupMessageRecords.map((m) => [m.id, m.favorite]));

    // 4. Build MessageGroup nodes
    return groups.flatMap((group) => {
      // Get messages for this group
      const members = groupRecords.get(group.id) ?? [];
      const groupMsgIds = members.map((m) => m.id as string);

      const groupMsgs = groupMsgIds
        .map((id) => messageMap.get(id))
        .filter(Boolean) as UIChatMessage[];

      if (group.type === MessageGroupType.Compression) {
        const compact = compactGroupIds.has(group.id);
        if (replacedGroupIds.has(group.id)) return [];
        if (compactSummaries && !compact) return groupMsgs;
        // compressedGroup: extract pinnedMessages (favorite=true)
        const pinnedMessages = groupMsgIds
          .filter((id) => favoriteMap.get(id) === true)
          .map((id) => {
            const m = messageMap.get(id);
            return m
              ? {
                  content: m.content,
                  createdAt: m.createdAt,
                  id: m.id,
                  model: m.model,
                  provider: m.provider,
                  role: m.role,
                }
              : null;
          })
          .filter(Boolean);

        // compressedMessages: parse messages through conversation-flow for proper grouping
        // This transforms raw messages into displayMessages format (e.g., assistantGroup)
        const { flatList } = parse(groupMsgs);
        const compressedMessages = flatList;

        // Get the last message ID for parent-child linking in conversation-flow
        const lastMessageId = groupMsgIds.at(-1);

        return {
          compressedMessageIds: groupMsgIds,
          compressedMessages,
          content: group.content,
          createdAt: members.at(-1)?.createdAt ?? group.createdAt,
          threadId: members.at(-1)?.threadId,
          id: group.id,
          lastMessageId,
          metadata: group.metadata,
          ...(compact && { parentId: compactParents.get(group.id) }),
          pinnedMessages,
          role: 'compressedGroup',
          topicId: group.topicId,
          updatedAt: group.updatedAt,
        } as unknown as UIChatMessage;
      } else {
        // compareGroup (parallel): include children with basic info
        const children = groupMsgs.map((m) => ({
          content: m.content,
          createdAt: m.createdAt,
          id: m.id,
          model: m.model,
          provider: m.provider,
          role: m.role,
        }));

        return {
          children,
          createdAt: group.createdAt,
          id: group.id,
          role: 'compareGroup',
          topicId: group.topicId,
          updatedAt: group.updatedAt,
        } as unknown as UIChatMessage;
      }
    });
  };

  /**
   * Build where condition for thread queries
   *
   * Returns a condition that matches both parent messages and thread messages.
   */
  private buildThreadQueryCondition = async (threadId: string): Promise<SQL | undefined> => {
    // Fetch the thread info to get sourceMessageId and type
    const thread = await this.db.query.threads.findFirst({
      where: and(
        eq(threads.id, threadId),
        buildWorkspaceWhere({ userId: this.userId, workspaceId: this.workspaceId }, threads),
      ),
    });

    if (!thread?.sourceMessageId || !thread?.topicId) {
      // Fallback to simple thread query if no source message
      return eq(messages.threadId, threadId);
    }

    // Get parent messages based on thread type
    const parentMessages = await this.getThreadParentMessages({
      sourceMessageId: thread.sourceMessageId,
      threadType: thread.type as IThreadType,
      topicId: thread.topicId,
    });

    const parentMessageIds = parentMessages.map((m) => m.id);

    if (parentMessageIds.length === 0) {
      return eq(messages.threadId, threadId);
    }

    // Match either thread messages or parent messages
    return or(eq(messages.threadId, threadId), inArray(messages.id, parentMessageIds));
  };

  /**
   * Build agent condition with legacy sessionId support
   */
  private buildAgentCondition = async (agentId: string): Promise<SQL | undefined> => {
    // Get the associated sessionId for backward compatibility with legacy data
    const agentSession = await this.db
      .select({ sessionId: agentsToSessions.sessionId })
      .from(agentsToSessions)
      .where(and(eq(agentsToSessions.agentId, agentId), this.agentsToSessionsOwnership()))
      .limit(1);

    const associatedSessionId = agentSession[0]?.sessionId;

    // Build condition to match both new (agentId) and legacy (sessionId) data
    return associatedSessionId
      ? or(eq(messages.agentId, agentId), eq(messages.sessionId, associatedSessionId))
      : eq(messages.agentId, agentId);
  };

  findById = async (id: string) => {
    return this.db.query.messages.findFirst({
      where: and(eq(messages.id, id), this.ownership()),
    });
  };

  /**
   * Resolve the `role='verify'` delivery-checker card for an Agent Run (created
   * with `metadata.verifyOperationId = operationId`). Used by auto-repair to
   * persist the failure feedback onto the card it belongs to.
   */
  findVerifyMessageByOperationId = async (operationId: string) => {
    return this.db.query.messages.findFirst({
      where: and(
        eq(messages.userId, this.userId),
        eq(messages.role, 'verify'),
        sql`${messages.metadata}->>'verifyOperationId' = ${operationId}`,
      ),
      orderBy: [desc(messages.createdAt)],
    });
  };

  /**
   * Get parent messages for a thread
   *
   * @param params - Parameters for getting parent messages
   * @param params.sourceMessageId - The ID of the source message that started the thread
   * @param params.topicId - The topic ID the thread belongs to
   * @param params.threadType - The type of thread (Continuation, Standalone, or Isolation)
   * @returns Parent messages based on thread type:
   *   - Continuation: All messages from the topic up to and including the source message
   *   - Standalone: Only the source message itself
   *   - Isolation: No parent messages (completely isolated thread)
   */
  getThreadParentMessages = async (params: {
    sourceMessageId: string;
    threadType: IThreadType;
    topicId: string;
  }): Promise<DBMessageItem[]> => {
    const { sourceMessageId, topicId, threadType } = params;

    // For Isolation type, return empty array (no parent messages)
    if (threadType === ThreadType.Isolation) {
      return [];
    }

    // For Standalone type, only return the source message
    if (threadType === ThreadType.Standalone) {
      const sourceMessage = await this.db.query.messages.findFirst({
        where: and(eq(messages.id, sourceMessageId), this.ownership()),
      });

      return sourceMessage ? [sourceMessage as DBMessageItem] : [];
    }

    // For Continuation type, get the source message first to know its createdAt
    const sourceMessage = await this.db.query.messages.findFirst({
      where: and(eq(messages.id, sourceMessageId), this.ownership()),
    });

    if (!sourceMessage) return [];

    // Get all main conversation messages up to and including the source message
    // Use `or` with explicit id match to handle timestamp precision issues
    // (JavaScript Date has millisecond precision, but PostgreSQL timestamptz has microsecond precision)
    const result = await this.db
      .select()
      .from(messages)
      .where(
        and(
          this.ownership(),
          eq(messages.topicId, topicId),
          isNull(messages.threadId), // Only main conversation messages (not in any thread)
          or(
            lte(messages.createdAt, sourceMessage.createdAt),
            eq(messages.id, sourceMessageId), // Ensure source message is always included
          ),
        ),
      )
      .orderBy(asc(messages.createdAt));

    return result as DBMessageItem[];
  };

  findMessageQueriesById = async (messageId: string) => {
    const result = await this.db
      .select({
        embeddings: embeddings.embeddings,
        id: messageQueries.id,
        query: messageQueries.rewriteQuery,
        rewriteQuery: messageQueries.rewriteQuery,
        userQuery: messageQueries.userQuery,
      })
      .from(messageQueries)
      .where(and(eq(messageQueries.messageId, messageId)))
      .leftJoin(embeddings, eq(embeddings.id, messageQueries.embeddingsId));

    if (result.length === 0) return undefined;

    return result[0];
  };

  queryAll = async (params?: { current?: number; pageSize?: number }) => {
    const { current = 0, pageSize = 100 } = params ?? {};
    const offset = current * pageSize;

    const result = await this.db
      .select()
      .from(messages)
      .where(and(this.ownership()))
      .orderBy(desc(messages.createdAt))
      .limit(pageSize)
      .offset(offset);

    return result as DBMessageItem[];
  };

  queryBySessionId = async (sessionId?: string | null) => {
    const result = await this.db.query.messages.findMany({
      orderBy: [asc(messages.createdAt)],
      where: and(this.ownership(), this.matchSession(sessionId)),
    });

    return result as DBMessageItem[];
  };

  queryByKeyword = async (keyword: string) => {
    if (!keyword.trim()) return [];

    const bm25Query = sanitizeBm25Query(keyword);
    const result = await this.db
      .select()
      .from(messages)
      .where(and(this.ownership(), sql`${messages.content} @@@ ${bm25Query}`))
      .orderBy(desc(messages.createdAt));

    return result as DBMessageItem[];
  };

  count = async (params?: {
    endDate?: string;
    range?: [string, string];
    startDate?: string;
  }): Promise<number> => {
    const result = await this.db
      .select({
        count: count(messages.id),
      })
      .from(messages)
      .where(
        genWhere([
          this.ownership(),
          params?.range
            ? genRangeWhere(params.range, messages.createdAt, (date) => date.toDate())
            : undefined,
          params?.endDate
            ? genEndDateWhere(params.endDate, messages.createdAt, (date) => date.toDate())
            : undefined,
          params?.startDate
            ? genStartDateWhere(params.startDate, messages.createdAt, (date) => date.toDate())
            : undefined,
        ]),
      );

    return result[0].count;
  };

  hasTopicMessages = async (topicId: string): Promise<boolean> => {
    const rows = await this.db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.topicId, topicId), this.ownership()))
      .limit(1);

    return rows.length > 0;
  };

  findFirstAssistantInTopic = async (topicId: string): Promise<DBMessageItem | undefined> => {
    const rows = (await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.topicId, topicId), eq(messages.role, 'assistant'), this.ownership()))
      .orderBy(asc(messages.createdAt))
      .limit(1)) as DBMessageItem[];

    return rows[0];
  };

  countWords = async (params?: {
    endDate?: string;
    range?: [string, string];
    startDate?: string;
  }): Promise<number> => {
    const result = await this.db
      .select({
        count: sql<string>`sum(length(${messages.content}))`.as('total_length'),
      })
      .from(messages)
      .where(
        genWhere([
          this.ownership(),
          params?.range
            ? genRangeWhere(params.range, messages.createdAt, (date) => date.toDate())
            : undefined,
          params?.endDate
            ? genEndDateWhere(params.endDate, messages.createdAt, (date) => date.toDate())
            : undefined,
          params?.startDate
            ? genStartDateWhere(params.startDate, messages.createdAt, (date) => date.toDate())
            : undefined,
        ]),
      );

    return Number(result[0].count);
  };

  rankModels = async (limit: number = 10): Promise<ModelRankItem[]> => {
    return this.db
      .select({
        count: count(messages.id).as('count'),
        id: messages.model,
      })
      .from(messages)
      .where(and(this.ownership(), isNotNull(messages.model)))
      .having(({ count }) => gt(count, 0))
      .groupBy(messages.model)
      .orderBy(desc(sql`count`), asc(messages.model))
      .limit(limit);
  };

  getHeatmaps = async (): Promise<HeatmapsProps['data']> => {
    const startDate = today().subtract(1, 'year').startOf('day');
    const endDate = today().endOf('day');

    const result = await this.db
      .select({
        count: count(messages.id),
        date: sql`DATE(${messages.createdAt})`.as('heatmaps_date'),
      })
      .from(messages)
      .where(
        genWhere([
          this.ownership(),
          genRangeWhere(
            [startDate.format('YYYY-MM-DD'), endDate.add(1, 'day').format('YYYY-MM-DD')],
            messages.createdAt,
            (date) => date.toDate(),
          ),
        ]),
      )
      .groupBy(sql`heatmaps_date`)
      .orderBy(desc(sql`heatmaps_date`));

    const heatmapData: HeatmapsProps['data'] = [];
    let currentDate = startDate.clone();

    const dateCountMap = new Map<string, number>();
    for (const item of result) {
      if (item?.date) {
        const dateStr = dayjs(item.date as string).format('YYYY-MM-DD');
        dateCountMap.set(dateStr, item.count);
      }
    }

    while (currentDate.isBefore(endDate) || currentDate.isSame(endDate, 'day')) {
      const formattedDate = currentDate.format('YYYY-MM-DD');
      const count = dateCountMap.get(formattedDate) || 0;

      const levelCount = count > 0 ? Math.ceil(count / 5) : 0;
      const level = levelCount > 4 ? 4 : levelCount;

      heatmapData.push({
        count,
        date: formattedDate,
        level,
      });

      currentDate = currentDate.add(1, 'day');
    }

    return heatmapData;
  };

  /**
   * Daily token-usage heatmap for the last year.
   *
   * Sums `usage.totalTokens` of assistant messages bucketed by the day each
   * message was created — so tokens land on the day they were actually consumed
   * (a long-running topic spreads across days instead of piling onto its
   * creation date). Reads prefer the dedicated `usage` column and fall back to
   * legacy `metadata.usage`, aggregating directly in SQL rather than pulling
   * rows into JS. `level` is scaled relative to the busiest day so the heatmap
   * stays readable regardless of absolute token volume.
   */
  getTokenHeatmaps = async (): Promise<HeatmapsProps['data']> => {
    const startDate = today().subtract(1, 'year').startOf('day');
    const endDate = today().endOf('day');

    const result = await this.db
      .select({
        date: sql`DATE(${messages.createdAt})`.as('heatmaps_date'),
        tokens:
          sql<number>`COALESCE(SUM((COALESCE(${messages.usage}, ${messages.metadata}->'usage')->>'totalTokens')::numeric), 0)`.mapWith(
            Number,
          ),
      })
      .from(messages)
      .where(
        genWhere([
          this.ownership(),
          eq(messages.role, 'assistant'),
          genRangeWhere(
            [startDate.format('YYYY-MM-DD'), endDate.add(1, 'day').format('YYYY-MM-DD')],
            messages.createdAt,
            (date) => date.toDate(),
          ),
        ]),
      )
      .groupBy(sql`heatmaps_date`)
      .orderBy(desc(sql`heatmaps_date`));

    const dateTokenMap = new Map<string, number>();
    let maxTokens = 0;
    for (const item of result) {
      if (item?.date) {
        const dateStr = dayjs(item.date as string).format('YYYY-MM-DD');
        const tokens = item.tokens || 0;
        dateTokenMap.set(dateStr, tokens);
        if (tokens > maxTokens) maxTokens = tokens;
      }
    }

    const heatmapData: HeatmapsProps['data'] = [];
    let currentDate = startDate.clone();

    while (currentDate.isBefore(endDate) || currentDate.isSame(endDate, 'day')) {
      const formattedDate = currentDate.format('YYYY-MM-DD');
      const tokens = dateTokenMap.get(formattedDate) || 0;

      // Scale to 1-4 relative to the busiest day; 0 tokens stays at level 0.
      const level =
        tokens > 0 && maxTokens > 0
          ? Math.min(4, Math.max(1, Math.ceil((tokens / maxTokens) * 4)))
          : 0;

      heatmapData.push({
        count: tokens,
        date: formattedDate,
        level,
      });

      currentDate = currentDate.add(1, 'day');
    }

    return heatmapData;
  };

  hasMoreThanN = async (n: number): Promise<boolean> => {
    const result = await this.db
      .select({ id: messages.id })
      .from(messages)
      .where(and(this.ownership()))
      .limit(n + 1);

    return result.length > n;
  };

  /**
   * Count messages up to a limit, useful for avoiding full table scans
   */
  countUpTo = async (n: number): Promise<number> => {
    const result = await this.db
      .select({ id: messages.id })
      .from(messages)
      .where(and(this.ownership()))
      .limit(n);

    return result.length;
  };

  // **************** Create *************** //

  private splitCreateMessageParams = ({
    fileChunks,
    files,
    model: fromModel,
    plugin,
    pluginIntervention,
    pluginState,
    provider: fromProvider,
    ragQueryId,
    updatedAt,
    createdAt,
    ...message
  }: CreateMessageParams): SplitCreateMessageParams => ({
    insert: {
      createdAt,
      fromModel,
      fromProvider,
      message,
      updatedAt,
    },
    relations: {
      fileChunks,
      files,
      plugin,
      pluginIntervention,
      pluginState,
      ragQueryId,
    },
  });

  private buildMessageInsertValue = (
    { createdAt, fromModel, fromProvider, message, updatedAt }: CreateMessageInsertParams,
    id: string,
  ) => {
    // Ensure group message does not populate sessionId
    const normalizedMessage = message.groupId ? { ...message, sessionId: null } : message;

    return buildWorkspacePayload(
      { userId: this.userId, workspaceId: this.workspaceId },
      {
        ...normalizedMessage,
        // Sanitize content to strip null bytes that PostgreSQL rejects
        content: sanitizeNullBytes(normalizedMessage.content),
        // TODO: remove this when the client is updated
        createdAt: createdAt ? new Date(createdAt) : undefined,
        id,
        model: fromModel,
        provider: fromProvider,
        updatedAt: updatedAt ? new Date(updatedAt) : undefined,
        // Promote token usage into the dedicated `usage` column, preferring a
        // top-level `usage` over the legacy `metadata.usage`.
        usage:
          normalizedMessage.usage ??
          (normalizedMessage.metadata as { usage?: ModelUsage } | undefined)?.usage,
      },
    );
  };

  private insertMessageRelationsInTransaction = async (
    trx: Transaction,
    {
      fileChunks,
      files,
      plugin,
      pluginIntervention,
      pluginState,
      ragQueryId,
    }: CreateMessageRelationParams,
    message: CreateMessageInsertParams['message'],
    id: string,
    timing?: ModelTimingContext,
    timingPrefix: string = 'db.message.create',
  ): Promise<void> => {
    // Insert the plugin data if the message is a tool
    if (message.role === 'tool') {
      await runTimedStage(timing, `${timingPrefix}.plugin.insert`, () =>
        trx.insert(messagePlugins).values({
          apiName: plugin?.apiName,
          arguments: sanitizeNullBytes(plugin?.arguments),
          id,
          identifier: plugin?.identifier,
          intervention: pluginIntervention,
          state: sanitizeNullBytes(pluginState),
          toolCallId: message.tool_call_id,
          type: plugin?.type,
          userId: this.userId,
          workspaceId: this.workspaceId ?? null,
        }),
      );
    }

    if (files && files.length > 0) {
      await runTimedStage(
        timing,
        `${timingPrefix}.files.insert`,
        () =>
          trx.insert(messagesFiles).values(
            files.map((file) => ({
              fileId: file,
              messageId: id,
              userId: this.userId,
              workspaceId: this.workspaceId ?? null,
            })),
          ),
        { fileCount: files.length },
      );
    }

    if (fileChunks && fileChunks.length > 0 && ragQueryId) {
      await runTimedStage(
        timing,
        `${timingPrefix}.fileChunks.insert`,
        () =>
          trx.insert(messageQueryChunks).values(
            fileChunks.map((chunk) => ({
              chunkId: chunk.id,
              messageId: id,
              queryId: ragQueryId,
              similarity: chunk.similarity?.toString(),
              userId: this.userId,
              workspaceId: this.workspaceId ?? null,
            })),
          ),
        { chunkCount: fileChunks.length },
      );
    }
  };

  /** Resolve uploaded IDs under the current owner before either side of the dual write. */
  private prepareAttachments = async (
    trx: Transaction,
    envelope: MessageAttachments | null | undefined,
    legacyIds: string[] = [],
  ) => {
    const items = normalizeMessageAttachments({ attachments: envelope });
    const ids = [
      ...new Set([
        ...legacyIds,
        ...items.flatMap((item) => (item.source === 'uploaded' ? [item.fileId] : [])),
      ]),
    ];
    const ownedFiles = ids.length
      ? await trx
          .select({ id: files.id, name: files.name, mime: files.fileType, size: files.size })
          .from(files)
          .where(
            and(
              inArray(files.id, ids),
              buildWorkspaceWhere({ userId: this.userId, workspaceId: this.workspaceId }, files),
            ),
          )
      : [];
    if (ownedFiles.length !== ids.length)
      throw new Error('Attachment does not belong to this user');
    const canonical = normalizeMessageAttachments({
      attachments: envelope,
      fileList: ownedFiles.map((file) => ({ ...file, fileType: file.mime })),
    });
    return { envelope: { schemaVersion: 1 as const, items: canonical }, ids };
  };

  private createInTransaction = async (
    trx: Transaction,
    params: CreateMessageParams,
    id: string,
    timing?: ModelTimingContext,
    timingPrefix: string = 'db.message.create',
  ): Promise<DBMessageItem> => {
    // Generic message creation accepts caller metadata, but toolLifecycle is an acknowledgement
    // owned exclusively by ensureToolMessage/commitToolResult. Strip a forged marker before the
    // insert so createMessage cannot bypass the durable prepare barrier.
    const safeParams = Object.prototype.hasOwnProperty.call(
      asRecord(params.metadata),
      'toolLifecycle',
    )
      ? {
          ...params,
          metadata: callerOwnedMetadata(params.metadata) as CreateMessageParams['metadata'],
        }
      : params;
    const prepared =
      safeParams.attachments != null || safeParams.files?.length
        ? await this.prepareAttachments(trx, safeParams.attachments, safeParams.files)
        : undefined;
    const { insert, relations } = this.splitCreateMessageParams(
      prepared
        ? { ...safeParams, attachments: prepared.envelope, files: prepared.ids }
        : safeParams,
    );

    const [item] = (await runTimedStage(
      timing,
      `${timingPrefix}.messages.insert`,
      () => trx.insert(messages).values(this.buildMessageInsertValue(insert, id)).returning(),
      {
        hasGroupId: !!insert.message.groupId,
        hasTopicId: !!insert.message.topicId,
        role: insert.message.role,
      },
    )) as DBMessageItem[];

    await this.insertMessageRelationsInTransaction(
      trx,
      relations,
      insert.message,
      id,
      timing,
      timingPrefix,
    );

    return item;
  };

  create = async (
    params: CreateMessageParams,
    id: string = this.genId(),
    timing?: ModelTimingContext,
  ): Promise<DBMessageItem> => {
    return runTimedStage(
      timing,
      'db.message.create.transaction',
      () =>
        this.db.transaction(async (trx) => {
          const { selectReply, ...message } = params;
          if (!selectReply) return this.createInTransaction(trx, message, id, timing);

          const { parentId, topicId } = message;
          if (!parentId || !topicId || message.role !== 'assistant') {
            throw new Error('Reply selection requires a topic assistant and its user parent');
          }
          if (message.groupId || message.threadId) {
            throw new Error('Reply selection requires a main conversation');
          }
          const parentScope = and(
            this.ownership(),
            eq(messages.id, parentId),
            eq(messages.topicId, topicId),
            eq(messages.role, 'user'),
            isNull(messages.groupId),
            isNull(messages.threadId),
          );
          const [parent] = await trx
            .select({ id: messages.id })
            .from(messages)
            .where(parentScope)
            .for('update');
          if (!parent) throw new Error('Reply selection parent was not found in this conversation');

          const item = await this.createInTransaction(trx, message, id, timing);
          const children = await trx
            .select({ id: messages.id })
            .from(messages)
            .where(
              and(
                this.ownership(),
                eq(messages.parentId, parentId),
                eq(messages.topicId, topicId),
                isNull(messages.groupId),
                isNull(messages.threadId),
                sql`${messages.role} <> 'tool'`,
              ),
            )
            .orderBy(asc(messages.createdAt), asc(messages.id));
          const activeBranchIndex = children.findIndex((child) => child.id === item.id);
          if (activeBranchIndex < 0) throw new Error('Created reply was not found');
          await trx
            .update(messages)
            .set({
              metadata: sql`coalesce(${messages.metadata}, '{}'::jsonb) || jsonb_build_object('activeBranchIndex', ${activeBranchIndex}::int)`,
              updatedAt: sql`${messages.updatedAt}`,
            })
            .where(parentScope);
          return item;
        }),
      {
        fileChunkCount: params.fileChunks?.length ?? 0,
        fileCount: params.files?.length ?? 0,
        hasTopicId: !!params.topicId,
        role: params.role,
      },
    );
  };

  ensureToolMessage = async (input: EnsureToolMessageInput): Promise<EnsureToolMessageResult> => {
    const {
      agentId,
      groupId,
      id,
      mode = 'create-or-confirm',
      parentMessageId,
      threadId,
      toolCall,
      topicId,
    } = input;
    const sanitizedToolCall = sanitizeNullBytes(toolCall);
    const { intervention: _mutableIntervention, ...immutableToolCall } = sanitizedToolCall;
    const canonicalIntent = {
      agentId,
      groupId: groupId ?? null,
      id,
      parentMessageId,
      threadId: threadId ?? null,
      toolCall: immutableToolCall,
      topicId: topicId ?? null,
    };
    const intentFingerprint = await fingerprintCanonicalValue(canonicalIntent);
    const params: CreateMessageParams = {
      agentId,
      content: '',
      groupId: groupId ?? undefined,
      metadata: { toolLifecycle: { intentFingerprint } } as CreateMessageParams['metadata'],
      parentId: parentMessageId,
      plugin: {
        apiName: sanitizedToolCall.apiName,
        arguments: sanitizedToolCall.arguments,
        identifier: sanitizedToolCall.identifier,
        type: sanitizedToolCall.type,
      },
      pluginIntervention: sanitizedToolCall.intervention,
      role: 'tool',
      threadId,
      tool_call_id: sanitizedToolCall.toolCallId,
      topicId: topicId ?? undefined,
    };

    return this.db.transaction(async (trx) => {
      const { insert, relations } = this.splitCreateMessageParams(params);
      let item: { id: string } | undefined;
      if (mode === 'create-or-confirm') {
        [item] = (await trx
          .insert(messages)
          .values(this.buildMessageInsertValue(insert, id))
          .onConflictDoNothing({ target: messages.id })
          .returning({ id: messages.id })) as { id: string }[];
      }

      if (!item) {
        // Keep the lock order aligned with commitToolResult and generic tool-message updates:
        // messages first, then messagePlugins. Explicit queries avoid relying on join row-lock order.
        const [existingMessage] = await trx
          .select({
            agentId: messages.agentId,
            content: messages.content,
            groupId: messages.groupId,
            metadata: messages.metadata,
            parentId: messages.parentId,
            role: messages.role,
            threadId: messages.threadId,
            topicId: messages.topicId,
          })
          .from(messages)
          .where(and(eq(messages.id, id), this.ownership()))
          .limit(1)
          .for('update');
        const [existingPlugin] = existingMessage
          ? await trx
              .select({
                apiName: messagePlugins.apiName,
                arguments: messagePlugins.arguments,
                error: messagePlugins.error,
                identifier: messagePlugins.identifier,
                intervention: messagePlugins.intervention,
                state: messagePlugins.state,
                toolCallId: messagePlugins.toolCallId,
                type: messagePlugins.type,
              })
              .from(messagePlugins)
              .where(and(eq(messagePlugins.id, id), this.pluginsOwnership()))
              .limit(1)
              .for('update')
          : [];
        const existing =
          existingMessage && existingPlugin ? { ...existingMessage, ...existingPlugin } : undefined;

        const existingLifecycle = readToolLifecycle(existing?.metadata);
        const existingMetadata = asRecord(existing?.metadata);
        const hasRawLifecycleMetadata = Object.prototype.hasOwnProperty.call(
          existingMetadata,
          'toolLifecycle',
        );
        const matchesStoredIntent =
          existing?.agentId === agentId &&
          existing.apiName === sanitizedToolCall.apiName &&
          existing.arguments === sanitizedToolCall.arguments &&
          existing.groupId === (groupId ?? null) &&
          existing.identifier === sanitizedToolCall.identifier &&
          existing.parentId === parentMessageId &&
          existing.role === 'tool' &&
          existing.threadId === (threadId ?? null) &&
          existing.toolCallId === sanitizedToolCall.toolCallId &&
          existing.topicId === (topicId ?? null) &&
          existing.type === sanitizedToolCall.type;
        const hasPartialLifecycleResult =
          existingLifecycle?.executionAttemptId !== undefined ||
          existingLifecycle?.resultFingerprint !== undefined ||
          existingLifecycle?.resultProjectionFingerprint !== undefined;
        const canAdoptLegacyApproval =
          mode === 'confirm-existing' &&
          !hasRawLifecycleMetadata &&
          Object.keys(callerOwnedMetadata(existing?.metadata)).length === 0 &&
          !existingLifecycle?.intentFingerprint &&
          !hasPartialLifecycleResult &&
          existing?.content === '' &&
          existing.error == null &&
          existing.state == null &&
          existing.intervention?.status === 'approved';
        const fingerprintMatches = existingLifecycle?.intentFingerprint
          ? existingLifecycle.intentFingerprint === intentFingerprint
          : canAdoptLegacyApproval;
        const pendingState = asRecord(existing?.state);
        const pendingPath = asRecord(pendingState.workspacePathConsent);
        // Only a prepared, never-committed local tool can resume a path request.
        // Existing terminal execution markers remain an unconditional barrier.
        const hasPendingPathRequest =
          !!existingLifecycle?.intentFingerprint &&
          existing?.identifier === 'lobe-local-system' &&
          pendingState.code === 'INTERVENTION_REQUIRED' &&
          pendingPath.version === 1 &&
          pendingPath.topicId === existing?.topicId &&
          typeof pendingPath.operationId === 'string' &&
          !!pendingPath.operationId &&
          typeof pendingPath.deviceId === 'string' &&
          !!pendingPath.deviceId &&
          typeof pendingPath.requestedPath === 'string' &&
          !!pendingPath.requestedPath &&
          Array.isArray(pendingPath.modes) &&
          pendingPath.modes.length > 0 &&
          pendingPath.modes.every((mode) => ['read', 'write', 'exec'].includes(mode));
        const existingConfirmationMatches =
          mode !== 'confirm-existing' ||
          (existing?.content === '' &&
            existing.error == null &&
            (existing.state == null || hasPendingPathRequest) &&
            existing.intervention?.status === 'approved' &&
            !hasPartialLifecycleResult);

        if (!matchesStoredIntent || !fingerprintMatches || !existingConfirmationMatches) {
          throw new ToolMessageIntentConflictError(id);
        }

        // Messages created by the pre-lifecycle approval flow do not have an intent fingerprint.
        // Adopt only an approved, unexecuted row after validating every immutable field that
        // legacy storage retained. The row lock makes adoption atomic with result commits.
        // Intervention is deliberately excluded: pending/approved/rejected is mutable execution
        // state and must not turn a valid approval resume into an idempotency conflict.
        if (!existingLifecycle?.intentFingerprint) {
          await trx
            .update(messages)
            .set({
              metadata: {
                ...callerOwnedMetadata(existing.metadata),
                toolLifecycle: { intentFingerprint },
              },
            })
            .where(and(eq(messages.id, id), this.ownership()));
        }

        return { disposition: 'existing', id };
      }

      await this.insertMessageRelationsInTransaction(trx, relations, insert.message, id);

      return { disposition: 'created', id };
    });
  };

  /**
   * Atomically persist one local tool execution result.
   *
   * The message row is the idempotency record: a stable execution attempt may
   * replay the exact same canonical result, while every other overwrite is a
   * conflict. Unlike the legacy updateToolMessage path, storage failures are
   * deliberately allowed to propagate so the renderer lifecycle can retry.
   */
  commitToolResult = async (input: CommitToolResultInput): Promise<CommitToolResultResult> => {
    const { executionAttemptId, id, result } = input;
    const sanitizedResult = sanitizeToolResult(result);
    const resultFingerprint = await fingerprintToolResult(sanitizedResult);
    const expectedContent = sanitizedResult.content ?? '';
    const expectedError = sanitizedResult.error ?? null;
    const expectedMetadata = callerOwnedMetadata(sanitizedResult.metadata);
    const expectedState = sanitizedResult.state ?? null;

    return this.db.transaction(async (trx) => {
      const [message] = await trx
        .select({ metadata: messages.metadata, role: messages.role })
        .from(messages)
        .where(and(eq(messages.id, id), this.ownership()))
        .limit(1)
        .for('update');

      if (!message) {
        throw new ToolResultCommitTargetError(id, 'message-not-found');
      }
      if (message.role !== 'tool') {
        throw new ToolResultCommitTargetError(id, 'not-tool-message');
      }

      const [plugin] = await trx
        .select({ id: messagePlugins.id })
        .from(messagePlugins)
        .where(and(eq(messagePlugins.id, id), this.pluginsOwnership()))
        .limit(1)
        .for('update');

      if (!plugin) {
        throw new ToolResultCommitTargetError(id, 'plugin-not-found');
      }

      const existingLifecycle = readToolLifecycle(message.metadata);
      if (!existingLifecycle?.intentFingerprint) {
        throw new ToolResultCommitConflictError(id);
      }

      const hasExecutionAttemptId = existingLifecycle.executionAttemptId !== undefined;
      const hasResultFingerprint = existingLifecycle.resultFingerprint !== undefined;
      const hasResultProjectionFingerprint =
        existingLifecycle.resultProjectionFingerprint !== undefined;
      if (hasExecutionAttemptId || hasResultFingerprint || hasResultProjectionFingerprint) {
        const isIdenticalReplay =
          existingLifecycle.executionAttemptId === executionAttemptId &&
          existingLifecycle.resultFingerprint === resultFingerprint;

        if (!isIdenticalReplay) throw new ToolResultCommitConflictError(id);

        return { disposition: 'existing', id };
      }

      const callerMetadata = {
        ...callerOwnedMetadata(message.metadata),
        ...expectedMetadata,
      };
      const metadata = {
        ...callerMetadata,
        toolLifecycle: {
          executionAttemptId,
          intentFingerprint: existingLifecycle.intentFingerprint,
          resultFingerprint,
        },
      };

      await trx
        .update(messages)
        .set({ content: expectedContent, metadata })
        .where(and(eq(messages.id, id), this.ownership()));

      await trx
        .update(messagePlugins)
        .set({ error: expectedError, state: expectedState })
        .where(and(eq(messagePlugins.id, id), this.pluginsOwnership()));

      return { disposition: 'committed', id };
    });
  };

  createUserAndAssistantMessages = async (
    { userMessage, assistantMessage }: CreateUserAndAssistantMessagesParams,
    { timing }: CreateUserAndAssistantMessagesOptions = {},
  ): Promise<{ assistantMessage: DBMessageItem; userMessage: DBMessageItem }> => {
    const userMessageId = this.genId();
    const assistantMessageId = this.genId();
    const createdAt = Date.now();
    const defaultUserCreatedAt = createdAt;
    const defaultAssistantCreatedAt = createdAt + 1;
    const userMessageWithTimestamp = {
      ...userMessage,
      createdAt: userMessage.createdAt ?? defaultUserCreatedAt,
      updatedAt:
        userMessage.updatedAt ?? (userMessage.createdAt ? undefined : defaultUserCreatedAt),
    };
    const assistantMessageWithParent = {
      ...assistantMessage,
      createdAt: assistantMessage.createdAt ?? defaultAssistantCreatedAt,
      parentId: userMessageId,
      updatedAt:
        assistantMessage.updatedAt ??
        (assistantMessage.createdAt ? undefined : defaultAssistantCreatedAt),
    };
    const topicIds = [
      ...new Set([userMessage.topicId, assistantMessage.topicId].filter(Boolean) as string[]),
    ];

    return runTimedStage(
      timing,
      'db.message.createUserAndAssistant.transaction',
      () =>
        this.db.transaction(async (trx) => {
          const prepare = async (params: CreateMessageParams) => {
            if (params.attachments == null && !params.files?.length) return params;
            const prepared = await this.prepareAttachments(trx, params.attachments, params.files);
            return { ...params, attachments: prepared.envelope, files: prepared.ids };
          };
          const userPayload = this.splitCreateMessageParams(
            await prepare(userMessageWithTimestamp),
          );
          const assistantPayload = this.splitCreateMessageParams(
            await prepare(assistantMessageWithParent),
          );
          const insertedMessages = (await runTimedStage(
            timing,
            'db.message.createUserAndAssistant.messages.insert',
            () =>
              trx
                .insert(messages)
                .values([
                  this.buildMessageInsertValue(userPayload.insert, userMessageId),
                  this.buildMessageInsertValue(assistantPayload.insert, assistantMessageId),
                ])
                .returning(),
            { hasTopicId: topicIds.length > 0, messageCount: 2 },
          )) as DBMessageItem[];
          const messageMap = new Map(insertedMessages.map((message) => [message.id, message]));

          await this.insertMessageRelationsInTransaction(
            trx,
            userPayload.relations,
            userPayload.insert.message,
            userMessageId,
            timing,
            'db.message.createUserAndAssistant.user',
          );
          await this.insertMessageRelationsInTransaction(
            trx,
            assistantPayload.relations,
            assistantPayload.insert.message,
            assistantMessageId,
            timing,
            'db.message.createUserAndAssistant.assistant',
          );

          const userMessageItem = messageMap.get(userMessageId);
          const assistantMessageItem = messageMap.get(assistantMessageId);

          if (!userMessageItem || !assistantMessageItem) {
            throw new Error('Failed to create user and assistant messages');
          }

          return { assistantMessage: assistantMessageItem, userMessage: userMessageItem };
        }),
      {
        assistantFileCount: assistantMessage.files?.length ?? 0,
        hasTopicId: topicIds.length > 0,
        userFileCount: userMessage.files?.length ?? 0,
      },
    );
  };

  batchCreate = async (newMessages: DBMessageItem[]) => {
    const messagesToInsert = newMessages.map((m) =>
      buildWorkspacePayload(
        { userId: this.userId, workspaceId: this.workspaceId },
        // TODO: need a better way to handle this
        { ...m, role: m.role as any },
      ),
    );

    return this.db.transaction(async (trx) => {
      const prepared = await Promise.all(
        messagesToInsert.map(async (message) => ({
          message,
          attachments: message.attachments
            ? await this.prepareAttachments(trx, message.attachments)
            : undefined,
        })),
      );
      const result = await trx.insert(messages).values(
        prepared.map(({ message, attachments }) => ({
          ...message,
          ...(attachments && { attachments: attachments.envelope }),
        })),
      );
      const links = prepared.flatMap(({ message, attachments }) =>
        (attachments?.ids ?? []).map((fileId) => ({
          fileId,
          messageId: message.id,
          userId: this.userId,
          workspaceId: this.workspaceId ?? null,
        })),
      );
      if (links.length) await trx.insert(messagesFiles).values(links);
      return result;
    });
  };

  createMessageQuery = async (params: NewMessageQueryParams) => {
    const result = await this.db
      .insert(messageQueries)
      .values({ ...params, userId: this.userId, workspaceId: this.workspaceId ?? null })
      .returning();

    return result[0];
  };
  // **************** Update *************** //

  update = async (
    id: string,
    { imageList, attachments, metadata, usage, ...message }: Partial<UpdateMessageParams>,
    timing?: ModelTimingContext,
  ): Promise<{ success: boolean }> => {
    // Promote token usage into the dedicated `usage` column. Prefer a top-level
    // `usage` payload, falling back to `metadata.usage` so existing writers
    // (Gateway / hetero-agent executors) keep populating the column without
    // changes. `metadata.usage` is still written for backward-compatible reads.
    const usageToWrite = usage ?? (metadata as { usage?: ModelUsage } | undefined)?.usage;
    // Keep `metadata.usage` dual-written even when usage arrives as a top-level
    // param (with no metadata payload) — legacy readers / rollback paths still
    // consume it during the transition. Folding the resolved usage into the
    // patch also keeps it consistent with the column when both are sent.
    const metadataPatch =
      metadata || usageToWrite
        ? { ...callerOwnedMetadata(metadata), ...(usageToWrite && { usage: usageToWrite }) }
        : undefined;
    try {
      await runTimedStage(
        timing,
        'db.message.update.transaction',
        () =>
          this.db.transaction(async (trx) => {
            let preparedAttachments:
              | Awaited<ReturnType<typeof this.prepareAttachments>>
              | undefined;
            if (attachments !== undefined || imageList !== undefined) {
              const [existing] = await trx
                .select({ attachments: messages.attachments })
                .from(messages)
                .where(and(eq(messages.id, id), this.ownership()))
                .for('update');
              if (!existing) throw new Error('Message not found');
              const envelope =
                attachments !== undefined
                  ? attachments
                  : {
                      schemaVersion: 1 as const,
                      items: normalizeMessageAttachments({
                        attachments: existing.attachments,
                      }).filter((item) => item.source === 'local'),
                    };
              preparedAttachments = await this.prepareAttachments(
                trx,
                envelope,
                imageList?.map((file) => file.id),
              );
              await trx
                .delete(messagesFiles)
                .where(and(eq(messagesFiles.messageId, id), this.filesOwnership()));
              if (preparedAttachments.ids.length)
                await trx.insert(messagesFiles).values(
                  preparedAttachments.ids.map((fileId) => ({
                    fileId,
                    messageId: id,
                    userId: this.userId,
                    workspaceId: this.workspaceId ?? null,
                  })),
                );
            }

            // 2. Handle metadata merge if there's a metadata payload or a
            // top-level usage to fold back into `metadata.usage`.
            let mergedMetadata: Record<string, any> | undefined;
            if (metadataPatch) {
              const existingMessage = await runTimedStage(
                timing,
                'db.message.update.metadata.select',
                () => this.selectMessageMetadataForUpdate(trx, id),
              );
              mergedMetadata = merge(existingMessage?.metadata || {}, metadataPatch);
            }

            const [updated] = await runTimedStage(
              timing,
              'db.message.update.messages.update',
              () =>
                trx
                  .update(messages)
                  .set({
                    ...message,
                    ...(preparedAttachments && { attachments: preparedAttachments.envelope }),
                    ...(mergedMetadata && { metadata: mergedMetadata }),
                    ...(usageToWrite && { usage: usageToWrite }),
                  })
                  .where(and(eq(messages.id, id), this.ownership()))
                  .returning({ topicId: messages.topicId }),
              { hasMetadata: !!metadataPatch, valueKeys: Object.keys(message) },
            );

            if (
              updated?.topicId && // When this write carries token usage (assistant finalize / hetero
              // step), recompute the topic's denormalized usage rollup from its
              // messages. Gated on the *incoming* payload so streaming
              // content-only updates don't trigger needless recomputes.
              usageToWrite
            ) {
              await runTimedStage(
                timing,
                'db.message.update.topic.recomputeUsage',
                () => recomputeTopicUsage(trx, this.userId, updated.topicId!, this.workspaceId),
                { topicCount: 1 },
              );
            }
          }),
        {
          hasImageList: imageList !== undefined,
          hasMetadata: !!metadataPatch,
          valueKeys: Object.keys(message),
        },
      );

      return { success: true };
    } catch (error) {
      console.error('Update message error:', error);
      return { success: false };
    }
  };

  updateMetadata = async (id: string, metadata: Record<string, any>) => {
    return this.db.transaction(async (trx) => {
      const item = await this.selectMessageMetadataForUpdate(trx, id);

      if (!item) return;

      const mergedMetadata = merge(item.metadata || {}, callerOwnedMetadata(metadata));
      // Keep the dedicated `usage` column in sync when the merged metadata carries
      // token usage, preferring it over the existing column value.
      const usageToWrite = (metadata as { usage?: ModelUsage } | undefined)?.usage;
      const branchSelectionOnly =
        Object.keys(metadata).length === 1 && 'activeBranchIndex' in metadata;

      return trx
        .update(messages)
        .set({
          metadata: mergedMetadata,
          ...(branchSelectionOnly && { updatedAt: sql`${messages.updatedAt}` }),
          ...(usageToWrite && { usage: usageToWrite }),
        })
        .where(and(eq(messages.id, id), this.ownership()));
    });
  };

  updatePluginState = async (id: string, state: Record<string, any>): Promise<void> => {
    const item = await this.db.query.messagePlugins.findFirst({
      where: and(eq(messagePlugins.id, id), this.pluginsOwnership()),
    });
    if (!item) throw new Error('Plugin not found');

    await this.db
      .update(messagePlugins)
      .set({ state: merge(item.state || {}, state) })
      .where(and(eq(messagePlugins.id, id), this.pluginsOwnership()));
  };

  updateMessagePlugin = async (id: string, value: Partial<MessagePluginItem>) => {
    return this.db.transaction(async (tx) => {
      await tx
        .update(messages)
        .set({ updatedAt: new Date() })
        .where(and(eq(messages.id, id), this.ownership()));

      const scope = and(eq(messagePlugins.id, id), this.pluginsOwnership());
      const item = await tx.query.messagePlugins.findFirst({ where: scope });
      if (!item) throw new Error('Plugin not found');

      return tx.update(messagePlugins).set(value).where(scope);
    });
  };

  /**
   * Fetch the `message_plugins` row associated with a tool message. Tool-call
   * metadata (identifier / apiName / arguments / type / toolCallId /
   * intervention) lives on this row, not on the `messages` row returned by
   * {@link findById}.
   *
   * Returns `undefined` when the message has no plugin row. Normalizes the
   * DB row (nullable columns) into the optional-field shape of
   * {@link MessagePluginItem} so callers don't need to juggle `null` vs
   * `undefined`.
   */
  findMessagePlugin = async (messageId: string): Promise<MessagePluginItem | undefined> => {
    const row = await this.db.query.messagePlugins.findFirst({
      where: and(eq(messagePlugins.id, messageId), this.pluginsOwnership()),
    });
    if (!row) return undefined;
    return {
      apiName: row.apiName ?? undefined,
      arguments: row.arguments ?? undefined,
      clientId: row.clientId ?? undefined,
      error: row.error ?? undefined,
      id: row.id,
      identifier: row.identifier ?? undefined,
      intervention: row.intervention ?? undefined,
      state: row.state ?? undefined,
      toolCallId: row.toolCallId ?? undefined,
      type: row.type ?? 'default',
      userId: row.userId,
    };
  };

  /**
   * List tool/plugin rows for a topic in stable first-seen order.
   *
   * This is used by onboarding analytics to reconstruct successful assistant
   * creation results before the topic is moved into inbox.
   */
  listMessagePluginsByTopic = async (topicId: string): Promise<MessagePluginItem[]> => {
    const rows = await this.db
      .select({
        apiName: messagePlugins.apiName,
        arguments: messagePlugins.arguments,
        clientId: messagePlugins.clientId,
        error: messagePlugins.error,
        id: messagePlugins.id,
        identifier: messagePlugins.identifier,
        intervention: messagePlugins.intervention,
        state: messagePlugins.state,
        toolCallId: messagePlugins.toolCallId,
        type: messagePlugins.type,
        userId: messagePlugins.userId,
      })
      .from(messagePlugins)
      .innerJoin(messages, eq(messagePlugins.id, messages.id))
      .where(and(eq(messages.topicId, topicId), this.ownership(), this.pluginsOwnership()))
      .orderBy(asc(messages.createdAt), asc(messages.id));

    return rows.map((row) => ({
      apiName: row.apiName ?? undefined,
      arguments: row.arguments ?? undefined,
      clientId: row.clientId ?? undefined,
      error: row.error ?? undefined,
      id: row.id,
      identifier: row.identifier ?? undefined,
      intervention: row.intervention ?? undefined,
      state: row.state ?? undefined,
      toolCallId: row.toolCallId ?? undefined,
      type: row.type ?? 'default',
      userId: row.userId,
    }));
  };

  /**
   * Update tool message with content, metadata, pluginState, and pluginError in a single transaction
   * This prevents race conditions when updating multiple fields
   */
  updateToolMessage = async (
    id: string,
    params: {
      content?: string;
      intervention?: MessagePluginItem['intervention'];
      metadata?: Record<string, any>;
      pluginError?: any;
      pluginState?: Record<string, any>;
    },
  ): Promise<{ success: boolean }> => {
    const { content, intervention, metadata, pluginState, pluginError } = params;

    try {
      await this.db.transaction(async (trx) => {
        // Update messages table (content, metadata)
        if (content !== undefined || metadata !== undefined) {
          const messageUpdateData: Record<string, any> = {};

          if (content !== undefined) {
            messageUpdateData.content = content;
          }

          if (metadata !== undefined) {
            // Need to merge with existing metadata
            const existingMessage = await this.selectMessageMetadataForUpdate(trx, id);
            messageUpdateData.metadata = merge(
              existingMessage?.metadata || {},
              callerOwnedMetadata(metadata),
            );
          }

          if (Object.keys(messageUpdateData).length > 0) {
            await trx
              .update(messages)
              .set(messageUpdateData)
              .where(and(eq(messages.id, id), this.ownership()));
          }
        }

        // Update messagePlugins table (pluginState, pluginError)
        if (intervention !== undefined || pluginState !== undefined || pluginError !== undefined) {
          const pluginItem = await trx.query.messagePlugins.findFirst({
            where: and(eq(messagePlugins.id, id), this.pluginsOwnership()),
          });

          if (intervention !== undefined && !pluginItem) throw new Error('Plugin not found');
          if (pluginItem) {
            const pluginUpdateData: Pick<MessagePluginItem, 'error' | 'intervention' | 'state'> =
              {};
            if (intervention !== undefined) pluginUpdateData.intervention = intervention;

            if (pluginState !== undefined) {
              pluginUpdateData.state = merge(pluginItem.state || {}, pluginState);
            }

            if (pluginError !== undefined) {
              pluginUpdateData.error = pluginError;
            }

            if (Object.keys(pluginUpdateData).length > 0) {
              await trx
                .update(messagePlugins)
                .set(pluginUpdateData)
                .where(and(eq(messagePlugins.id, id), this.pluginsOwnership()));
            }
          }
        }
      });

      return { success: true };
    } catch (error) {
      console.error('Update tool message error:', error);
      return { success: false };
    }
  };

  /**
   * Update tool arguments by toolCallId - updates both tool message plugin.arguments
   * and parent assistant message tools[].arguments in a single transaction
   *
   * This method uses toolCallId (the stable identifier from AI response) instead of
   * tool message ID, which allows updating arguments even when the tool message
   * hasn't been persisted yet (e.g., during intervention pending state).
   *
   * @param toolCallId - The tool call ID (stable identifier from AI response)
   * @param args - The new arguments string (already stringified JSON)
   */
  updateToolArguments = async (toolCallId: string, args: string): Promise<{ success: boolean }> => {
    try {
      await this.db.transaction(async (trx) => {
        // 1. Find tool plugin and tool message with parentId in one query
        const [toolResult] = await trx
          .select({
            parentId: messages.parentId,
            toolPluginId: messagePlugins.id,
          })
          .from(messagePlugins)
          .innerJoin(messages, eq(messages.id, messagePlugins.id))
          .where(and(eq(messagePlugins.toolCallId, toolCallId), this.ownership()))
          .limit(1);

        if (!toolResult?.parentId) {
          throw new Error(`No tool message found with toolCallId: ${toolCallId}`);
        }

        // 2. Get parent assistant message's tools
        const [parentMessage] = await trx
          .select({ id: messages.id, tools: messages.tools })
          .from(messages)
          .where(and(eq(messages.id, toolResult.parentId), this.ownership()))
          .limit(1);

        if (!parentMessage?.tools) {
          throw new Error(`No parent assistant message found for toolCallId: ${toolCallId}`);
        }

        const parentTools = parentMessage.tools as ChatToolPayload[];

        // 3. Update the parent assistant message's tools[].arguments
        const updatedTools = parentTools.map((tool) => {
          if (tool.id === toolCallId) {
            return { ...tool, arguments: args };
          }
          return tool;
        });

        // Execute both updates in parallel
        await Promise.all([
          // Update tool plugin arguments
          trx
            .update(messagePlugins)
            .set({ arguments: args })
            .where(and(eq(messagePlugins.id, toolResult.toolPluginId), this.pluginsOwnership())),
          // Update parent assistant message's tools
          trx
            .update(messages)
            .set({ tools: updatedTools })
            .where(and(eq(messages.id, parentMessage.id), this.ownership())),
        ]);
      });

      return { success: true };
    } catch (error) {
      console.error('Update tool arguments error:', error);
      return { success: false };
    }
  };

  /**
   * Id of the most recently-created main-agent `role:'tool'` message under an
   * assistant message, or `undefined` when the assistant produced no tools.
   *
   * Heterogeneous step boundaries chain the next assistant off the previous
   * step's final tool message (the wire is `asst → tool → … → asst → tool`).
   * The persistence handler normally derives that anchor from its in-memory
   * tool state, but on a warm replica that did NOT drain the prior step's
   * `tools_calling` (or before the assistant's `tools[]` JSONB has its
   * `result_msg_id` backfilled) that state is empty — so it falls back here.
   *
   * The `role:'tool'` rows are the authoritative anchor: they are created
   * (Phase 2) with `parentId` = their step's assistant, earlier than and
   * independent of the JSONB mirror's `result_msg_id` backfill (Phase 3).
   * `threadId IS NULL` excludes subagent tool rows, which live on their own
   * thread and must not anchor the main-agent wire.
   */
  getLastChildToolMessageId = async (assistantMessageId: string): Promise<string | undefined> => {
    const [row] = await this.db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.parentId, assistantMessageId),
          eq(messages.role, 'tool'),
          isNull(messages.threadId),
          this.ownership(),
        ),
      )
      .orderBy(desc(messages.createdAt))
      .limit(1);

    return row?.id;
  };

  /**
   * Latest main-thread (`threadId IS NULL`) tool message in a topic created on
   * or after `sinceMessageId`. The hetero persistence handler passes the running
   * operation's seed assistant as `sinceMessageId`, so the `createdAt` floor
   * scopes the lookup to that run (a topic runs at most one operation at a time)
   * and the chain anchor stays correct even when the in-memory current-assistant
   * pointer has regressed on a cold replica.
   */
  getLastMainThreadToolMessageIdSince = async (
    topicId: string,
    sinceMessageId: string,
  ): Promise<string | undefined> => {
    const [seed] = await this.db
      .select({ createdAt: messages.createdAt })
      .from(messages)
      .where(and(eq(messages.id, sinceMessageId), this.ownership()))
      .limit(1);

    if (!seed?.createdAt) return undefined;

    const [row] = await this.db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.topicId, topicId),
          eq(messages.role, 'tool'),
          isNull(messages.threadId),
          gte(messages.createdAt, seed.createdAt),
          this.ownership(),
        ),
      )
      .orderBy(desc(messages.createdAt))
      .limit(1);

    return row?.id;
  };

  updateTranslate = async (id: string, translate: Partial<ChatTranslate>) => {
    const result = await this.db.query.messageTranslates.findFirst({
      where: and(eq(messageTranslates.id, id), this.translatesOwnership()),
    });

    // If the message does not exist in the translate table, insert it
    if (!result) {
      return this.db.insert(messageTranslates).values({
        ...translate,
        id,
        userId: this.userId,
        workspaceId: this.workspaceId ?? null,
      });
    }

    // or just update the existing one
    return this.db
      .update(messageTranslates)
      .set(translate)
      .where(and(eq(messageTranslates.id, id), this.translatesOwnership()));
  };

  updateTTS = async (id: string, tts: Partial<ChatTTS>) => {
    const result = await this.db.query.messageTTS.findFirst({
      where: and(eq(messageTTS.id, id), this.ttsOwnership()),
    });

    // If the message does not exist in the translate table, insert it
    if (!result) {
      return this.db.insert(messageTTS).values({
        contentMd5: tts.contentMd5,
        fileId: tts.file,
        id,
        userId: this.userId,
        voice: tts.voice,
        workspaceId: this.workspaceId ?? null,
      });
    }

    // or just update the existing one
    return this.db
      .update(messageTTS)
      .set({ contentMd5: tts.contentMd5, fileId: tts.file, voice: tts.voice })
      .where(and(eq(messageTTS.id, id), this.ttsOwnership()));
  };

  async updateMessageRAG(id: string, { ragQueryId, fileChunks }: UpdateMessageRAGParams) {
    return this.db.insert(messageQueryChunks).values(
      fileChunks.map((chunk) => ({
        chunkId: chunk.id,
        messageId: id,
        queryId: ragQueryId,
        similarity: chunk.similarity?.toString(),
        userId: this.userId,
        workspaceId: this.workspaceId ?? null,
      })),
    );
  }

  // **************** Delete *************** //

  deleteMessage = async (id: string) => {
    return this.db.transaction(async (tx) => {
      // 1. Query the complete information of the message to be deleted
      const message = await tx
        .select()
        .from(messages)
        .where(and(eq(messages.id, id), this.ownership()))
        .limit(1);

      // If the message to be deleted is not found, return directly
      if (message.length === 0) return;

      // 2. Update child messages' parentId to the current message's parentId
      // This preserves the tree structure when deleting a node
      await tx
        .update(messages)
        .set({ parentId: message[0].parentId })
        .where(and(eq(messages.parentId, id), this.ownership()));

      // 3. Check if the message contains tools
      const toolCallIds = (message[0].tools as ChatToolPayload[])
        ?.map((tool) => tool.id)
        .filter(Boolean);

      let relatedMessageIds: string[] = [];

      if (toolCallIds?.length > 0) {
        // 4. If the message contains tools, query all associated message ids
        const res = await tx
          .select({ id: messagePlugins.id })
          .from(messagePlugins)
          .where(inArray(messagePlugins.toolCallId, toolCallIds));

        relatedMessageIds = res.map((row) => row.id);
      }

      // 5. Merge the list of message ids to be deleted
      const messageIdsToDelete = [id, ...relatedMessageIds];

      // 6. Delete all related messages
      await tx
        .delete(messages)
        .where(and(this.ownership(), inArray(messages.id, messageIdsToDelete)));

      // 7. Keep the topic's usage rollup in sync (pure derived — a removed
      // assistant message must drop out of the topic totals).
      if (message[0].topicId) {
        await recomputeTopicUsage(tx, this.userId, message[0].topicId, this.workspaceId);
      }
    });
  };

  deleteMessages = async (ids: string[]) => {
    if (ids.length === 0) return;

    return this.db.transaction(async (tx) => {
      // 1. Query all messages to be deleted with their parentId
      const toDelete = await tx
        .select({ id: messages.id, parentId: messages.parentId, topicId: messages.topicId })
        .from(messages)
        .where(and(this.ownership(), inArray(messages.id, ids)));

      if (toDelete.length === 0) return;

      // 2. Build id -> parentId map and deleteSet
      const parentMap = new Map<string, string | null>();
      const deleteSet = new Set<string>();
      for (const msg of toDelete) {
        parentMap.set(msg.id, msg.parentId);
        deleteSet.add(msg.id);
      }

      // 3. Find the final ancestor for each deleted message (first ancestor not in deleteSet)
      const finalAncestorMap = new Map<string, string | null>();

      const findFinalAncestor = (id: string): string | null => {
        if (finalAncestorMap.has(id)) return finalAncestorMap.get(id)!;

        const parentId = parentMap.get(id);
        if (parentId === null || parentId === undefined) {
          finalAncestorMap.set(id, null);
          return null;
        }

        if (!deleteSet.has(parentId)) {
          // Parent is not being deleted, it's the final ancestor
          finalAncestorMap.set(id, parentId);
          return parentId;
        }

        // Parent is also being deleted, recursively find its ancestor
        const ancestor = findFinalAncestor(parentId);
        finalAncestorMap.set(id, ancestor);
        return ancestor;
      };

      for (const id of deleteSet) {
        findFinalAncestor(id);
      }

      // 4. Query child messages whose parentId points to messages being deleted
      const children = await tx
        .select({ id: messages.id, parentId: messages.parentId })
        .from(messages)
        .where(
          and(this.ownership(), inArray(messages.parentId, ids), not(inArray(messages.id, ids))),
        );

      // 5. Update each child's parentId to the final ancestor
      for (const child of children) {
        const newParentId = finalAncestorMap.get(child.parentId!) ?? null;
        await tx
          .update(messages)
          .set({ parentId: newParentId })
          .where(and(eq(messages.id, child.id), this.ownership()));
      }

      // 6. Delete the messages
      await tx.delete(messages).where(and(this.ownership(), inArray(messages.id, ids)));

      // 7. Recompute the usage rollup for every affected topic (pure derived).
      const affectedTopicIds = [
        ...new Set(toDelete.map((m) => m.topicId).filter(Boolean) as string[]),
      ];
      for (const topicId of affectedTopicIds) {
        await recomputeTopicUsage(tx, this.userId, topicId, this.workspaceId);
      }
    });
  };

  /**
   * Add files to a message by inserting records into messagesFiles table
   * This associates existing files with a message for display in fileList/imageList/videoList
   */
  addFiles = async (messageId: string, fileIds: string[]): Promise<{ success: boolean }> => {
    if (fileIds.length === 0) return { success: true };

    try {
      await this.db.transaction(async (trx) => {
        const [message] = await trx
          .select({ attachments: messages.attachments })
          .from(messages)
          .where(and(eq(messages.id, messageId), this.ownership()))
          .for('update');
        if (!message) throw new Error('Message not found');
        const oldLinks = await trx
          .select({ id: messagesFiles.fileId })
          .from(messagesFiles)
          .where(and(eq(messagesFiles.messageId, messageId), this.filesOwnership()));
        const prepared = await this.prepareAttachments(trx, message.attachments, [
          ...oldLinks.map((link) => link.id),
          ...fileIds,
        ]);
        await trx
          .insert(messagesFiles)
          .values(
            prepared.ids.map((fileId) => ({
              fileId,
              messageId,
              userId: this.userId,
              workspaceId: this.workspaceId ?? null,
            })),
          )
          .onConflictDoNothing();
        await trx
          .update(messages)
          .set({ attachments: prepared.envelope })
          .where(and(eq(messages.id, messageId), this.ownership()));
      });
      return { success: true };
    } catch (error) {
      console.error('Add files to message error:', error);
      return { success: false };
    }
  };

  deleteMessageTranslate = async (id: string) =>
    this.db
      .delete(messageTranslates)
      .where(and(eq(messageTranslates.id, id), this.translatesOwnership()));

  deleteMessageTTS = async (id: string) =>
    this.db.delete(messageTTS).where(and(eq(messageTTS.id, id), this.ttsOwnership()));

  deleteMessageQuery = async (id: string) =>
    this.db
      .delete(messageQueries)
      .where(
        and(
          eq(messageQueries.id, id),
          buildWorkspaceWhere(
            { userId: this.userId, workspaceId: this.workspaceId },
            messageQueries,
          ),
        ),
      );

  deleteMessagesBySession = async (
    sessionId?: string | null,
    topicId?: string | null,
    groupId?: string | null,
  ) =>
    this.db
      .delete(messages)
      .where(
        and(
          this.ownership(),
          this.matchSession(sessionId),
          this.matchTopic(topicId),
          this.matchGroup(groupId),
        ),
      );

  deleteAllMessages = async () => {
    return this.db.delete(messages).where(and(this.ownership()));
  };

  /**
   * Deletes multiple messages based on the agentId.
   * This will delete messages that have either:
   * 1. Direct agentId match (new data)
   * 2. SessionId match via agentsToSessions lookup (legacy data)
   */
  batchDeleteByAgentId = async (agentId: string) => {
    // Get the associated sessionId for backward compatibility with legacy data
    const agentSession = await this.db
      .select({ sessionId: agentsToSessions.sessionId })
      .from(agentsToSessions)
      .where(and(eq(agentsToSessions.agentId, agentId), this.agentsToSessionsOwnership()))
      .limit(1);

    const associatedSessionId = agentSession[0]?.sessionId;

    // Build condition to match both new (agentId) and legacy (sessionId) data
    const agentCondition = associatedSessionId
      ? or(eq(messages.agentId, agentId), eq(messages.sessionId, associatedSessionId))
      : eq(messages.agentId, agentId);

    return this.db.delete(messages).where(and(this.ownership(), agentCondition));
  };

  // **************** Helper *************** //

  // 18-char hash (was 14): widen the message id space — the coordinator-driven
  // hetero subagent flow allocates many ids per run, and a few extra chars keep
  // collision odds negligible at that volume.
  private genId = () => idGenerator('messages', 18);

  private matchSession = (sessionId?: string | null) => {
    if (sessionId === INBOX_SESSION_ID) return isNull(messages.sessionId);

    return sessionId ? eq(messages.sessionId, sessionId) : isNull(messages.sessionId);
  };

  private matchTopic = (topicId?: string | null) =>
    topicId ? eq(messages.topicId, topicId) : isNull(messages.topicId);

  private matchGroup = (groupId?: string | null) =>
    groupId ? eq(messages.groupId, groupId) : isNull(messages.groupId);

  private matchThread = (threadId?: string | null) => {
    if (!!threadId) return eq(messages.threadId, threadId);
    return isNull(messages.threadId);
  };

  /**
   * Check which user IDs from the given list have at least one message.
   */
  static checkUsersHaveMessages = async (
    db: LobeChatDatabase,
    userIds: string[],
  ): Promise<Set<string>> => {
    if (userIds.length === 0) return new Set();
    const result = await db
      .select({ userId: messages.userId })
      .from(messages)
      .where(inArray(messages.userId, userIds))
      .groupBy(messages.userId);
    return new Set(result.map((r) => r.userId));
  };
}

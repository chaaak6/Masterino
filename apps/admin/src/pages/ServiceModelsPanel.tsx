import { trpc } from '@admin/lib/trpc';
import {
  DEFAULT_MANAGED_SERVICE_MODELS,
  type ManagedServiceModel,
  type ManagedServiceModelKey,
  managedServiceModelKeys,
  type ManagedServiceModelOverrides,
} from '@lobechat/types';
import { Button, Select, Switch, toast } from '@lobehub/ui/base-ui';
import { Alert, Card, Input, InputNumber, Skeleton, Space, Typography } from 'antd';
import { useState } from 'react';

const labels: Record<ManagedServiceModelKey, string> = {
  followUpAction: '跟进建议',
  historyCompress: '会话历史压缩',
  inputCompletion: '输入建议',
  memoryAnalysisAgentConfig: '记忆分析',
  promptRewrite: '提示词改写',
  userMemoryPersonaWriter: '记忆画像写入',
};

export default function ServiceModelsPanel({ userId }: { userId?: string }) {
  const config = trpc.modelCatalog.serviceModels.useQuery({ userId });
  const discover = trpc.modelCatalog.discover.useQuery(
    { serviceOnly: true, userId },
    {
      refetchOnWindowFocus: true,
      retry: 1,
    },
  );
  const catalog = trpc.modelCatalog.list.useQuery(undefined, { refetchOnWindowFocus: true });
  const utils = trpc.useUtils();
  const publish = trpc.modelCatalog.publishServiceModels.useMutation({
    onError: async (error, { userId }) => {
      if (error.data?.code === 'CONFLICT') {
        await utils.modelCatalog.serviceModels.invalidate({ userId });
        toast.error('配置已更新，请核对最新版本后重新发布。');
        return;
      }
      toast.error(error.message);
    },
    onSuccess: async () => {
      await utils.modelCatalog.serviceModels.invalidate();
      toast.success('已发布功能模型');
    },
  });

  const settings = config.data;
  const version = userId ? settings?.user : settings?.global;
  const descriptions = new Map(
    catalog.data?.records.map((record) => [record.modelId, record.published?.displayName]),
  );
  const loading =
    (discover.isLoading && !discover.isFetched) || (catalog.isLoading && !catalog.isFetched);
  const unavailable =
    discover.isError || catalog.isError || discover.isLoading || catalog.isLoading;
  const options = (unavailable ? [] : (discover.data ?? [])).map((id) => ({
    label: descriptions.get(id) ? `${descriptions.get(id)} · ${id}` : id,
    value: id,
  }));

  return (
    <Space orientation="vertical" style={{ width: '100%' }}>
      <Typography.Text>
        {userId
          ? '单独指定只影响该用户的对应功能。关闭单独指定并发布后，恢复使用「模型管理和同步 → 客户端功能模型」的统一配置。'
          : '发布后对所有用户生效。管理员在「用户 → 功能模型」单独指定的功能除外。不会更改聊天主模型。'}
      </Typography.Text>
      {(config.isLoading || loading) && <Skeleton active />}
      {unavailable && !loading ? (
        <Alert
          type="warning"
          action={
            <Button
              onClick={() => {
                if (discover.isError) void discover.refetch();
                if (catalog.isError) void catalog.refetch();
              }}
            >
              重试
            </Button>
          }
          message={
            userId
              ? '暂时无法获取该用户的授权模型。请检查账号绑定及模型权限。仍可关闭单独指定。'
              : '暂时无法获取模型目录，请稍后重试。'
          }
        />
      ) : discover.data && catalog.data && !options.length ? (
        <Alert
          message={userId ? '该用户暂无可用模型。仍可关闭单独指定。' : '模型目录暂无可用模型。'}
          type="warning"
        />
      ) : null}
      {config.error && <Alert message={config.error.message} type="error" />}
      {settings && version && !loading && (
        <AssignmentEditor
          active={Object.keys(version.assignments).length > 0}
          hasGlobal={Object.keys(settings.global.assignments).length > 0}
          initial={userId ? version.assignments : settings.effective}
          key={`${userId ?? 'global'}:${settings.revision}`}
          options={options}
          pending={publish.isPending}
          previous={version.previous && normalizeAssignments(version.previous)}
          revision={version.revision}
          scoped={!!userId}
          unavailable={unavailable}
          inherited={{
            ...DEFAULT_MANAGED_SERVICE_MODELS,
            ...normalizeAssignments(settings.global.assignments),
          }}
          onPublish={(assignments, reason) =>
            publish.mutate({
              assignments,
              expectedRevision: version.revision,
              reason,
              userId,
            })
          }
        />
      )}
    </Space>
  );
}

function normalizeAssignments(input: ManagedServiceModelOverrides) {
  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => [
      key,
      value && value.model === value.fallbackModel ? { ...value, fallbackModel: undefined } : value,
    ]),
  ) as ManagedServiceModelOverrides;
}

function AssignmentEditor({
  active,
  hasGlobal,
  inherited,
  initial,
  onPublish,
  options,
  pending,
  previous,
  revision,
  scoped,
  unavailable,
}: {
  active: boolean;
  hasGlobal: boolean;
  inherited: Record<ManagedServiceModelKey, ManagedServiceModel>;
  initial: ManagedServiceModelOverrides;
  onPublish: (assignments: ManagedServiceModelOverrides, reason: string) => void;
  options: { label: string; value: string }[];
  pending: boolean;
  previous?: ManagedServiceModelOverrides;
  revision: number;
  scoped: boolean;
  unavailable: boolean;
}) {
  const [draft, setDraft] = useState(() => normalizeAssignments(initial));
  const [reason, setReason] = useState('');
  const update = (key: ManagedServiceModelKey, patch: Partial<ManagedServiceModel>) => {
    setDraft((current) =>
      normalizeAssignments({
        ...current,
        [key]: { ...(current[key] ?? inherited[key]), ...patch },
      }),
    );
  };
  const canPublish = (assignments: ManagedServiceModelOverrides) =>
    Object.values(assignments).every(
      (entry) =>
        !entry ||
        ('enabled' in entry && !entry.enabled) ||
        [entry.model, entry.fallbackModel].every(
          (id) => !id || options.some((item) => item.value === id),
        ),
    );
  const status = scoped ? (active ? '已单独指定' : '无单独指定') : active ? '已发布' : '未启用';
  return (
    <Space orientation="vertical" style={{ width: '100%' }}>
      <Typography.Text>
        {revision || active ? `${status} · 版本 ${revision}` : scoped ? '无单独指定' : '待首次发布'}
      </Typography.Text>
      {!hasGlobal && (!scoped || Object.keys(draft).length === 0) && (
        <Typography.Text type="secondary">
          尚未启用统一配置。发布前，未单独指定的账号仍使用原有设置。
        </Typography.Text>
      )}
      {managedServiceModelKeys.map((key) => {
        const selected: ManagedServiceModel = draft[key] ?? inherited[key];
        const values: Array<{ disabled?: boolean; label: string; value: string }> = [...options];
        for (const id of [selected.model, selected.fallbackModel]) {
          if (id && !values.some((item) => item.value === id))
            values.push({
              disabled: true,
              label: `${id}（${unavailable ? '未核实' : '不可用'}）`,
              value: id,
            });
        }
        const disabled = pending || (scoped && !draft[key]);
        return (
          <Card key={key} size="small" title={labels[key]}>
            <Space wrap>
              {scoped && (
                <Space size={6}>
                  <Typography.Text>单独指定</Typography.Text>
                  <Switch
                    aria-label={`${labels[key]}单独指定`}
                    checked={!!draft[key]}
                    disabled={pending || (!draft[key] && !options.length)}
                    onChange={(checked) => {
                      if (checked) update(key, {});
                      else setDraft(({ [key]: _, ...rest }) => rest);
                    }}
                  />
                </Space>
              )}
              <Typography.Text>主模型</Typography.Text>
              <Select
                aria-label={`${labels[key]}模型`}
                disabled={disabled || unavailable}
                options={values}
                value={selected.model}
                onChange={(value) => {
                  if (typeof value === 'string') update(key, { model: value });
                }}
              />
              <Typography.Text>备用模型</Typography.Text>
              <Select
                aria-label={`${labels[key]}备用模型`}
                disabled={disabled || unavailable}
                value={selected.fallbackModel ?? ''}
                options={[
                  { label: '未设置备用模型', value: '' },
                  ...values.filter(({ value }) => value !== selected.model),
                ]}
                onChange={(value) =>
                  update(key, {
                    fallbackModel: typeof value === 'string' && value ? value : undefined,
                  })
                }
              />
              {key === 'memoryAnalysisAgentConfig' || key === 'userMemoryPersonaWriter' ? (
                <InputNumber
                  aria-label={`${labels[key]}上下文限制`}
                  disabled={disabled}
                  max={10_000_000}
                  min={1}
                  placeholder="上下文限制"
                  precision={0}
                  value={selected.contextLimit}
                  onChange={(value) => update(key, { contextLimit: value ?? undefined })}
                />
              ) : (
                'enabled' in selected && (
                  <Space size={6}>
                    <Typography.Text>启用</Typography.Text>
                    <Switch
                      aria-label={`${labels[key]}启用`}
                      checked={selected.enabled}
                      disabled={disabled}
                      onChange={(enabled) => update(key, { enabled })}
                    />
                  </Space>
                )
              )}
            </Space>
          </Card>
        );
      })}
      {!unavailable && !canPublish(draft) && (
        <Alert message="请更换不可用的主模型或备用模型后发布。" type="warning" />
      )}
      <Input
        aria-label="发布原因"
        placeholder="发布原因"
        value={reason}
        onChange={(event) => setReason(event.target.value)}
      />
      <Space>
        <Button
          disabled={!reason.trim() || pending || !canPublish(draft)}
          type="primary"
          onClick={() => onPublish(draft, reason.trim())}
        >
          发布
        </Button>
        {previous && (
          <Button
            disabled={!reason.trim() || pending || !canPublish(previous)}
            onClick={() => onPublish(previous, reason.trim())}
          >
            回滚上一版
          </Button>
        )}
      </Space>
    </Space>
  );
}

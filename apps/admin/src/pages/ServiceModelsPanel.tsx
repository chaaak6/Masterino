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

export default function ServiceModelsPanel() {
  const [userId, setUserId] = useState<string>();
  const [query, setQuery] = useState('');
  const users = trpc.admin.listServiceModelUsers.useQuery({
    page: 1,
    pageSize: 20,
    q: query || undefined,
  });
  const config = trpc.modelCatalog.serviceModels.useQuery({ userId });
  const discover = trpc.modelCatalog.discover.useQuery(undefined, { retry: false });
  const catalog = trpc.modelCatalog.list.useQuery();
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
    onSuccess: async (_result, { userId }) => {
      await utils.modelCatalog.serviceModels.invalidate({ userId });
      toast.success('已发布功能模型');
    },
  });

  const settings = config.data;
  const version = userId ? settings?.user : settings?.global;
  const excluded = new Set([
    ...(catalog.data?.environmentExcludedIds ?? []),
    ...(catalog.data?.settings.availability
      ?.filter(({ retired }) => retired)
      .map(({ modelId }) => modelId) ?? []),
  ]);
  const descriptions = new Map(
    catalog.data?.records.map((record) => [record.modelId, record.published?.displayName]),
  );
  const options = (discover.data ?? [])
    .filter((id) => !excluded.has(id))
    .map((id) => ({
      label: descriptions.get(id) ? `${descriptions.get(id)} · ${id}` : id,
      value: id,
    }));

  return (
    <Space orientation="vertical" style={{ width: '100%' }}>
      <Space wrap>
        <Input
          aria-label="搜索用户"
          placeholder="搜索用户"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <Select
          aria-label="配置范围"
          value={userId ?? 'global'}
          options={[
            { label: '全局配置', value: 'global' },
            ...(users.data?.items ?? []).map((user) => ({
              label: user.name,
              value: user.id,
            })),
            ...(userId && !users.data?.items?.some((user) => user.id === userId)
              ? [{ label: userId, value: userId }]
              : []),
          ]}
          onChange={(value) =>
            setUserId(typeof value === 'string' && value !== 'global' ? value : undefined)
          }
        />
      </Space>
      {users.error && <Alert message="无法搜索用户，请重试。" type="error" />}
      {config.isLoading && <Skeleton active />}
      {config.error && <Alert message={config.error.message} type="error" />}
      {settings && version && (
        <AssignmentEditor
          active={Object.keys(version.assignments).length > 0}
          hasGlobal={Object.keys(settings.global.assignments).length > 0}
          inherited={{ ...DEFAULT_MANAGED_SERVICE_MODELS, ...settings.global.assignments }}
          initial={userId ? version.assignments : settings.effective}
          key={`${userId ?? 'global'}:${settings.revision}`}
          options={options}
          pending={publish.isPending}
          previous={version.previous}
          revision={version.revision}
          scoped={!!userId}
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
}) {
  const [draft, setDraft] = useState(initial);
  const [reason, setReason] = useState('');
  const update = (key: ManagedServiceModelKey, patch: Partial<ManagedServiceModel>) => {
    setDraft((current) => ({
      ...current,
      [key]: { ...inherited[key], ...current[key], ...patch },
    }));
  };
  const status = active ? '已发布' : '未启用';
  return (
    <Space orientation="vertical" style={{ width: '100%' }}>
      <Typography.Text>
        {revision || active ? `${status} · 版本 ${revision}` : '待首次发布'}
      </Typography.Text>
      {scoped && !hasGlobal && Object.keys(draft).length === 0 && (
        <Typography.Text type="secondary">
          全局配置未启用。无用户覆盖时沿用原有用户和助理设置，下方仅展示托管默认值。
        </Typography.Text>
      )}
      {managedServiceModelKeys.map((key) => {
        const selected = draft[key] ?? inherited[key];
        const values: Array<{ disabled?: boolean; label: string; value: string }> = [...options];
        for (const id of [selected.model, selected.fallbackModel]) {
          if (id && !values.some((item) => item.value === id))
            values.push({ disabled: true, label: `${id}（不可用）`, value: id });
        }
        const disabled = pending || (scoped && !draft[key]);
        return (
          <Card key={key} size="small" title={labels[key]}>
            <Space wrap>
              {scoped && (
                <Space size={6}>
                  <Typography.Text>覆盖全局</Typography.Text>
                  <Switch
                    aria-label={`${labels[key]}用户覆盖`}
                    checked={!!draft[key]}
                    disabled={pending}
                    onChange={(checked) => {
                      if (checked) update(key, {});
                      else setDraft(({ [key]: _, ...rest }) => rest);
                    }}
                  />
                </Space>
              )}
              <Select
                aria-label={`${labels[key]}模型`}
                disabled={disabled}
                options={values}
                value={selected.model}
                onChange={(value) => {
                  if (typeof value === 'string') update(key, { model: value });
                }}
              />
              <Select
                aria-label={`${labels[key]}备用模型`}
                disabled={disabled}
                options={[{ label: '未设置备用模型', value: '' }, ...values]}
                value={selected.fallbackModel ?? ''}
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
      <Input
        aria-label="发布原因"
        placeholder="发布原因"
        value={reason}
        onChange={(event) => setReason(event.target.value)}
      />
      <Space>
        <Button
          disabled={!reason.trim() || pending}
          type="primary"
          onClick={() => onPublish(draft, reason.trim())}
        >
          发布
        </Button>
        {previous && (
          <Button
            disabled={!reason.trim() || pending}
            onClick={() => onPublish(previous, reason.trim())}
          >
            回滚上一版
          </Button>
        )}
      </Space>
    </Space>
  );
}

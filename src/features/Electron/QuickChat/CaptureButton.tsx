import { useWatchBroadcast } from '@lobechat/electron-client-ipc';
import { ActionIcon } from '@lobehub/ui';
import { ScanLine } from 'lucide-react';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { message } from '@/components/AntdStaticMethods';
import { useAgentId } from '@/features/ChatInput/hooks/useAgentId';
import { useAttachmentScope } from '@/features/ChatInput/hooks/useAttachmentScope';
import { useChatInputStore } from '@/features/ChatInput/store';
import { usePermission } from '@/hooks/usePermission';
import { useVisualMediaUploadAbility } from '@/hooks/useVisualMediaUploadAbility';
import { useAgentStore } from '@/store/agent';
import { agentByIdSelectors } from '@/store/agent/selectors';
import { useAiInfraStore } from '@/store/aiInfra';
import { useFileStore } from '@/store/file';
import { ensureElectronIpc } from '@/utils/electron/ipc';

const CaptureButton = memo(() => {
  const { t } = useTranslation('chat');
  const agentId = useAgentId();
  const scope = useAttachmentScope();
  const [editor, topicId] = useChatInputStore((s) => [s.editor, s.topicId]);
  const model = useAgentStore(agentByIdSelectors.getAgentModelById(agentId));
  const provider = useAgentStore(agentByIdSelectors.getAgentModelProviderById(agentId));
  const loading = useAgentStore(agentByIdSelectors.isAgentConfigLoadingById(agentId));
  const initialized = useAiInfraStore((s) => s.isInitAiProviderRuntimeState);
  const { canUploadImage } = useVisualMediaUploadAbility(model, provider);
  const { allowed, reason } = usePermission('create_content');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const ready = !!editor && !!agentId && initialized && !loading;
  const disabled = !ready || !allowed || !canUploadImage;
  const title = !allowed
    ? reason
    : canUploadImage
      ? t('quickChat.capture')
      : t('upload.clientMode.visionNotSupported');

  const capture = useCallback(async () => {
    if (disabled) {
      message.warning(title);
      return;
    }
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const bytes = await ensureElectronIpc().windows.captureForQuickChat();
      if (!bytes) return;
      const image = new File([bytes], 'screenshot-' + Date.now() + '.png', { type: 'image/png' });
      await useFileStore.getState().uploadChatFiles([image], agentId, topicId, scope);
      editor?.focus();
    } catch {
      message.error(t('quickChat.captureFailed'));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, [agentId, disabled, editor, scope, t, title, topicId]);

  // A cold launch can receive the menu request before the editor mounts.
  const takeRequest = useCallback(async () => {
    if (!ready) return;
    if (await ensureElectronIpc().windows.takeQuickChatCaptureRequest()) await capture();
  }, [capture, ready]);
  useWatchBroadcast('quickChatCaptureRequested', takeRequest);
  useEffect(() => {
    void takeRequest();
  }, [takeRequest]);
  useEffect(() => {
    const focus = () => editor?.focus();
    window.addEventListener('focus', focus);
    return () => window.removeEventListener('focus', focus);
  }, [editor]);

  return (
    <ActionIcon
      disabled={disabled}
      icon={ScanLine}
      loading={busy}
      size="small"
      title={title}
      onClick={capture}
    />
  );
});
CaptureButton.displayName = 'CaptureButton';
export default CaptureButton;

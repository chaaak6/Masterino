import { ActionIcon } from '@lobehub/ui';
import { ArrowUpRight } from 'lucide-react';
import { memo, useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { useChatStore } from '@/store/chat';
import { electronStylish } from '@/styles/electron';
import { ensureElectronIpc } from '@/utils/electron/ipc';

const WindowControls = memo(() => {
  const { t } = useTranslation('chat');
  const [agentId, topicId] = useChatStore((s) => [s.activeAgentId, s.activeTopicId]);
  useEffect(() => {
    const dismiss = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
      const layers = document.querySelectorAll(
        '[role="dialog"], [role="menu"], [role="listbox"], [aria-expanded="true"][aria-haspopup]',
      );
      if (Array.from(layers).some((layer) => layer.getClientRects().length > 0)) return;
      e.preventDefault();
      e.stopPropagation();
      void ensureElectronIpc().windows.hideQuickChat();
    };
    // Lexical consumes Escape in the editor before it reaches window in the bubble phase.
    window.addEventListener('keydown', dismiss, true);
    return () => window.removeEventListener('keydown', dismiss, true);
  }, []);
  return (
    <ActionIcon
      className={electronStylish.nodrag}
      disabled={!agentId}
      icon={ArrowUpRight}
      size={{ blockSize: 28, size: 14 }}
      title={t('quickChat.expand')}
      tooltipProps={{ placement: 'bottom' }}
      onClick={() => {
        if (agentId)
          void ensureElectronIpc().windows.hideQuickChat({
            agentId,
            topicId: topicId ?? undefined,
          });
      }}
    />
  );
});
WindowControls.displayName = 'WindowControls';
export default WindowControls;

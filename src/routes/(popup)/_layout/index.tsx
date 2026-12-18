'use client';

import { HotkeyScopeEnum } from '@lobechat/const/hotkeys';
import { Flexbox } from '@lobehub/ui';
import { createStaticStyles } from 'antd-style';
import { type FC } from 'react';
import { HotkeysProvider } from 'react-hotkeys-hook';
import { Outlet } from 'react-router-dom';

import { isQuickChat } from '@/features/Electron/QuickChat/isQuickChat';
import ProtocolUrlHandler from '@/features/ProtocolUrlHandler';
import SilentModelRefresh from '@/features/SilentModelRefresh';
import { useChatStore } from '@/store/chat';
import { topicSelectors } from '@/store/chat/selectors';

import PopupTitleBar from './TitleBar';

const styles = createStaticStyles(({ css, cssVar }) => ({
  container: css`
    background: ${cssVar.colorBgContainer};
  `,
}));

const PopupLayout: FC = () => {
  const topicTitle = useChatStore((s) => topicSelectors.currentActiveTopic(s)?.title);

  return (
    <HotkeysProvider initiallyActiveScopes={[HotkeyScopeEnum.Global]}>
      <Flexbox
        className={styles.container}
        height={'100%'}
        style={{ overflow: 'hidden' }}
        width={'100%'}
      >
        <PopupTitleBar title={topicTitle} />
        <Flexbox flex={1} style={{ minHeight: 0, overflow: 'hidden', position: 'relative' }}>
          <Outlet />
        </Flexbox>
        <SilentModelRefresh refreshOnFocus={isQuickChat()} />
        <ProtocolUrlHandler />
      </Flexbox>
    </HotkeysProvider>
  );
};

export default PopupLayout;

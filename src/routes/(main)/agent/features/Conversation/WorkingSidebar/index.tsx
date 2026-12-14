import { ActionIcon, Flexbox } from '@lobehub/ui';
import { createStaticStyles } from 'antd-style';
import { PanelRightCloseIcon } from 'lucide-react';
import { lazy, memo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SWRConfig } from 'swr';

import { DESKTOP_HEADER_ICON_SMALL_SIZE } from '@/const/layoutTokens';
import { isDesktop } from '@/const/version';
import { useRepoType } from '@/features/ChatInput/ControlBar/useRepoType';
import RightPanel from '@/features/RightPanel';
import { useEffectiveWorkspace } from '@/hooks/useEffectiveWorkspace';
import { useAgentStore } from '@/store/agent';
import { agentSelectors, chatConfigByIdSelectors } from '@/store/agent/selectors';
import { useGlobalStore } from '@/store/global';

import Files from './Files';
import ProgressSection from './ProgressSection';
import ResourcesSection from './ResourcesSection';
import Review from './Review';

// Release the tree and its Git overlay together when leaving a directory.
const fileCache = { provider: () => new Map() };

const ParamsSection = lazy(() => import('./ParamsSection'));

const styles = createStaticStyles(({ css, cssVar }) => ({
  body: css`
    overflow-y: auto;
    flex: 1;
    min-height: 0;
  `,
  header: css`
    flex-shrink: 0;
  `,
  pane: css`
    overflow-y: auto;
    flex: 1;
    min-height: 0;
  `,
  paneHidden: css`
    display: none;
  `,
  tab: css`
    cursor: pointer;

    padding-block: 4px;
    padding-inline: 10px;
    border: none;
    border-radius: 6px;

    font-size: 13px;
    color: ${cssVar.colorTextTertiary};

    background: transparent;

    transition:
      color 0.15s,
      background 0.15s;

    &:hover {
      color: ${cssVar.colorText};
    }
  `,
  tabActive: css`
    color: ${cssVar.colorText};
    background: ${cssVar.colorFillTertiary};
  `,
  tabs: css`
    display: flex;
    gap: 4px;
    align-items: center;
  `,
}));

type Tab = 'files' | 'params' | 'review' | 'resources';

// Keep only the current directory's expansion state while the files tab is closed.
const FilesPane = ({
  active,
  deviceId,
  workingDirectory,
}: {
  active: boolean;
  deviceId?: string;
  workingDirectory: string;
}) => {
  const [expandedIds, setExpandedIds] = useState<string[]>();
  if (!active) return null;
  return (
    <Flexbox className={styles.pane}>
      <SWRConfig value={fileCache}>
        <Files
          deviceId={deviceId}
          expandedIds={expandedIds}
          workingDirectory={workingDirectory}
          onExpandedChange={setExpandedIds}
        />
      </SWRConfig>
    </Flexbox>
  );
};

const AgentWorkingSidebar = memo(() => {
  const { t } = useTranslation(['chat', 'setting']);
  const toggleRightPanel = useGlobalStore((s) => s.toggleRightPanel);
  const setWorkingSidebarTab = useGlobalStore((s) => s.setWorkingSidebarTab);
  const expanded = useGlobalStore((s) => !!s.status.showRightPanel);
  const storedTab = useGlobalStore((s) => s.status.workingSidebarTab);
  const activeAgentId = useAgentStore((s) => s.activeAgentId);
  const isLocalSystemEnabled = useAgentStore((s) =>
    activeAgentId ? chatConfigByIdSelectors.isLocalSystemEnabledById(activeAgentId)(s) : false,
  );
  const isHetero = useAgentStore(agentSelectors.isCurrentAgentHeterogeneous);
  const workspace = useEffectiveWorkspace(activeAgentId);
  const usesLocalFiles = isDesktop && workspace.target === 'local';
  const usesDeviceFiles =
    workspace.target === 'device' || (!isDesktop && workspace.target === 'local');
  const remoteDeviceId = usesDeviceFiles ? workspace.targetDeviceId : undefined;
  const workingDirectory = usesLocalFiles || remoteDeviceId ? workspace.cwd : undefined;
  const filesAvailable =
    !!workingDirectory && (!!remoteDeviceId || (usesLocalFiles && isLocalSystemEnabled));
  const repoType = useRepoType(
    workingDirectory,
    remoteDeviceId ?? (usesLocalFiles ? workspace.targetDeviceId : undefined),
  );
  const reviewAvailable = filesAvailable && !!repoType;
  const paramsAvailable = !isHetero;
  const resolveActiveTab = (): Tab => {
    if (storedTab === 'params' && paramsAvailable) return 'params';
    if (storedTab === 'review' && reviewAvailable) return 'review';
    if (storedTab === 'files' && filesAvailable) return 'files';
    if (storedTab === 'resources') return 'resources';
    if (isHetero) return 'resources';
    if (reviewAvailable) return 'review';
    return 'resources';
  };
  const activeTab: Tab = resolveActiveTab();

  return (
    <RightPanel stableLayout defaultWidth={360} maxWidth={720} minWidth={300}>
      <Flexbox height={'100%'} width={'100%'}>
        <Flexbox
          horizontal
          align={'center'}
          className={styles.header}
          height={44}
          justify={'space-between'}
          paddingInline={4}
        >
          <div className={styles.tabs}>
            <button
              className={`${styles.tab} ${activeTab === 'resources' ? styles.tabActive : ''}`}
              type="button"
              onClick={() => setWorkingSidebarTab('resources')}
            >
              {t('workingPanel.space')}
            </button>
            {reviewAvailable && (
              <button
                className={`${styles.tab} ${activeTab === 'review' ? styles.tabActive : ''}`}
                type="button"
                onClick={() => setWorkingSidebarTab('review')}
              >
                {t('workingPanel.review.title')}
              </button>
            )}
            {filesAvailable && (
              <button
                className={`${styles.tab} ${activeTab === 'files' ? styles.tabActive : ''}`}
                type="button"
                onClick={() => setWorkingSidebarTab('files')}
              >
                {t('workingPanel.files.title')}
              </button>
            )}
            {paramsAvailable && (
              <button
                className={`${styles.tab} ${activeTab === 'params' ? styles.tabActive : ''}`}
                type="button"
                onClick={() => setWorkingSidebarTab('params')}
              >
                {t('settingModel.params.panel.tab', { ns: 'setting' })}
              </button>
            )}
          </div>
          <ActionIcon
            icon={PanelRightCloseIcon}
            size={DESKTOP_HEADER_ICON_SMALL_SIZE}
            onClick={() => toggleRightPanel(false)}
          />
        </Flexbox>
        <Flexbox className={styles.body} width={'100%'}>
          {paramsAvailable && activeTab === 'params' && (
            <Flexbox className={styles.pane}>
              <ParamsSection />
            </Flexbox>
          )}
          {reviewAvailable && (
            <Flexbox className={activeTab === 'review' ? styles.pane : styles.paneHidden}>
              <Review deviceId={remoteDeviceId} workingDirectory={workingDirectory} />
            </Flexbox>
          )}
          {filesAvailable && (
            <FilesPane
              active={expanded && activeTab === 'files'}
              deviceId={remoteDeviceId}
              key={JSON.stringify([remoteDeviceId, workingDirectory])}
              workingDirectory={workingDirectory}
            />
          )}
          <Flexbox
            className={activeTab === 'resources' ? styles.pane : styles.paneHidden}
            gap={8}
            width={'100%'}
          >
            <ProgressSection />
            <ResourcesSection deviceId={remoteDeviceId} workingDirectory={workingDirectory} />
          </Flexbox>
        </Flexbox>
      </Flexbox>
    </RightPanel>
  );
});

export default AgentWorkingSidebar;

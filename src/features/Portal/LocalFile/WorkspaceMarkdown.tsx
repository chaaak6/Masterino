import { Markdown, type MarkdownProps } from '@lobehub/ui';
import { createStaticStyles, cssVar } from 'antd-style';
import type { Element } from 'hast';
import {
  type ComponentProps,
  createContext,
  memo,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import {
  isSameMarkdownDocument,
  resolveMarkdownNetworkUrl,
  resolveMarkdownRelativeAssetPath,
} from './Body.helpers';
import MarkdownImage from './MarkdownImage';
import { workspaceMarkdownPlugins } from './workspaceMarkdownPlugins';

interface WorkspaceFileLink {
  deviceId?: string;
  filePath: string;
  fragment?: string;
  workingDirectory: string;
}

interface WorkspaceMarkdownProps {
  content: string;
  deviceId?: string;
  filePath: string;
  navigation?: { fragment: string; id: string };
  onNavigationHandled?: (requestId: string) => void;
  onOpenFile: (target: WorkspaceFileLink) => boolean | void;
  workingDirectory: string;
}

interface WorkspaceDocument {
  deviceId?: string;
  filePath: string;
  goToFragment: (fragment: string) => void;
  onOpenFile: WorkspaceMarkdownProps['onOpenFile'];
  setNotice: (notice: 'external' | 'file' | 'heading' | undefined) => void;
  workingDirectory: string;
}

const InlineImageContext = createContext(false);
const WorkspaceDocumentContext = createContext<WorkspaceDocument | null>(null);

const useWorkspaceDocument = () => {
  const document = use(WorkspaceDocumentContext);
  if (!document) throw new Error('Workspace Markdown components require the document context');
  return document;
};

const decodeFragment = (fragment: string) => {
  try {
    return decodeURIComponent(fragment);
  } catch {
    return fragment;
  }
};

const styles = createStaticStyles(({ css, cssVar }) => ({
  fileAction: css`
    cursor: pointer;

    max-inline-size: 100%;
    margin: 0;
    padding: 0;
    border: 0;

    font: inherit;
    color: ${cssVar.colorLink};
    text-align: start;

    background: none;

    &:hover {
      text-decoration: underline;
    }
  `,
}));

const findFragment = (container: HTMLDivElement | null, fragment: string) =>
  container &&
  Array.from(container.querySelectorAll<HTMLElement>('[data-workspace-heading], [id]')).find(
    (element) =>
      element.dataset.workspaceHeading === fragment || element.id === 'user-content-' + fragment,
  );

const WorkspaceFileAction = ({ children, className, ...props }: ComponentProps<'button'>) => (
  <button
    {...props}
    className={[styles.fileAction, className].filter(Boolean).join(' ')}
    type="button"
  >
    <InlineImageContext value={true}>{children}</InlineImageContext>
  </button>
);

const WorkspaceLink = ({
  children,
  href,
  node: _node,
  ...props
}: ComponentProps<'a'> & { node?: Element }) => {
  const { deviceId, filePath, goToFragment, onOpenFile, setNotice, workingDirectory } =
    useWorkspaceDocument();

  const networkUrl = resolveMarkdownNetworkUrl(href);
  if (!href || networkUrl || /^mailto:/i.test(href)) {
    return (
      <a
        {...props}
        href={networkUrl ?? (href || undefined)}
        rel={href ? 'noreferrer' : undefined}
        target={networkUrl ? '_blank' : undefined}
      >
        <InlineImageContext value={true}>{children}</InlineImageContext>
      </a>
    );
  }

  const hashIndex = href.indexOf('#');
  const fragment = hashIndex >= 0 ? decodeFragment(href.slice(hashIndex + 1)) : '';
  const target = resolveMarkdownRelativeAssetPath({
    markdownFilePath: filePath,
    src: href,
    workingDirectory,
  });
  if (href.startsWith('#') || isSameMarkdownDocument(target, filePath)) {
    return (
      <a
        {...props}
        href={'#' + encodeURIComponent(fragment)}
        onClick={(event) => {
          event.preventDefault();
          goToFragment(fragment);
        }}
      >
        <InlineImageContext value={true}>{children}</InlineImageContext>
      </a>
    );
  }

  return (
    <WorkspaceFileAction
      aria-label={props['aria-label']}
      className={props.className}
      id={props.id}
      title={props.title}
      onClick={() => {
        if (!target) {
          setNotice('file');
          return;
        }
        const opened = onOpenFile({
          deviceId,
          filePath: target,
          ...(fragment ? { fragment } : {}),
          workingDirectory,
        });
        setNotice(opened === false ? 'external' : undefined);
      }}
    >
      {children}
    </WorkspaceFileAction>
  );
};

const WorkspaceVideoLink = ({
  children,
  node: _node,
  poster,
  src,
  ...props
}: ComponentProps<'video'> & { node?: Element }) => {
  const { t } = useTranslation('chat');
  const { deviceId, filePath, onOpenFile, setNotice, workingDirectory } = useWorkspaceDocument();

  const videoSrc = typeof src === 'string' ? src : undefined;
  const networkUrl = resolveMarkdownNetworkUrl(videoSrc);
  if (networkUrl) {
    return (
      <video {...props} poster={resolveMarkdownNetworkUrl(poster)} preload="none" src={networkUrl}>
        {children}
      </video>
    );
  }
  const target = resolveMarkdownRelativeAssetPath({
    markdownFilePath: filePath,
    src: videoSrc,
    workingDirectory,
  });
  if (!target) return <span role="status">{t('workingPanel.localFile.error')}</span>;

  return (
    <WorkspaceFileAction
      onClick={() => {
        const opened = onOpenFile({ deviceId, filePath: target, workingDirectory });
        setNotice(opened === false ? 'external' : undefined);
      }}
    >
      {t('workingPanel.files.open')} {target.split(/[\\/]/).at(-1)}
    </WorkspaceFileAction>
  );
};

const WorkspaceParagraph = ({
  children,
  node,
  ...props
}: ComponentProps<'p'> & { node?: Element }) => {
  const onlyChild = node?.children.length === 1 && node.children[0];
  if (onlyChild && onlyChild.type === 'element' && /^(?:img|video)$/.test(onlyChild.tagName)) {
    return children;
  }

  // Image preview wraps standalone images in a div. Mixed paragraphs use inline images.
  return (
    <p {...props}>
      <InlineImageContext value={true}>{children}</InlineImageContext>
    </p>
  );
};

const WorkspaceImage = (props: ComponentProps<'img'> & { node?: Element }) => {
  const { deviceId, filePath, workingDirectory } = useWorkspaceDocument();
  return (
    <MarkdownImage
      {...props}
      deviceId={deviceId}
      inline={use(InlineImageContext)}
      markdownFilePath={filePath}
      workingDirectory={workingDirectory}
    />
  );
};

const components: MarkdownProps['components'] = {
  a: WorkspaceLink,
  img: WorkspaceImage,
  p: WorkspaceParagraph,
  video: WorkspaceVideoLink,
};

const WorkspaceMarkdown = memo<WorkspaceMarkdownProps>(
  ({
    content,
    deviceId,
    filePath,
    navigation,
    onNavigationHandled,
    onOpenFile,
    workingDirectory,
  }) => {
    const { t } = useTranslation('chat');
    const root = useRef<HTMLDivElement>(null);
    const [notice, setNotice] = useState<'external' | 'file' | 'heading'>();

    const goToFragment = useCallback((fragment: string) => {
      if (!fragment) {
        setNotice(undefined);
        root.current?.focus({ preventScroll: true });
        root.current?.scrollIntoView?.({ block: 'start' });
        return;
      }
      const target = findFragment(root.current, fragment);
      setNotice(target ? undefined : 'heading');
      if (!target) return;

      let details = target.parentElement?.closest('details');
      while (details) {
        details.open = true;
        details = details.parentElement?.closest('details');
      }

      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      target.scrollIntoView?.({ block: 'nearest' });
    }, []);

    useEffect(() => {
      if (!navigation) return;

      goToFragment(navigation.fragment);
      onNavigationHandled?.(navigation.id);
    }, [goToFragment, navigation, onNavigationHandled]);

    const document = useMemo(
      () => ({ deviceId, filePath, goToFragment, onOpenFile, setNotice, workingDirectory }),
      [deviceId, filePath, goToFragment, onOpenFile, workingDirectory],
    );

    return (
      <div ref={root} tabIndex={-1}>
        {notice && (
          <div
            role="status"
            style={{
              background: cssVar.colorBgContainer,
              paddingInline: 12,
              position: 'sticky',
              top: 0,
              zIndex: 1,
            }}
          >
            {t(
              {
                external: 'workingPanel.localFile.preview.openExternalSeparately',
                file: 'workingPanel.localFile.error',
                heading: 'workingPanel.localFile.preview.headingNotFound',
              }[notice],
            )}
          </div>
        )}
        <WorkspaceDocumentContext value={document}>
          <Markdown
            enableGithubAlert
            components={components}
            rehypePluginsAhead={workspaceMarkdownPlugins}
            style={{ paddingBlock: 8, paddingInline: 12 }}
          >
            {content}
          </Markdown>
        </WorkspaceDocumentContext>
      </div>
    );
  },
);

WorkspaceMarkdown.displayName = 'WorkspaceMarkdown';

export default WorkspaceMarkdown;

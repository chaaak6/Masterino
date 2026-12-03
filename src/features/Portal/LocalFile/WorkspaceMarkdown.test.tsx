import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import WorkspaceMarkdown from './WorkspaceMarkdown';

vi.mock('@/business/client/hooks/useActiveWorkspaceId', () => ({
  useActiveWorkspaceId: () => null,
}));
vi.mock('@/services/projectFile', () => ({
  projectFileService: {
    getLocalFilePreview: vi.fn(async () => ({
      blob: new Blob(['image'], { type: 'image/svg+xml' }),
      contentType: 'image/svg+xml',
      type: 'image',
    })),
  },
}));

const show = (content: string, onOpenFile = vi.fn()) =>
  render(
    <WorkspaceMarkdown
      content={content}
      deviceId={'test-device'}
      filePath={'/workspace/docs/README.md'}
      workingDirectory={'/workspace'}
      onOpenFile={onOpenFile}
    />,
  );

describe('Workspace Markdown preview', () => {
  it('renders all GitHub callouts and keeps both paragraphs and inline markup', () => {
    const { container } = show(
      [
        '> [!NOTE] **First line**\n>\n> Second paragraph.',
        '> [!TIP]\n> Tip.',
        '> [!IMPORTANT] Plain same-line text.',
        '> [!WARNING]\n> Warning.',
        '> [!CAUTION]\n> Caution.',
        '> Ordinary quotation.',
        '```html\n> [!NOTE]\n<img src="example.svg">\n```',
      ].join('\n\n'),
    );

    const callouts = container.querySelectorAll('.markdown-alert');
    expect(callouts).toHaveLength(5);
    expect(callouts[0].querySelector('strong')).toHaveTextContent('First line');
    expect(callouts[0]).toHaveTextContent('Second paragraph.');
    expect(callouts[2]).toHaveTextContent('Plain same-line text.');
    expect(container.querySelector('blockquote')).toHaveTextContent('Ordinary quotation.');
    expect(container.querySelector('pre')).toHaveTextContent('<img src="example.svg">');
  });

  it('renders Markdown and HTML images and opens the linked media in the source workspace', async () => {
    const open = vi.fn();
    const { container } = show(
      [
        '<img src="assets/banner.svg" alt="HTML banner" width="100%" />',
        '<a href="assets/demo.mp4"><img src="assets/demo.gif" alt="Watch demo" width="320" height="240" /></a>',
        '![Markdown banner](assets/banner.svg) and [![Inline demo](assets/demo.gif)](assets/demo.mp4)',
      ].join('\n\n'),
      open,
    );

    expect(await screen.findByAltText('HTML banner')).toBeVisible();
    expect(await screen.findByAltText('Markdown banner')).toBeVisible();
    const videoLink = await screen.findByRole('button', { name: 'Watch demo' });
    expect(videoLink.querySelector('img')).toBeVisible();
    expect(videoLink.querySelector('img')).toHaveStyle({ height: '240px', width: '320px' });
    expect(container.querySelector('p div')).toBeNull();
    fireEvent.click(videoLink);
    expect(open).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'test-device',
      filePath: '/workspace/docs/assets/demo.mp4',
      workingDirectory: '/workspace',
    });
  });

  it('focuses the matching heading, keeps footnotes navigable and opens other files at a fragment', () => {
    const open = vi.fn();
    const { container } = show(
      [
        '[Jump to second](#安装-1) · [Open guide](../%E6%8C%87%E5%8D%97%20A.md#安装)',
        '## 安装\n\nFirst.',
        '## 安装\n\nSecond.',
        'Annotation[^1]',
        '[^1]: Footnote.',
      ].join('\n\n'),
      open,
    );
    fireEvent.click(screen.getByRole('link', { name: 'Jump to second' }));
    expect(screen.getAllByRole('heading', { name: '安装' })[1]).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: 'Open guide' }));
    expect(open).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'test-device',
      filePath: '/workspace/指南 A.md',
      fragment: '安装',
      workingDirectory: '/workspace',
    });
    fireEvent.click(container.querySelector('a[data-footnote-ref]')!);
    expect(document.activeElement).toHaveTextContent('Footnote.');
  });

  it('opens collapsed sections before focusing their heading', () => {
    const { container } = show(
      '[Jump](#hidden-heading)\n\n<details><summary>Outer</summary><details><summary>Inner</summary>\n\n## Hidden heading\n\n</details></details>',
    );
    const sections = [...container.querySelectorAll('details')];
    expect(sections).toHaveLength(2);
    expect(sections.every((section) => !section.open)).toBe(true);

    fireEvent.click(screen.getByRole('link', { name: 'Jump' }));

    expect(sections.every((section) => section.open)).toBe(true);
    expect(screen.getByRole('heading', { name: 'Hidden heading' })).toHaveFocus();
  });

  it('keeps relative self-links inside the current document instead of reopening its file tab', () => {
    const open = vi.fn();
    show('[Jump](./README.md#intro)\n\n## Intro', open);

    fireEvent.click(screen.getByText('Jump'));

    expect(screen.getByRole('heading', { name: 'Intro' })).toHaveFocus();
    expect(open).not.toHaveBeenCalled();
  });

  it('returns to the start of the current document for a self-link without a fragment', () => {
    const open = vi.fn();
    const { container } = show('## Intro\n\n[Back to start](./README.md)', open);
    fireEvent.click(screen.getByText('Back to start'));
    expect(container.firstElementChild).toHaveFocus();
    expect(open).not.toHaveBeenCalled();
  });

  it.each(['C:\\ws\\README.md', '\\\\server\\share\\README.md'])(
    'keeps a Windows Markdown self-link with a different case in the current preview (%s)',
    (filePath) => {
      const open = vi.fn();
      render(
        <WorkspaceMarkdown
          content={'[Jump](ReadMe.md#intro)\n\n## Intro'}
          filePath={filePath}
          workingDirectory={filePath.slice(0, filePath.lastIndexOf('\\'))}
          onOpenFile={open}
        />,
      );
      fireEvent.click(screen.getByText('Jump'));
      expect(screen.getByRole('heading', { name: 'Intro' })).toHaveFocus();
      expect(open).not.toHaveBeenCalled();
    },
  );

  it('shows a visible status when the target needs its own authorization', () => {
    const open = vi.fn(() => false);
    show('[Another file](other.md)', open);
    fireEvent.click(screen.getByText('Another file'));
    expect(screen.getByRole('status')).toBeVisible();
  });

  it('loads protocol-relative images and follows protocol-relative links over HTTPS', () => {
    const open = vi.fn();
    show('![Badge](//cdn.example.com/badge.png) · [Docs](//cdn.example.com/docs)', open);

    expect(screen.getByAltText('Badge')).toHaveAttribute(
      'src',
      'https://cdn.example.com/badge.png',
    );
    expect(screen.getByRole('link', { name: 'Docs' })).toHaveAttribute(
      'href',
      'https://cdn.example.com/docs',
    );
    expect(open).not.toHaveBeenCalled();
  });

  it('preserves the target of a named anchor without giving it a navigation action', () => {
    const open = vi.fn();
    const { container } = show('<a id="intro">Intro marker</a>\n\n[Jump here](#intro)', open);
    const marker = container.querySelector('[id="user-content-intro"]');

    expect(marker).not.toHaveAttribute('href');
    fireEvent.click(screen.getByText('Intro marker'));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'Jump here' }));
    expect(marker).toHaveFocus();
    expect(open).not.toHaveBeenCalled();
  });

  it('exposes file navigation as a keyboard-accessible action without a fake browser URL', () => {
    show('[Other document](guide.md)');
    expect(screen.getByRole('button', { name: 'Other document' })).not.toHaveAttribute('href');
  });

  it('opens a relative video in the matching file tab while retaining external video sources', () => {
    const open = vi.fn();
    const { container } = show(
      '<video src="assets/demo.mp4" controls></video>\n\n<video src="https://example.com/movie.mp4" controls></video>',
      open,
    );

    fireEvent.click(screen.getByRole('button', { name: /demo\.mp4/ }));
    expect(open).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'test-device',
      filePath: '/workspace/docs/assets/demo.mp4',
      workingDirectory: '/workspace',
    });
    expect(
      container.querySelector('video[src="assets/demo.mp4"], source[src="assets/demo.mp4"]'),
    ).toBeNull();
    expect(
      container.querySelector(
        'video[src="https://example.com/movie.mp4"], source[src="https://example.com/movie.mp4"]',
      ),
    ).not.toBeNull();
  });

  it('uses a direct video source child for a restricted local preview or an HTTPS video', () => {
    const open = vi.fn();
    const { container } = show(
      [
        '<video controls><source src="assets/demo.mp4" type="video/mp4"></video>',
        '<video controls><source src="https://example.com/movie.mp4" type="video/mp4"></video>',
      ].join('\n\n'),
      open,
    );

    fireEvent.click(screen.getByRole('button', { name: /demo\.mp4/ }));
    expect(open).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'test-device',
      filePath: '/workspace/docs/assets/demo.mp4',
      workingDirectory: '/workspace',
    });
    expect(container.querySelector('video[src="https://example.com/movie.mp4"]')).not.toBeNull();
  });

  it('renders folding and ordinary Markdown while limiting raw HTML and local paths', () => {
    const open = vi.fn();
    const { container } = show(
      [
        '<details open><summary>Show details</summary><p>Body</p></details>',
        '<form><input name="unexpected" /></form>',
        '<a href="/outside.md" style="position: fixed">Absolute link</a>',
        '[Outside](../../outside.md)',
        '[External](https://example.com)',
        '| Feature | Status |\n| --- | --- |\n| Tables | Available |',
        '- [x] Done\n\n~~Removed~~ · $x^2$',
      ].join('\n\n'),
      open,
    );
    expect(screen.getByText('Show details').closest('details')).toHaveAttribute('open');
    expect(screen.getByRole('table')).toBeVisible();
    expect(screen.getByRole('checkbox')).toBeDisabled();
    expect(container.querySelector('del')).toHaveTextContent('Removed');
    expect(container.querySelector('.katex')).toBeTruthy();
    expect(container.querySelector('form, input[name="unexpected"], a[style]')).toBeNull();
    fireEvent.click(screen.getByText('Outside'));
    fireEvent.click(screen.getByText('Absolute link'));
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'External' })).toHaveAttribute(
      'href',
      'https://example.com',
    );
  });
});

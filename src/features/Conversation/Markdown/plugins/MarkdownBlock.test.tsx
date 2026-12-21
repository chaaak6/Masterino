import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useChatMarkdown } from '../../Messages/useChatMarkdown';
import MarkdownMessage from '../index';

vi.mock('@/components/HtmlPreview', () => ({}));
vi.mock('./index', async () => ({
  markdownElements: [(await import('./MarkdownBlock')).default],
}));

vi.mock('@/store/user', () => ({ useUserStore: () => ({ fontSize: 14 }) }));
vi.mock('@/store/user/selectors', () => ({ userGeneralSettingsSelectors: { config: vi.fn() } }));

const Reply = ({ message }: { message: string }) => {
  const { markdownProps } = useChatMarkdown({ id: 'report', isGenerating: false });

  return <MarkdownMessage {...markdownProps}>{message}</MarkdownMessage>;
};

const renderReply = (message: string) => render(<Reply message={message} />);

const report =
  '# VPN 流量分析\n\n## 结论\n\n1. **峰值 46 Mbps**\n\n| 时段 | 流量 |\n| --- | --- |\n| 10:00 | 46 |';

describe('assistant Markdown blocks', () => {
  it.each(['markdown', 'md', 'MD'])('previews a %s report following normal prose', (lang) => {
    const { container, getByText } = renderReply(
      '详情如下。\n\n~~~' + lang + '\n' + report + '\n~~~',
    );
    expect(getByText('详情如下。')).toBeDefined();
    expect(container.querySelector('h1')?.textContent).toBe('VPN 流量分析');
    expect(container.querySelector('li strong')?.textContent).toBe('峰值 46 Mbps');
    expect(container.querySelector('table td')?.textContent).toBe('10:00');
  });

  it('switches views and copies the original Markdown', () => {
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const { container, getAllByRole } = renderReply('```markdown\n' + report + '\n```');
    const [preview, source] = getAllByRole('radio');
    fireEvent.click(source);
    expect(container.querySelector('h1')).toBeNull();
    expect(container.querySelector('pre')?.textContent).toContain('**峰值 46 Mbps**');
    fireEvent.click(getAllByRole('button')[0]);
    expect(write).toHaveBeenCalledWith(report);
    write.mockRestore();
    fireEvent.click(preview);
    expect(container.querySelector('table')).not.toBeNull();
  });

  it('keeps nested Markdown and other languages as source', () => {
    const { container } = renderReply(
      '~~~~md\n```markdown\n# 示例\n```\n~~~~\n\n```python\n# 注释\n```',
    );
    expect(container.querySelector('h1')).toBeNull();
    expect(container.querySelectorAll('pre')).toHaveLength(2);
    expect(container.textContent).toContain('# 示例');
    expect(container.textContent).toContain('# 注释');
  });
});

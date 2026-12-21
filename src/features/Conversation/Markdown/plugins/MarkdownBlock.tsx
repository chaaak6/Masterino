import { CopyButton, Flexbox, Highlighter, Segmented } from '@lobehub/ui';
import { type Root } from 'hast';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { visit } from 'unist-util-visit';

import MarkdownMessage from '../index';
import { type MarkdownElement, type MarkdownElementProps } from './type';

const tag = 'markdown-block';

const rehypePlugin = () => (tree: Root) => {
  visit(tree, 'element', (node) => {
    if (node.tagName !== 'pre') return;

    const code = node.children[0];
    if (code?.type !== 'element' || code.tagName !== 'code') return;
    const classes = code.properties.className;
    if (
      !Array.isArray(classes) ||
      !classes.some((name) => /^language-(?:md|markdown)$/i.test(String(name)))
    )
      return;

    const text = code.children[0];
    if (text?.type !== 'text') return;

    // The Markdown parser appends one newline when emitting a code block.
    node.tagName = tag;
    node.properties = { source: text.value.replace(/\n$/, '') };
    node.children = [];
  });
};

const MarkdownBlock = ({ node }: MarkdownElementProps<{ source: string }>) => {
  const { source } = node.properties;
  const { t } = useTranslation(['chat', 'common']);
  const [preview, setPreview] = useState(true);

  return (
    <Flexbox gap={8}>
      <Flexbox horizontal align="center" gap={4} justify="flex-end">
        <Segmented
          size="small"
          value={preview ? 'preview' : 'source'}
          options={[
            { label: t('workingPanel.localFile.preview.render'), value: 'preview' },
            { label: t('workingPanel.localFile.preview.source'), value: 'source' },
          ]}
          onChange={(value) => setPreview(value === 'preview')}
        />
        <CopyButton content={source} size="small" title={t('common:copy')} />
      </Flexbox>
      {preview ? (
        // No chat plugins here: nested Markdown fences stay code examples.
        <MarkdownMessage allowHtml={false}>{source}</MarkdownMessage>
      ) : (
        <Highlighter copyable={false} language="markdown" showLanguage={false}>
          {source}
        </Highlighter>
      )}
    </Flexbox>
  );
};

const MarkdownBlockElement: MarkdownElement = {
  Component: MarkdownBlock,
  rehypePlugin,
  scope: 'assistant',
  tag,
};

export default MarkdownBlockElement;

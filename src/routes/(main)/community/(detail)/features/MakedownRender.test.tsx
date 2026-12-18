import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import MarkdownRender from './MakedownRender';

describe('Market Markdown', () => {
  it('keeps Markdown formatting without creating raw HTML elements', () => {
    const { container } = render(
      <MarkdownRender>{'**Readme**\n\n<section>Details</section>'}</MarkdownRender>,
    );

    expect(container.querySelector('strong')?.textContent).toBe('Readme');
    expect(container.querySelector('section')).toBeNull();
  });
});

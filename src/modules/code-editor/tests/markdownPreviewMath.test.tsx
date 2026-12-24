import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { describe, it } from 'vitest';

import MarkdownPreview from '@/modules/code-editor/markdown/MarkdownPreview';
import { ThemeProvider } from '@/shared/context/ThemeContext';

/**
 * Issue #1242: the preview of a Markdown file rendered `$$…$$` math but showed
 * the TeX delimiters `\(…\)` and `\[…\]` as plain text, with the backslashes
 * eaten. Chat messages already understood both.
 */
describe('MarkdownPreview math delimiters', () => {
  it('renders \\(…\\) as inline math', () => {
    const { container } = render(<MarkdownPreview content={String.raw`Euler: \(e^{i\pi} + 1 = 0\) holds.`} />);

    assert.equal(container.querySelectorAll('.katex').length, 1, 'the formula must be typeset');
    assert.equal(container.querySelector('.katex-display'), null, 'inline math must stay in its sentence');
    assert.match(container.textContent ?? '', /Euler: .*holds\./s);
  });

  it('renders a \\[…\\] block as display math, across lines', () => {
    const source = ['Energy:', '', String.raw`\[`, 'E = mc^2', String.raw`\]`, '', 'Done.'].join('\n');
    const { container } = render(<MarkdownPreview content={source} />);

    assert.equal(container.querySelectorAll('.katex-display').length, 1, 'the block must be typeset as a display formula');
  });

  it('still renders $$…$$ math', () => {
    const { container } = render(<MarkdownPreview content={'Inline $$a^2 + b^2$$ here.'} />);

    assert.equal(container.querySelectorAll('.katex').length, 1);
  });

  it('leaves a formula written with $$ whole when it holds \\(…\\) itself', () => {
    const { container } = render(<MarkdownPreview content={String.raw`Inline $$\text{\(x\)}$$ after.`} />);

    assert.equal(container.querySelectorAll('.katex-error').length, 0, 'the formula must not be split');
    assert.equal(container.querySelectorAll('.katex').length, 1);
  });

  it('leaves the delimiters alone inside code', () => {
    const source = ['Write `\\(x\\)` for inline math:', '', '```tex', String.raw`\[ x^2 \]`, '```'].join('\n');
    // Code blocks read the theme for their colours.
    const { container } = render(
      <ThemeProvider>
        <MarkdownPreview content={source} />
      </ThemeProvider>,
    );

    assert.equal(container.querySelectorAll('.katex').length, 0, 'quoted LaTeX is an example, not a formula');
    assert.match(container.textContent ?? '', /\\\(x\\\)/);
    assert.match(container.textContent ?? '', /\\\[ x\^2 \\\]/);
  });
});

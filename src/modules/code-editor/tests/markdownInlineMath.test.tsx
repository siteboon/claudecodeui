import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import MarkdownPreview from '@/modules/code-editor/markdown/MarkdownPreview';

test('the preview renders the same single-dollar formulas and preserves prices', () => {
  const root = document.createElement('div');
  root.innerHTML = renderToStaticMarkup(
    <MarkdownPreview content={String.raw`벡터($X$), **유사도 ($Q \cdot K^T$)**, $\sqrt{d_k}$; prices $5 and $7.`} />,
  );
  expect(root.querySelectorAll('.katex')).toHaveLength(3);
  expect(root.querySelector('.katex-error')).toBeNull();
  expect(root.textContent).toContain('prices $5 and $7.');
});

test('the preview preserves mixed prices and following formulas', () => {
  const root = document.createElement('div');
  root.innerHTML = renderToStaticMarkup(<MarkdownPreview content={'Pay $5 and $7 ($x$), then $5-$𝟟 ($y$).'} />);
  expect(Array.from(root.querySelectorAll('annotation'), (node) => node.textContent)).toEqual(['x', 'y']);
  expect(root.textContent).toContain('Pay $5 and $7 (');
  expect(root.textContent).toContain('then $5-$𝟟 (');
});

test('TeX delimiters, single-dollar formulas and prices work together in the preview', () => {
  const root = document.createElement('div');
  root.innerHTML = renderToStaticMarkup(
    <MarkdownPreview content={String.raw`Pay $5 and $7 for \(a_i\), then $b$ and $9.

\[
c^2
\]`} />,
  );
  expect(Array.from(root.querySelectorAll('annotation'), (node) => node.textContent)).toEqual(['a_i', 'b', 'c^2']);
  expect(root.querySelectorAll('.katex-display')).toHaveLength(1);
  expect(root.textContent).toContain('Pay $5 and $7 for ');
  expect(root.textContent).toContain(' and $9.');
});

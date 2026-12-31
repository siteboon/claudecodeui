import { afterEach, describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { i18n } from '@/modules/i18n';
import { ToolRenderer } from '@/modules/chat/tools/ToolRenderer';
import { createCachedDiffCalculator } from '@/modules/chat/utils/messageTransforms';

/**
 * A file card says what happened to the file in the reader's language, as the
 * files a Bash command changed are labelled ("Изменён +2 -1"), for Claude's
 * Edit tool and for Codex's patches alike. It used to read "Edit" / "Write".
 */

const createDiff = createCachedDiffCalculator();
const render = (toolName: string, toolInput: Record<string, unknown>, toolUseResult?: unknown) => renderToStaticMarkup(
  React.createElement(ToolRenderer, {
    toolName,
    toolInput: JSON.stringify(toolInput),
    toolResult: toolUseResult ? { content: 'ok', isError: false, toolUseResult } : undefined,
    mode: 'input' as const,
    createDiff,
  }),
);

afterEach(async () => { await i18n.changeLanguage('en'); });

describe('file card labels', () => {
  it('names an edit, a new file and a deleted file in Russian', async () => {
    await i18n.changeLanguage('ru');
    const edit = render('Edit', { file_path: '/repo/a.ts', old_string: 'a\nb', new_string: 'a\nB\nc' });
    expect(edit).toContain('Изменён');
    expect(edit).not.toContain('>Edit<');
    expect(edit).toContain('>+2</span>');
    expect(render('Write', { file_path: '/repo/new.ts', content: 'x', created: true })).toContain('Создан');
    expect(render('Edit', { file_path: '/repo/gone.ts', old_string: 'x', new_string: '', deleted: true })).toContain('Удалён');
  });

  it('calls a Write a creation only when the provider says it was one', () => {
    const input = { file_path: '/repo/a.ts', content: 'x' };
    expect(render('Write', input, { type: 'create' })).toContain('Created');
    expect(render('Write', input, { type: 'update' })).toContain('Updated');
    const unknown = render('Write', input);
    expect(unknown).toContain('Written');
    expect(unknown).not.toContain('Created');
  });
});

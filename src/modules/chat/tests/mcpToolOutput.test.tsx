import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { ToolRenderer } from '@/modules/chat/tools/ToolRenderer';

function openToolOutput(content: string, toolName = 'mcp__parallel__web_fetch') {
  const view = render(
    <ToolRenderer
      toolName={toolName}
      toolInput={{ urls: ['https://nodejs.org/api/path.html'] }}
      toolResult={{ content, isError: false }}
      mode="result"
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: /output/i }));
  return view.container;
}

describe('MCP tool output', () => {
  it('renders Codex MCP text blocks with their original line breaks', () => {
    const content = JSON.stringify({
      content: [
        { type: 'text', text: 'Node.js documentation\nPath module' },
        { type: 'text', text: 'Zero-length path segments are ignored.' },
      ],
      structured_content: null,
    });
    const output = openToolOutput(content);
    expect(output.textContent).toContain(
      'Node.js documentation\nPath module\nZero-length path segments are ignored.',
    );
  });

  it('shows documentation results once when the text repeats the structured response', () => {
    const result = { results: [{ url: 'https://nodejs.org/api/path.html', title: 'Path | Node.js' }] };
    const displayText = JSON.stringify(result, null, 2);
    const output = openToolOutput(JSON.stringify({
      content: [{ type: 'text', text: displayText }],
      structured_content: { results: [{ title: 'Path | Node.js', url: 'https://nodejs.org/api/path.html' }] },
    }));
    expect(output.textContent).toContain(displayText);
    expect(output.textContent).not.toContain('structured_content');
  });

  it.each([
    {
      description: 'an unsafe integer ID',
      text: '{"id":9007199254740993}',
      structuredContent: { id: 9007199254740992 },
    },
    {
      description: 'a rounded decimal',
      text: '{"value":0.100000000000000001}',
      structuredContent: { value: 0.1 },
    },
    {
      description: 'a decimal that rounds to a safe integer',
      text: '{"value":1.0000000000000001}',
      structuredContent: { value: 1 },
    },
  ])('keeps the full output for $description', ({ text, structuredContent }) => {
    const content = JSON.stringify({
      content: [{ type: 'text', text }],
      structured_content: structuredContent,
    });
    expect(openToolOutput(content).textContent).toContain(content);
  });

  it('keeps the full output when a wrapper contains a non-text block', () => {
    const content = JSON.stringify({
      content: [{ type: 'text', text: 'Public documentation' }, { type: 'resource_link', uri: 'https://nodejs.org/' }],
      structured_content: null,
    });
    expect(openToolOutput(content).textContent).toContain(content);
  });

  it('keeps structured fields that do not appear in the text', () => {
    const content = JSON.stringify({
      content: [{ type: 'text', text: 'Public documentation' }],
      structured_content: { uri: 'https://nodejs.org/' },
    });
    expect(openToolOutput(content).textContent).toContain(content);
  });

  it('continues to render existing flat MCP text blocks', () => {
    const content = JSON.stringify([{ type: 'text', text: 'Public documentation\nNode.js API' }]);
    expect(openToolOutput(content).textContent).toContain('Public documentation\nNode.js API');
  });

  it('leaves unrelated JSON output intact', () => {
    const content = JSON.stringify({ content: [{ type: 'text', text: 'Public documentation' }] });
    expect(openToolOutput(content, 'CustomTool').textContent).toContain(content);
  });
});

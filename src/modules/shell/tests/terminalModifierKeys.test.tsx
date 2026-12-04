// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Terminal } from '@xterm/xterm';

import TerminalShortcutsPanel from '@/modules/shell/TerminalShortcutsPanel';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

function setup() {
  const textarea = document.body.appendChild(document.createElement('textarea'));
  const xterm = vi.fn();
  ['keydown', 'input', 'compositionend'].forEach((type) => textarea.addEventListener(type, xterm));
  const send = vi.fn();
  const wsRef = { current: { readyState: WebSocket.OPEN, send } as unknown as WebSocket };
  const terminalRef = { current: { textarea } as unknown as Terminal };
  render(<TerminalShortcutsPanel wsRef={wsRef} terminalRef={terminalRef} isConnected />);
  textarea.focus();
  const sent = () => send.mock.calls.map(([message]) => JSON.parse(message as string).data);
  const arm = (label: string) => fireEvent.click(screen.getByRole('button', { name: label }));
  return { textarea, xterm, sent, arm };
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

describe('TerminalShortcutsPanel modifiers', () => {
  it('applies CTRL to the next key of a hardware keyboard, once', () => {
    const { textarea, xterm, sent, arm } = setup();

    arm('CTRL');
    fireEvent.keyDown(textarea, { key: 'x' });
    fireEvent.keyDown(textarea, { key: 's' });

    expect(sent()).toEqual(['\x18']);
    expect(xterm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'CTRL' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('applies the modifiers to text from a soft keyboard and keeps it from xterm', () => {
    const { textarea, xterm, sent, arm } = setup();

    arm('CTRL');
    fireEvent.keyDown(textarea, { key: 'Unidentified', keyCode: 229 });
    fireEvent.input(textarea, { data: 's' });
    arm('ALT');
    fireEvent.input(textarea, { data: 'b' });

    expect(sent()).toEqual(['\x13', '\x1bb']);
    expect(xterm).not.toHaveBeenCalled();
  });

  it('moves focus to end a composition without xterm noticing', () => {
    const { textarea, sent, arm } = setup();
    const focusChanged = vi.fn();
    textarea.addEventListener('blur', focusChanged);
    textarea.addEventListener('focus', focusChanged);
    textarea.value = 'word';

    arm('CTRL');
    fireEvent.input(textarea, { data: 'x' });

    expect(sent()).toEqual(['\x18']);
    expect(focusChanged).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(textarea);
  });

  it.each([
    [' ', '\x00'],
    ['@', '\x00'],
    ['[', '\x1b'],
    ['\\', '\x1c'],
    [']', '\x1d'],
    ['^', '\x1e'],
    ['_', '\x1f'],
    ['X', '\x18'],
    ['1', '1'],
  ])('turns CTRL + %j into the control code a hardware keyboard sends', (typed, expected) => {
    const { textarea, sent, arm } = setup();

    arm('CTRL');
    fireEvent.input(textarea, { data: typed });

    expect(sent()).toEqual([expected]);
  });

  it('passes a soft-keyboard deletion on and stays armed', () => {
    const { textarea, xterm, sent, arm } = setup();
    textarea.value = 'ab';

    arm('CTRL');
    fireEvent.keyDown(textarea, { key: 'Unidentified', keyCode: 229 });
    textarea.value = 'a';
    fireEvent.input(textarea, { inputType: 'deleteContentBackward' });
    fireEvent.input(textarea, { data: 'x' });

    expect(sent()).toEqual(['\x7f', '\x18']);
    expect(xterm).not.toHaveBeenCalled();
  });

  it.each([
    ['a\u{1F600}', 'a', '\x7f'],
    ['a\u{1F600}\u{1F600}', 'a', '\x7f\x7f'],
    ['ab cd', 'ab ', '\x7f\x7f'],
  ])('sends one DEL per deleted code point (%j to %j)', (before, after, expected) => {
    const { textarea, sent, arm } = setup();
    textarea.value = before;

    arm('CTRL');
    fireEvent.keyDown(textarea, { key: 'Unidentified', keyCode: 229 });
    textarea.value = after;
    fireEvent.input(textarea, { inputType: 'deleteContentBackward' });

    expect(sent()).toEqual([expected]);
  });

  it.each([
    ['CTRL', 'insertLineBreak', '\x18'],
    ['CTRL', 'insertParagraph', '\x18'],
    ['ALT', 'insertLineBreak', '\x1bx'],
  ])('sends a soft-keyboard Enter with %s armed (%s) and stays armed', (modifier, inputType, chord) => {
    const { textarea, xterm, sent, arm } = setup();

    arm(modifier);
    fireEvent.keyDown(textarea, { key: 'Unidentified', keyCode: 229 });
    textarea.value = '\n';
    fireEvent.input(textarea, { inputType });

    expect(sent()).toEqual(['\r']);
    expect(textarea.value).toBe('');
    expect(screen.getByRole('button', { name: modifier }).getAttribute('aria-pressed')).toBe('true');
    expect(xterm).not.toHaveBeenCalled();

    fireEvent.input(textarea, { data: 'x' });

    expect(sent()).toEqual(['\r', chord]);
  });

  it('leaves other keys alone and stays armed', () => {
    const { textarea, xterm, sent, arm } = setup();

    arm('CTRL');
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(sent()).toEqual([]);
    expect(xterm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'CTRL' }).getAttribute('aria-pressed')).toBe('true');
  });
});

import assert from 'node:assert/strict';

import { test } from 'vitest';

import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { groupConsecutiveTools, groupTranscriptActivity, isToolGroupItem, locateLiveTurn } from '@/modules/chat/utils/toolGrouping';
import type { ChatMessage, NormalizedMessage } from '@/shared/types';

/**
 * The collapsed group's summary line is built here rather than in
 * ToolGroupContainer because producing it JSON.parses tool inputs, which can be
 * whole file contents. The component's useMemo could never cache it — grouping
 * allocates a fresh messages array on every pass — so it ran on every render of
 * the transcript, including ten times a second while streaming.
 */

const toolMessage = (toolName: string, toolInput: unknown): ChatMessage => ({
  type: 'tool',
  content: '',
  timestamp: '2024-01-01T00:00:00.000Z',
  isToolUse: true,
  toolName,
  toolInput: typeof toolInput === 'string' ? toolInput : JSON.stringify(toolInput),
});

const textMessage = (content: string): ChatMessage => ({
  type: 'assistant',
  content,
  timestamp: '2024-01-01T00:00:00.000Z',
});

const thinkingMessage = (): ChatMessage => ({
  type: 'assistant',
  content: 'deliberating',
  timestamp: '2024-01-01T00:00:00.000Z',
  isThinking: true,
});

test('mixed tool calls, thinking and narration fold together while every part of the last reply stays visible', () => {
  const progress = textMessage('Reading the implementation.');
  const read = toolMessage('Read', {});
  const thought = thinkingMessage();
  const edit = toolMessage('Edit', {});
  const first = textMessage('Implemented the change.');
  const second = textMessage('The tests passed.');
  const transcript = [progress, read, thought, edit, first, second];

  assert.deepEqual(groupTranscriptActivity(transcript, true), [[progress, read, thought, edit], first, second]);
  assert.deepEqual(groupTranscriptActivity(transcript, false), [[progress, read, edit], first, second]);
  assert.deepEqual(groupTranscriptActivity([first, second], true), [first, second]);
  assert.deepEqual(groupTranscriptActivity([thought], false), []);
});

test('keeps the latest update visible while tools run, including when no further reply arrives', () => {
  const first = textMessage('Checking the code.');
  const read = toolMessage('Read', {});
  const latest = textMessage('The change is in place.');
  const bash = toolMessage('Bash', {});
  assert.deepEqual(groupTranscriptActivity([first, read, latest, bash], true), [[first, read], latest, bash]);
});

test('new turns, errors, questions and background cards split activity into independent sections', () => {
  const read = toolMessage('Read', {});
  const bash = toolMessage('Bash', {});
  const answer = textMessage('Result.');
  const boundaries = [
    { ...answer, type: 'user' },
    { ...answer, type: 'error' },
    { ...bash, toolResult: { isError: true, content: 'Permission denied' } },
    { ...bash, toolStatus: 'failed' },
    toolMessage('AskUserQuestion', {}),
    toolMessage('ExitPlanMode', {}),
    { ...read, isSubagentContainer: true },
    { ...answer, contextCleared: true },
    { ...answer, sideQuestion: { sessionId: 's', sideQuestionId: 'q', status: 'done' as const } },
  ];
  for (const boundary of boundaries) {
    assert.deepEqual(groupTranscriptActivity([read, bash, boundary, read, bash, answer], true),
      [[read, bash], boundary, [read, bash], answer]);
  }
});

test('a run of same-tool calls is grouped and carries a precomputed preview', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', { file_path: '/a.ts' }),
    toolMessage('Read', { file_path: '/b.ts' }),
  ]);

  assert.equal(items.length, 1);
  const [group] = items;
  assert.ok(isToolGroupItem(group));
  assert.equal(group.preview, '/a.ts, /b.ts');
});

test('a group of more than two calls reports the remainder', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', { file_path: '/a.ts' }),
    toolMessage('Read', { file_path: '/b.ts' }),
    toolMessage('Read', { file_path: '/c.ts' }),
    toolMessage('Read', { file_path: '/d.ts' }),
  ]);

  const [group] = items;
  assert.ok(isToolGroupItem(group));
  assert.equal(group.preview, '/a.ts, /b.ts, +2 more');
});

test('a single tool call is not grouped', () => {
  const items = groupConsecutiveTools([toolMessage('Read', { file_path: '/a.ts' })]);

  assert.equal(items.length, 1);
  assert.equal(isToolGroupItem(items[0]), false);
});

test('different tools are not grouped together', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', { file_path: '/a.ts' }),
    toolMessage('Write', { file_path: '/b.ts' }),
  ]);

  assert.equal(items.length, 2);
  assert.equal(items.every((item) => !isToolGroupItem(item)), true);
});

test('a text turn splits a run', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', { file_path: '/a.ts' }),
    textMessage('some prose'),
    toolMessage('Read', { file_path: '/b.ts' }),
  ]);

  assert.equal(items.length, 3);
  assert.equal(items.filter(isToolGroupItem).length, 0);
});

test('an unparsable tool input does not throw while grouping', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', '{not json'),
    toolMessage('Read', '{also not json'),
  ]);

  const [group] = items;
  assert.ok(isToolGroupItem(group));
  // Read's getValue reads .file_path off the parsed input; the unparsable input
  // stays a string, so there is nothing to show. The group must still form, the
  // raw JSON must not leak into the summary line, and both calls must be
  // accounted for as unnamed.
  assert.equal(group.preview, '+2 more');
});

test('a tool with no config is previewed by what it operated on', () => {
  // Exercises the other half of getToolInputPreview: unknown tools resolve to
  // the Default config, whose title summarizes the input. Previewing the
  // config's own label instead made every unmapped provider tool collapse into
  // an identical, meaningless "Parameters, Parameters" line.
  const items = groupConsecutiveTools([
    toolMessage('SomeUnknownTool', { command: 'npm test' }),
    toolMessage('SomeUnknownTool', { file_path: '/repo/a.ts' }),
  ]);

  const [group] = items;
  assert.ok(isToolGroupItem(group));
  assert.equal(group.preview, 'npm test, /repo/a.ts');
});

test('the group carries the run\u2019s first timestamp, which is what the search jump matches on', () => {
  const items = groupConsecutiveTools([
    { ...toolMessage('Read', { file_path: '/a.ts' }), timestamp: '2024-01-01T10:00:00.000Z' },
    { ...toolMessage('Read', { file_path: '/b.ts' }), timestamp: '2024-01-01T10:00:05.000Z' },
  ]);

  const [group] = items;
  assert.ok(isToolGroupItem(group));
  assert.equal(group.timestamp, '2024-01-01T10:00:00.000Z');
});

test('a call the line cannot name is counted in the remainder', () => {
  // One of the two is named, so the other is "more" — the badge says x2 and the
  // line accounts for two calls.
  const items = groupConsecutiveTools([
    toolMessage('Read', { file_path: '/a.ts' }),
    toolMessage('Read', {}),
  ]);

  const [group] = items;
  assert.ok(isToolGroupItem(group));
  assert.equal(group.preview, '/a.ts, +1 more');
});

test('the named calls plus the remainder always add up to the group size', () => {
  // The invariant that keeps the summary honest next to ToolGroupContainer's
  // x{messages.length} badge. Subtracting the two preview slots instead of the
  // previews that produced text renders "+1 more" for three hidden calls.
  const items = groupConsecutiveTools([
    toolMessage('Read', {}),
    toolMessage('Read', { file_path: '/b.ts' }),
    toolMessage('Read', { file_path: '/c.ts' }),
  ]);

  const [group] = items;
  assert.ok(isToolGroupItem(group));
  assert.equal(group.preview, '/b.ts, +2 more');
});

test('a group that can name nothing still accounts for every call', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', {}),
    toolMessage('Read', {}),
    toolMessage('Read', {}),
    toolMessage('Read', {}),
    toolMessage('Read', {}),
  ]);

  const [group] = items;
  assert.ok(isToolGroupItem(group));
  assert.equal(group.preview, '+5 more');
});

test('hidden reasoning between two tool calls does not split the run', () => {
  // Codex interleaves reasoning between consecutive tool calls; with thinking
  // turned off those messages render nothing, so splitting on them would show
  // two ungrouped rows with an invisible gap between them.
  const items = groupConsecutiveTools([
    toolMessage('Read', { file_path: '/a.ts' }),
    thinkingMessage(),
    toolMessage('Read', { file_path: '/b.ts' }),
  ], false);

  assert.equal(items.length, 1);
  assert.equal(isToolGroupItem(items[0]), true);
});

test('reasoning the user can see does split the run', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', { file_path: '/a.ts' }),
    thinkingMessage(),
    toolMessage('Read', { file_path: '/b.ts' }),
  ], true);

  assert.equal(items.length, 3);
  assert.equal(items.filter(isToolGroupItem).length, 0);
});

test('showThinking defaults to on, so a caller that omits it does not collapse a visible turn', () => {
  const withThinkingShown = groupConsecutiveTools([
    toolMessage('Read', { file_path: '/a.ts' }),
    thinkingMessage(),
    toolMessage('Read', { file_path: '/b.ts' }),
  ]);

  assert.equal(withThinkingShown.length, 3);
});

test('a subagent container is never absorbed into a group', () => {
  // It renders its own nested transcript, so collapsing it into a one-line
  // summary would hide the whole subagent run.
  const items = groupConsecutiveTools([
    toolMessage('Task', { prompt: 'a' }),
    { ...toolMessage('Task', { prompt: 'b' }), isSubagentContainer: true },
  ]);

  assert.equal(items.length, 2);
  assert.equal(items.filter(isToolGroupItem).length, 0);
});

test('consecutive workflow launches keep their own cards instead of folding into a run', () => {
  // A collapsed run mounts nothing until expanded, which would hide two
  // workflows' names, statuses and the anchors the background-tasks strip
  // scrolls to.
  const items = groupConsecutiveTools([
    toolMessage('Workflow', { script: "export const meta = { name: 'a' }" }),
    toolMessage('Workflow', { script: "export const meta = { name: 'b' }" }),
  ]);

  assert.equal(items.length, 2);
  assert.ok(items.every((item) => !isToolGroupItem(item)));
});

/**
 * Grouping re-runs on every 100ms stream tick over a fresh array. The group
 * objects it hands back are props of the memoized ToolGroupContainer, so a run
 * whose rows did not change has to come back as the very same object — or
 * every collapsed group in the transcript re-renders ten times a second.
 */
test('an unchanged run comes back as the same group object', () => {
  const first = toolMessage('Read', { file_path: '/a.ts' });
  const second = toolMessage('Read', { file_path: '/b.ts' });
  const tail = textMessage('done');

  const [groupA] = groupConsecutiveTools([first, second, tail]);
  // A later tick: same rows, new array, plus a row appended after the run.
  const [groupB] = groupConsecutiveTools([first, second, tail, textMessage('more')]);

  assert.ok(isToolGroupItem(groupA) && isToolGroupItem(groupB));
  assert.equal(groupB, groupA, 'the group object must survive a stream tick');
  assert.equal(groupB.messages, groupA.messages, 'and so must its messages array');
});

test('a run that grew, changed rows, or changed showThinking is rebuilt', () => {
  const first = toolMessage('Read', { file_path: '/a.ts' });
  const second = toolMessage('Read', { file_path: '/b.ts' });

  const [initial] = groupConsecutiveTools([first, second]);
  assert.ok(isToolGroupItem(initial));

  const [grown] = groupConsecutiveTools([first, second, toolMessage('Read', { file_path: '/c.ts' })]);
  assert.ok(isToolGroupItem(grown));
  assert.notEqual(grown, initial);
  assert.equal(grown.preview, '/a.ts, /b.ts, +1 more');

  // A tool result arriving re-projects the row into a new object.
  const [replaced] = groupConsecutiveTools([first, { ...second, toolResult: { content: 'ok' } }]);
  assert.ok(isToolGroupItem(replaced));
  assert.notEqual(replaced, initial);

  // Hidden reasoning both joins runs and changes what the preview names.
  const [rehidden] = groupConsecutiveTools([first, thinkingMessage(), second], false);
  assert.ok(isToolGroupItem(rehidden));
  assert.notEqual(rehidden, initial);
});

const prompt = (content: string): ChatMessage => ({ type: 'user', content, timestamp: '2024-01-01T00:00:00.000Z' });

/** A finished turn, a new prompt, and the activity streaming in after it. */
function runningTranscript() {
  const earlierPrompt = prompt('Fix the bug.');
  const earlierSteps = [textMessage('Looking.'), toolMessage('Read', {}), toolMessage('Edit', {})];
  const earlierReply = textMessage('Fixed.');
  const currentPrompt = prompt('Now add a test.');
  const progress = textMessage('Adding it.');
  const steps = [thinkingMessage(), toolMessage('Read', {}), toolMessage('Read', {}), toolMessage('Bash', {})];
  const finished = [earlierPrompt, earlierSteps, earlierReply, currentPrompt];
  return { finished, currentPrompt, progress, steps, transcript: [earlierPrompt, ...earlierSteps, earlierReply, currentPrompt, progress, ...steps] };
}

test('the run in progress shows every step as it streams and folds once it completes', () => {
  const { finished, currentPrompt, progress, steps, transcript } = runningTranscript();

  const { start } = locateLiveTurn(transcript, null);
  assert.equal(start, transcript.indexOf(currentPrompt) + 1);
  const live = groupTranscriptActivity(transcript, true, start);
  // Earlier turns fold as usual; the running one renders as before this
  // feature: every row in view, only the same-tool run merged.
  assert.deepEqual(live.slice(0, 4), finished);
  assert.deepEqual(live.slice(4), groupConsecutiveTools([progress, ...steps], true));
  assert.equal(live.length, 8);

  // Completed with a reply: the whole turn folds behind it.
  const reply = textMessage('Added the test.');
  assert.deepEqual(groupTranscriptActivity([...transcript, reply], true).slice(4), [[progress, ...steps], reply]);
});

test('a stopped last turn keeps what it was doing in view until the next prompt', () => {
  const { progress, steps, transcript } = runningTranscript();
  // Stopped mid-run: no reply after the steps, so they stay as they streamed.
  assert.deepEqual(groupTranscriptActivity(transcript, true).slice(4), [progress, ...groupConsecutiveTools(steps, true)]);
  // Once something else is asked, the stopped turn is history and folds.
  const next = prompt('Try again.');
  assert.deepEqual(groupTranscriptActivity([...transcript, next], true).slice(4), [progress, steps, next]);
});

test('prompts steered into a run, side questions and task reports do not restart it', () => {
  const { currentPrompt, transcript } = runningTranscript();
  const first = locateLiveTurn(transcript, null);

  // A steered message is a prompt row; the run still starts where it did.
  const steer = prompt('Also cover the empty case.');
  const steered = [...transcript, steer, toolMessage('Edit', {})];
  const second = locateLiveTurn(steered, first.anchor);
  assert.equal(second.start, first.start);
  assert.deepEqual(second.anchor, { prompt: currentPrompt });

  // The optimistic prompt replaced by the saved one: found again by its words,
  // also when the steered message turns up in the same render.
  const savedPrompt = { ...currentPrompt, id: 'saved' };
  const saved = steered.map((message) => (message === currentPrompt ? savedPrompt : message));
  assert.equal(locateLiveTurn(saved, second.anchor).start, first.start);
  assert.deepEqual(locateLiveTurn(saved, first.anchor), { start: first.start, anchor: { prompt: savedPrompt } });

  // Neither a side question nor a task report is a new prompt.
  const aside: ChatMessage = { ...prompt('Quick question?'), sideQuestion: { sideQuestionId: 'q', sessionId: 's', status: 'done' } };
  const report: ChatMessage = { ...prompt('Task finished.'), isTaskNotification: true };
  assert.equal(locateLiveTurn([...transcript, aside, report], null).start, first.start);

  // Still loading: no guess, the next call decides.
  assert.deepEqual(locateLiveTurn([], null), { start: 0, anchor: null });
  // Unchanged: the same anchor object, so the caller has nothing to store.
  assert.equal(locateLiveTurn(steered, second.anchor).anchor, second.anchor);
});

test('a run whose prompt is not loaded keeps its start when messages are steered into it', () => {
  const at = (minute: number, message: ChatMessage): ChatMessage =>
    ({ ...message, timestamp: new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString() });
  const page = [at(10, toolMessage('Read', {})), at(11, toolMessage('Bash', {}))];
  const opened = locateLiveTurn(page, null);
  assert.equal(opened.start, 0);

  const steered = [...page, at(12, prompt('Also cover the empty case.')), at(13, toolMessage('Edit', {}))];
  const afterSteer = locateLiveTurn(steered, opened.anchor);
  assert.equal(afterSteer.start, 0);

  // An older page brings the prompt in, after a finished turn.
  const older = [
    at(1, prompt('Fix the bug.')), at(2, textMessage('Fixed.')),
    at(3, prompt('Now add a test.')), at(4, toolMessage('Read', {})),
  ];
  const located = locateLiveTurn([...older, ...steered], afterSteer.anchor);
  assert.equal(located.start, 3);

  // The transcript is reset to its latest page: the prompt is gone again, and
  // the steered message left on that page must not pass for it.
  assert.equal(locateLiveTurn(steered.map((message) => ({ ...message })), located.anchor).start, 0);
});

test('of two prompts with the same words, the replaced one is the closer in time', () => {
  const at = (second: number, message: ChatMessage): ChatMessage =>
    ({ ...message, timestamp: new Date(Date.UTC(2026, 0, 1, 10, 0, second)).toISOString() });
  const transcript = [at(0, prompt('continue')), at(1, textMessage('Done.')), at(60, prompt('continue')), at(61, toolMessage('Read', {}))];
  const { start, anchor } = locateLiveTurn(transcript, null);
  assert.equal(start, 3);
  const saved = [...transcript.slice(0, 2), at(62, prompt('continue')), at(63, toolMessage('Read', {})), at(90, prompt('continue'))];
  assert.equal(locateLiveTurn(saved, anchor).start, 3);
});

test('what a background task returned stays out of the activity group that follows it', () => {
  const report = '<task-notification><task-id>t1</task-id><status>completed</status><summary>Agent "review" completed</summary><result>Two problems found.</result></task-notification>';
  const row = (id: string, message: Partial<NormalizedMessage>): NormalizedMessage =>
    ({ id, sessionId: 's', provider: 'claude', timestamp: '2026-01-01T10:00:00.000Z', ...message } as NormalizedMessage);
  const rows = normalizedToChatMessages([
    row('1', { kind: 'text', role: 'user', content: report }),
    row('2', { kind: 'tool_use', toolName: 'Read', toolId: 'r', toolInput: {} }),
    row('3', { kind: 'thinking', content: 'Check both.' }),
    row('4', { kind: 'text', role: 'assistant', content: 'Fixed both.' }),
  ]);
  assert.equal(rows.length, 5);
  const [summary, result, read, thinking, reply] = rows;
  assert.equal(result.content, 'Two problems found.');
  assert.deepEqual(groupTranscriptActivity(rows, true), [summary, result, [read, thinking], reply]);
});

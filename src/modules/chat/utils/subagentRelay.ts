/** Who a message from the subagent window is for. `id` is the agent id `SendMessage` addresses. */
export type SubagentMessageTarget = {
  id: string;
  label: string;
};

/**
 * Sent right away, waiting in the session's queue, not taken at all, or taken
 * into a turn that ended before the main agent read it.
 */
export type SubagentSendResult = 'sent' | 'queued' | 'refused' | 'unread';

/**
 * Claude Code has no input for a message addressed to one subagent: the stream
 * takes user turns for the main agent only, and the main agent hands text to a
 * running (or finished) subagent with its `SendMessage` tool. The window
 * therefore sends the main agent a turn that asks for exactly that hand-off.
 * The text is fenced so that nothing in it reads as part of the instruction.
 */
export function buildSubagentRelay(target: SubagentMessageTarget, text: string): string {
  const label = target.label.replace(/["\r\n]+/g, ' ').trim() || 'agent';
  const body = text.trim().replace(/<\/message>/gi, '<\\/message>');
  return [
    `Message for subagent "${label}" (agent id ${target.id}):`,
    '<message>',
    body,
    '</message>',
    `Pass it on with SendMessage (to: "${target.id}"), word for word, and do nothing else this turn. Do not answer it yourself.`,
  ].join('\n');
}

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
 * The text is fenced so that nothing in it reads as part of the instruction,
 * by a tag it does not contain itself: it is to arrive word for word, so
 * nothing in it can be escaped.
 */
export function buildSubagentRelay(target: SubagentMessageTarget, text: string): string {
  const label = target.label.replace(/["\r\n]+/g, ' ').trim() || 'agent';
  const body = text.trim();
  let tag = 'message';
  // `</message-1` also starts `</message-12`, so every leading part of a number
  // is taken. Nine digits are enough: no text holds that many closing tags.
  const taken = new Set<string>();
  for (const [, digits = ''] of body.matchAll(/<\/message(?:-(\d{1,9}))?/gi)) {
    for (let length = 0; length <= digits.length; length += 1) {
      taken.add(digits.slice(0, length));
    }
  }
  if (taken.size > 0) {
    let n = 1;
    while (taken.has(String(n))) {
      n += 1;
    }
    tag = `message-${n}`;
  }
  return [
    `Message for subagent "${label}" (agent id ${target.id}):`,
    `<${tag}>`,
    body,
    `</${tag}>`,
    `Pass it on with SendMessage (to: "${target.id}"), word for word, and do nothing else this turn. Do not answer it yourself.`,
  ].join('\n');
}

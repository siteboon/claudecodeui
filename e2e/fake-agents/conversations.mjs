// The conversations the fake agents know by heart.
//
// A test sends `prompt` through the real chat composer and expects `reply` on
// screen. The fake looks the prompt up here, so a test and the fake can never
// disagree about what should come back. Keep the prompts the kind of thing a
// person would type: they show up in screenshots.
//
// `conversations` is what the fake Claude knows. The other agents know fewer
// prompts and sign their replies, see `conversationsOf` below.
//
// To cover a new journey, add an entry here and use it from the test.

export const conversations = {
  greeting: {
    prompt: 'Say hello to the team',
    reply: 'Hello team. Everything you see here was produced without a Claude account.',
  },
  // A second prompt, for journeys that carry a conversation on.
  followUp: {
    prompt: 'And say goodbye to the team',
    reply: 'Goodbye team. This reply carries the same conversation on.',
  },
  // Another subject, for journeys that need a second session next to the first.
  projectName: {
    prompt: 'Suggest a name for this project',
    reply: 'How about "Lighthouse"? It is short and easy to say.',
  },
  // Claude asks for permission to write a file. `tool.input.file_path` is
  // relative to the project. `replyWhenDenied` is what it says after a refusal.
  createFile: {
    prompt: 'Create a notes file for this project',
    tool: { name: 'Write', input: { file_path: 'notes.md', content: '# Notes\n\nWritten during an end-to-end test.\n' } },
    reply: 'Done. The notes are in notes.md.',
    replyWhenDenied: 'Understood, I left the project as it was.',
  },
  // Slow enough to press Stop while it is still being written.
  longAnswer: {
    prompt: 'Explain how this project is organised, in detail',
    reply: Array.from({ length: 40 }, (_, index) => `Part ${index + 1} of the explanation.`).join(' '),
    delayBetweenWordsMs: 150,
  },
};

/**
 * What another agent answers to the same prompts. Each reply names its agent,
 * so a journey can tell that its prompt reached the agent that was chosen.
 */
function conversationsOf(agent) {
  return {
    greeting: {
      prompt: conversations.greeting.prompt,
      reply: `Hello team. This reply was written by the fake ${agent}.`,
    },
    followUp: {
      prompt: conversations.followUp.prompt,
      reply: `Goodbye team. The fake ${agent} carried the same conversation on.`,
    },
    steering: {
      prompt: 'Explain this project while I send a correction',
      reply: Array.from({ length: 8 }, (_, index) => `Part ${index + 1} of what the fake ${agent} explains.`).join(' '),
      delayBetweenWordsMs: 150,
    },
    longAnswer: {
      prompt: conversations.longAnswer.prompt,
      reply: Array.from({ length: 40 }, (_, index) => `Part ${index + 1} of what the fake ${agent} explains.`).join(' '),
      delayBetweenWordsMs: conversations.longAnswer.delayBetweenWordsMs,
    },
  };
}

export const codexConversations = conversationsOf('Codex');
export const cursorConversations = conversationsOf('Cursor');
export const openCodeConversations = conversationsOf('OpenCode');
export const antigravityConversations = conversationsOf('Antigravity');

/** The reply for a prompt nobody scripted, so a fake is also usable by hand. */
export function unscriptedReply(prompt, agent = 'Claude') {
  const firstLine = prompt.split('\n').find((line) => line.trim())?.trim() ?? '';
  return `The fake ${agent} has no scripted reply for "${firstLine}".`;
}

/** Looks a prompt up by its exact text, ignoring surrounding whitespace, in what one agent knows. */
export function findConversation(prompt, known = conversations) {
  const wanted = prompt.trim();
  return Object.values(known).find((conversation) => conversation.prompt === wanted) ?? null;
}

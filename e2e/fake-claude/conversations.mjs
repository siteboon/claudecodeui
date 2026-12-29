// The conversations the fake Claude knows by heart.
//
// A test sends `prompt` through the real chat composer and expects `reply` on
// screen. The fake (claude.mjs) looks the prompt up here, so a test and the
// fake can never disagree about what should come back. Keep the prompts the
// kind of thing a person would type: they show up in screenshots.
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

/** The reply for a prompt nobody scripted, so the fake is also usable by hand. */
export function unscriptedReply(prompt) {
  const firstLine = prompt.split('\n').find((line) => line.trim())?.trim() ?? '';
  return `The fake Claude has no scripted reply for "${firstLine}".`;
}

/** Looks a prompt up by its exact text, ignoring surrounding whitespace. */
export function findConversation(prompt) {
  const wanted = prompt.trim();
  return Object.values(conversations).find((conversation) => conversation.prompt === wanted) ?? null;
}

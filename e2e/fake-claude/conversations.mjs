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

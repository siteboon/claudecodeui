/**
 * What the server writes into a chat around a usage-limit pause. The user sees
 * these as messages in the conversation, so they follow the interface language.
 */
type PauseTexts = {
  /** Asks the running turn to stop; `resetsIn` is an already formatted duration. */
  ask: (input: { percent: number; resetsIn: string }) => string;
  /** Sent once the limit has reset. */
  resume: string;
  duration: (hours: number, minutes: number) => string;
};

const TEXTS: Record<'en' | 'ru', PauseTexts> = {
  en: {
    ask: ({ percent, resetsIn }) =>
      `[Automatic message from CloudCLI] ${percent}% of the plan's 5-hour limit is used. `
      + 'Get to the nearest good stopping point and stop: start no new large steps and no agents, '
      + 'and say briefly what is done and what is left. '
      + `The limit resets in ${resetsIn}; you will then be asked automatically to continue. `
      + 'Only if nothing at all is left to do, make the last line of your reply exactly "All work is finished."; otherwise leave that line out.',
    resume: '[Automatic message from CloudCLI] The 5-hour limit has reset. Continue the work from where it stopped. '
      + 'Check first which of the started steps actually finished. If everything is already done, just say so.',
    duration: (hours, minutes) => (hours > 0 ? `${hours} h ${minutes} min` : `${minutes} min`),
  },
  ru: {
    ask: ({ percent, resetsIn }) =>
      `[Автоматическое сообщение CloudCLI] Использовано ${percent}% 5-часового лимита подписки. `
      + 'Дойди до ближайшего удобного места и остановись: не начинай новых больших шагов и не запускай агентов, '
      + 'коротко напиши, что сделано и что осталось. '
      + `Лимит сбросится через ${resetsIn}, тогда тебя автоматически попросят продолжить. `
      + 'Только если не осталось совсем ничего, последней отдельной строкой ответа напиши ровно «Вся работа закончена.», иначе эту строку не упоминай.',
    resume: '[Автоматическое сообщение CloudCLI] 5-часовой лимит сбросился. Продолжи работу с того места, где она остановилась. '
      + 'Сначала проверь, какие из начатых шагов действительно завершились. Если всё уже сделано, просто скажи об этом.',
    duration: (hours, minutes) => (hours > 0 ? `${hours} ч ${minutes} мин` : `${minutes} мин`),
  },
};

export function pauseTexts(language: unknown): PauseTexts {
  return language === 'ru' ? TEXTS.ru : TEXTS.en;
}

// Either language: the reply follows the conversation's, not the interface's.
// The line has to stand alone: a reply with work left may still quote it.
const FINISHED_LINE = /(?:^|\n)["'«“*_\s]*(?:all work is finished|вся работа закончена)[.!]?["'»”*_\s]*$/i;

/** Whether a reply ends with the line that says nothing is left to continue. */
export function saysNothingIsLeft(reply: string): boolean {
  return FINISHED_LINE.test(reply);
}

// Claude Code's own row for a refused request, as the whole reply.
const FIVE_HOUR_LIMIT_ROW = /^You['’]ve hit your (?:5-hour|session) limit\b.{0,120}$/i;

/** Whether a reply is Claude Code reporting that the five-hour limit stopped it. */
export function isFiveHourLimitRow(reply: string): boolean {
  return FIVE_HOUR_LIMIT_ROW.test(reply.trim());
}

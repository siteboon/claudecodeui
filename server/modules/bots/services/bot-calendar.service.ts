import { AppError } from '@/shared/index.js';

/** Validate the browser's wall-clock schedule before the bot dispatcher stores it. */
export function calendarSchedule(input: Record<string, unknown>) {
  const { time, zone, days } = input;
  if (typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time) &&
    typeof zone === 'string' && zone.length < 100 && Array.isArray(days) &&
    days.length && days.length <= 7 && days.every((n) => Number.isInteger(n) && n >= 0 && n <= 6)) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: zone });
      return JSON.stringify({ time, zone, days });
    } catch { /* reject unknown time zones below */ }
  }
  throw new AppError('Check the time, days and time zone.', { statusCode: 400, code: 'INVALID_CALENDAR' });
}

/** Return the next calendar occurrence, skipping missing local times and a repeated DST hour. */
export function nextCalendarRun(schedule: string, now: number): number {
  const { time, zone, days, hours } = JSON.parse(schedule);
  if (Array.isArray(hours)) {
    return Math.min(...hours.map((hour) => nextCalendarRun(JSON.stringify({
      time: String(hour).padStart(2, '0') + ':00', zone, days,
    }), now)));
  }
  const [hour, minute] = time.split(':').map(Number);
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, hourCycle: 'h23', month: '2-digit', year: 'numeric', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  });
  const wall = (epoch: number) => {
    const parts = Object.fromEntries(formatter.formatToParts(epoch).map((p) => [p.type, Number(p.value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  };
  const local = wall(now);
  const date = new Date(local);
  date.setUTCHours(hour, minute, 0, 0);
  for (let i = 0; i <= 14; i++, date.setUTCDate(date.getUTCDate() + 1)) {
    const target = date.getTime();
    if (target <= local || !days.includes(date.getUTCDay())) continue;
    let candidate = target;
    for (let pass = 0; pass < 3; pass++) candidate += target - wall(candidate);
    if (candidate > now && wall(candidate) === target) return candidate;
  }
  throw new Error('Invalid calendar schedule');
}

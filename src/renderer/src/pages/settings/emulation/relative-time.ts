const MILLISECONDS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;
const MINUTES_PER_DAY = MINUTES_PER_HOUR * HOURS_PER_DAY;

export function formatRelativeShort(ts: number, language: string): string {
  const minutes = Math.floor((Date.now() - ts) / MILLISECONDS_PER_MINUTE);

  let value: number;
  let unit: Intl.RelativeTimeFormatUnit;

  if (minutes < 1) {
    value = 0;
    unit = "second";
  } else if (minutes < MINUTES_PER_HOUR) {
    value = -minutes;
    unit = "minute";
  } else if (minutes < MINUTES_PER_DAY) {
    value = -Math.floor(minutes / MINUTES_PER_HOUR);
    unit = "hour";
  } else {
    value = -Math.floor(minutes / MINUTES_PER_DAY);
    unit = "day";
  }

  return new Intl.RelativeTimeFormat(language, {
    numeric: "auto",
    style: "short",
  }).format(value, unit);
}

/** Ultra-compact age format for cramming into a small icon button —
 * "30 м", "1 ч", "2 д" — no "ago"/"назад", just a number and one letter. */
/** Ultra-compact age format for cramming into a small icon button —
 * "30 м", "1 ч", "2 д" — no "ago"/"назад", just a number and one letter.
 * Russian keeps its own short suffixes (м/ч/д); every other language
 * falls back to the English-style m/h/d, since translating a single
 * letter abbreviation into 30+ languages individually isn't practical
 * and m/h/d reads as reasonably universal shorthand either way. */
export function formatCompactAge(ts: number, language?: string): string {
  const isRussian = (language ?? "").toLowerCase().startsWith("ru");
  const suffixes = isRussian
    ? { minute: "м", hour: "ч", day: "д" }
    : { minute: "m", hour: "h", day: "d" };

  const minutes = Math.floor((Date.now() - ts) / MILLISECONDS_PER_MINUTE);

  if (minutes < 1) return `<1 ${suffixes.minute}`;
  if (minutes < MINUTES_PER_HOUR) return `${minutes} ${suffixes.minute}`;

  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  if (hours < HOURS_PER_DAY) return `${hours} ${suffixes.hour}`;

  const days = Math.floor(hours / HOURS_PER_DAY);
  return `${days} ${suffixes.day}`;
}

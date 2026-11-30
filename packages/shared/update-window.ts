// IANA zones are persisted, never a fixed UTC offset (DST is applied by Intl).
function windowFormatter(zone: unknown): Intl.DateTimeFormat | null {
  if (typeof zone !== 'string' || zone.length > 100) return null;
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, weekday: 'short', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', hourCycle: 'h23',
    });
  } catch {
    return null;
  }
}

export function validTimezone(zone: unknown): zone is string {
  return windowFormatter(zone) !== null;
}

function windowAt(formatter: Intl.DateTimeFormat, instant: Date) {
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(part => [part.type, part.value]));
  const hour = Number(parts.hour);
  return {open: parts.weekday === 'Mon' && hour >= 3 && hour < 5, key: `${parts.year}-${parts.month}-${parts.day}`};
}

export function updateWindow(zone: string | null | undefined, now = new Date()) {
  const formatter = windowFormatter(zone);
  return formatter ? windowAt(formatter, now) : {open: false, key: null};
}

export function nextUpdateWindow(zone: string | null | undefined, now = new Date()): string | null {
  const formatter = windowFormatter(zone);
  if (!formatter) return null;
  if (windowAt(formatter, now).open) return now.toISOString();
  // Walk UTC instants so local offset changes and quarter-hour zones keep their original semantics.
  const step = 15 * 60_000;
  const end = now.getTime() + 8 * 86_400_000;
  for (let t = Math.ceil(now.getTime() / step) * step; t < end; t += step) {
    const candidate = new Date(t);
    if (windowAt(formatter, candidate).open) return candidate.toISOString();
  }
  return null;
}

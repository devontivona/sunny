/** When a schedule runs, in words, for someone who doesn't read cron. */

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS =
  'January February March April May June July August September October November December'.split(
    ' ',
  );
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTH_NAMES = MONTHS.map((m) => m.slice(0, 3).toLowerCase());

const list = (items: string[]) =>
  items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
const every = (n: number, unit: string) => (n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`);
const nth = (n: number) => {
  const end = n % 100 > 10 && n % 100 < 14 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
  return `${n}${end}`;
};
const clock = (hour: number, minute: number) =>
  `${hour % 12 || 12}${minute ? `:${String(minute).padStart(2, '0')}` : ''} ${hour < 12 ? 'AM' : 'PM'}`;

/** The values a field like `1,3-5` names. Null if it is anything else, `*` included. */
function values(field: string, names: string[] = [], from = 0): number[] | null {
  const one = (text: string) => {
    const named = names.indexOf(text.toLowerCase());
    return named >= 0 ? named + from : /^\d+$/.test(text) ? Number(text) : NaN;
  };
  const out: number[] = [];
  for (const part of field.split(',')) {
    const [a = NaN, b = a, more] = part.split('-').map(one);
    if (more !== undefined || !(a <= b)) return null;
    for (let n = a; n <= b; n++) out.push(n);
  }
  return out;
}

/** Null when there is no short way to say it. */
function days(dom: string, month: string, dow: string): string | null {
  const months = month === '*' ? null : values(month, MONTH_NAMES, 1);
  if (month !== '*' && !months) return null;
  if (dom !== '*') {
    const dates = values(dom);
    if (!dates || dow !== '*') return null; // cron runs on either, which nobody means
    if (months)
      return `Every year on ${list(months.flatMap((m) => dates.map((d) => `${MONTHS[m - 1]} ${d}`)))}`;
    return `Every month on the ${list(dates.map(nth))}`;
  }
  if (months) return null;
  if (dow === '*') return 'Every day';
  const week = values(dow, DAY_NAMES);
  if (!week) return null;
  const set = [...new Set(week.map((d) => d % 7))].sort();
  if (set.length === 7) return 'Every day';
  if (set.join() === '1,2,3,4,5') return 'Every weekday';
  if (set.join() === '0,6') return 'Every weekend day';
  return `Every ${list(set.map((d) => DAYS[d]!))}`;
}

function describeCron(spec: string): string | null {
  const [minute = '', hour = '', dom = '', month = '', dow = '', more] = spec.trim().split(/\s+/);
  if (!dow || more) return null;
  const on = days(dom, month, dow);
  if (!on) return null;
  const step = (field: string) => Number(/^\*\/(\d+)$/.exec(field)?.[1] ?? (field === '*' ? 1 : 0));
  const and =
    on === 'Every day'
      ? ''
      : `, ${on.toLowerCase().replace(/\b(sun|mon|tues|wednes|thurs|fri|satur)day\b/g, (d) => d[0]!.toUpperCase() + d.slice(1))}`;
  if (step(minute) && hour === '*') return every(step(minute), 'minute') + and;
  const minutes = values(minute);
  if (minutes?.length !== 1) return null;
  if (step(hour)) return every(step(hour), 'hour') + and;
  const hours = values(hour);
  return hours && `${on} at ${list(hours.map((h) => clock(h, minutes[0]!)))}`;
}

/** Null for something that happens once. */
export function describeSchedule(kind: string, spec: string): string | null {
  if (kind === 'once') return null;
  if (kind === 'cron') return describeCron(spec) ?? 'On a custom schedule';
  const [, n, unit] = /^(\d+)\s*([smhd])$/.exec(spec.trim()) ?? [];
  if (!n) return 'On a custom schedule';
  return every(Number(n), { s: 'second', m: 'minute', h: 'hour', d: 'day' }[unit as 's']);
}

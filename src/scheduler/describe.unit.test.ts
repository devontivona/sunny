import { expect, it } from 'vitest';
import { describeSchedule } from './describe.js';

it.each([
  ['0 9 * * *', 'Every day at 9 AM'],
  ['0 9,12,15,18,21 * * *', 'Every day at 9 AM, 12 PM, 3 PM, 6 PM and 9 PM'],
  ['30 0 * * *', 'Every day at 12:30 AM'],
  ['5 8-10 * * 1-5', 'Every weekday at 8:05 AM, 9:05 AM and 10:05 AM'],
  ['0 9 * * 0', 'Every Sunday at 9 AM'],
  ['0 9 * * 7', 'Every Sunday at 9 AM'],
  ['0 17 * * mon,THU', 'Every Monday and Thursday at 5 PM'],
  ['0 10 * * 6,0', 'Every weekend day at 10 AM'],
  ['0 9 1,22 * *', 'Every month on the 1st and 22nd at 9 AM'],
  ['0 9 11 3 *', 'Every year on March 11 at 9 AM'],
  ['*/15 * * * *', 'Every 15 minutes'],
  ['* * * * *', 'Every minute'],
  ['0 * * * *', 'Every hour'],
  ['30 */4 * * *', 'Every 4 hours'],
  ['0 */2 * * 1-5', 'Every 2 hours, every weekday'],
  ['*/30 * * * 2', 'Every 30 minutes, every Tuesday'],
  ['0 9 1 * 1', 'On a custom schedule'],
  ['0 9 L * *', 'On a custom schedule'],
  ['1-10/3 9 * * *', 'On a custom schedule'],
  ['0,30 9 * * *', 'On a custom schedule'],
])('says %s as "%s"', (cron, words) => expect(describeSchedule('cron', cron)).toBe(words));

it('says intervals, and nothing for a reminder', () => {
  expect(describeSchedule('interval', '2h')).toBe('Every 2 hours');
  expect(describeSchedule('interval', '1d')).toBe('Every day');
  expect(describeSchedule('once', '2027-01-03T09:00:00Z')).toBeNull();
});

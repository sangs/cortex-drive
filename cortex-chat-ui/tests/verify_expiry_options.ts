// D-40 free-form expiry (owner 2026-12-10). Run: node --experimental-strip-types --no-warnings tests/verify_expiry_options.ts
import assert from 'node:assert';
import { parseDuration, expiryFromMinutes, expiryFromDays } from '../utils/expiryOptions.ts';

const ok: [string, number][] = [
    ['2 days', 2880], ['3d', 4320], ['1hr', 60], ['1 hour', 60], ['30 mins', 30], ['30m', 30], ['1 week', 10080],
    ['1 week 2 days', 12960], ['1 hr 30 mins', 90], ['1.5 hours', 90], ['2 Days', 2880], ['1 day, 6 hours', 1800],
];
for (const [t, want] of ok) assert.deepStrictEqual(parseDuration(t), { minutes: want }, t);
for (const bad of ['', '2', 'soon', '3 fortnights', '1 min', '400 days', '2 days later'])
    assert.ok('error' in parseDuration(bad), `refused: "${bad}"`);
assert.strictEqual(expiryFromMinutes(90, Date.UTC(2026, 0, 1)), '2026-01-01T01:30:00.000Z');
assert.strictEqual(expiryFromDays(0), null);
console.log(`verify_expiry_options: ${ok.length + 9} checks passed`);

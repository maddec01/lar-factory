import assert from 'node:assert/strict';
import { test } from 'vite-plus/test';

import { createCooldown } from './cooldown.ts';

test('a rate limit holds every call back until the limit resets', async () => {
    const cooldown = createCooldown('gh', async () => 10_000);

    cooldown.check(0);
    await cooldown.failed('gh: API rate limit exceeded for user ID 1.', 1_000);
    assert.throws(() => cooldown.check(9_999), /gh is rate limited/);
    assert.equal(cooldown.until(9_999), 10_000);
    cooldown.check(10_000);
    assert.equal(cooldown.until(10_000), 0);
});

test('reset clears an active cooldown window and restores the initial backoff duration', async () => {
    const cooldown = createCooldown('gh');

    await cooldown.failed('HTTP 429 Too Many Requests', 1_000);
    assert.equal(cooldown.until(1_000), 61_000);
    await cooldown.failed('HTTP 429 Too Many Requests', 61_000);
    assert.equal(cooldown.until(61_000), 181_000);
    assert.throws(() => cooldown.check(61_000), /gh is rate limited/);

    cooldown.reset();
    assert.equal(cooldown.until(61_000), 0);
    cooldown.check(61_000);

    await cooldown.failed('HTTP 429 Too Many Requests', 200_000);
    assert.equal(cooldown.until(200_000), 260_000);
});

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createCrawlCompletion } = require('../crawlCompletion');

function fixture(execute) {
  let timer;
  const calls = [];
  const completion = createCrawlCompletion({
    execute: async (action) => { calls.push(action); await execute?.(); },
    now: () => 500,
    schedule(callback, delay) { timer = { callback, delay }; return timer; },
    clear(handle) { handle.cleared = true; },
  });
  return { completion, calls, timer: () => timer };
}

const success = { status: 'success', failed: 0 };

test('uses the selection at successful completion and runs only after 60 seconds', async () => {
  const { completion, calls, timer } = fixture();
  assert.equal(completion.snapshot().action, 'none');
  completion.setAction('hibernate');
  assert.equal(completion.start(), true);
  assert.equal(completion.start(), false);
  completion.setAction('sleep');
  const { power } = completion.finish(success);
  assert.equal(power.action, 'sleep');
  assert.equal(power.result, 'success');
  assert.equal(power.failed, 0);
  assert.equal(power.deadline, 60_500);
  assert.equal(timer().delay, 60_000);
  assert.deepEqual(calls, []);
  completion.setAction('none'); // Only affects future tasks.
  await timer().callback();
  assert.deepEqual(calls, ['sleep']);
  assert.equal(completion.snapshot().power.status, 'done');
  assert.equal(completion.cancel(power.id), false);
});

test('cancels only the matching countdown and invalidates stale callbacks', async () => {
  const { completion, calls, timer } = fixture();
  completion.setAction('hibernate');
  completion.start();
  const { power } = completion.finish(success);
  assert.equal(completion.cancel('stale'), false);
  assert.equal(completion.cancel(power.id), true);
  assert.equal(completion.snapshot().power.status, 'canceled');
  assert.equal(timer().cleared, true);
  await timer().callback();
  assert.deepEqual(calls, []);
  completion.start();
  completion.finish(success);
  const oldTimer = timer();
  completion.start();
  await oldTimer.callback();
  assert.deepEqual(calls, []);
});

for (const [status, failed, action] of [['failed', 1, 'hibernate'], ['partial', 2, 'sleep']]) {
  test(`schedules and runs the selected action for ${status}`, async () => {
    const { completion, calls, timer } = fixture();
    completion.setAction(action);
    completion.start();
    const { power } = completion.finish({ status, failed });
    assert.equal(power.status, 'pending');
    assert.equal(power.result, status);
    assert.equal(power.failed, failed);
    assert.equal(timer().delay, 60_000);
    assert.deepEqual(calls, []);
    await timer().callback();
    assert.deepEqual(calls, [action]);
  });
}

test('no action for manual cancellation, ineligible requests, or no selection', () => {
  const { completion, timer } = fixture();
  completion.start();
  assert.equal(completion.finish(success).power, null);
  completion.setAction('sleep');
  completion.start();
  assert.equal(completion.finish({ status: 'canceled', failed: 0 }).power, null);
  completion.start();
  assert.equal(completion.finish(success, false).power, null);
  assert.equal(timer(), undefined);
  assert.throws(() => completion.setAction('prototype'), /无效/);
});

test('surfaces executor failures', async () => {
  const { completion, calls, timer } = fixture(() => { throw new Error('Windows 休眠未启用'); });
  completion.setAction('hibernate');
  completion.start();
  completion.finish(success);
  await timer().callback();
  assert.deepEqual(calls, ['hibernate']);
  assert.equal(completion.snapshot().power.status, 'failed');
  assert.match(completion.snapshot().power.message, /休眠未启用/);
});

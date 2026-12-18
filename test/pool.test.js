'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runPool } = require('../src/utils/pool');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a slow item does not hold back the other workers', async () => {
  const done = [];
  const started = Date.now();
  await runPool(['slow', 'a', 'b', 'c', 'd'], { concurrency: 2, worker: async item => {
    await wait(item === 'slow' ? 100 : 10);
    done.push(item);
  } });
  // With batches of two, every fast item would wait for "slow"; here they finish first.
  assert.deepEqual(done, ['a', 'b', 'c', 'd', 'slow']);
  assert.ok(Date.now() - started < 150);
});

test('the pool keeps its concurrency limit, skips items, stops on request and reports a worker error', async () => {
  let active = 0;
  let peak = 0;
  const seen = [];
  await runPool([1, 2, 3, 4, 5, 6], { concurrency: 3, skip: item => item === 4, worker: async item => {
    active++; peak = Math.max(peak, active); seen.push(item);
    await wait(5);
    active--;
  } });
  assert.equal(peak, 3);
  assert.deepEqual(seen.sort(), [1, 2, 3, 5, 6]);
  let stop = false;
  const stopped = [];
  await runPool([1, 2, 3, 4], { concurrency: 1, shouldStop: () => stop, worker: async item => { stopped.push(item); stop = item === 2; } });
  assert.deepEqual(stopped, [1, 2]);
  await assert.rejects(runPool([1, 2, 3], { concurrency: 2, worker: async item => { if (item === 2) throw new Error('boom'); } }), /boom/);
});

test('maintenance runs once, only when no item is in progress', async () => {
  let active = 0;
  let processed = 0;
  let due = false;
  const passes = [];
  await runPool([...Array(12).keys()], {
    concurrency: 3,
    worker: async () => { active++; await wait(3); processed++; if (processed === 5) due = true; active--; },
    maintenance: { due: () => due, run: async () => { passes.push(active); await wait(5); due = false; } },
  });
  assert.deepEqual(passes, [0]);
  assert.equal(processed, 12);
});

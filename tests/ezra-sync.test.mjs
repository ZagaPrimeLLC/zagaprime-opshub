import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createEzraSync, outcome } from '../lib/ezra-sync-core.mjs';

test('terminal states preserve the approved merged/closed policy', () => {
  assert.equal(outcome([{ state: 'merged' }]), 'done');
  assert.equal(outcome([{ state: 'merged' }, { state: 'closed' }]), 'done');
  assert.equal(outcome([{ state: 'closed' }]), 'cancelled');
  assert.equal(outcome([{ state: 'merged' }, { state: 'open' }]), null);
});

test('missing, malformed and unreadable evidence never completes a job', () => {
  for (const states of [[], [null], [{ state: 'merged' }, null],
    [{ state: 'merged' }, { state: 'unknown' }], [{ state: 'unexpected' }]]) {
    assert.equal(outcome(states), null);
  }
});

test('schema identifier must be safe before any query is built', () => {
  assert.throws(() => createEzraSync({ schema: 'x;drop table y', query() {} }), /Invalid sync schema/);
});

test('queue response completes before deferred GitHub sync starts', async () => {
  const source = await fs.readFile(new URL('../app/api/ezra/queue/route.js', import.meta.url), 'utf8');
  const deferred = [];
  let syncCalls = 0;
  const load = new Function('after', 'NextResponse', 'q', 'SCHEMA', 'retryEzraJob', 'syncEzraPrs',
    source.replace(/^import .*;\n/gm, '').replace(/export /g, '') + '\nreturn GET;');
  const GET = load((f) => deferred.push(f), { json: (body) => body }, async () => ({ rows: [{ id: 123 }] }),
    'test', () => {}, () => { syncCalls++; return Promise.resolve({ checked: 0 }); });
  const response = await GET(new Request('https://example.test/api/ezra/queue'));
  assert.deepEqual(response.jobs, [{ id: 123 }]);
  assert.equal(syncCalls, 0);
  assert.equal(deferred.length, 1);
  await deferred[0]();
  assert.equal(syncCalls, 1);
});

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createEzraSync } from '../lib/ezra-sync-core.mjs';

// Only a disposable localhost database is accepted. Never reuse app env URLs.
const url = process.env.OPSHUB_TEST_DATABASE_URL;
if (!url || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) {
  throw new Error('Set OPSHUB_TEST_DATABASE_URL to a disposable localhost PostgreSQL database');
}
const schema = `opshub_sync_test_${process.pid}`;
const pool = new pg.Pool({ connectionString: url, max: 4 });
const query = (sql, values) => pool.query(sql, values);
const key = 'ezra.pr_sync.v2';
const state = (value) => ({ ok: true, json: async () => ({ state: value === 'merged' ? 'closed' : value,
  merged_at: value === 'merged' ? '2026-10-19T00:00:00Z' : null }) });
const sync = (fetchImpl, options = {}) => createEzraSync({ query, schema, fetchImpl, ...options });
const row = async (id = 1) => (await query(`select * from ${schema}.ezra_queue where id=$1`, [id])).rows[0];
async function job(id = 1, links = [`https://github.com/example/repo/pull/${id}`]) {
  await query(`insert into ${schema}.ezra_queue (id, news_id, title, status, pr_links)
    values ($1,1,'Synthetic test','pr-open',$2)`, [id, JSON.stringify(links)]);
}
before(async () => {
  await query(`create schema ${schema};
    create table ${schema}.kb (key text primary key, content text);
    create table ${schema}.stack_news (id int primary key, status text);
    create table ${schema}.ezra_queue (id int primary key, news_id int, title text, status text,
      result_md text, pr_links jsonb, requested_at timestamptz default now(), updated_at timestamptz);
    create function ${schema}.fail_news() returns trigger language plpgsql as $$
      begin raise exception 'synthetic linked-update failure'; end $$;`);
});
beforeEach(async () => {
  await query(`drop trigger if exists fail_news on ${schema}.stack_news;
    truncate ${schema}.kb, ${schema}.ezra_queue, ${schema}.stack_news;
    insert into ${schema}.stack_news values (1,'in-progress')`);
});
after(async () => { await query(`drop schema ${schema} cascade`); await pool.end(); });

test('linked-update failure rolls back job and is retried successfully', async () => {
  await job();
  await query(`create trigger fail_news before update on ${schema}.stack_news
    for each row execute function ${schema}.fail_news()`);
  const run = sync(async () => state('merged'));
  const failed = await run({ force: true });
  assert.equal(failed.errors, 1);
  assert.equal(failed.updated, 0);
  assert.equal((await row()).status, 'pr-open');
  assert.equal((await row()).result_md, null);
  await query(`drop trigger fail_news on ${schema}.stack_news`);
  assert.equal((await run({ force: true })).updated, 1);
  assert.equal((await row()).status, 'done');
  assert.match((await row()).result_md, /synced from GitHub/);
  assert.equal((await query(`select status from ${schema}.stack_news`)).rows[0].status, 'done');
  await run({ force: true });
  assert.equal((await row()).result_md.match(/synced from GitHub/g).length, 1);
});

test('durable cursor reaches job 51 and wraps even across worker restarts', async () => {
  for (let i = 1; i <= 51; i++) await job(i);
  const seen = [];
  const fetchImpl = async (url) => { seen.push(Number(url.split('/').at(-1))); return state('open'); };
  assert.equal((await sync(fetchImpl)({ force: true })).checked, 50);
  assert.equal((await sync(fetchImpl)({ force: true })).checked, 1);
  assert.deepEqual(seen, Array.from({ length: 51 }, (_, i) => i + 1));
  await sync(fetchImpl)({ force: true });
  assert.equal(seen[51], 1);
});

test('hanging fetch and hanging body are aborted and leave job open', async () => {
  await job();
  for (const bodyHangs of [false, true]) {
    let signal;
    const start = Date.now();
    const run = sync(async (_url, options) => {
      signal = options.signal;
      if (!bodyHangs) return new Promise(() => {});
      return { ok: true, json: () => new Promise(() => {}) };
    }, { requestTimeoutMs: 30, runTimeoutMs: 100 });
    const result = await run({ force: true });
    assert.equal(result.unreadable, 1);
    assert.equal(signal.aborted, true);
    assert.ok(Date.now() - start < 1500);
    assert.equal((await row()).status, 'pr-open');
  }
});

test('run budget ends the batch and the next run resumes after the last attempt', async () => {
  for (let i = 1; i <= 4; i++) await job(i);
  const run = sync(() => new Promise(() => {}), { requestTimeoutMs: 100, runTimeoutMs: 30 });
  const result = await run({ force: true });
  assert.equal(result.checked, 1);
  assert.equal(result.partial, true);
  const seen = [];
  await sync(async (url) => { seen.push(Number(url.split('/').at(-1))); return state('open'); })({ force: true });
  assert.deepEqual(seen, [2, 3, 4]);
});

test('overlapping forced syncs share one DB lease', async () => {
  await job();
  let unblock, entered;
  const ready = new Promise((resolve) => { entered = resolve; });
  const wait = new Promise((resolve) => { unblock = resolve; });
  const first = sync(async () => { entered(); await wait; return state('merged'); })({ force: true });
  await ready;
  assert.equal((await sync(async () => { throw Error('must not fetch'); })({ force: true })).skipped, true);
  unblock();
  assert.equal((await first).updated, 1);
  assert.equal((await row()).result_md.match(/synced from GitHub/g).length, 1);
});

test('minute throttle and expired crash lease retain the cursor', async () => {
  await job();
  const run = sync(async () => state('open'));
  await run();
  assert.equal((await run()).skipped, true);
  await query(`update ${schema}.kb set content=$2 where key=$1`, [key,
    JSON.stringify({ token: 'crashed', cursor: 1, startedAt: 0, leaseUntil: 0 })]);
  await job(2);
  const seen = [];
  await sync(async (url) => { seen.push(Number(url.split('/').at(-1))); return state('merged'); })();
  assert.deepEqual(seen, [2]);
});

test('manual edits during fetch are preserved and retried next sweep', async () => {
  await job();
  const result = await sync(async () => {
    await query(`update ${schema}.ezra_queue set result_md='Human note' where id=1`);
    return state('merged');
  })({ force: true });
  assert.equal(result.conflicts, 1);
  assert.equal((await row()).status, 'pr-open');
  assert.equal((await row()).result_md, 'Human note');
  await sync(async () => state('merged'))({ force: true });
  assert.match((await row()).result_md, /^Human note\n\n/);
});

test('replaced lease prevents late results and does not release the new lease', async () => {
  await job();
  const run = sync(async () => {
    await query(`update ${schema}.kb set content =
      (content::jsonb || '{"token":"replacement"}'::jsonb)::text where key=$1`, [key]);
    return state('merged');
  });
  await assert.rejects(run({ force: true }), /lease expired/);
  assert.equal((await row()).status, 'pr-open');
  const data = JSON.parse((await query(`select content from ${schema}.kb where key=$1`, [key])).rows[0].content);
  assert.equal(data.token, 'replacement');
  assert.ok(data.leaseUntil > Date.now() / 1000);
});

test('unreadable, malformed and unsupported links cannot mark work done', async () => {
  await job(1, ['https://github.com/example/repo/pull/1', 'https://example.base44.app']);
  await job(2);
  await job(3);
  const run = sync(async (url) => url.endsWith('/2') ? { ok: false, status: 403 }
    : url.endsWith('/3') ? { ok: true, json: async () => ({ invalid: true }) } : state('merged'));
  const result = await run({ force: true });
  assert.equal(result.updated, 0);
  assert.equal(result.unreadable, 3);
  for (let i = 1; i <= 3; i++) assert.equal((await row(i)).status, 'pr-open');
});

test('all closed cancels without completing the news item', async () => {
  await job();
  assert.equal((await sync(async () => state('closed'))({ force: true })).updated, 1);
  assert.equal((await row()).status, 'cancelled');
  assert.equal((await query(`select status from ${schema}.stack_news`)).rows[0].status, 'in-progress');
});

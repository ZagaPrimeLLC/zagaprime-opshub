import { randomUUID } from 'node:crypto';

const PR_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#]|$)/;
const SYNC_KEY = 'ezra.pr_sync.v2';

// Unreadable and non-GitHub links cannot establish completion.
export function outcome(states) {
  if (!states.length || states.some((s) => !s || !['open', 'closed', 'merged'].includes(s.state))) return null;
  if (states.some((s) => s.state === 'open')) return null;
  return states.some((s) => s.state === 'merged') ? 'done' : 'cancelled';
}

function summary(links, status) {
  const parts = ['merged', 'closed'].flatMap((state) => {
    const names = links.filter((l) => l.state === state).map((l) => l.label || l.url);
    return names.length ? [`${state === 'closed' ? 'closed without merging' : state}: ${names.join(', ')}`] : [];
  });
  return `**${status === 'done' ? 'Done' : 'Closed'}** (synced from GitHub ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC): ${parts.join('; ')}.`;
}

// Tests use the real SQL against isolated PostgreSQL and a fake GitHub transport.
export function createEzraSync({ query, schema, fetchImpl = fetch, requestTimeoutMs = 3000, runTimeoutMs = 12000 }) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(schema)) throw new Error('Invalid sync schema');
  const keyTable = `${schema}.kb`;
  const jobsTable = `${schema}.ezra_queue`;

  async function prState(url, deadline) {
    const m = PR_URL.exec(url || '');
    if (!m) return { state: 'unknown' };
    const remaining = Math.min(requestTimeoutMs, deadline - Date.now());
    if (remaining <= 0) return { state: 'unknown' };
    const controller = new AbortController();
    let timer;
    try {
      // Bound both the request and body parsing, even if a transport ignores abort.
      return await Promise.race([
        (async () => {
          const headers = { accept: 'application/vnd.github+json', 'user-agent': 'zagaprime-opshub' };
          if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
          const res = await fetchImpl(`https://api.github.com/repos/${m[1]}/${m[2]}/pulls/${m[3]}`, {
            headers, cache: 'no-store', signal: controller.signal,
          });
          if (!res.ok) return { state: 'unknown' };
          const pr = await res.json();
          if (!['open', 'closed'].includes(pr.state)) return { state: 'unknown' };
          return { state: pr.merged_at ? 'merged' : pr.state, merged_at: pr.merged_at || null };
        })(),
        new Promise((resolve) => {
          timer = setTimeout(() => { controller.abort(); resolve({ state: 'unknown' }); }, remaining);
        }),
      ]);
    } catch {
      return { state: 'unknown' };
    } finally {
      clearTimeout(timer);
    }
  }

  return async function syncEzraPrs({ force = false } = {}) {
    const token = randomUUID();
    // Atomic expiring lease across instances. Force never bypasses a live lease.
    const lease = await query(`
      insert into ${keyTable} as k (key, content)
      values ($1, jsonb_build_object('token', $2::text, 'cursor', 0,
        'startedAt', extract(epoch from clock_timestamp()),
        'leaseUntil', extract(epoch from clock_timestamp()) + 90)::text)
      on conflict (key) do update set content = (k.content::jsonb ||
        jsonb_build_object('token', $2::text, 'startedAt', extract(epoch from clock_timestamp()),
          'leaseUntil', extract(epoch from clock_timestamp()) + 90))::text
      where (k.content::jsonb->>'leaseUntil')::numeric <= extract(epoch from clock_timestamp())
        and ($3::boolean or (k.content::jsonb->>'startedAt')::numeric <= extract(epoch from clock_timestamp()) - 60)
      returning content`, [SYNC_KEY, token, force]);
    if (!lease.rowCount) return { skipped: true, checked: 0, updated: 0 };
    let cursor = Number(JSON.parse(lease.rows[0].content).cursor) || 0;
    const deadline = Date.now() + runTimeoutMs;
    const result = { checked: 0, updated: 0, unreadable: 0, errors: 0, conflicts: 0, partial: false };
    const ownsLease = `exists (select 1 from ${keyTable} where key = $6
      and content::jsonb->>'token' = $7
      and (content::jsonb->>'leaseUntil')::numeric > extract(epoch from clock_timestamp()))`;
    async function checkpoint(value) {
      const r = await query(`update ${keyTable} set content =
        (content::jsonb || jsonb_build_object('cursor', $3::integer))::text
        where key = $1 and content::jsonb->>'token' = $2
          and (content::jsonb->>'leaseUntil')::numeric > extract(epoch from clock_timestamp())`, [SYNC_KEY, token, value]);
      if (!r.rowCount) throw new Error('Sync lease expired; retry to continue');
    }
    try {
      const page = async () => (await query(`select j.*, md5(row_to_json(j)::text) as sync_version
        from ${jobsTable} j where status = 'pr-open' and id > $1 order by id limit 50`, [cursor])).rows;
      let jobs = await page();
      if (!jobs.length && cursor) { cursor = 0; await checkpoint(0); jobs = await page(); }
      for (const job of jobs) {
        if (Date.now() >= deadline) break;
        try {
          const links = (Array.isArray(job.pr_links) ? job.pr_links : []).map((l) => typeof l === 'string' ? { url: l } : { ...l });
          if (!links.length || links.length > 40) { result.unreadable++; }
          else {
            const states = new Array(links.length);
            let index = 0;
            await Promise.all(Array.from({ length: Math.min(4, links.length) }, async () => {
              while (index < links.length) { const i = index++; states[i] = await prState(links[i].url, deadline); }
            }));
            links.forEach((l, i) => {
              l.state = states[i].state;
              delete l.merged_at;
              if (states[i].merged_at) l.merged_at = states[i].merged_at;
            });
            if (states.some((s) => s.state === 'unknown')) result.unreadable++;
            const next = outcome(states);
            const params = [job.id, next || 'pr-open', JSON.stringify(links), next ? summary(links, next) : null,
              job.sync_version, SYNC_KEY, token];
            // Single atomic statement: news failure rolls back the job too. Full
            // row comparison protects edits made while GitHub was being queried.
            const r = await query(`with changed as (
              update ${jobsTable} as j set status = $2, pr_links = $3::jsonb,
                result_md = case when $4::text is null then result_md
                  else trim(both from coalesce(result_md, '') || E'\\n\\n' || $4) end,
                updated_at = now()
              where j.id = $1 and j.status = 'pr-open'
                and md5(row_to_json(j)::text) = $5 and ${ownsLease}
              returning j.id, j.news_id
            ), news as (
              update ${schema}.stack_news as n set status = 'done' from changed c
              where $2 = 'done' and n.id = c.news_id and n.status in ('new','reviewed','in-progress')
              returning n.id
            ) select id from changed`, params);
            if (!r.rowCount) result.conflicts++;
            else if (next) result.updated++;
          }
        } catch {
          // Retry failed jobs on the next sweep without starving other records.
          result.errors++;
        }
        result.checked++;
        cursor = job.id;
        await checkpoint(cursor);
      }
      result.partial = result.checked < jobs.length || jobs.length === 50;
      if (!result.partial) await checkpoint(0);
      return result;
    } catch (e) {
      if (e?.code === '42P01') return { ...result, unavailable: true };
      throw e;
    } finally {
      await query(`update ${keyTable} set content = (content::jsonb || '{"leaseUntil":0}'::jsonb)::text
        where key = $1 and content::jsonb->>'token' = $2`, [SYNC_KEY, token]);
    }
  };
}

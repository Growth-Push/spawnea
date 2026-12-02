import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase } from '../src/connection.js';
import { SqliteGitHubRepository, type StoredSessionLink } from '../src/repositories/github-repository.js';
import { SqliteSessionHistoryRepository } from '../src/repositories/session-history-repository.js';

const makeLink = (number: number, source: StoredSessionLink['source'] = 'output'): StoredSessionLink => ({ sessionId: 's', url: `https://github.com/example/repo/issues/${number}`, kind: 'issue', source, createdAt: new Date(number) });

describe('bounded GitHub link repository', () => {
  it('retains new provenance for an existing identity after a saturated incoming batch', async () => {
    const connection = createDatabase();
    connection.sqlite.pragma('foreign_keys = OFF');
    try {
      const repo = new SqliteGitHubRepository(connection.db);
      await repo.addLink(makeLink(9000, 'task'));
      await repo.addLink(makeLink(9001, 'prompt'));
      const links = await repo.admitLinks('s', [
        ...Array.from({ length: 140 }, (_, i) => makeLink(i + 1)),
        { ...makeLink(9000), url: 'https://github.com/EXAMPLE/REPO/issues/9000?view=1', createdAt: new Date(42) },
        { ...makeLink(9000), createdAt: new Date(99) },
      ]);
      expect(new Set(links.map((link) => link.url)).size).toBe(128);
      expect(links.filter((link) => link.url === makeLink(9000).url).map((link) => [link.source, link.createdAt.getTime()])).toEqual([['task', 9000], ['output', 42]]);
      expect(links.some((link) => link.url === makeLink(9001).url && link.source === 'prompt')).toBe(true);
      expect(links.some((link) => link.url === makeLink(126).url)).toBe(true);
      expect(links.some((link) => link.url === makeLink(127).url)).toBe(false);
      const rows = connection.sqlite.prepare('SELECT url, source, created_at FROM session_links WHERE session_id = ? ORDER BY url, source').all('s') as Array<{ url: string; source: string; created_at: number }>;
      expect(rows.length).toBeLessThanOrEqual(384);
      expect(rows.filter((row) => row.url === makeLink(9000).url).map((row) => [row.source, row.created_at])).toEqual([['output', 42], ['task', 9000]]);
      expect(await repo.links('s')).toEqual(links);
    } finally { connection.close(); }
  });

  it('bounds bulk and direct insertions, retains provenance and promotes higher priority', async () => {
    const connection = createDatabase();
    connection.sqlite.pragma('foreign_keys = OFF');
    try {
      const repo = new SqliteGitHubRepository(connection.db);
      for (let batch = 0; batch < 6; batch++) await repo.admitLinks('s', Array.from({ length: 500 }, (_, i) => makeLink(batch * 500 + i + 1)));
      expect(await repo.links('s')).toHaveLength(128);
      await repo.addLink(makeLink(9999, 'task'));
      await repo.addLink(makeLink(9999, 'prompt'));
      await repo.addLink(makeLink(9999, 'output'));
      const links = await repo.links('s');
      expect(new Set(links.map((link) => link.url)).size).toBe(128);
      expect(links.filter((link) => link.url.endsWith('/9999')).map((link) => link.source).sort()).toEqual(['output', 'prompt', 'task']);
      expect(links.some((link) => link.url.endsWith('/128'))).toBe(false);
      const first = links.find((link) => link.url.endsWith('/1'))!;
      await repo.addLink({ ...first, createdAt: new Date(900000) });
      expect((await repo.links('s')).find((link) => link.url.endsWith('/1'))?.createdAt).toEqual(first.createdAt);
      expect((connection.sqlite.prepare('SELECT count(*) AS n FROM session_links').get() as { n: number }).n).toBeLessThanOrEqual(384);
    } finally { connection.close(); }
  });

  it('projects legacy rows without rewriting them and preserves ordered provenance when pruning', async () => {
    const connection = createDatabase();
    connection.sqlite.pragma('foreign_keys = OFF');
    try {
      const insert = connection.sqlite.prepare('INSERT INTO session_links VALUES (?, ?, ?, ?, ?)');
      const fill = connection.sqlite.transaction(() => {
        for (let i = 1; i <= 4088; i++) insert.run('s', makeLink(i).url, 'issue', 'output', i);
        insert.run('s', makeLink(2000).url, 'issue', 'task', 2);
        insert.run('s', 'https://github.com/EXAMPLE/REPO/issues/2000?view=1', 'issue', 'task', 1);
        insert.run('s', makeLink(3000).url, 'issue', 'prompt', 1);
        insert.run('s', Buffer.from(makeLink(9000).url), 'issue', 'task', 0);
        insert.run('s', `https://github.com/example/${'x'.repeat(3000)}`, 'repository', 'task', 1);
        insert.run('s', 'https://github.com/example/bad', 'x'.repeat(5000), 'task', 1);
        insert.run('s', `https://github.com/example/repo\0${'x'.repeat(10000)}`, 'repository', 'task', 1);
        insert.run('s', 'https://github.com/example/invalid-time', 'repository', 'task', 'invalid');
        connection.sqlite.prepare('UPDATE session_links SET rowid = 9223372036854775807 WHERE url = ?').run(makeLink(1).url);
        connection.sqlite.prepare('UPDATE session_links SET rowid = -9223372036854775808, created_at = 1 WHERE url = ?').run(makeLink(2).url);
      });
      fill();
      const batchSizes: number[] = [];
      const prepare = connection.sqlite.prepare;
      connection.sqlite.prepare = function (this: typeof connection.sqlite, sql: string) {
        const statement = prepare.call(this, sql);
        if (sql.startsWith('select "session_id", "url"') && sql.includes('order by')) {
          const all = statement.all;
          statement.all = (...params: unknown[]) => {
            const rows = Reflect.apply(all, statement, params);
            batchSizes.push(rows.length);
            return rows;
          };
        }
        return statement;
      } as typeof prepare;
      const repo = new SqliteGitHubRepository(connection.db);
      const links = await repo.readRetainedLinks('s');
      expect(batchSizes).toHaveLength(16);
      expect(Math.max(...batchSizes)).toBe(256);
      expect(batchSizes.reduce((total, size) => total + size, 0)).toBe(4092);
      const count = connection.sqlite.prepare('SELECT count(*) AS n FROM session_links');
      expect(count.get()).toEqual({ n: 4096 });
      expect(new Set(links.map((link) => link.url)).size).toBe(128);
      expect(links.slice(0, 6)).toEqual([
        { ...makeLink(2000, 'task'), createdAt: new Date(1) },
        makeLink(2000),
        { ...makeLink(3000, 'prompt'), createdAt: new Date(1) },
        makeLink(3000),
        { ...makeLink(2), createdAt: new Date(1) },
        makeLink(1),
      ]);
      expect(links).toHaveLength(130);
      expect(await repo.links('s')).toEqual(links);
      expect(count.get()).toEqual({ n: 130 });
    } finally { connection.close(); }
  });

  it.each([4097, 8192])('rejects %i legacy rows using only an indexed bounded probe and preserves them', async (count) => {
    const connection = createDatabase();
    connection.sqlite.pragma('foreign_keys = OFF');
    try {
      const insert = connection.sqlite.prepare('INSERT INTO session_links VALUES (?, ?, ?, ?, ?)');
      connection.sqlite.transaction(() => { for (let i = 1; i <= count; i++) insert.run('s', makeLink(i).url, 'issue', 'output', i); })();
      const plan = connection.sqlite.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM session_links WHERE session_id = ? LIMIT 1 OFFSET 4096').all('s') as Array<{ detail: string }>;
      expect(plan.some((row) => row.detail.includes('SEARCH session_links USING COVERING INDEX') && row.detail.includes('session_id=?'))).toBe(true);
      const queries: string[] = [];
      const prepare = connection.sqlite.prepare;
      connection.sqlite.prepare = function (this: typeof connection.sqlite, query: string) { queries.push(query); return prepare.call(this, query); } as typeof prepare;
      const repo = new SqliteGitHubRepository(connection.db);
      await expect(repo.readRetainedLinks('s')).rejects.toThrow('4096-row automatic recovery limit');
      await expect(repo.links('s')).rejects.toThrow('4096-row automatic recovery limit');
      await expect(repo.addLink(makeLink(count + 1, 'task'))).rejects.toThrow('4096-row automatic recovery limit');
      const linkReads = queries.filter((query) => /from "?session_links"?\b/i.test(query));
      expect(linkReads).toHaveLength(3);
      expect(linkReads.every((query) => /select 1 as present/i.test(query) && /where session_id/i.test(query) && /limit 1 offset/i.test(query))).toBe(true);
      expect(queries.some((query) => /order by|\bdelete\b|\binsert\b/i.test(query))).toBe(false);
      expect((prepare.call(connection.sqlite, 'SELECT count(*) AS n FROM session_links WHERE session_id = ?').get('s') as { n: number }).n).toBe(count);
    } finally { connection.close(); }
  });

  it('reuses only a committed projection for the same session and observes writes and cleanup', async () => {
    const connection = createDatabase();
    connection.sqlite.pragma('foreign_keys = OFF');
    try {
      const repo = new SqliteGitHubRepository(connection.db);
      await repo.addLink(makeLink(1, 'task'));
      await repo.addLink({ ...makeLink(9, 'task'), sessionId: 'other' });
      const queries: string[] = [];
      const prepare = connection.sqlite.prepare;
      connection.sqlite.prepare = function (this: typeof connection.sqlite, query: string) {
        queries.push(query);
        return prepare.call(this, query);
      } as typeof prepare;

      const [first] = await repo.readRetainedLinks('s');
      first.createdAt.setTime(99);
      const history = new SqliteSessionHistoryRepository(connection.db);
      await history.upsertSnapshot({ sessionId: 's', output: 'A newer terminal snapshot' });
      const otherLink = { ...makeLink(9, 'task'), sessionId: 'other' };
      expect(await repo.readRetainedLinks('other')).toEqual([otherLink]);
      queries.length = 0;
      expect(await repo.readRetainedLinks('s')).toEqual([makeLink(1, 'task')]);
      expect(await repo.readRetainedLinks('other')).toEqual([otherLink]);
      expect(await repo.readRetainedLinks('s')).toEqual([makeLink(1, 'task')]);
      expect(queries.every((query) => !query.includes('session_links'))).toBe(true);

      await repo.addLink(makeLink(2, 'prompt'));
      const committed = [makeLink(1, 'task'), makeLink(2, 'prompt')];
      queries.length = 0;
      expect(await repo.readRetainedLinks('other')).toEqual([otherLink]);
      expect(queries.some((query) => query.includes('session_links'))).toBe(true);
      expect(await repo.readRetainedLinks('s')).toEqual(committed);
      let speculative: Promise<StoredSessionLink[]> | undefined;
      expect(() => connection.sqlite.transaction(() => {
        connection.sqlite.prepare('DELETE FROM session_links WHERE session_id = ?').run('s');
        speculative = repo.readRetainedLinks('s');
        throw new Error('rollback fixture');
      })()).toThrow('rollback fixture');
      expect(await speculative).toEqual([]);
      expect(await repo.readRetainedLinks('s')).toEqual(committed);

      connection.sqlite.prepare('UPDATE session_links SET url = ? WHERE session_id = ? AND source = ?').run(makeLink(3).url, 's', 'prompt');
      expect(await repo.readRetainedLinks('s')).toEqual([makeLink(1, 'task'), { ...makeLink(3, 'prompt'), createdAt: new Date(2) }]);
      connection.sqlite.prepare('DELETE FROM session_links WHERE session_id = ?').run('s');
      expect(await repo.readRetainedLinks('s')).toEqual([]);
      expect(await repo.readRetainedLinks('other')).toHaveLength(1);
    } finally { connection.close(); }
  });

  it('evicts the least recently read session once the four-entry cache fills', async () => {
    const connection = createDatabase();
    try {
      const repo = new SqliteGitHubRepository(connection.db);
      for (const sessionId of ['one', 'two', 'three', 'four']) {
        expect(await repo.readRetainedLinks(sessionId)).toEqual([]);
      }

      let linkReads = 0;
      const prepare = connection.sqlite.prepare;
      connection.sqlite.prepare = function (this: typeof connection.sqlite, query: string) {
        if (query.includes('session_links')) linkReads += 1;
        return prepare.call(this, query);
      } as typeof prepare;
      expect(await repo.readRetainedLinks('one')).toEqual([]);
      expect(linkReads).toBe(0);
      expect(await repo.readRetainedLinks('five')).toEqual([]);
      expect(linkReads).toBeGreaterThan(0);

      linkReads = 0;
      expect(await repo.readRetainedLinks('one')).toEqual([]);
      expect(await repo.readRetainedLinks('three')).toEqual([]);
      expect(await repo.readRetainedLinks('four')).toEqual([]);
      expect(await repo.readRetainedLinks('five')).toEqual([]);
      expect(linkReads).toBe(0);
      expect(await repo.readRetainedLinks('two')).toEqual([]);
      expect(linkReads).toBeGreaterThan(0);
    } finally { connection.close(); }
  });

  it('refreshes after another SQLite connection commits a retained-link change', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spawnea-link-cache-'));
    const path = join(dir, 'fixture.sqlite');
    const reader = createDatabase({ path });
    const writer = createDatabase({ path });
    writer.sqlite.pragma('foreign_keys = OFF');
    try {
      const repo = new SqliteGitHubRepository(reader.db);
      expect(await repo.readRetainedLinks('s')).toEqual([]);
      const insert = writer.sqlite.prepare('INSERT INTO session_links VALUES (?, ?, ?, ?, ?)');
      insert.run('s', makeLink(9).url, 'issue', 'output', 9);
      expect(await repo.readRetainedLinks('s')).toEqual([makeLink(9)]);
      writer.sqlite.prepare('UPDATE session_links SET url = ? WHERE session_id = ?').run(makeLink(10).url, 's');
      expect(await repo.readRetainedLinks('s')).toEqual([{ ...makeLink(10), createdAt: new Date(9) }]);
      writer.sqlite.prepare('DELETE FROM session_links WHERE session_id = ?').run('s');
      expect(await repo.readRetainedLinks('s')).toEqual([]);
    } finally {
      writer.close();
      reader.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

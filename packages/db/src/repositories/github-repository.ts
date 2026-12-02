import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';
import { createLogger, MAX_GITHUB_LINK_IDENTITIES, MAX_GITHUB_LINK_LENGTH, normalizeRetainedGitHubLinks, parseGitHubLink, type GitHubLinkSource } from '@spawnea/domain';
import { getSqliteClient, type DbClient } from '../connection.js';
import { sessionLinks } from '../schema.js';

export type LinkSource = GitHubLinkSource;
export interface StoredSessionLink { sessionId: string; url: string; kind: 'repository' | 'issue' | 'pull'; source: LinkSource; createdAt: Date }

export class GitHubLinkRecoveryRequiredError extends Error {}

const MAX_LEGACY_LINK_ROWS = 4096;
const LEGACY_LINK_BATCH_ROWS = 256;
const MAX_CACHED_LINK_SESSIONS = 4;
const linkKey = (link: { source: LinkSource; url: string }) => `${link.source}\0${link.url}`;

type SqliteClient = NonNullable<ReturnType<typeof getSqliteClient>>;
const linkObservers = new WeakMap<SqliteClient, { generation: number; schemaVersion?: number }>();

function observeLinkWrites(sqlite: SqliteClient, schemaVersion: number): number | undefined {
  let observer = linkObservers.get(sqlite);
  if (!observer) {
    const state = { generation: 0 };
    sqlite.function('spawnea_mark_session_links_changed', () => { state.generation += 1; });
    observer = state;
    linkObservers.set(sqlite, observer);
  }
  if (observer.schemaVersion !== schemaVersion) {
    try {
      sqlite.transaction(() => {
        for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
          const trigger = `spawnea_session_links_after_${operation.toLowerCase()}`;
          sqlite.exec(`
            DROP TRIGGER IF EXISTS temp.${trigger};
            CREATE TEMP TRIGGER ${trigger} AFTER ${operation} ON main.session_links
            BEGIN SELECT spawnea_mark_session_links_changed(); END;
          `);
        }
      })();
    } catch {
      // Some connections cannot install TEMP triggers. Read directly and surface any lookup error.
      return undefined;
    }
    observer.schemaVersion = schemaVersion;
  }
  return observer.generation;
}

function copyLinks(links: readonly StoredSessionLink[]): StoredSessionLink[] {
  return links.map((link) => ({ ...link, createdAt: new Date(link.createdAt) }));
}

function projectRetainedLinks(sessionId: string, rows: readonly StoredSessionLink[]): StoredSessionLink[] {
  const normalized = normalizeRetainedGitHubLinks(rows);
  const pending = new Set(normalized.map(linkKey));
  const firstCreatedAt = new Map<string, Date>();
  for (const row of rows) {
    if (pending.size === 0) break;
    if (typeof row.url !== 'string') continue;
    const parsed = parseGitHubLink(row.url);
    if (!parsed || parsed.kind !== row.kind) continue;
    const key = linkKey({ source: row.source, url: parsed.url });
    if (pending.delete(key)) firstCreatedAt.set(key, row.createdAt);
  }
  return normalized.map((link) => ({ sessionId, ...link, createdAt: firstCreatedAt.get(linkKey(link))! }));
}

export class SqliteGitHubRepository {
  private readonly logger = createLogger('db:github');
  private readonly retainedLinksCache = new Map<string, StoredSessionLink[]>();
  private cacheRevision?: string;
  constructor(private readonly db: DbClient) {}

  /** Admit and normalize in one transaction, including calls from recovery. */
  async admitLinks(sessionId: string, input: readonly StoredSessionLink[]): Promise<StoredSessionLink[]> {
    return this.collectLinks(sessionId, input, true);
  }

  /** Read the retained view without repairing or rewriting legacy rows. */
  async readRetainedLinks(sessionId: string): Promise<StoredSessionLink[]> {
    // A caller transaction can still roll back. Keep its projection out of the cache.
    const sqlite = getSqliteClient(this.db);
    if (!sqlite || sqlite.inTransaction) {
      return this.collectLinks(sessionId, [], false);
    }

    // TEMP triggers observe this connection's link writes. The PRAGMAs observe other
    // connections and force the triggers to rebind after DDL replaces the table.
    const { data_version, schema_version } = this.db.get<{ data_version: number; schema_version: number }>(sql`
      select data_version, schema_version
      from pragma_data_version, pragma_schema_version
    `)!;
    const generation = observeLinkWrites(sqlite, schema_version);
    const revision = generation === undefined ? undefined : `${data_version}:${schema_version}:${generation}`;
    if (this.cacheRevision !== revision) {
      this.retainedLinksCache.clear();
      this.cacheRevision = revision;
    }
    if (revision === undefined) {
      return this.collectLinks(sessionId, [], false);
    }
    const cached = this.retainedLinksCache.get(sessionId);
    if (cached !== undefined) {
      this.retainedLinksCache.delete(sessionId);
      this.retainedLinksCache.set(sessionId, cached);
      return copyLinks(cached);
    }

    const links = this.collectLinks(sessionId, [], false);
    this.retainedLinksCache.set(sessionId, copyLinks(links));
    if (this.retainedLinksCache.size > MAX_CACHED_LINK_SESSIONS) {
      const oldest = this.retainedLinksCache.keys().next();
      if (!oldest.done) this.retainedLinksCache.delete(oldest.value);
    }
    return links;
  }

  private collectLinks(sessionId: string, input: readonly StoredSessionLink[], persist: boolean): StoredSessionLink[] {
    return this.db.transaction((tx) => {
      const overflow = tx.get(sql`select 1 as present from session_links where session_id = ${sessionId} limit 1 offset ${MAX_LEGACY_LINK_ROWS}`);
      if (overflow) {
        const message = 'Session link metadata exceeds the 4096-row automatic recovery limit';
        if (persist) this.logger.warn(message, { sessionId });
        throw new GitHubLinkRecoveryRequiredError(message);
      }
      if (input.some((item) => item.sessionId !== sessionId)) throw new Error('Link session does not match admission target');
      const count = persist
        ? tx.select({ value: sql<number>`count(*)` }).from(sessionLinks).where(eq(sessionLinks.sessionId, sessionId)).get()?.value ?? 0
        : 0;
      const sourcePriority = sql`case ${sessionLinks.source} when 'task' then 0 when 'prompt' then 1 when 'output' then 2 else 3 end`;
      const rowId = sql`rowid`;
      // Sort row IDs once and keep them as text to preserve SQLite's 64-bit integers.
      const orderedIds = tx.select({ id: sql<string>`cast(${rowId} as text)` }).from(sessionLinks).where(and(
        eq(sessionLinks.sessionId, sessionId),
        sql`typeof(${sessionLinks.url}) = 'text'`,
        lte(sql<number>`length(cast(${sessionLinks.url} as blob))`, MAX_GITHUB_LINK_LENGTH * 4),
        inArray(sessionLinks.source, ['task', 'prompt', 'output']),
        inArray(sessionLinks.kind, ['repository', 'issue', 'pull']),
        sql`typeof(${sessionLinks.createdAt}) = 'integer' and ${sessionLinks.createdAt} between -8640000000000000 and 8640000000000000`,
      )).orderBy(sourcePriority, asc(sessionLinks.createdAt), rowId).limit(MAX_LEGACY_LINK_ROWS).all();
      let retainedRows: StoredSessionLink[] = [];
      const original: StoredSessionLink[] = [];
      for (let offset = 0; offset < orderedIds.length; offset += LEGACY_LINK_BATCH_ROWS) {
        const batch = orderedIds.slice(offset, offset + LEGACY_LINK_BATCH_ROWS);
        const rows = tx.select().from(sessionLinks)
          .where(inArray(rowId, batch.map(({ id }) => id)))
          .orderBy(sourcePriority, asc(sessionLinks.createdAt), rowId)
          .all() as StoredSessionLink[];
        if (persist && count <= MAX_GITHUB_LINK_IDENTITIES * 3) original.push(...rows);
        retainedRows = projectRetainedLinks(sessionId, [...retainedRows, ...rows]);
      }
      if (!persist) return retainedRows;

      const selected = input.length ? projectRetainedLinks(sessionId, [...retainedRows, ...input]) : retainedRows;
      const key = (link: StoredSessionLink) => `${link.source}\0${link.kind}\0${link.url}`;
      const retained = new Set(selected.map(key));
      const unchanged = count === selected.length && original.length === count && original.every((row) => retained.has(key(row)));
      if (!unchanged) {
        tx.delete(sessionLinks).where(eq(sessionLinks.sessionId, sessionId)).run();
        for (const link of selected) tx.insert(sessionLinks).values(link).run();
      }
      return selected;
    });
  }

  async links(sessionId: string): Promise<StoredSessionLink[]> {
    return this.admitLinks(sessionId, []);
  }

  async addLink(link: StoredSessionLink): Promise<void> {
    await this.admitLinks(link.sessionId, [link]);
  }
}

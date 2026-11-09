/**
 * What the setup page and `doctor` say about Claude Code's raw API bodies (design.md §4.4, §7):
 * whether they are arriving, the line the user has to set (agent-observer never sets it and
 * never edits a Claude Code setting), and what the directory holds (it is the user's to clean:
 * nothing there is ever deleted by agent-observer).
 */
import type { RawBodiesStatus } from '@agent-observer/model';
import { rawBodyDirStats } from '@agent-observer/source';
import type { QueryRepository } from '@agent-observer/storage';
import type { ResolvedConfig } from './config';

/** The variable Claude Code reads. Undocumented: it may change between Claude Code versions. */
export const RAW_BODIES_ENV: string = 'OTEL_LOG_RAW_API_BODIES';

export async function rawBodiesStatus(
  config: Pick<ResolvedConfig, 'rawBodiesDir' | 'retention'>,
  query: Pick<QueryRepository, 'getRawBodyStats'>,
): Promise<RawBodiesStatus> {
  const dir = config.rawBodiesDir;
  const disk = dir === null ? null : await rawBodyDirStats(dir);
  const db = await query.getRawBodyStats();
  const known = new Set(db.fileNames);
  const value = `file:${dir ?? ''}`;
  return {
    dir,
    exists: disk?.exists ?? false,
    files: disk?.files ?? 0,
    bytes: disk?.bytes ?? 0,
    unindexed: disk ? disk.bodyFiles.filter((n) => !known.has(n)).length : 0,
    envLine: `export ${RAW_BODIES_ENV}=${value}`,
    settingsLine: `"env": { "${RAW_BODIES_ENV}": "${value}" }`,
    maxAgeDays: config.retention.rawBodiesMaxAgeDays ?? 0,
    lastExpiry: db.lastExpiry,
    everCaptured:
      db.indexLines > 0 ||
      db.linked + db.unlinked + db.expired + db.pruned + db.missing + db.pending > 0,
    indexLines: db.indexLines,
    badLines: db.badLines,
    bodies: {
      linked: db.linked,
      unlinked: db.unlinked,
      expired: db.expired,
      pruned: db.pruned,
      missing: db.missing,
      pending: db.pending,
    },
    firstAt: db.firstAt,
    lastAt: db.lastAt,
    storedBytes: db.storedBytes,
  };
}

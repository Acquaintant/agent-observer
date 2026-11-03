/** `agent-observer doctor`: checks roots, database, Node version and Claude's cleanup period. */
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { discoverClaude } from '@agent-observer/source';
import { LISTEN_HOST, type ResolvedConfig } from './config';
import { openStorage } from './storage';

export interface DoctorCheck {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(false));
    s.listen(port, LISTEN_HOST, () => s.close(() => resolve(true)));
  });
}

export async function runDoctor(config: ResolvedConfig): Promise<DoctorCheck[]> {
  const out: DoctorCheck[] = [];
  const major = Number(process.versions.node.split('.')[0]);
  out.push({
    name: 'node',
    status: major >= 24 ? 'ok' : 'fail',
    detail: `v${process.versions.node}${major >= 24 ? '' : ' (need >= 24)'}`,
  });
  out.push({
    name: 'config',
    status: 'ok',
    detail: config.configPath ?? 'defaults (no config file)',
  });

  for (const root of config.claudeRoots) {
    if (!existsSync(root)) {
      out.push({ name: 'claude-code root', status: 'warn', detail: `${root} does not exist` });
      continue;
    }
    const files = await discoverClaude(root);
    const subs = files.filter((f) => f.role === 'subagent').length;
    out.push({
      name: 'claude-code root',
      status: 'ok',
      detail: `${root}: ${files.length - subs} transcripts, ${subs} subagent transcripts`,
    });
    const settings = join(dirname(root), 'settings.json');
    let days = 30;
    try {
      const j = JSON.parse(readFileSync(settings, 'utf8')) as { cleanupPeriodDays?: unknown };
      if (typeof j.cleanupPeriodDays === 'number') days = j.cleanupPeriodDays;
    } catch {
      // no settings: Claude Code's default applies
    }
    out.push({
      name: 'claude-code cleanup',
      status: days < 90 ? 'warn' : 'ok',
      detail: `Claude Code deletes transcripts after ${days} days (cleanupPeriodDays); agent-observer keeps raw lines it has archived`,
    });
  }
  for (const root of config.codexRoots) {
    out.push({
      name: 'codex root',
      status: 'ok',
      detail: `${root}${existsSync(root) ? '' : ' (missing)'}: Codex ingest lands in M3`,
    });
  }

  if (!existsSync(config.dbPath)) {
    out.push({
      name: 'database',
      status: 'ok',
      detail: `${config.dbPath} will be created on first start`,
    });
  } else {
    try {
      const s = await openStorage(config, { readOnly: true });
      try {
        await s.migrate();
        const files = await s.ingest.listFiles();
        const errors = files.filter((f) => f.status === 'error');
        const sessions = await s.query.listSessions({ rootsOnly: false }, { limit: 500 });
        out.push({
          name: 'database',
          status: errors.length > 0 ? 'warn' : 'ok',
          detail: `${config.dbPath}: ${files.length} files, ${sessions.length}${sessions.length === 500 ? '+' : ''} sessions, ${errors.length} files with errors`,
        });
        for (const f of errors.slice(0, 5)) {
          out.push({
            name: 'file error',
            status: 'warn',
            detail: `${f.path}: ${f.lastError ?? ''}`,
          });
        }
      } finally {
        await s.close();
      }
    } catch (e) {
      out.push({ name: 'database', status: 'fail', detail: (e as Error).message });
    }
  }
  out.push({
    name: 'port',
    status: (await portFree(config.port)) ? 'ok' : 'warn',
    detail: `${LISTEN_HOST}:${config.port}`,
  });
  return out;
}

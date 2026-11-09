/**
 * Package dependency rules (architecture.md §2) — the single source of truth.
 *
 *   node scripts/check-deps.ts           check (run by `pnpm lint`)
 *   node scripts/check-deps.ts --write   regenerate the per-package overrides in biome.json
 *
 * Checks:
 *  1. every workspace package (discovered from pnpm-workspace.yaml) has a policy below;
 *  2. package.json dependencies obey the policy (workspace graph + third-party allow/deny);
 *  3. biome.json's per-package overrides, which enforce the same rules on import statements
 *     (`noRestrictedImports`) and on globals, are exactly what this policy generates.
 *
 * biome.json's `overrides` array is generated in full from POLICY; hand-written overrides are
 * not supported (check 3 rejects them and `--write` replaces them). Change POLICY instead.
 * (biome.json cannot carry this note itself: Biome rejects comments and unknown keys there.)
 *
 * Test folders (`<package>/test/**`) only get the cross-package rules: they may import
 * test-only packages and dialect libraries such as `node:sqlite` / `kysely` on purpose (for
 * fixtures and storage contract runs), even in packages whose src/ must not.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Database drivers / dialects: only storage implementations may use them. */
const DB_LIBS = ['kysely', 'pg', 'postgres', 'better-sqlite3', 'sqlite3', 'sqlite', 'node:sqlite'];
/** Filesystem helpers: file IO belongs in `source` (and server/cli wiring). */
const FS_LIBS = ['graceful-fs', 'fs-extra', 'chokidar', 'glob', 'fast-glob', 'tinyglobby'];
/** Globals that would give pure packages IO or ambient state. */
const IO_GLOBALS: Record<string, string> = {
  process: 'pure packages must not read process state (architecture.md §2)',
  Buffer: 'use Uint8Array; Buffer is Node-specific',
  require: 'ESM only',
  __dirname: 'no filesystem access',
  __filename: 'no filesystem access',
  fetch: 'no network access',
  XMLHttpRequest: 'no network access',
  WebSocket: 'no network access',
};

interface Policy {
  /** Workspace packages (by directory) this package may depend on. */
  workspace: readonly string[];
  /**
   * Bare (non-relative) imports allowed besides the workspace packages above. When set, every
   * other bare import — npm packages and Node built-ins — is forbidden (allow-list mode).
   */
  allowImports?: readonly string[];
  /** Bare imports always forbidden (deny-list mode), including their subpaths. */
  denyImports?: readonly string[];
  /** Third-party manifest dependencies: allow-list (if set) or deny-list. */
  allowDeps?: readonly string[];
  denyDeps?: readonly string[];
  /** Forbid `process`, `Buffer`, `fetch`, … globals. */
  pure?: boolean;
  /** Extra globals forbidden in src/ (merged with IO_GLOBALS when `pure`). */
  deniedGlobals?: Record<string, string>;
  why: string;
}

const POLICY: Record<string, Policy> = {
  'packages/model': {
    workspace: [],
    allowImports: [],
    allowDeps: [],
    pure: true,
    why: 'model is pure types and functions: no packages, no Node built-ins',
  },
  'packages/source': {
    workspace: ['packages/model'],
    allowImports: ['node:*'],
    allowDeps: [],
    why: 'source reads files with Node built-ins and knows nothing about record contents',
  },
  'packages/adapter-claude-code': {
    workspace: ['packages/model'],
    allowImports: ['node:crypto'],
    allowDeps: [],
    pure: true,
    why: 'adapters must not touch the filesystem, database or network: RawRecord in, ObsEvent out',
  },
  'packages/adapter-codex': {
    workspace: ['packages/model'],
    allowImports: ['node:crypto'],
    allowDeps: [],
    pure: true,
    why: 'adapters must not touch the filesystem, database or network: RawRecord in, ObsEvent out',
  },
  'packages/storage': {
    workspace: ['packages/model'],
    denyImports: [...DB_LIBS, ...FS_LIBS],
    allowDeps: ['vitest'],
    why: 'storage holds interfaces and the contract suite only; dialect code belongs in implementations',
  },
  'packages/storage-sqlite': {
    workspace: ['packages/model', 'packages/storage', 'packages/source'],
    denyImports: ['pg', 'postgres'],
    allowDeps: ['kysely', 'better-sqlite3'],
    why: 'storage-sqlite implements the storage interfaces with node:sqlite + Kysely; it opens source files (raw records) only through source',
  },
  'packages/ingest': {
    workspace: [
      'packages/model',
      'packages/source',
      'packages/adapter-claude-code',
      'packages/adapter-codex',
      'packages/storage',
    ],
    denyImports: [...DB_LIBS, ...FS_LIBS],
    denyDeps: [...DB_LIBS, ...FS_LIBS],
    why: 'ingest depends only on storage interfaces, never on a concrete implementation',
  },
  'packages/server': {
    workspace: [
      'packages/model',
      'packages/source',
      'packages/storage',
      'packages/storage-sqlite',
      'packages/ingest',
    ],
    denyImports: ['pg', 'postgres', 'better-sqlite3', 'sqlite3', 'node:sqlite'],
    why: 'server wires the storage implementation and the ingest worker; it does not run SQL itself',
  },
  'apps/web': {
    workspace: ['packages/model'],
    denyImports: ['node:*', ...DB_LIBS, ...FS_LIBS],
    denyDeps: [...DB_LIBS, ...FS_LIBS],
    deniedGlobals: {
      process: 'web runs in the browser: use import.meta.env, not process',
      Buffer: 'web runs in the browser: use Uint8Array / TextEncoder',
      require: 'web is ESM in the browser: use import',
      __dirname: 'web runs in the browser: there is no filesystem path',
      __filename: 'web runs in the browser: there is no filesystem path',
    },
    why: 'web imports only types from model and talks to the backend over HTTP',
  },
  'apps/cli': {
    workspace: ['packages/model', 'packages/server'],
    denyImports: [...DB_LIBS],
    denyDeps: [...DB_LIBS],
    why: 'cli parses arguments and starts the server',
  },
};

// ---------------------------------------------------------------------------

interface Manifest {
  name: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(join(ROOT, path), 'utf8')) as T;
}

/** Package directories matched by the `packages:` globs of pnpm-workspace.yaml (`dir/*` only). */
function workspaceDirs(): string[] {
  const yaml = readFileSync(join(ROOT, 'pnpm-workspace.yaml'), 'utf8');
  const globs = [...yaml.matchAll(/^\s*-\s*['"]?([^'"\s#]+)['"]?\s*$/gm)].map(
    (m) => m[1] as string,
  );
  const dirs: string[] = [];
  for (const g of globs) {
    if (!g.endsWith('/*') || g.slice(0, -2).includes('*')) {
      throw new Error(`check-deps: unsupported workspace glob ${g}`);
    }
    const base = g.slice(0, -2);
    if (!existsSync(join(ROOT, base))) continue;
    for (const name of readdirSync(join(ROOT, base)).sort()) {
      if (existsSync(join(ROOT, base, name, 'package.json'))) dirs.push(`${base}/${name}`);
    }
  }
  return dirs;
}

const withSubpaths = (names: readonly string[]): string[] =>
  names.flatMap((n) => (n.endsWith('*') ? [n, `${n}/**`] : [n, `${n}/**`]));

function biomeOverrides(names: Map<string, string>): unknown[] {
  const dirs = Object.keys(POLICY);
  const overrides: unknown[] = [];
  for (const dir of dirs) {
    const p = POLICY[dir] as Policy;
    const forbidden = dirs
      .filter((d) => d !== dir && !p.workspace.includes(d))
      .map((d) => names.get(d) as string);
    const allowedNames = p.workspace.map((d) => names.get(d) as string);
    const crossPackage = {
      group: withSubpaths(forbidden),
      message: `${names.get(dir)} may only import workspace packages: ${allowedNames.join(', ') || '(none)'} (architecture.md §2).`,
    };
    const relative = {
      group: ['../../**'],
      message:
        'Do not reach into another package through a relative path; import it by package name.',
    };
    const patterns: unknown[] = [crossPackage, relative];
    if (p.allowImports) {
      patterns.push({
        group: [
          '*',
          '*/**',
          '@*/**',
          '!./**',
          '!../**',
          ...withSubpaths(allowedNames).map((n) => `!${n}`),
          ...withSubpaths(p.allowImports).map((n) => `!${n}`),
        ],
        message: `${p.why} (architecture.md §2). Allowed bare imports: ${[...allowedNames, ...p.allowImports].join(', ') || '(none)'}.`,
      });
    }
    if (p.denyImports?.length) {
      patterns.push({
        group: withSubpaths(p.denyImports),
        message: `${p.why} (architecture.md §2).`,
      });
    }
    const rules: Record<string, unknown> = {
      style: { noRestrictedImports: { level: 'error', options: { patterns } } },
    };
    const denied = { ...(p.pure ? IO_GLOBALS : {}), ...(p.deniedGlobals ?? {}) };
    if (Object.keys(denied).length > 0) {
      rules.style = {
        ...(rules.style as object),
        noRestrictedGlobals: { level: 'error', options: { deniedGlobals: denied } },
      };
      if ('process' in denied) rules.correctness = { noProcessGlobal: 'error' };
    }
    overrides.push({ includes: [`${dir}/src/**`, `${dir}/contract/**`], linter: { rules } });
    // Tests may use test-only packages, but must not reach into other packages either.
    overrides.push({
      includes: [`${dir}/test/**`],
      linter: {
        rules: {
          style: {
            noRestrictedImports: {
              level: 'error',
              options: { patterns: [crossPackage, relative] },
            },
          },
        },
      },
    });
  }
  return overrides;
}

function main(): number {
  const errors: string[] = [];
  const dirs = workspaceDirs();
  const names = new Map<string, string>();
  const dirOf = new Map<string, string>();
  for (const dir of dirs) {
    const m = readJson<Manifest>(`${dir}/package.json`);
    names.set(dir, m.name);
    dirOf.set(m.name, dir);
    if (!POLICY[dir])
      errors.push(`${dir} (${m.name}) has no dependency policy in scripts/check-deps.ts`);
  }
  for (const dir of Object.keys(POLICY)) {
    if (!names.has(dir)) errors.push(`policy for ${dir}, which is not a workspace package`);
  }
  if (errors.length > 0) return report(errors);

  // 1. Manifests.
  for (const dir of dirs) {
    const p = POLICY[dir] as Policy;
    const m = readJson<Manifest>(`${dir}/package.json`);
    const all = {
      ...m.dependencies,
      ...m.devDependencies,
      ...m.peerDependencies,
      ...m.optionalDependencies,
    };
    for (const [dep, spec] of Object.entries(all)) {
      const depDir = dirOf.get(dep);
      if (depDir !== undefined) {
        if (!p.workspace.includes(depDir))
          errors.push(`${dir} (${m.name}) must not depend on ${dep}: ${p.why}`);
        if (!spec.startsWith('workspace:'))
          errors.push(`${dir}: workspace package ${dep} must use workspace:`);
        continue;
      }
      if (spec.startsWith('workspace:')) errors.push(`${dir}: unknown workspace dependency ${dep}`);
      if (p.allowDeps && !p.allowDeps.includes(dep)) {
        errors.push(`${dir} (${m.name}) must not depend on third-party package ${dep}: ${p.why}`);
      }
      if (p.denyDeps?.includes(dep))
        errors.push(`${dir} (${m.name}) must not depend on ${dep}: ${p.why}`);
    }
  }

  // 2. biome.json overrides.
  const biomePath = join(ROOT, 'biome.json');
  const biome = JSON.parse(readFileSync(biomePath, 'utf8')) as { overrides?: unknown[] };
  const expected = biomeOverrides(names);
  if (process.argv.includes('--write')) {
    biome.overrides = expected;
    writeFileSync(biomePath, `${JSON.stringify(biome, null, 2)}\n`);
    process.stdout.write(
      'check-deps: biome.json overrides regenerated (run `biome format --write biome.json`)\n',
    );
  } else if (!isDeepStrictEqual(biome.overrides, expected)) {
    errors.push(
      'biome.json overrides are out of date: they are generated in full from POLICY (hand-written overrides are not supported); run `node scripts/check-deps.ts --write`',
    );
  }

  if (errors.length > 0) return report(errors);
  process.stdout.write(`check-deps: ${dirs.length} packages follow the dependency rules\n`);
  return 0;
}

function report(errors: string[]): number {
  for (const e of errors) process.stderr.write(`check-deps: ${e}\n`);
  return 1;
}

process.exitCode = main();

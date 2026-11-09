/** The raw-bodies directory is only ever read, and only its plain body files (design.md §4.4). */
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  isRawBodyFileName,
  listRawBodyDir,
  RAW_BODY_FILE_RE,
  rawBodyDirStats,
  rawBodyFileSig,
  readRawBodyFile,
} from '../src/raw-bodies';

const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'ao-rawdir-')));
  dirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('readRawBodyFile', () => {
  it('reads a body file by its plain name; refuses paths, other names, links, and oversized files', async () => {
    const d = tmp();
    mkdirSync(join(d, 'bodies'));
    const dir = join(d, 'bodies');
    writeFileSync(join(dir, 'a.request.json'), '{"a":1}');
    writeFileSync(join(d, 'outside.request.json'), '{"secret":1}');
    writeFileSync(join(dir, 'notes.txt'), 'x');
    symlinkSync(join(d, 'outside.request.json'), join(dir, 'link.request.json'));
    mkdirSync(join(dir, 'dir.request.json'));
    const text = (b: unknown) => (b instanceof Uint8Array ? new TextDecoder().decode(b) : b);
    expect(text(await readRawBodyFile(dir, 'a.request.json', 'request'))).toBe('{"a":1}');
    expect(await readRawBodyFile(dir, 'a.request.json', 'request', 3)).toBe('too_large');
    for (const name of [
      '../outside.request.json',
      join(d, 'outside.request.json'),
      'sub/a.request.json',
      'notes.txt',
      'index.jsonl',
      'link.request.json',
      'dir.request.json',
      'gone.response.json',
      '.request.json',
      '',
    ]) {
      expect(await readRawBodyFile(dir, name, 'request'), name).toBeNull();
      expect(await readRawBodyFile(dir, name, 'response'), name).toBeNull();
    }
    // A request is read only from a `.request.json`, a response only from a `.response.json`.
    writeFileSync(join(dir, 'req_a.response.json'), '{"id":1}');
    expect(await readRawBodyFile(dir, 'req_a.response.json', 'request')).toBeNull();
    expect(text(await readRawBodyFile(dir, 'req_a.response.json', 'response'))).toBe('{"id":1}');
    expect(await readRawBodyFile(dir, 'a.request.json', 'response')).toBeNull();
    expect(isRawBodyFileName('a.request.json', 'request')).toBe(true);
    expect(isRawBodyFileName('a.request.json', 'response')).toBe(false);
    expect(isRawBodyFileName('a.response.json.request.json', 'request')).toBe(true);
    // What a file looks like (to tell whether it is worth reading again): size and mtime.
    const sig = await rawBodyFileSig(dir, 'a.request.json', 'request');
    expect(sig).toMatch(/^7:\d+$/);
    expect(await rawBodyFileSig(dir, 'a.request.json', 'request')).toBe(sig);
    writeFileSync(join(dir, 'a.request.json'), '{"a":12}');
    expect(await rawBodyFileSig(dir, 'a.request.json', 'request')).not.toBe(sig);
    for (const name of ['gone.request.json', 'link.request.json', '../outside.request.json'])
      expect(await rawBodyFileSig(dir, name, 'request'), name).toBeNull();
    expect(await rawBodyFileSig(dir, 'a.request.json', 'response')).toBeNull();
    expect([...(await listRawBodyDir(dir))].sort()).toEqual(readdirSync(dir).sort());
    expect(await listRawBodyDir(join(dir, 'none'))).toEqual(new Set());
    expect(RAW_BODY_FILE_RE.test('req_011Cgrrymmarru5nGsjUxyfp.response.json')).toBe(true);
    expect(RAW_BODY_FILE_RE.test('2ecf3c0c-2978-4887-ad3b-5eb5ecb0d5e4.request.json')).toBe(true);
  });
});

describe('rawBodyDirStats', () => {
  it('counts regular files and their size, lists the body files, and changes nothing', async () => {
    const d = tmp();
    expect(await rawBodyDirStats(join(d, 'none'))).toEqual({
      exists: false,
      files: 0,
      bytes: 0,
      bodyFiles: [],
    });
    writeFileSync(join(d, 'index.jsonl'), '{}\n');
    writeFileSync(join(d, 'a.request.json'), '12345');
    writeFileSync(join(d, 'req_a.response.json'), '123');
    mkdirSync(join(d, 'sub'));
    symlinkSync(join(d, 'index.jsonl'), join(d, 'link'));
    const before = readdirSync(d).sort();
    const s = await rawBodyDirStats(d);
    expect(s).toMatchObject({ exists: true, files: 3, bytes: 11 });
    expect(s.bodyFiles.sort()).toEqual(['a.request.json', 'req_a.response.json']);
    expect(readdirSync(d).sort()).toEqual(before);
  });
});

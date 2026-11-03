import { describe, expect, it } from 'vitest';
import { LexNum, parseLineLossless } from '../lib/jsonl.ts';
import { compareShape, FixtureRedactor, findLeaks, findSecrets, isIdLike } from '../lib/redact.ts';

const SALT = new Uint8Array(32).fill(7);
const r = () => new FixtureRedactor(SALT);
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

describe('scramble / redactText', () => {
  it('preserves UTF-16 length, UTF-8 byte length, whitespace and punctuation', () => {
    const red = r();
    for (const s of [
      'Hello, World! 123',
      '炼化下 ~/download 下的《如何阅读一本书》',
      'émoji 😀 mix\n\tline two',
      'Ünïcödé — façade',
      'x'.repeat(5000),
    ]) {
      const out = red.redactText(s);
      expect(out).toHaveLength(s.length);
      expect(bytes(out)).toBe(bytes(s));
      expect(out).not.toBe(s);
      for (let i = 0; i < s.length; i++) {
        if (/[\s,.!~/《》—\n\t]/.test(s[i] as string)) expect(out[i]).toBe(s[i]);
      }
    }
  });

  it('is deterministic for equal inputs and differs for different inputs', () => {
    const red = r();
    expect(red.redactText('same text')).toBe(red.redactText('same text'));
    expect(new FixtureRedactor(SALT).redactText('same text')).toBe(red.redactText('same text'));
    expect(red.redactText('text a')).not.toBe(red.redactText('text b'));
    expect(new FixtureRedactor(new Uint8Array(32).fill(8)).redactText('same text')).not.toBe(
      red.redactText('same text'),
    );
  });

  it('keeps letter case and digit classes', () => {
    const out = r().redactText('Ab9');
    expect(out).toMatch(/^[A-Z][a-z][0-9]$/);
  });

  it('keeps known harness tags and phrases but redacts their contents', () => {
    const red = r();
    const out = red.redactText('<system-reminder>\nsecret plan\n</system-reminder>');
    expect(out.startsWith('<system-reminder>\n')).toBe(true);
    expect(out.endsWith('\n</system-reminder>')).toBe(true);
    expect(out).not.toContain('secret');
    expect(red.redactText('<private-tag>x</private-tag>')).not.toContain('private');
    expect(red.redactText('[Request interrupted by user]')).toBe('[Request interrupted by user]');
  });
});

describe('redactPath', () => {
  it('redacts segment by segment, keeping shared prefixes and the extension', () => {
    const red = r();
    const cwd = red.redactPath('/Users/alice/github.com/acme/secret-project');
    const file = red.redactPath('/Users/alice/github.com/acme/secret-project/src/main.ts');
    expect(cwd.startsWith('/Users/')).toBe(true);
    expect(cwd).not.toContain('alice');
    expect(file.startsWith(`${cwd}/`)).toBe(true);
    expect(file.endsWith('.ts')).toBe(true);
  });

  it('uses canonical names for the user directory, Claude project dirs and URL hosts', () => {
    const red = r();
    expect(red.redactPath('/Users/alice')).toBe('/Users/user1');
    expect(red.redactPath('/home/alice/x').startsWith('/home/user1/')).toBe(true);
    expect(red.redactPath('/Users/alice/.claude/projects/-Users-alice-proj/a.jsonl')).toMatch(
      /^\/Users\/user1\/\.claude\/projects\/project-1\/[a-z]\.jsonl$/,
    );
    expect(
      red.redactPath('https://git.corp.internal/team/repo').startsWith('https://host-1.example/'),
    ).toBe(true);
  });
});

describe('canonical placeholders', () => {
  it('replaces e-mails, git remotes and URL hosts in free text without keeping their length', () => {
    const red = r();
    const out = red.redactText(
      'mail alice.smith@corp.com or clone git@code.corp.org:team/app.git from https://code.corp.org/x',
    );
    expect(out).toContain('user1@example.com');
    expect(out).toContain('git@host-1.example:');
    expect(out).toContain('https://host-1.example');
    expect(out).not.toMatch(/corp|alice/);
    expect(red.lengthChanged.has(out)).toBe(true);
  });

  it('canonicalises remote / host / repository_url / email fields', () => {
    const out = r().redactRecord({
      git: { repository_url: 'git@code.corp.org:alice/secret.git' },
      origin: { host: 'github.com', remote: 'Alice/secret-repo' },
      email: 'alice@corp.com',
    });
    expect(out.git.repository_url).toBe('https://host-1.example/owner-1/repo-1.git');
    expect(out.origin.host).toBe('host-2.example');
    expect(out.origin.remote).toBe('owner-2/repo-2');
    expect(out.email).toBe('user1@example.com');
  });

  it('gives an address one placeholder whether it is bare, in a sentence field or in text', () => {
    const red = r();
    const out = red.redactRecord({
      attachment: {
        context: { userEmail: "The user's email address is Alice@Corp.com. Use it only to …" },
      },
      rendered: [{ content: 'Contact alice@corp.com for access' }],
      remote: { email: 'alice@corp.com' },
      other: { email: 'bob@corp.com' },
    });
    expect(out.attachment.context.userEmail).toContain('user1@example.com');
    expect(out.attachment.context.userEmail).not.toMatch(/alice|corp/i);
    expect(out.rendered[0]?.content).toContain('user1@example.com');
    expect(out.remote.email).toBe('user1@example.com');
    expect(out.other.email).toBe('user2@example.com');
  });
});

describe('numbers', () => {
  it('keeps numbers outside content and in agent-schema zones, scrambles them in user zones', () => {
    const out = r().redactRecord({
      usage: { input_tokens: 1234 },
      toolUseResult: { durationMs: 812, numLines: 40, file: { startLine: 3, totalLines: 99 } },
      rate_limits: { primary: { used_percent: 28.5, window_minutes: 300 } },
      input: { id: 87654321, ratio: 0.25, n: 0, neg: -42, timeout: 120000 },
    });
    expect(out.usage.input_tokens).toBe(1234);
    expect(out.toolUseResult).toEqual({
      durationMs: 812,
      numLines: 40,
      file: { startLine: 3, totalLines: 99 },
    });
    expect(out.rate_limits).toEqual({ primary: { used_percent: 28.5, window_minutes: 300 } });
    const vals = Object.values(out.input as Record<string, number>);
    expect(vals[0]).not.toBe(87654321);
    expect(String(vals[0])).toHaveLength(8);
    expect(String(vals[1])).toMatch(/^0\.\d\d$/);
    expect(vals[2]).toBe(0);
    expect(String(vals[3])).toMatch(/^-\d\d$/);
    expect(vals[4]).toBe(120000);
  });

  it('keeps the exact character count of scrambled floats (LexNum)', () => {
    const red = r();
    for (const src of ['0.30000000000000004', '1.50', '28.0', '1e-7', '123.456']) {
      const lex = new LexNum(src);
      const outA = red.scrambleNumber(lex);
      const text = outA instanceof LexNum ? outA.source : String(outA);
      expect(text, src).toHaveLength(src.length);
    }
    const rec = parseLineLossless('{"input":{"x":1.50,"y":28.0},"rate_limits":{"p":12.0}}');
    const out = JSON.stringify(red.redactRecord(rec));
    expect(out).toMatch(/"rate_limits":\{"p":12\.0\}/);
    expect(out).toMatch(/"input":\{"[a-z]":\d\.\d\d,"[a-z]":\d\d\.\d\}/);
  });

  it('keeps an agent tool-output envelope but scrambles JSON printed by user tools', () => {
    const red = r();
    const env = red.redactRecord({
      type: 'function_call_output',
      output:
        '{"output":"{\\"login\\":\\"alice\\",\\"id\\":12345678}","metadata":{"exit_code":0,"duration_seconds":0.5}}',
    });
    const parsed = JSON.parse(env.output) as { output: string; metadata: Record<string, number> };
    expect(parsed.metadata).toEqual({ exit_code: 0, duration_seconds: 0.5 });
    expect(parsed.output).not.toContain('12345678');
    expect(parsed.output).not.toContain('login');
  });

  it('scrambles numbers inside embedded tool-output JSON', () => {
    const out = r().redactRecord({
      payload: { type: 'function_call_output', output: '{"login":"alice","id":12345678}' },
    });
    expect(out.payload.output).not.toContain('12345678');
    expect(out.payload.output).not.toContain('alice');
  });
});

describe('keep-listed keys', () => {
  it('routes values containing "/" through path redaction, except media types', () => {
    const out = r().redactRecord({
      name: 'team/secret-tool',
      media_type: 'image/png',
      type: 'text/plain',
      source: 'corp/internal',
    });
    expect(out.name).not.toContain('secret');
    expect(out.source).not.toContain('internal');
    expect(out.media_type).toBe('image/png');
    expect(out.type).toBe('text/plain');
  });
});

describe('redactRecord', () => {
  it('keeps structure, ids, timestamps, enums, numbers and booleans', () => {
    const rec = {
      type: 'assistant',
      uuid: '10728c89-4f47-4eec-b35f-9288f7b057c1',
      parentUuid: null,
      timestamp: '2026-10-30T03:39:07.440Z',
      cwd: '/Users/alice/work',
      version: '2.1.314',
      message: {
        id: 'msg_011CgXj3m3nsUSjurrCmGd6K',
        model: 'claude-opus-5-5',
        role: 'assistant',
        stop_reason: 'tool_use',
        content: [
          { type: 'text', text: 'I will read the file now.' },
          {
            type: 'tool_use',
            id: 'toolu_01PXKCV1VsL1oPkbNWon8fft',
            name: 'Bash',
            input: { command: 'cat /Users/alice/.env', description: 'Read env', type: 'shell' },
          },
        ],
        usage: { input_tokens: 3, output_tokens: 250, cache_read_input_tokens: 12000 },
      },
      isSidechain: false,
    };
    const out = r().redactRecord(rec);
    expect(compareShape(rec, out)).toEqual([]);
    expect(out.type).toBe('assistant');
    expect(out.uuid).toBe(rec.uuid);
    expect(out.timestamp).toBe(rec.timestamp);
    expect(out.version).toBe('2.1.314');
    expect(out.message.id).toBe(rec.message.id);
    expect(out.message.model).toBe('claude-opus-5-5');
    expect(out.message.stop_reason).toBe('tool_use');
    expect(out.message.usage).toEqual(rec.message.usage);
    expect(out.isSidechain).toBe(false);
    const [text, tool] = out.message.content as unknown as [
      { text: string },
      Record<string, unknown>,
    ];
    expect(text.text).not.toBe('I will read the file now.');
    expect(tool.name).toBe('Bash');
    expect(tool.id).toBe('toolu_01PXKCV1VsL1oPkbNWon8fft');
    const input = tool.input as Record<string, string>;
    expect(input.command).not.toContain('alice');
    expect(input.description).not.toBe('Read env');
    expect(input.type).toBe('shell');
    expect(out.cwd).not.toContain('alice');
  });

  it('always redacts account identifiers, signatures and encrypted content', () => {
    const rec = {
      payload: {
        creator_user_id: 'user-MZyPpooZn6dPiWYObd5CKm3m',
        creator_account_id: 'a3daa0e5-2e10-4ff7-9df3-6bdc437562bc',
        encrypted_content: 'gAAAAABq1wWZ9SODLcz72C_2hXBVh020y9goj',
      },
      organizationUuid: '1eca08df-3486-46f3-97c7-fd4c04602f3e',
      signature: 'CAQS4QUKEAgTGAI4AUIIdGhpbmtpbmcSDE2T2o4Qi6HQECDwLx',
    };
    const out = r().redactRecord(rec);
    expect(compareShape(rec, out)).toEqual([]);
    expect(out.payload.creator_user_id).not.toBe(rec.payload.creator_user_id);
    expect(out.payload.creator_account_id).not.toBe(rec.payload.creator_account_id);
    expect(out.payload.encrypted_content).not.toBe(rec.payload.encrypted_content);
    expect(out.organizationUuid).not.toBe(rec.organizationUuid);
    expect(out.signature).not.toBe(rec.signature);
  });

  it('redacts secret-shaped values even under keep-listed keys', () => {
    const out = r().redactRecord({ name: 'sk-ant-api03-abcdefghijkl', id: 'ghp_abcdefghijklmnop' });
    expect(out.name).not.toContain('sk-ant');
    expect(out.id).not.toContain('ghp_');
  });

  it('redacts free text and paths under keep-listed keys', () => {
    const out = r().redactRecord({ name: 'my secret project', model: '/Users/alice/model.bin' });
    expect(out.name).not.toContain('secret');
    expect(out.model).not.toContain('alice');
    expect(out.model.endsWith('.bin')).toBe(true);
  });

  it('scrambles MCP server and tool names after the mcp__ prefix, in values and keys', () => {
    const out = r().redactRecord({
      name: 'mcp__internal_corp__search',
      hookName: 'PreToolUse:mcp__internal_corp__search',
      tools: { mcp__internal_corp: 'desc' },
    });
    expect(out.name.startsWith('mcp__')).toBe(true);
    expect(out.name).not.toContain('internal');
    expect(out.name.split('__')).toHaveLength(3);
    expect(out.hookName.startsWith('PreToolUse:mcp__')).toBe(true);
    expect(Object.keys(out.tools)[0]?.startsWith('mcp__')).toBe(true);
    expect(JSON.stringify(out)).not.toContain('internal');
  });

  it('redacts path-like and free-text object keys but keeps identifier keys', () => {
    const out = r().redactRecord({
      trackedFileBackups: { '/Users/alice/notes.md': { backupFileName: 'a002901aa235fd78@v1' } },
      answers: { 'What colour should it be?': 'blue' },
      wireIngestContext: { toolu_012ZFQaS2uZnwyhzHAjtSNao: { cwd: '/Users/alice' } },
    });
    const keys = JSON.stringify(out);
    expect(keys).not.toContain('alice');
    expect(keys).not.toContain('colour');
    expect(keys).toContain('toolu_012ZFQaS2uZnwyhzHAjtSNao');
    expect(keys).toContain('a002901aa235fd78@v1');
    expect(keys).toContain('trackedFileBackups');
  });

  it('redacts inside embedded JSON strings and keeps them parseable', () => {
    const rec = {
      type: 'function_call',
      name: 'spawn_agent',
      arguments: '{"task_name":"fix login","fork_turns":"all","n":3}',
    };
    const out = r().redactRecord(rec);
    const args = JSON.parse(out.arguments) as Record<string, unknown>;
    const keys = Object.keys(args);
    expect(keys).toHaveLength(3);
    // built-in parameter names stay, other keys inside content are scrambled
    expect(keys[0]).toBe('task_name');
    expect(keys[1]).not.toBe('fork_turns');
    expect(keys[2]).not.toBe('n');
    expect(args.task_name).not.toBe('fix login');
    // numbers inside content are scrambled, keeping type and digit count
    expect(typeof Object.values(args)[2]).toBe('number');
    expect(String(Object.values(args)[2])).toHaveLength(1);
    expect(out.name).toBe('spawn_agent');
  });

  it('maps equal strings to equal placeholders across records (linkage)', () => {
    const red = r();
    const a = red.redactRecord({ cwd: '/Users/alice/proj', prompt: 'deploy it' });
    const b = red.redactRecord({ cwd: '/Users/alice/proj', lastPrompt: 'deploy it' });
    expect(a.cwd).toBe(b.cwd);
    expect(a.prompt).toBe(b.lastPrompt);
  });
});

describe('round 3: zones and envelopes', () => {
  it('treats a non-built-in toolUseResult (MCP structured result) as user content', () => {
    const out = r().redactRecord({
      toolUseResult: { id: 123456789, owner_id: 98765432, stdout: 'x' },
    }) as { toolUseResult: Record<string, unknown> };
    const keys = Object.keys(out.toolUseResult);
    expect(keys).not.toContain('owner_id');
    expect(Object.values(out.toolUseResult)).not.toContain(123456789);
    expect(Object.values(out.toolUseResult)).not.toContain(98765432);
  });

  it('keeps built-in toolUseResult keys and numbers', () => {
    const tur = {
      type: 'image',
      file: { type: 'image/png', originalSize: 147966, dimensions: { originalWidth: 2560 } },
    };
    expect(r().redactRecord({ toolUseResult: tur }).toolUseResult).toEqual(tur);
    const bash = { stdout: 'a', stderr: '', interrupted: false, timedOutAfterMs: 120000 };
    expect(Object.keys(r().redactRecord({ toolUseResult: bash }).toolUseResult)).toEqual(
      Object.keys(bash),
    );
  });

  it('does not trust user JSON that only uses envelope keys', () => {
    const out = r().redactRecord({
      type: 'function_call_output',
      output: '{"success":true,"output":1234567,"error":4040404}',
    });
    expect(out.output).not.toContain('1234567');
    expect(out.output).not.toContain('4040404');
    expect(out.output).not.toContain('"success"');
  });

  it('keeps Codex exec-result envelopes (and their wrappers) in output[].text', () => {
    const exec =
      '{"chunk_id":"ab12cd","wall_time_seconds":9.083e-06,"exit_code":0,"original_token_count":42,"output":"secret text"}';
    const wrapped = `{"i":3,"status":"completed","value":${exec}}`;
    const out = r().redactRecord({
      type: 'custom_tool_call_output',
      output: [
        { type: 'input_text', text: exec },
        { type: 'input_text', text: wrapped },
      ],
    }) as { output: { text: string }[] };
    const a = JSON.parse(out.output[0]?.text as string) as Record<string, unknown>;
    expect(Object.keys(a)).toEqual([
      'chunk_id',
      'wall_time_seconds',
      'exit_code',
      'original_token_count',
      'output',
    ]);
    expect(out.output[0]?.text).toContain('"wall_time_seconds":9.083e-06');
    expect(a.original_token_count).toBe(42);
    expect(a.output).not.toBe('secret text');
    const b = JSON.parse(out.output[1]?.text as string) as Record<string, unknown>;
    expect(Object.keys(b)).toEqual(['i', 'status', 'value']);
    expect(b.i).toBe(3);
    // A lookalike without chunk_id / wall_time_seconds is user content.
    const fake = r().redactRecord({ text: '{"exit_code":1,"output":"x","owner_id":7654321}' });
    expect(fake.text).not.toContain('7654321');
  });

  it('keeps the exact lexeme of scrambled floats in scientific notation', () => {
    const red = r();
    for (const src of ['9.083e-06', '1.5E+10', '2e-7', '6.02e23']) {
      const outN = red.scrambleNumber(new LexNum(src));
      const text = outN instanceof LexNum ? outN.source : String(outN);
      expect(text, src).toHaveLength(src.length);
      expect(text.replace(/\d/g, '0'), src).toBe(src.replace(/\d/g, '0'));
    }
    const out = red.redactRecord({ text: '{"ratio":9.083e-06,"n":1.25e-3}' });
    expect(out.text).toMatch(/^\{"[a-z]+":\d\.\d{3}e-06,"[a-z]":\d\.\d\de-3\}$/);
  });

  it('keeps built-in tool parameter names and tool-definition schemas', () => {
    const out = r().redactRecord({
      message: {
        content: [
          {
            type: 'tool_use',
            name: 'SendMessage',
            input: { to: 'a1', summary: 's', message: 'm' },
          },
          { type: 'tool_use', name: 'Read', input: { file_path: '/x/y', allow_large: true } },
        ],
      },
      shape: {
        tools: [
          {
            name: 'AskUserQuestion',
            input_schema: {
              type: 'object',
              properties: {
                questions: { type: 'array', maxItems: 4 },
                answers: { type: 'object' },
              },
            },
          },
        ],
      },
    }) as {
      message: { content: { input: Record<string, unknown> }[] };
      shape: { tools: { input_schema: { properties: Record<string, { maxItems?: number }> } }[] };
    };
    expect(Object.keys(out.message.content[0]?.input ?? {})).toEqual(['to', 'summary', 'message']);
    expect(Object.keys(out.message.content[1]?.input ?? {})).toContain('allow_large');
    const props = out.shape.tools[0]?.input_schema.properties ?? {};
    expect(Object.keys(props)).toEqual(['questions', 'answers']);
    expect(props.questions?.maxItems).toBe(4);
  });

  it('does not leave a user zone through an input_schema key', () => {
    const red = r();
    const viaResult = red.redactRecord({
      type: 'tool_result',
      content: '{"input_schema":{"acme_customer_ref":{"id":123456789,"port":54321}}}',
    });
    expect(viaResult.content).not.toContain('acme_customer_ref');
    expect(viaResult.content).not.toContain('54321');
    expect(viaResult.content).not.toContain('123456789');
    const viaInput = red.redactRecord({
      type: 'tool_use',
      name: 'mcp__x__y',
      input: { input_schema: { secret_field_name: { port: 54321 } } },
    }) as { input: { input_schema: Record<string, { port?: number }> } };
    const inner = viaInput.input.input_schema ?? Object.values(viaInput.input)[0];
    const s = JSON.stringify(viaInput.input);
    expect(s).not.toContain('secret_field_name');
    expect(s).not.toContain('54321');
    expect(inner).toBeDefined();
  });

  it('maps configured personal names in free text to canonical placeholders', () => {
    const red = r();
    red.addNames(['Ada Lovelace']);
    const out = red.redactText('Ada Lovelace\nuser@corp.io');
    expect(out).toMatch(/^User 1\nuser\d+@example\.com$/);
    expect(red.redactText('by ada lovelace!')).toContain('User 1');
  });

  it('does not split an e-mail address that contains a configured name', () => {
    const red = r();
    red.addNames(['OctoCat']);
    const out = red.redactText('author 12345678+OctoCat@users.noreply.github.com and OctoCat');
    expect(out).toMatch(/^\S+ user1@example\.com \S+ User 1$/);
    expect(out).not.toContain('12345678');
  });

  it('maps every configured name, e.g. a git user.name printed by a command', () => {
    const red = r();
    red.addNames(['ada.lv', 'Ada Lovelace']);
    const out = red.redactText('ada.lv\nuser@corp.io\nAda Lovelace');
    expect(out).toMatch(/^User \d\nuser\d+@example\.com\nUser \d$/);
  });

  it('replaces non-web URL schemes in free text and paths with canonical placeholders', () => {
    const red = r();
    const text = red.redactText("link 'vless://corp.example:443?x=y' and https://corp.example/a");
    expect(text).not.toContain('vless');
    expect(text).toMatch(/scheme-1:\/\/host-1\.example:/);
    expect(text).toContain('https://host-1.example/');
    expect(red.redactPath('vless://corp.example/a')).toMatch(/^scheme-1:\/\/host-1\.example\//);
    expect(red.redactPath('https://corp.example/a')).toMatch(/^https:\/\/host-1\.example\//);
  });

  it('keeps Codex chunk_id tokens', () => {
    const out = r().redactRecord({
      text: '{"chunk_id":"6r37s4","wall_time_seconds":0.5,"exit_code":0,"output":"secret"}',
    }) as { text: string };
    expect(JSON.parse(out.text).chunk_id).toBe('6r37s4');
  });
});

describe('helpers', () => {
  it('recognises id-like values', () => {
    for (const v of [
      '84210e8c-5014-42d7-b8ea-af2a43bafdcd',
      'toolu_01PXKCV1VsL1oPkbNWon8fft',
      'resp_02fe768eb00dbac8016ad70551724481919575ff31c8c',
      'call_fa2a935951e74b079f807de748c4c5c6',
      'af0903e419966eaf4',
      '12345678901234567890123456789012',
      '2026-10-30T03:39:07.440Z',
    ]) {
      expect(isIdLike(v), v).toBe(true);
    }
    for (const v of [
      'hello',
      'user-MZyPpooZn6dPiWYObd5CKm3m',
      '/Users/x',
      'msg_short',
      '1234567890123456', // digit-only and shorter than 32: could be a phone / account number
    ]) {
      expect(isIdLike(v), v).toBe(false);
    }
  });

  it('finds secrets only at token boundaries', () => {
    expect(findSecrets('key sk-ant-api03-abcdefgh here')).toEqual(['sk-ant-api03-abcdefgh']);
    expect(findSecrets('<task-notification> arrives')).toEqual([]);
    expect(findSecrets('token ghp_ABCDEFGH12345678')).toHaveLength(1);
  });

  it('finds leaked needles case-insensitively and ignores very short needles', () => {
    expect(findLeaks('path /USERS/Alice/x', ['/users/alice', 'abc'])).toEqual(['/users/alice']);
  });

  it('reports shape differences', () => {
    expect(compareShape({ a: [1, 2] }, { a: [1] })).toEqual([
      { path: '$.a', reason: 'array length changed' },
    ]);
    expect(compareShape({ a: 1 }, { a: 22 })).toEqual([
      { path: '$.a', reason: 'number shape changed' },
    ]);
    expect(compareShape({ a: true }, { a: false })).toEqual([
      { path: '$.a', reason: 'scalar changed' },
    ]);
    expect(compareShape({ a: 'x' }, { a: 1 })).toEqual([{ path: '$.a', reason: 'type changed' }]);
  });
});

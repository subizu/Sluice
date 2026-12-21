import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { UsageError, parseWrapArgs, isSameEntryPath } from '../src/adapters/cli.js';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('isSameEntryPath (direct-run detection)', () => {
  it('treats a symlinked launcher and its real module file as the same entry', () => {
    if (process.platform === 'win32') {
      // Windows needs privileges to create symlinks; the realpath logic is exercised
      // by the global-prefix package smoke there instead.
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), 'direct-run-'));
    tempDirs.push(dir);
    const real = join(dir, 'real-cli.js');
    writeFileSync(real, '', 'utf8');
    const link = join(dir, 'bin', 'sluice');
    // npm's global prefix has bin/ as a directory of its own; create it before symlinking.
    mkdirSync(join(dir, 'bin'), { recursive: true });
    symlinkSync(real, link);
    // npm's POSIX global bin is exactly this shape: a symlink whose path differs
    // lexically from the module's real path.
    expect(isSameEntryPath(link, real)).toBe(true);
    expect(isSameEntryPath(real, link)).toBe(true);
    expect(isSameEntryPath(join(dir, 'other.js'), real)).toBe(false);
  });

  it('falls back to the lexical path when a real path cannot be resolved', () => {
    const missing = join(tmpdir(), 'definitely-not-here-' + Date.now() + '.js');
    // Neither side exists: the comparison still works on the resolved lexical paths.
    expect(isSameEntryPath(missing, missing)).toBe(true);
    expect(isSameEntryPath(missing, missing + '.other')).toBe(false);
    // A missing candidate never equals an existing module path.
    expect(isSameEntryPath(missing, import.meta.url.replace('file://', ''))).toBe(false);
  });
});

describe('parseWrapArgs', () => {
  it('takes everything after -- as the command, options included', () => {
    expect(parseWrapArgs(['--', 'npx', '-y', 'some-mcp-server', '--flag', 'value'])).toEqual({
      command: 'npx',
      args: ['-y', 'some-mcp-server', '--flag', 'value'],
      env: {},
    });
  });

  it('accepts a command without the -- separator', () => {
    expect(parseWrapArgs(['node', 'server.js'])).toEqual({
      command: 'node',
      args: ['server.js'],
      env: {},
    });
  });

  it('collects repeated --env options', () => {
    expect(parseWrapArgs(['--env', 'API_TOKEN=abc', '--env', 'REGION=eu-west-1', '--', 'server'])).toEqual({
      command: 'server',
      args: [],
      env: { API_TOKEN: 'abc', REGION: 'eu-west-1' },
      dbPath: undefined,
      maxResponseBytes: undefined,
    });
  });

  it('accepts --db and --max-bytes', () => {
    expect(
      parseWrapArgs(['--db', 'C:/tmp/spills.db', '--max-bytes', '4096', '--', 'server', '--flag']),
    ).toEqual({
      command: 'server',
      args: ['--flag'],
      env: {},
      configPath: undefined,
      dbPath: 'C:/tmp/spills.db',
      maxResponseBytes: 4096,
    });
  });

  it('accepts --config', () => {
    expect(parseWrapArgs(['--config', 'sluice.yaml', '--', 'server'])).toEqual({
      command: 'server',
      args: [],
      env: {},
      configPath: 'sluice.yaml',
      dbPath: undefined,
      maxResponseBytes: undefined,
    });
    expect(() => parseWrapArgs(['--config', '--', 'server'])).toThrow(UsageError);
  });

  it('accepts --http-port and rejects bad ports', () => {
    expect(parseWrapArgs(['--http-port', '7900', '--', 'server'])).toMatchObject({ httpPort: 7_900 });
    expect(() => parseWrapArgs(['--http-port', '0', '--', 'server'])).toThrow(UsageError);
    expect(() => parseWrapArgs(['--http-port', '70000', '--', 'server'])).toThrow(UsageError);
    expect(() => parseWrapArgs(['--http-port', 'http', '--', 'server'])).toThrow(UsageError);
    expect(() => parseWrapArgs(['--http-port', '--', 'server'])).toThrow(UsageError);
  });

  it('rejects a malformed --db or --max-bytes value', () => {
    expect(() => parseWrapArgs(['--db', '--', 'server'])).toThrow(UsageError);
    expect(() => parseWrapArgs(['--max-bytes', 'abc', '--', 'server'])).toThrow(UsageError);
    expect(() => parseWrapArgs(['--max-bytes', '0', '--', 'server'])).toThrow(UsageError);
    expect(() => parseWrapArgs(['--max-bytes', '--', 'server'])).toThrow(UsageError);
  });

  it('keeps equals signs inside an env value', () => {
    expect(parseWrapArgs(['--env', 'QUERY=a=b=c', '--', 'server']).env).toEqual({ QUERY: 'a=b=c' });
  });

  it('rejects an unknown option', () => {
    expect(() => parseWrapArgs(['--verbose', '--', 'server'])).toThrow(UsageError);
  });

  it('rejects a malformed --env value', () => {
    expect(() => parseWrapArgs(['--env', 'NOEQUALS', '--', 'server'])).toThrow(UsageError);
    expect(() => parseWrapArgs(['--env', '=value', '--', 'server'])).toThrow(UsageError);
    expect(() => parseWrapArgs(['--env', '--', 'server'])).toThrow(UsageError);
  });

  it('rejects an empty command', () => {
    expect(() => parseWrapArgs(['--'])).toThrow(UsageError);
    expect(() => parseWrapArgs([])).toThrow(UsageError);
  });

  it('treats everything before -- as options, even if it looks like a command', () => {
    expect(() => parseWrapArgs(['server', '--', '--verbose'])).toThrow(UsageError);
  });
});

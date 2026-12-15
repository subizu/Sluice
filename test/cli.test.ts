import { describe, expect, it } from 'vitest';
import { UsageError, parseWrapArgs } from '../src/adapters/cli.js';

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

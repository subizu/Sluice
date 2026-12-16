import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_REDACTION_ENABLED, parseSluiceConfig, SluiceConfigError } from '../src/core/config.js';

const EXAMPLE_PATH = fileURLToPath(new URL('../sluice.example.yaml', import.meta.url));

describe('parseSluiceConfig', () => {
  it('parses the shipped example file', () => {
    const config = parseSluiceConfig(readFileSync(EXAMPLE_PATH, 'utf8'));

    expect(config.maxResponseBytes).toBe(8_192);
    expect(config.pageChars).toBe(2_000);
    expect(config.ttlHours).toBe(24);
    expect(config.redactionEnabled).toBe(true);
    expect(Object.keys(config.projection)).toEqual(['github_list_issues', 'sentry_list_events']);
    expect(config.projection.github_list_issues?.keep).toContain('items.*.title');
    expect(config.projection.sentry_list_events?.drop).toContain('*.*.debugId');
  });

  it('accepts an empty document and falls back to defaults', () => {
    const config = parseSluiceConfig('');
    expect(config).toEqual({ redactionEnabled: DEFAULT_REDACTION_ENABLED, redactionTools: {}, projection: {} });
    expect(parseSluiceConfig('# just a comment\n').redactionEnabled).toBe(true);
  });

  it('parses every documented key', () => {
    const config = parseSluiceConfig(
      [
        'maxResponseBytes: 1000',
        'pageChars: 500',
        'ttlHours: 2',
        'redaction:',
        '  enabled: false',
        'projection:',
        '  a_tool:',
        '    drop:',
        '      - items.*.body',
        '  b_tool:',
        '    keep:',
        '      - id',
      ].join('\n'),
    );

    expect(config.maxResponseBytes).toBe(1_000);
    expect(config.pageChars).toBe(500);
    expect(config.ttlHours).toBe(2);
    expect(config.redactionEnabled).toBe(false);
    expect(config.projection.a_tool?.drop).toEqual(['items.*.body']);
    expect(config.projection.b_tool?.keep).toEqual(['id']);
  });

  it('parses per-tool redaction overrides', () => {
    const config = parseSluiceConfig(
      ['redaction:', '  enabled: true', '  tools:', '    list_directory: false', '    read_file: true'].join('\n'),
    );

    expect(config.redactionEnabled).toBe(true);
    expect(config.redactionTools).toEqual({ list_directory: false, read_file: true });
    expect(parseSluiceConfig('').redactionTools).toEqual({});
  });

  it('rejects invalid redaction tool values with the offending path', () => {
    expect(() => parseSluiceConfig('redaction:\n  tools:\n    x: maybe')).toThrowError(/redaction\.tools/);
  });

  it('rejects invalid YAML', () => {
    expect(() => parseSluiceConfig('maxResponseBytes: [')).toThrow(SluiceConfigError);
  });

  it('rejects a non-mapping document', () => {
    expect(() => parseSluiceConfig('- just\n- a\n- list')).toThrow(SluiceConfigError);
  });

  it('rejects invalid values with the offending path', () => {
    expect(() => parseSluiceConfig('maxResponseBytes: -5')).toThrowError(/maxResponseBytes/);
    expect(() => parseSluiceConfig('redaction:\n  enabled: maybe')).toThrowError(/redaction\.enabled/);
    expect(() => parseSluiceConfig('unknownKey: 1')).toThrowError(/unknownKey/);
    expect(() => parseSluiceConfig('projection:\n  a:\n    drop:\n      - ""')).toThrowError(/drop\.0/);
  });
});

import { describe, expect, it } from 'vitest';
import { Redactor } from '../src/core/redactor.js';

describe('Redactor value detection', () => {
  const cases: readonly [string, string, string, string][] = [
    ['email', 'contact alice@acme.test now', 'alice@acme.test', '[EMAIL_1]'],
    ['email with subdomain', 'see x@a.b.example.test there', 'x@a.b.example.test', '[EMAIL_1]'],
    ['openai key', 'key sk-proj-abcdefghijklmnopqrstuvwx here', 'sk-proj-abcdefghijklmnopqrstuvwx', '[SECRET_1]'],
    ['openai short key', 'key sk-abcdefghijklmnop1234 here', 'sk-abcdefghijklmnop1234', '[SECRET_1]'],
    ['github token', 'ghp_1234567890abcdefghijklmnopqrstuv', 'ghp_1234567890abcdefghijklmnopqrstuv', '[SECRET_1]'],
    ['github fine-grained', 'github_pat_11ABCDEFGH0123456789_abcdefghijklmnopqrstuvwxyz', 'github_pat_11ABCDEFGH0123456789_abcdefghijklmnopqrstuvwxyz', '[SECRET_1]'],
    ['slack token', 'xoxb-1234567890abcdefABCDEF', 'xoxb-1234567890abcdefABCDEF', '[SECRET_1]'],
    ['aws key id', 'key AKIAIOSFODNN7EXAMPLE read', 'AKIAIOSFODNN7EXAMPLE', '[SECRET_1]'],
    ['google key', 'key AIzaSyA1234567890abcdefghijklmnopqrstuv read', 'AIzaSyA1234567890abcdefghijklmnopqrstuv', '[SECRET_1]'],
    ['jwt', 'bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c end', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c', '[JWT_1]'],
    ['phone international', 'call +1-555-0100 today', '+1-555-0100', '[PHONE_1]'],
    ['phone with spaces', 'call +44 20 7946 0958 today', '+44 20 7946 0958', '[PHONE_1]'],
    ['phone us style', 'call 555-867-5309 today', '555-867-5309', '[PHONE_1]'],
    ['card with spaces', 'pay 4242 4242 4242 4242 now', '4242 4242 4242 4242', '[CARD_1]'],
    ['card with dashes', 'pay 4242-4242-4242-4242 now', '4242-4242-4242-4242', '[CARD_1]'],
    ['high entropy token', 'token zv8Kq2mWxR4nTb7yLcJd9Hf3Gs6NaP5Eu2QiM1OwZ end', 'zv8Kq2mWxR4nTb7yLcJd9Hf3Gs6NaP5Eu2QiM1OwZ', '[TOKEN_1]'],
  ];

  for (const [label, input, raw, placeholder] of cases) {
    it(`masks ${label}`, () => {
      const redactor = new Redactor();
      const output = redactor.redact(input);
      expect(output).toContain(placeholder);
      expect(output).not.toContain(raw);
    });
  }

  it('masks every category in one pass with per-category placeholders', () => {
    const redactor = new Redactor();
    const out = redactor.redact(
      'alice@acme.test paid with 4242 4242 4242 4242, key sk-proj-zzzzzzzzzzzzzzzzzzzz, ' +
        'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQ, ' +
        'phone +34-600-123-456, token aB3xY9zQ2wEr5tYu7iOp8aSd9fGh1jKl0zxC4vBn6mQ3',
    );

    expect(out).toContain('[EMAIL_1]');
    expect(out).toContain('[CARD_1]');
    expect(out).toContain('[SECRET_1]');
    expect(out).toContain('[JWT_1]');
    expect(out).toContain('[PHONE_1]');
    expect(out).toContain('[TOKEN_1]');
    expect(out).not.toContain('alice@acme.test');
    expect(out).not.toContain('4242');
    expect(out).not.toContain('sk-proj-');
    expect(out).not.toContain('eyJ');
  });
});

describe('Redactor restraint', () => {
  it('leaves ordinary text, urls, dates, ids and short numbers alone', () => {
    const text =
      'Issue 42 updated 2026-12-12T10:30:00Z at https://api.example.test/repos/acme/planner/issues/42 ' +
      'total_count is 251 and the queue has 12345678 items. See docs at https://example.test/a/b/c.';
    const redactor = new Redactor();

    expect(redactor.redact(text)).toBe(text);
  });

  it('does not treat luhn-invalid digit groups as cards', () => {
    const redactor = new Redactor();
    expect(redactor.redact('ref 4242 4242 4242 4241')).toBe('ref 4242 4242 4242 4241');
  });

  it('does not mask long low-entropy words', () => {
    const redactor = new Redactor();
    expect(redactor.redact('internationalization' + 'Internationalization')).not.toContain('[');
  });

  it('does not mask uuid-shaped identifiers', () => {
    const redactor = new Redactor();
    expect(redactor.redact('node 5b7d1c8a-3f69-471c-bb48-7e5733e1dbb3')).not.toContain('[');
  });

  it('returns the same string reference when nothing matches', () => {
    const redactor = new Redactor();
    const text = 'nothing to see here';
    expect(redactor.redact(text)).toBe(text);
  });
});

describe('Redactor session map', () => {
  it('maps the same value to the same placeholder, across calls and categories', () => {
    const redactor = new Redactor();
    const first = redactor.redact('alice@acme.test and again alice@acme.test');
    expect(first).toBe('[EMAIL_1] and again [EMAIL_1]');

    const second = redactor.redact('later, alice@acme.test returns');
    expect(second).toBe('later, [EMAIL_1] returns');
  });

  it('numbers placeholders per category independently', () => {
    const redactor = new Redactor();
    const out = redactor.redact('a@x.test b@y.test 555-867-5309 555-000-1234');
    expect(out).toBe('[EMAIL_1] [EMAIL_2] [PHONE_1] [PHONE_2]');
  });

  it('keeps one map for the lifetime of the instance', () => {
    const redactor = new Redactor();
    redactor.redact('alice@acme.test');
    const fresh = new Redactor();
    expect(fresh.redact('alice@acme.test')).toBe('[EMAIL_1]');
    expect(redactor.redact('bob@acme.test')).toBe('[EMAIL_2]');
  });

  it('reports counts per category', () => {
    const redactor = new Redactor();
    redactor.redact('alice@acme.test bob@acme.test +1-555-0100');
    expect(redactor.counts()).toEqual({ EMAIL: 2, PHONE: 1 });
  });

  it('placeholders are never re-redacted', () => {
    const redactor = new Redactor();
    const once = redactor.redact('alice@acme.test');
    const twice = redactor.redact(once);
    expect(twice).toBe(once);
  });
});

/**
 * Deterministic secret and PII pseudonymizer. No model calls, no network.
 *
 * Every detected value is replaced by a stable placeholder such as `[EMAIL_3]` or
 * `[SECRET_1]`. The same value always maps to the same placeholder for the lifetime of one
 * Redactor instance (one proxy session), so the model can still reason across turns without
 * ever seeing the raw value.
 *
 * This is the component that enforces the project's security invariant: text must pass through
 * `redact()` BEFORE it is written to the spill store, so raw secrets never reach disk.
 *
 * Known limits (by design, deterministic): regex-based detection catches the common shapes —
 * prefixed API keys, JWTs, high-entropy tokens, emails, international and US phone numbers, and
 * Luhn-valid card numbers. It does not attempt NER or ML detection (explicitly out of MVP scope).
 */

/** Placeholder category names, used in `[NAME_n]` and in `counts()`. */
export type RedactionCategory = 'EMAIL' | 'PHONE' | 'CARD' | 'SECRET' | 'JWT' | 'TOKEN';

export interface RedactorOptions {
  /** Map of raw value to placeholder. Injected in tests; normally created internally. */
  readonly map?: Map<string, string>;
  /** Per-category counters. Injected in tests; normally created internally. */
  readonly counters?: Map<RedactionCategory, number>;
}

/**
 * Long tokens must be at least this many characters and have at least this much empirical
 * Shannon entropy (bits per character) to count as a secret. Natural-language words and
 * hex/uuid-shaped identifiers stay below the threshold; random tokens sit above it.
 */
const ENTROPY_MIN_CHARS = 24;
const ENTROPY_MIN_BITS = 4.0;

/** Prefixed credential shapes, longest and most specific first. */
const PREFIXED_SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}/g, // OpenAI-style
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g, // GitHub fine-grained
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bAIza[0-9A-Za-z_-]{30,}/g, // Google API key
  /\bglpat-[A-Za-z0-9_-]{20,}/g, // GitLab
  /\bnp_[0-9a-f]{20,}/g, // npm
];

const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\b/g;
// International (+country) or separator-style US numbers; plain digit runs are NOT phones.
const PHONE_PATTERN = /\+\d{1,3}(?:[- ][0-9().]{2,}){2,}|\b\d{3}[-.]\d{3}[-.]\d{4}\b/g;
// Card-shaped digit groups; every match is then Luhn-checked.
const CARD_PATTERN = /\b[2-6]\d{3}(?:[- ]?\d{4}){2}(?:[- ]?\d{1,4})?\b/g;
// High-entropy token candidate; validated by length and entropy below.
const ENTROPY_PATTERN = /[A-Za-z0-9_-]{24,}/g;

export class Redactor {
  private readonly map: Map<string, string>;
  private readonly counters: Map<RedactionCategory, number>;

  constructor(options: RedactorOptions = {}) {
    this.map = options.map ?? new Map();
    this.counters = options.counters ?? new Map();
  }

  /**
   * Returns `text` with every detected value replaced by its placeholder. Text without
   * detectable values is returned unchanged (same string reference).
   */
  redact(text: string): string {
    let out = text;
    out = replaceAll(out, JWT_PATTERN, (value) => this.placeholder('JWT', value));
    for (const pattern of PREFIXED_SECRET_PATTERNS) {
      out = replaceAll(out, pattern, (value) => this.placeholder('SECRET', value));
    }
    out = replaceAll(out, EMAIL_PATTERN, (value) => this.placeholder('EMAIL', value));
    out = replaceAll(out, PHONE_PATTERN, (value) => this.placeholder('PHONE', value));
    out = replaceAll(out, CARD_PATTERN, (value) =>
      luhnValid(value) ? this.placeholder('CARD', value) : value,
    );
    out = replaceAll(out, ENTROPY_PATTERN, (value) =>
      looksLikeHighEntropyToken(value) ? this.placeholder('TOKEN', value) : value,
    );
    return out === text ? text : out;
  }

  /** Placeholder for a raw value, creating it on first sight. */
  placeholder(category: RedactionCategory, value: string): string {
    const key = `${category}:${value}`;
    const existing = this.map.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const next = (this.counters.get(category) ?? 0) + 1;
    this.counters.set(category, next);
    const placeholder = `[${category}_${next}]`;
    this.map.set(key, placeholder);
    return placeholder;
  }

  /** How many distinct values were masked, per category. For metrics and tests. */
  counts(): Readonly<Record<RedactionCategory, number>> {
    return Object.fromEntries(this.counters.entries()) as Record<RedactionCategory, number>;
  }
}

function replaceAll(text: string, pattern: RegExp, replace: (value: string) => string): string {
  if (!pattern.global) {
    throw new Error('Internal error: redaction patterns must be global.');
  }
  return text.replace(pattern, (match) => replace(match));
}

/** Standard Luhn checksum over the digits of `value`. */
function luhnValid(value: string): boolean {
  const digits = value.replace(/[^0-9]/g, '');
  if (digits.length < 13 || digits.length > 19) {
    return false;
  }
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = digits.charCodeAt(i) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) {
        digit -= 9;
      }
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Empirical Shannon entropy of the characters of `value`, in bits per character. */
function characterEntropy(value: string): number {
  const frequencies = new Map<string, number>();
  for (const char of value) {
    frequencies.set(char, (frequencies.get(char) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of frequencies.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function looksLikeHighEntropyToken(value: string): boolean {
  if (value.length < ENTROPY_MIN_CHARS) {
    return false;
  }
  return characterEntropy(value) >= ENTROPY_MIN_BITS;
}

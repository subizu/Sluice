/**
 * Deterministic generator for the kind of tool response that fills a context window:
 * a long JSON list of records that mixes useful fields with noise, fake secrets and PII.
 *
 * Everything is produced from a seeded generator, so the same arguments always return
 * the same bytes. All secrets and personal data are invented.
 */

export const NOISY_DEFAULT_MIN_BYTES = 50_000;

/** Always the same seed, so test runs are reproducible. */
export const NOISY_SEED = 7;

export interface NoisyRecord {
  readonly id: number;
  readonly title: string;
  readonly state: 'open' | 'closed';
  readonly url: string;
  readonly html_url: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly labels: readonly string[];
  readonly author: { readonly login: string; readonly email: string };
  readonly assignee: { readonly login: string; readonly email: string } | null;
  readonly body: string;
  /** Present on every fifth record: a made-up API key. */
  readonly api_key?: string;
  /** Present on every seventh record: a made-up bearer token in JWT shape. */
  readonly token?: string;
  /** Present on every third record: a made-up phone number. */
  readonly phone?: string;
  /** Present on every eleventh record: a made-up Luhn-valid card number. */
  readonly card?: string;
}

export interface NoisyPayload {
  readonly total_count: number;
  readonly incomplete_results: boolean;
  readonly items: readonly NoisyRecord[];
}

/** Small, fast, seeded pseudo-random generator. Not for security use. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(random: () => number, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)]!;
}

function word(random: () => number): string {
  return pick(random, [
    'release',
    'planner',
    'inbound',
    'carrier',
    'invoice',
    'backorder',
    'picking',
    'carrier',
    'forecast',
    'supplier',
    'manifest',
    'customs',
    'routing',
    'depot',
  ]);
}

function sentence(random: () => number, words: number): string {
  return Array.from({ length: words }, () => word(random)).join(' ');
}

function pad(value: number, length: number): string {
  return String(value).padStart(length, '0');
}

function timestamp(random: () => number, serial: number): string {
  const day = 1 + Math.floor(random() * 28);
  const hour = Math.floor(random() * 24);
  const minute = Math.floor(random() * 60);
  return `2026-11-${pad(day, 2)}T${pad(hour, 2)}:${pad(minute, 2)}:${pad(serial % 60, 2)}Z`;
}

function base36(random: () => number, length: number): string {
  let out = '';
  while (out.length < length) {
    out += Math.floor(random() * 36 ** 6)
      .toString(36)
      .padStart(6, '0');
  }
  return out.slice(0, length);
}

function* generateRecords(seed: number): Generator<NoisyRecord> {
  const random = mulberry32(seed);
  const people = [
    ['alice', 'acme'],
    ['bob', 'acme'],
    ['carol', 'globex'],
    ['dave', 'initech'],
  ] as const;
  for (let id = 1; ; id += 1) {
    const [login, domain] = pick(random, people);
    const record: NoisyRecord = {
      id,
      title: `${word(random)} ${word(random)} fails when ${word(random)} is ${word(random)}`,
      state: id % 4 === 0 ? 'closed' : 'open',
      url: `https://api.example.test/repos/acme/planner/issues/${id}`,
      html_url: `https://example.test/acme/planner/issues/${id}`,
      created_at: timestamp(random, id),
      updated_at: timestamp(random, id + 19),
      labels: [word(random), word(random)],
      author: { login, email: `${login}@${domain}.test` },
      assignee: (() => {
        const other = pick(random, people);
        return id % 3 === 0 ? null : { login: other[0], email: `${other[0]}@${other[1]}.test` };
      })(),
      body: `${sentence(random, 18)}.\n\nSteps:\n1. ${sentence(random, 6)}\n2. ${sentence(random, 6)}`,
      // Every fifth record carries a made-up API key, every seventh a JWT-shaped token,
      // every third a phone number, and every eleventh a Luhn-valid made-up card number.
      ...(id % 5 === 0 ? { api_key: `sk-proj-${base36(random, 40)}` } : {}),
      ...(id % 7 === 0 ? { token: `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.${base36(random, 43)}` } : {}),
      ...(id % 3 === 0 ? { phone: `+1-555-01${pad(id % 100, 2)}` } : {}),
      ...(id % 11 === 0 ? { card: '4242 4242 4242 4242' } : {}),
    };
    yield record;
  }
}

export interface NoisyPayloadOptions {
  /** Minimum size of the JSON encoding. Defaults to {@link NOISY_DEFAULT_MIN_BYTES}. */
  readonly minBytes?: number | undefined;
  /** Seed for the generator. Defaults to {@link NOISY_SEED}. */
  readonly seed?: number | undefined;
}

/**
 * Builds a payload whose JSON encoding is at least `minBytes` long (single-byte characters
 * only, so string length equals byte length).
 */
export function buildNoisyPayload(options: NoisyPayloadOptions = {}): NoisyPayload {
  const minBytes = options.minBytes ?? NOISY_DEFAULT_MIN_BYTES;
  const seed = options.seed ?? NOISY_SEED;
  const items: NoisyRecord[] = [];
  for (const record of generateRecords(seed)) {
    items.push(record);
    if (JSON.stringify(items).length + 64 >= minBytes) {
      break;
    }
  }
  return { total_count: items.length, incomplete_results: false, items };
}

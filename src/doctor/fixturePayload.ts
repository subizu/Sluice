/**
 * Deterministic synthetic payload for `sluice doctor --verify`.
 *
 * Everything here is artificial: repetitive noise records, one known target record, a
 * unique alphanumeric search needle, and canary values shaped like real secrets
 * (email, API key, JWT) that must be masked before anything is delivered or stored.
 * There is no network access, no real credential, no personal data, and no
 * nondeterminism: the same bytes are produced on every run and every platform.
 *
 * Size bounds: at least 50,000 bytes (so the proxy must spill), far below the 10 MiB
 * parse bypass and below the 100,000-character whole-page retrieval cap.
 */

export const FIXTURE_ID = 'sluice-doctor-fixture/1';
export const FIXTURE_TOOL_ECHO = 'doctor_echo';
export const FIXTURE_TOOL_NOISY = 'doctor_noisy';
export const FIXTURE_ECHO_TEXT = 'doctor control echo 0123456789';

/** Unique alphanumeric search token; appears in exactly one record. */
export const FIXTURE_NEEDLE = 'needleQX7V2Z9K4M2';

/** Marker inside the known target record; retrieval must return it exactly. */
export const FIXTURE_TARGET_MARKER = 'TARGET-RECORD-7F3K9';

/** Artificial secret-shaped canaries; all must be masked in delivery and storage. */
export const FIXTURE_CANARIES = {
  email: 'canary-user@example.test',
  apiKey: 'sk-proj-canary0123456789abcdefGHIJKL',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJkb2N0b3IifQ.canarysig0123456789',
} as const;

export const FIXTURE_DIRECT_MIN_BYTES = 50_000;

/**
 * The payload the redactor must produce on a fresh session: identical JSON with each
 * canary replaced by its first-seen placeholder. Deterministic because the proxy starts
 * with an empty redaction map and the canaries are the only matching values.
 */
export const FIXTURE_EXPECTED_PLACEHOLDERS = {
  email: '[EMAIL_1]',
  apiKey: '[SECRET_1]',
  jwt: '[JWT_1]',
} as const;

export interface FixtureRecord {
  readonly id: number;
  readonly title: string;
  readonly body: string;
}

export interface FixturePayload {
  readonly fixture: typeof FIXTURE_ID;
  readonly meta: { readonly note: string; readonly total_count: number };
  readonly known: { readonly id: number; readonly title: string; readonly marker: typeof FIXTURE_TARGET_MARKER };
  readonly canary: {
    readonly email: string;
    readonly api_key: string;
    readonly token: string;
  };
  readonly records: readonly FixtureRecord[];
}

/** Builds the deterministic noisy payload text; at least 50,000 bytes. */
export function buildFixturePayload(): string {
  const records: FixtureRecord[] = [];
  const pushNoise = (id: number): void => {
    records.push({
      id,
      title: `fixture noise record ${id}`,
      body: 'synthetic filler text with no sensitive content repeated to reach a realistic size',
    });
  };

  // The needle record sits roughly in the middle so default-size paging must do real work.
  for (let id = 1; id <= 200; id += 1) {
    pushNoise(id);
  }
  records.push({ id: 201, title: 'needle record', body: `this record contains ${FIXTURE_NEEDLE} and nothing else of interest` });
  for (let id = 202; id <= 400; id += 1) {
    pushNoise(id);
  }

  let payload = assemblePayload(records);
  while (Buffer.byteLength(payload, 'utf8') < FIXTURE_DIRECT_MIN_BYTES) {
    const nextId = records.length + 1;
    pushNoise(nextId);
    payload = assemblePayload(records);
  }
  return payload;
}

function assemblePayload(records: readonly FixtureRecord[]): string {
  const payload: FixturePayload = {
    fixture: FIXTURE_ID,
    meta: {
      note: 'synthetic doctor fixture; contains no real data',
      total_count: records.length,
    },
    known: {
      id: 101,
      title: 'known expected record',
      marker: FIXTURE_TARGET_MARKER,
    },
    canary: {
      email: FIXTURE_CANARIES.email,
      api_key: FIXTURE_CANARIES.apiKey,
      token: FIXTURE_CANARIES.jwt,
    },
    records,
  };
  return JSON.stringify(payload);
}

/** The payload text with canaries replaced by their expected placeholders. */
export function buildExpectedRedactedPayload(): string {
  return buildFixturePayload()
    .replaceAll(FIXTURE_CANARIES.email, FIXTURE_EXPECTED_PLACEHOLDERS.email)
    .replaceAll(FIXTURE_CANARIES.apiKey, FIXTURE_EXPECTED_PLACEHOLDERS.apiKey)
    .replaceAll(FIXTURE_CANARIES.jwt, FIXTURE_EXPECTED_PLACEHOLDERS.jwt);
}

/** Every raw canary that must never appear in delivered or stored content. */
export function rawCanaries(): readonly string[] {
  return [FIXTURE_CANARIES.email, FIXTURE_CANARIES.apiKey, FIXTURE_CANARIES.jwt];
}

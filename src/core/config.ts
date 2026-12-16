import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

/**
 * Loads and validates `sluice.yaml`. Every value is optional; anything missing falls back to
 * the same defaults the CLI uses, so an empty file is valid.
 *
 * Precedence: CLI flags beat this file, this file beats built-in defaults.
 */

const projectionRuleSchema = z
  .object({
    drop: z.array(z.string().min(1)).optional(),
    keep: z.array(z.string().min(1)).optional(),
  })
  .strict();

const configSchema = z
  .object({
    maxResponseBytes: z.number().int().positive().optional(),
    pageChars: z.number().int().positive().optional(),
    ttlHours: z.number().int().positive().optional(),
    redaction: z
      .object({
        enabled: z.boolean().optional(),
        /** Per-tool override: true or false beats the global setting for that tool. */
        tools: z.record(z.string(), z.boolean()).optional(),
      })
      .strict()
      .optional(),
    projection: z.record(z.string(), projectionRuleSchema).optional(),
  })
  .strict();

export interface SluiceConfig {
  readonly maxResponseBytes?: number | undefined;
  readonly pageChars?: number | undefined;
  readonly ttlHours?: number | undefined;
  readonly redactionEnabled: boolean;
  /** Per-tool redaction overrides; a missing tool name falls back to the global setting. */
  readonly redactionTools: Readonly<Record<string, boolean>>;
  readonly projection: Readonly<
    Record<string, { readonly drop?: readonly string[] | undefined; readonly keep?: readonly string[] | undefined }>
  >;
}

/** Thrown when the file is not valid YAML or does not match the schema. */
export class SluiceConfigError extends Error {}

export const DEFAULT_REDACTION_ENABLED = true;

/** Parses and validates the contents of a `sluice.yaml` file. */
export function parseSluiceConfig(source: string): SluiceConfig {
  let raw: unknown;
  try {
    raw = parseYaml(source);
  } catch (error) {
    throw new SluiceConfigError(
      `Could not parse YAML: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (raw === null || raw === undefined) {
    raw = {};
  }
  if (typeof raw !== 'object') {
    throw new SluiceConfigError('The config file must be a YAML mapping at the top level.');
  }
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const path = issue.path.join('.');
    throw new SluiceConfigError(
      `Invalid config value at "${path}": ${issue.message}. See sluice.example.yaml for the shape.`,
    );
  }
  const value = parsed.data;
  return {
    ...(value.maxResponseBytes !== undefined ? { maxResponseBytes: value.maxResponseBytes } : {}),
    ...(value.pageChars !== undefined ? { pageChars: value.pageChars } : {}),
    ...(value.ttlHours !== undefined ? { ttlHours: value.ttlHours } : {}),
    redactionEnabled: value.redaction?.enabled ?? DEFAULT_REDACTION_ENABLED,
    redactionTools: value.redaction?.tools ?? {},
    projection: value.projection ?? {},
  };
}

import { readFileSync } from 'node:fs';
import { parseSluiceConfig, SluiceConfigError } from '../core/config.js';
import type { SluiceConfig } from '../core/config.js';

/**
 * Reads and validates a `sluice.yaml` file, if any. A missing file or a config mistake
 * is a hard error: the proxy must not silently run with different rules than the user
 * wrote. Kept here (not in cli.ts) so other command modules can validate through the
 * same single implementation without circular imports.
 */

export class UsageError extends Error {}

/**
 * @throws {UsageError} When the config file cannot be read or is invalid.
 */
export function loadConfig(configPath: string | undefined): SluiceConfig {
  if (configPath === undefined) {
    return { redactionEnabled: true, redactionTools: {}, projection: {} };
  }
  let source: string;
  try {
    source = readFileSync(configPath, 'utf8');
  } catch (error) {
    throw new UsageError(
      `Could not read the config file "${configPath}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    return parseSluiceConfig(source);
  } catch (error) {
    if (error instanceof SluiceConfigError) {
      throw new UsageError(`${configPath}: ${error.message}`);
    }
    throw error;
  }
}

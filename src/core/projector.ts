/**
 * Field projection for JSON tool responses: per-tool `drop` and `keep` rules in dot-path
 * syntax, applied before the response budget is measured.
 *
 * Path syntax: dot-separated segments. `*` matches any object key or array index
 * (for example `items.*.body`). A rule matches a location only when every segment matches.
 *
 * Modes:
 * - `drop`: locations matching any path are removed, everything else stays.
 * - `keep`: only locations matching (or on the path to) a listed location stay; the rest goes.
 *
 * Text that is not parseable JSON is returned unchanged: projection is a JSON shaping feature,
 * and non-JSON content is redaction's business, not projection's.
 */

export interface ProjectionRule {
  /** Locations to remove. */
  readonly drop?: readonly string[] | undefined;
  /** Locations to keep; everything else is removed. */
  readonly keep?: readonly string[] | undefined;
}

export interface ProjectedText {
  readonly text: string;
  readonly changed: boolean;
}

const DELETE = Symbol('sluice-delete');

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

interface CompiledRule {
  readonly segments: readonly string[];
}

export class Projector {
  private readonly rules: ReadonlyMap<string, { drop: CompiledRule[]; keep: CompiledRule[] }>;

  constructor(rules: Readonly<Record<string, ProjectionRule>> = {}) {
    const compiled = new Map<string, { drop: CompiledRule[]; keep: CompiledRule[] }>();
    for (const [tool, rule] of Object.entries(rules)) {
      compiled.set(tool, {
        drop: (rule.drop ?? []).map(compilePath),
        keep: (rule.keep ?? []).map(compilePath),
      });
    }
    this.rules = compiled;
  }

  /**
   * Applies this tool's rules to the response text. Returns the input unchanged when there is
   * no rule for the tool or the text is not JSON.
   */
  apply(toolName: string, text: string): ProjectedText {
    const rule = this.rules.get(toolName);
    if (!rule || (rule.drop.length === 0 && rule.keep.length === 0)) {
      return { text, changed: false };
    }
    let value: JsonValue;
    try {
      value = JSON.parse(text) as JsonValue;
    } catch {
      return { text, changed: false };
    }
    const projected =
      rule.keep.length > 0 ? applyKeep(value, rule.keep) : applyDrop(value, rule.drop);
    if (projected === DELETE) {
      // The whole document was dropped; keep an empty object rather than nothing.
      return { text: '{}', changed: true };
    }
    return { text: JSON.stringify(projected), changed: true };
  }
}

function compilePath(path: string): CompiledRule {
  const segments = path.split('.').filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    throw new Error(`Empty projection path "${path}".`);
  }
  return { segments };
}

/** True when a concrete location matches a rule path. */
function matchesPath(location: readonly string[], rule: CompiledRule): boolean {
  if (location.length !== rule.segments.length) {
    return false;
  }
  return rule.segments.every((segment, index) => segment === '*' || segment === location[index]);
}

/** True when a location is on the way to a keep path (or matches it). */
function onKeepPath(location: readonly string[], rules: readonly CompiledRule[]): boolean {
  return rules.some((rule) => {
    if (location.length > rule.segments.length) {
      return false;
    }
    return rule.segments.every(
      (segment, index) => index >= location.length || segment === '*' || segment === location[index],
    );
  });
}

function applyDrop(value: JsonValue, drop: readonly CompiledRule[], location: readonly string[] = []): JsonValue | typeof DELETE {
  if (Array.isArray(value)) {
    const kept: JsonValue[] = [];
    value.forEach((item, index) => {
      const child = applyDrop(item, drop, [...location, String(index)]);
      if (child !== DELETE) {
        kept.push(child);
      }
    });
    return kept;
  }
  if (value !== null && typeof value === 'object') {
    const out: { [key: string]: JsonValue } = {};
    for (const [key, child] of Object.entries(value)) {
      const childLocation = [...location, key];
      if (drop.some((rule) => matchesPath(childLocation, rule))) {
        continue;
      }
      const projected = applyDrop(child, drop, childLocation);
      if (projected !== DELETE) {
        out[key] = projected;
      }
    }
    return out;
  }
  return value;
}

function applyKeep(value: JsonValue, keep: readonly CompiledRule[], location: readonly string[] = []): JsonValue | typeof DELETE {
  // An exact match keeps the whole subtree, no further traversal.
  if (keep.some((rule) => matchesPath(location, rule))) {
    return value;
  }
  if (Array.isArray(value)) {
    if (!onKeepPath(location, keep)) {
      return DELETE;
    }
    const kept: JsonValue[] = [];
    value.forEach((item, index) => {
      const child = applyKeep(item, keep, [...location, String(index)]);
      if (child !== DELETE) {
        kept.push(child);
      }
    });
    return kept;
  }
  if (value !== null && typeof value === 'object') {
    if (!onKeepPath(location, keep)) {
      return DELETE;
    }
    const out: { [key: string]: JsonValue } = {};
    for (const [key, child] of Object.entries(value)) {
      const childLocation = [...location, key];
      if (!onKeepPath(childLocation, keep)) {
        continue;
      }
      const projected = applyKeep(child, keep, childLocation);
      if (projected !== DELETE) {
        out[key] = projected;
      }
    }
    return out;
  }
  // A leaf survives only when the location matches a keep path exactly.
  return keep.some((rule) => matchesPath(location, rule)) ? value : DELETE;
}

import { describe, expect, it } from 'vitest';
import { Projector } from '../src/core/projector.js';

const LIST = JSON.stringify({
  total_count: 2,
  items: [
    { id: 1, title: 'first', body: 'very long body one', labels: ['a', 'b'], nested: { secret: 'x' } },
    { id: 2, title: 'second', body: 'very long body two', labels: ['c'], nested: { secret: 'y' } },
  ],
});

describe('Projector drop rules', () => {
  it('removes matching fields at every array index', () => {
    const projector = new Projector({ list: { drop: ['items.*.body'] } });
    const result = projector.apply('list', LIST);

    const parsed = JSON.parse(result.text) as { items: { body?: string; title: string }[] };
    expect(result.changed).toBe(true);
    expect(parsed.items.every((item) => item.body === undefined)).toBe(true);
    expect(parsed.items[0]!.title).toBe('first');
  });

  it('drops nested paths and wildcards at any level', () => {
    const projector = new Projector({ list: { drop: ['items.*.nested.secret', 'total_count'] } });
    const parsed = JSON.parse(projector.apply('list', LIST).text) as {
      total_count?: number;
      items: { nested?: { secret?: string } }[];
    };

    expect(parsed.total_count).toBeUndefined();
    expect(parsed.items.every((item) => item.nested?.secret === undefined)).toBe(true);
    expect(parsed.items[0]!.nested).toBeDefined();
  });

  it('drops the whole subtree when a rule matches a container', () => {
    const projector = new Projector({ list: { drop: ['items.*.labels'] } });
    const parsed = JSON.parse(projector.apply('list', LIST).text) as { items: { labels?: string[] }[] };

    expect(parsed.items.every((item) => item.labels === undefined)).toBe(true);
  });
});

describe('Projector keep rules', () => {
  it('keeps only the listed fields', () => {
    const projector = new Projector({
      list: { keep: ['total_count', 'items.*.id', 'items.*.title'] },
    });
    const parsed = JSON.parse(projector.apply('list', LIST).text) as {
      total_count: number;
      items: { id: number; title: string; body?: string }[];
    };

    expect(parsed.total_count).toBe(2);
    expect(parsed.items[0]).toEqual({ id: 1, title: 'first' });
    expect(parsed.items[1]).toEqual({ id: 2, title: 'second' });
  });

  it('keeps a whole subtree when a rule matches a container exactly', () => {
    const projector = new Projector({ list: { keep: ['items.*.labels'] } });
    const parsed = JSON.parse(projector.apply('list', LIST).text) as { items: { labels?: string[] }[] };

    expect(parsed.items[0]!.labels).toEqual(['a', 'b']);
    expect(parsed.items[1]!.labels).toEqual(['c']);
  });

  it('keeps a whole array when the rule names the array itself', () => {
    const projector = new Projector({ list: { keep: ['items'] } });
    const parsed = JSON.parse(projector.apply('list', LIST).text) as { items?: unknown[] };

    expect(parsed.items).toHaveLength(2);
  });
});

describe('Projector scope', () => {
  it('leaves tools without rules unchanged', () => {
    const projector = new Projector({ other: { drop: ['x'] } });
    const result = projector.apply('list', LIST);
    expect(result.changed).toBe(false);
    expect(result.text).toBe(LIST);
  });

  it('leaves non-JSON text unchanged', () => {
    const projector = new Projector({ list: { drop: ['items.*.body'] } });
    const text = 'plain text, not JSON';
    const result = projector.apply('list', text);
    expect(result.changed).toBe(false);
    expect(result.text).toBe(text);
  });

  it('takes keep over drop when both are given', () => {
    const projector = new Projector({ list: { drop: ['total_count'], keep: ['items.*.id'] } });
    const parsed = JSON.parse(projector.apply('list', LIST).text) as {
      total_count?: number;
      items: { id: number }[];
    };

    expect(parsed.total_count).toBeUndefined();
    expect(parsed.items[0]).toEqual({ id: 1 });
  });

  it('rejects empty paths at construction time', () => {
    expect(() => new Projector({ list: { drop: ['a..b'] } })).not.toThrow(); // filtered, not empty
    expect(() => new Projector({ list: { drop: ['...'] } })).toThrow();
  });
});

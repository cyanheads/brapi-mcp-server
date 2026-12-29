/**
 * @fileoverview SGN candidate generation and local name comparison.
 * @module tests/tools/shared/name-match.test
 */
import { describe, expect, it } from 'vitest';
import { nameKey, sgnNamePattern } from '@/mcp-server/tools/shared/name-match.js';

describe('name matching', () => {
  it.each([
    ['NASPOT-8', '2017/NASPOT 8/OP/11', true],
    ['NASPOT-8', 'NASPOT_8', true],
    ['NASPOT-8', 'NASPOT8', true],
    ['NASPOT-8', 'NASPOT5_58', false],
    ['94-1', 'B94-14', true],
    ['94-1', '94 —__  14', true],
    ['94-1', '117941', false],
    ['941', '94-1', false],
    ['Béauregard', 'BEAUREGARD', true],
    ['cafe', 'CAFE\u0301', true],
    ['x.y', 'xay', false],
    ['a%b', 'a%b', true],
    ['a%b', 'ab', false],
  ] as const)('%s in %s → %s', (query, value, expected) => {
    expect(nameKey(value).includes(nameKey(query))).toBe(expected);
  });
  it.each([
    ['NÁSPOT-8', '%naspot%8%'],
    ['NASPOT8', '%naspot%8%'],
    ['B94-1a', '%b%94%1%a%'],
    ['m.a', '%m.a%'],
    ['x%y', undefined],
    [' _-- ', undefined],
  ] as const)('broadens %s to %s', (query, expected) =>
    expect(sgnNamePattern(query)).toBe(expected),
  );
});

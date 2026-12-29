/**
 * @fileoverview Raw preview coverage and staging invariants.
 * @module tests/tools/shared/raw-preview.test
 */

import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { previewRawResult } from '@/mcp-server/tools/shared/raw-preview.js';
import { getBrapiClient } from '@/services/brapi-client/index.js';
import { getCanvasBridge } from '@/services/canvas-bridge/index.js';
import { BASE_URL, initTestServices, resetTestServices } from '../_tool-test-helpers.js';

describe('raw preview staging', () => {
  beforeEach(() => {
    initTestServices();
  });
  afterEach(() => {
    resetTestServices();
  });

  function harness(totalCount: number | undefined, loadLimit = 100) {
    const ctx = createMockContext();
    const bridge = getCanvasBridge();
    const register = vi.spyOn(bridge, 'registerDataframe');
    const input = {
      ctx,
      bridge,
      client: getBrapiClient(),
      connection: {
        alias: 'default',
        authMode: 'none' as const,
        baseUrl: BASE_URL,
        registeredAt: new Date().toISOString(),
      },
      totalCount,
      loadLimit,
      source: 'raw_get',
      path: '/samples',
      filters: {},
    };
    return { ctx, register, input };
  }

  it('warns on contradictions after the preview without inferring missing or wildcard fields', async () => {
    const { ctx, input, register } = harness(3, 1);
    const rows = [
      { studyDbId: 'id', tags: ['green', 'blue'] },
      { studyDbId: 'ID' },
      { studyDbId: 'other', name: 'foo', start: 20, end: 28, flag: true },
    ];
    const filters = {
      studyDbIds: ['ID'],
      tags: ['blue'],
      name: '%bar',
      start: 2,
      end: 999,
      page: 1,
      missing: 'x',
      flag: false,
    };
    const result = await previewRawResult(rows, { ...input, filters }, true);
    expect(result.result).toEqual([rows[0]]);
    expect(register.mock.calls[0]?.[1].rows).toEqual(rows);
    expect(getEnrichment(ctx).warnings).toEqual([
      expect.stringMatching(/studyDbIds.*other/),
      expect.stringMatching(/flag.*true/),
    ]);
  });

  it('checks rows outside the preview without inferring missing or wildcard fields', async () => {
    const { ctx, input, register } = harness(3, 1);
    const rows = [
      { studyDbId: 'id', tags: ['green', 'blue'] },
      { studyDbId: 'ID' },
      { studyDbId: 'other', name: 'foo', start: 20, end: 28, flag: true },
    ];
    const filters = {
      studyDbIds: ['ID'],
      tags: ['blue'],
      name: '%bar',
      start: 2,
      end: 999,
      page: 1,
      missing: 'x',
      flag: false,
    };
    const result = await previewRawResult(rows, { ...input, filters }, true);
    expect(result.result).toEqual([rows[0]]);
    expect(register.mock.calls[0]?.[1].rows).toEqual(rows);
    expect(getEnrichment(ctx).warnings).toEqual([
      expect.stringMatching(/studyDbIds.*other/),
      expect.stringMatching(/flag.*true/),
    ]);
  });

  it.each([
    [{ germplasmDbId: 'g1', pedigreeDepth: 2 }, 0],
    [{ germplasmDbIds: ['g1'], progenyDepth: '1' }, 0],
    [{ germplasmDbId: 'g1', includeFullTree: true }, 0],
    [{ germplasmDbId: 'g1', pedigreeDepth: 0, includeFullTree: 'false' }, 1],
    [{ germplasmDbId: 'g1', includeSiblings: true }, 1],
  ])('expects relatives beside the selected germplasm for %j', async (filters, count) => {
    const { ctx, input } = harness(2);
    const rows = [{ germplasmDbId: 'g1' }, { germplasmDbId: 'parent' }];
    await previewRawResult(rows, { ...input, path: '/pedigree', filters }, true);
    expect(getEnrichment(ctx).warnings ?? []).toHaveLength(count);
  });

  it.each([false, true])(
    'stages oversized first rows with missing totals (nested=%s)',
    async (nested) => {
      const { ctx, register, input } = harness(undefined);
      const rows = [{ id: 'wide', value: 'é'.repeat(24_000) }];
      const output = await previewRawResult(
        nested ? { data: rows, other: true } : rows,
        input,
        false,
      );
      expect(output.result).toEqual(nested ? { data: [], other: true } : []);
      expect(output.dataframe?.rowCount).toBe(1);
      expect(register.mock.calls[0]?.[1].rows).toEqual(rows);
      expect(getEnrichment(ctx)).toMatchObject({
        shown: 0,
        cap: 100,
        truncated: true,
        notice: expect.stringContaining('narrower projection'),
      });
      expect(getEnrichment(ctx).notice).not.toContain('OFFSET');
    },
  );

  it.each([[], { data: [] }, { singleton: 'untouched' }])(
    'leaves empty or non-list results unchanged: %j',
    async (raw) => {
      const { register, input, ctx } = harness(999);
      expect(await previewRawResult(raw, input, false)).toEqual({ result: raw });
      expect(register).not.toHaveBeenCalled();
      expect(getEnrichment(ctx)).toEqual({});
    },
  );

  it('does not falsely attribute a short first page to loadLimit and restarts ordered SQL at zero', async () => {
    const { ctx, register, input } = harness(2);
    const first = [{ id: 'z' }];
    vi.spyOn(input.client, 'get').mockResolvedValue({
      result: { data: [{ id: 'z' }, { id: 'a' }] },
      metadata: { pagination: { totalCount: 2, pageSize: 2, currentPage: 0, totalPages: 1 } },
    });
    await previewRawResult(first, input, false);
    expect(register.mock.calls[0]?.[1].rows).toEqual([{ id: 'z' }, { id: 'a' }]);
    const { notice } = getEnrichment(ctx);
    expect(notice).toContain('upstream first page');
    expect(notice).not.toContain('loadLimit');
    expect(notice).toContain('OFFSET 0');
    expect(notice).toContain('rows actually shown');
  });

  it('discloses a raw walk ending inside the last upstream page', async () => {
    const { ctx, input } = harness(50_001, 1);
    const rows = Array.from({ length: 50_001 }, (_, id) => ({ id }));
    vi.spyOn(input.client, 'get').mockResolvedValue({
      result: { data: rows },
      metadata: {
        pagination: { totalCount: 50_001, pageSize: 50_001, currentPage: 0, totalPages: 1 },
      },
    });
    const output = await previewRawResult([rows[0]], input, false);
    expect(output.dataframe).toMatchObject({ rowCount: 50_000, maxRows: 50_000, truncated: true });
    expect(getEnrichment(ctx)).toMatchObject({
      warnings: [expect.stringContaining('row dataframe cap was reached')],
      notice: expect.stringContaining('first 50000'),
    });
  });

  it('preserves fetched wide rows when the page walk fails', async () => {
    const { ctx, register, input } = harness(100, 10);
    const rows = Array.from({ length: 10 }, (_, id) => ({ id, value: 'é'.repeat(3000) }));
    vi.spyOn(input.client, 'get').mockRejectedValue(new Error('upstream unavailable'));
    const output = await previewRawResult({ data: rows }, input, false);
    expect(output.dataframe).toMatchObject({ rowCount: 10, truncated: true });
    expect(register.mock.calls[0]?.[1].rows).toEqual(rows);
    expect(getEnrichment(ctx).warnings).toHaveLength(1);
    expect(getEnrichment(ctx).notice).toContain('24,000-byte');
  });
});

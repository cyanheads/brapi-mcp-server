/**
 * @fileoverview BrAPI identifier aliases through the production argument parser.
 * @module tests/tools/input-aliases
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import type { AnyToolDefinition } from '@cyanheads/mcp-ts-core/tools';
import { describe, expect, it } from 'vitest';
import { brapiGetImage } from '@/mcp-server/tools/definitions/brapi-get-image.tool.js';
import {
  exportToolDefinitions,
  readOnlyToolDefinitions,
  writeToolDefinitions,
} from '@/mcp-server/tools/definitions/index.js';

/** Echo parsed arguments so a contract test observes exactly what the handler receives. */
function probe(definition: AnyToolDefinition) {
  return tool('alias_probe', {
    description: 'Expose parsed arguments for contract verification.',
    annotations: { readOnlyHint: definition.annotations?.readOnlyHint === true },
    input: definition.input,
    ...(definition.inputAliases ? { inputAliases: definition.inputAliases } : {}),
    output: z.object({ received: z.unknown().describe('Parsed arguments.') }),
    handler: async (input) => ({ received: input }),
    format: (result) => [{ type: 'text', text: JSON.stringify(result.received) }],
  });
}

describe('optional text on the wire', () => {
  for (const [name, required, fields] of [
    ['brapi_find_studies', {}, ['alias', 'crop']],
    ['brapi_find_variables', {}, ['crop']],
    ['brapi_find_germplasm', {}, ['genus', 'species']],
    ['brapi_find_variants', {}, ['referenceName']],
    ['brapi_find_genotype_calls', {}, ['variantSetDbId']],
    ['brapi_find_observations', {}, ['timestampFrom', 'timestampTo']],
    ['brapi_dataframe_describe', {}, ['dataframe']],
    ['brapi_dataframe_query', { sql: 'select 1' }, ['registerAs']],
    [
      'brapi_dataframe_export',
      { dataframe: 'df', format: 'csv', columns: ['a'] },
      ['sql', 'filename'],
    ],
  ] as const) {
    it(`${name} treats only exact empty text as omitted`, async () => {
      const definition = [...readOnlyToolDefinitions, ...exportToolDefinitions].find(
        (d) => d.name === name,
      );
      expect.assert(definition);
      const tool = probe(definition);
      const omitted = await runToolContract(tool, required);
      expect(omitted.isError).toBeFalsy();
      const empty = Object.fromEntries(fields.map((key) => [key, '']));
      const result = await runToolContract(tool, { ...required, ...empty });
      expect(result.structuredContent).toEqual(omitted.structuredContent);
      expect(result.content).toEqual(omitted.content);
      for (const field of fields) {
        expect((await runToolContract(tool, { ...required, [field]: '  ' })).isError, field).toBe(
          true,
        );
      }
    });
  }
  it('rejects blank required IDs, list entries and optional update IDs', async () => {
    for (const blank of ['', ' ']) {
      for (const [name, args] of [
        ['brapi_get_study', { studyDbId: blank }],
        ['brapi_find_studies', { trials: ['trial', blank] }],
        [
          'brapi_submit_observations',
          {
            studyDbId: 's',
            observations: [
              {
                observationDbId: blank,
                observationUnitDbId: 'u',
                observationVariableDbId: 'v',
                value: '7',
              },
            ],
          },
        ],
      ] as const) {
        const definition = [...readOnlyToolDefinitions, ...writeToolDefinitions].find(
          (d) => d.name === name,
        );
        expect.assert(definition);
        const result = await runToolContract(probe(definition), args);
        expect(result.structuredContent, name).toMatchObject({
          error: { data: { reason: 'invalid_arguments' } },
        });
      }
    }
  });
});

describe('identifier input aliases', () => {
  it('accepts nonempty canonical image arrays for bounded processing', async () => {
    const result = await runToolContract(probe(brapiGetImage), { imageDbIds: ['a', 'b'] });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ received: { imageDbIds: ['a', 'b'] } });
    expect(brapiGetImage.input.safeParse({ imageDbIds: [] }).success).toBe(false);
    const overCap = ['a', 'b', 'c', 'd', 'e', 'f'];
    const deferred = await runToolContract(probe(brapiGetImage), { imageDbIds: overCap });
    expect(deferred.structuredContent).toEqual({ received: { imageDbIds: overCap } });
  });
  it('accepts a lone imageDbId through the real framework contract', async () => {
    const result = await runToolContract(probe(brapiGetImage), { imageDbId: 'a' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ received: { imageDbIds: ['a'] } });
    expect(JSON.stringify(result.content)).toContain('imageDbIds');
  });
  for (const definition of readOnlyToolDefinitions.filter(
    (candidate) => Object.keys(candidate.inputAliases ?? {}).length > 0,
  )) {
    it(`${definition.name} preserves every declared alias value and rejects collisions`, async () => {
      for (const [alias, canonical] of Object.entries(definition.inputAliases ?? {})) {
        const base: Record<string, unknown> =
          definition.name === 'brapi_build_phenotype_matrix'
            ? { studies: ['s'] }
            : definition.name === 'brapi_export_genotype_matrix'
              ? { variantSetDbId: 'vs', format: 'matrix-json' }
              : definition.name === 'brapi_germplasm_performance'
                ? { germplasmDbId: 'g' }
                : {};
        delete base[canonical];
        const timestamp = canonical === 'timestampFrom' || canonical === 'timestampTo';
        const examples = timestamp
          ? ['2024-02-29', '2024-04-03T15:45:00Z']
          : ['one', ['one', 'two']];
        for (const value of examples) {
          const result = await runToolContract(probe(definition), { ...base, [alias]: value });
          expect(
            result.isError,
            `${definition.name}.${alias}: ${JSON.stringify(result)}`,
          ).toBeFalsy();
          const received = (result.structuredContent as { received: Record<string, unknown> })
            .received;
          expect(received[canonical]).toEqual(timestamp || Array.isArray(value) ? value : [value]);
          expect(received).not.toHaveProperty(alias);
          expect(JSON.stringify(result.content)).toContain(Array.isArray(value) ? 'one' : value);
          if (Array.isArray(value)) expect(JSON.stringify(result.content)).toContain('two');
        }
        const collision = await runToolContract(probe(definition), {
          ...base,
          [canonical]: timestamp ? '2020-04-03' : ['kept'],
          [alias]: timestamp ? '2020-05-03' : ['other'],
        });
        expect(collision.isError, `${definition.name}.${alias}`).toBe(true);
        expect(JSON.stringify(collision.content)).toContain(canonical);
      }
    });
  }
  it('rejects multiple aliases and unknown concepts without losing values', async () => {
    const definition = readOnlyToolDefinitions.find((d) => d.name === 'brapi_find_variables')!;
    const collision = await runToolContract(probe(definition), {
      studyDbId: 's1',
      studyDbIds: ['s2'],
    });
    expect(collision.isError).toBe(true);
    const unknown = await runToolContract(probe(brapiGetImage), {
      imageDbIds: ['a'],
      studyDbId: 's',
    });
    expect(unknown.isError).toBe(true);
  });
});

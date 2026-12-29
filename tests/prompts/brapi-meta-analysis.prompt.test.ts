/**
 * @fileoverview Tests for the `brapi_meta_analysis` prompt template.
 *
 * @module tests/prompts/brapi-meta-analysis.prompt.test
 */

import { describe, expect, it } from 'vitest';
import { brapiMetaAnalysis } from '@/mcp-server/prompts/definitions/brapi-meta-analysis.prompt.js';

const schema = brapiMetaAnalysis.args;
if (!schema) throw new Error('Missing prompt argument schema');

describe('brapi_meta_analysis prompt', () => {
  it('parses comma-separated germplasm IDs and inlines them', async () => {
    const args = schema.parse({
      germplasmDbIds: 'g-1, g-2 ,g-3',
      traitName: 'Plant height',
    });
    const [message] = await brapiMetaAnalysis.generate(args);
    expect.assert(message?.content.type === 'text');
    const { text } = message.content;
    expect(text).toContain('Plant height');
    expect(text).toContain('"g-1"');
    expect(text).toContain('"g-2"');
    expect(text).toContain('"g-3"');
    expect(text).toContain('3 germplasm');
  });

  it('cites the curated tools the playbook expects', async () => {
    const args = schema.parse({
      germplasmDbIds: 'g-1',
      traitName: 'Dry matter content',
    });
    const [message] = await brapiMetaAnalysis.generate(args);
    expect.assert(message?.content.type === 'text');
    const { text } = message.content;
    expect(text).toContain('brapi_find_variables');
    expect(text).toContain('brapi_find_observations');
    expect(text).toContain('brapi_get_study');
    expect(text).toContain('brapi_dataframe_query');
    expect(text).toContain('brapi_walk_pedigree');
  });

  it('tells agents to pivot to study-anchored observation calls after preflight stalls', async () => {
    const args = schema.parse({
      germplasmDbIds: 'g-1',
      traitName: 'Dry matter content',
    });
    const [message] = await brapiMetaAnalysis.generate(args);
    expect.assert(message?.content.type === 'text');
    const { text } = message.content;
    expect(text).toContain('unanchored observation query stalled');
    expect(text).toContain('`brapi_germplasm_performance`');
    expect(text).toContain('contributing `studyDbIds`');
    expect(text).toContain('perVariable[].studyDbIds');
    expect(text).toContain('SELECT studyDbId, locationName, mean, n');
    expect(text).toContain('coverage.partial');
    expect(text).toContain('studies: ["<studyDbId>"]');
    expect(text).toContain('germplasm');
  });

  it('collects the contributing studies from observations and reads the full set from the dataframe', async () => {
    const args = schema.parse({ germplasmDbIds: 'g-1', traitName: 'Yield' });
    const [message] = await brapiMetaAnalysis.generate(args);
    expect.assert(message?.content.type === 'text');
    const { text } = message.content;
    expect(text).toContain('SELECT DISTINCT studyDbId, studyName');
    expect(text).toContain('If `hasMore` is true');
  });

  it('reads past the top-10 ontologyCandidates through textMatchRank', async () => {
    const args = schema.parse({
      germplasmDbIds: 'g-1',
      traitName: 'Dry matter content',
    });
    const [message] = await brapiMetaAnalysis.generate(args);
    expect.assert(message?.content.type === 'text');
    const { text } = message.content;
    expect(text).toContain('the top 10 text matches by `textMatchRank`');
    expect(text).toContain('When `textMatchCount` is above 10');
    expect(text).toContain('WHERE textMatchRank IS NOT NULL ORDER BY textMatchRank');
  });

  it('discovers candidate studies through brapi_find_studies variables before anchoring observations', async () => {
    const args = schema.parse({
      germplasmDbIds: 'g-1',
      traitName: 'Dry matter content',
    });
    const [message] = await brapiMetaAnalysis.generate(args);
    expect.assert(message?.content.type === 'text');
    const { text } = message.content;
    const studiesCall = text.indexOf('`brapi_find_studies` with `variables:');
    const observationsCall = text.indexOf('`brapi_find_observations` with `germplasm:');
    expect(studiesCall).toBeGreaterThan(-1);
    expect(observationsCall).toBeGreaterThan(studiesCall);
    expect(text).toContain('`studies: ["<studyDbId>"]` for each candidate study');
  });

  it('threads the alias arg through every tool call snippet', async () => {
    const args = schema.parse({
      germplasmDbIds: 'g-1',
      traitName: 'Yield',
      alias: 'bti-sweetpotato',
    });
    const [message] = await brapiMetaAnalysis.generate(args);
    expect.assert(message?.content.type === 'text');
    const { text } = message.content;
    const aliasOccurrences = text.match(/alias: "bti-sweetpotato"/g) ?? [];
    expect(aliasOccurrences.length).toBeGreaterThanOrEqual(3);
  });

  it('rejects empty traitName at parse time', () => {
    expect(() => schema.parse({ germplasmDbIds: 'g-1', traitName: '' })).toThrow();
  });
});

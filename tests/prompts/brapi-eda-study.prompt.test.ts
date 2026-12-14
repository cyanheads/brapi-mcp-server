/**
 * @fileoverview Tests for the `brapi_eda_study` prompt template.
 *
 * @module tests/prompts/brapi-eda-study.prompt.test
 */

import { describe, expect, it } from 'vitest';
import { brapiEdaStudy } from '@/mcp-server/prompts/definitions/brapi-eda-study.prompt.js';

const schema = brapiEdaStudy.args;
if (!schema) throw new Error('Missing prompt argument schema');

describe('brapi_eda_study prompt', () => {
  it('renders the studyDbId into the workflow text', async () => {
    const args = schema.parse({ studyDbId: 's-42' });
    const messages = await brapiEdaStudy.generate(args);
    expect(messages).toHaveLength(1);
    const [message] = messages;
    expect.assert(message?.content.type === 'text');
    expect(message.role).toBe('user');
    expect(message.content.type).toBe('text');
    const { text } = message.content;
    expect(text).toContain('s-42');
    expect(text).toContain('brapi_get_study');
    expect(text).toContain('brapi_find_variables');
    expect(text).toContain('brapi_find_observations');
    expect(text).toContain('brapi_walk_pedigree');
  });

  it('inlines the alias arg when provided', async () => {
    const args = schema.parse({ studyDbId: 's-1', alias: 'bti-cassava' });
    const [message] = await brapiEdaStudy.generate(args);
    expect.assert(message?.content.type === 'text');
    const { text } = message.content;
    expect(text).toContain('alias: "bti-cassava"');
  });

  it('continues a study analysis when variable membership and coverage cannot be established', async () => {
    const [message] = await brapiEdaStudy.generate({ studyDbId: 'study1' });
    expect.assert(message?.content.type === 'text');
    const { text } = message.content;
    expect(text).toContain('all_filters_dropped');
    expect(text).toContain('study membership is unverified');
    expect(text).toContain('report coverage as unavailable');
  });

  it('omits the alias arg when not provided', async () => {
    const args = schema.parse({ studyDbId: 's-1' });
    const [message] = await brapiEdaStudy.generate(args);
    expect.assert(message?.content.type === 'text');
    const { text } = message.content;
    expect(text).not.toContain('alias:');
  });

  it('rejects empty studyDbId at parse time', () => {
    expect(() => schema.parse({ studyDbId: '' })).toThrow();
  });

  it('rejects malformed alias at parse time', () => {
    expect(() => schema.parse({ studyDbId: 's-1', alias: 'has space' })).toThrow();
  });
});

/**
 * @fileoverview BrAPI v2.1 GET parameter and search field routing.
 *
 * @module tests/services/brapi-dialect/spec-dialect.test
 */

import { describe, expect, it } from 'vitest';
import { specDialect } from '@/services/brapi-dialect/spec-dialect.js';

describe('specDialect', () => {
  it('maps GET keys per endpoint and flags multi-value lists', () => {
    const input = {
      commonCropNames: ['Cassava', 'Maize'],
      studyTypes: ['Yield Trial'],
      programDbIds: ['p1'],
      active: true,
      page: 0,
      pageSize: 100,
    };
    const result = specDialect.adaptGetFilters('studies', input);
    expect(result.filters).toEqual({
      commonCropName: 'Cassava',
      studyType: 'Yield Trial',
      programDbId: 'p1',
      active: true,
      page: 0,
      pageSize: 100,
    });
    expect(result.requiresEscalation).toBe(true);
    expect(input.commonCropNames).toHaveLength(2);
  });

  it.each([
    ['studies', 'trialDbIds', 'trialDbId'],
    ['observations', 'observationLevels', 'observationUnitLevelName'],
    ['observationunits', 'studyDbIds', 'studyDbId'],
    ['variables', 'traitClasses', 'traitClass'],
    ['germplasm', 'germplasmPUIs', 'germplasmPUI'],
    ['locations', 'locationTypes', 'locationType'],
    ['variants', 'variantSetDbIds', 'variantSetDbId'],
    ['images', 'imageNames', 'imageName'],
    ['trials', 'trialDbIds', 'trialDbId'],
    ['programs', 'programDbIds', 'programDbId'],
  ])('%s maps %s and preserves explicit %s', (endpoint, key, wire) => {
    expect(specDialect.adaptGetFilters(endpoint, { [key]: ['x'] }).filters).toEqual({
      [wire]: 'x',
    });
    expect(specDialect.adaptGetFilters(endpoint, { [wire]: 'x' }).filters).toEqual({ [wire]: 'x' });
  });

  it('returns a fresh outer object (callers can mutate the result without touching input)', () => {
    const input = { commonCropNames: ['Cassava'] };
    const result = specDialect.adaptGetFilters('studies', input);
    expect(result.filters).not.toBe(input);
    result.filters.studyTypes = ['Yield Trial'];
    expect((input as Record<string, unknown>).studyTypes).toBeUndefined();
  });

  it('collapses aliases without losing extension keys', () => {
    const input = {
      commonCropNames: ['Cassava'],
      commonCropName: 'Cassava',
      searchText: 'foo',
    };
    const result = specDialect.adaptGetFilters('studies', input);
    expect(result.filters).toEqual({ commonCropName: 'Cassava', searchText: 'foo' });
  });
});

/**
 * @fileoverview BrAPI v2.1 list parameters and their corresponding search fields.
 * @module services/brapi-dialect/spec-dialect
 */

import { createSingularizingDialect } from './singularizing-dialect.js';
import type { BrapiDialect } from './types.js';

// Only pair fields with the same meaning. In particular, imageName identifies
// an image by display name, not by the name of the uploaded file.
const program = ['commonCropName', 'programDbId'];
const study = [...program, 'studyDbId', 'trialDbId'];
const unit = [...study, 'observationUnitDbId', 'germplasmDbId', 'locationDbId', 'seasonDbId'];
const identifiers = new Map<string, string[]>([
  ['programs', [...program, 'programName', 'abbreviation', 'programType']],
  ['trials', [...study, 'locationDbId', 'trialName', 'contactDbId', 'trialPUI']],
  [
    'studies',
    [
      ...study,
      'studyName',
      'locationDbId',
      'germplasmDbId',
      'observationVariableDbId',
      'seasonDbId',
      'studyType',
      'studyCode',
      'studyPUI',
    ],
  ],
  [
    'germplasm',
    [
      ...study,
      'germplasmDbId',
      'germplasmName',
      'germplasmPUI',
      'accessionNumber',
      'collection',
      'binomialName',
      'genus',
      'species',
      'synonym',
      'parentDbId',
      'progenyDbId',
    ],
  ],
  [
    'observations',
    [...unit, 'observationDbId', 'observationVariableDbId', 'observationUnitLevelName'],
  ],
  ['observationunits', [...unit, 'observationUnitName', 'observationUnitLevelName']],
  [
    'variables',
    [
      ...study,
      'observationVariableDbId',
      'observationVariableName',
      'observationVariablePUI',
      'ontologyDbId',
      'methodDbId',
      'methodName',
      'methodPUI',
      'scaleDbId',
      'scaleName',
      'scalePUI',
      'traitClass',
      'traitDbId',
      'traitName',
      'traitPUI',
    ],
  ],
  [
    'locations',
    [
      ...program,
      'locationDbId',
      'locationName',
      'locationType',
      'parentLocationDbId',
      'parentLocationName',
    ],
  ],
  [
    'images',
    [
      ...program,
      'imageDbId',
      'imageName',
      'observationDbId',
      'observationUnitDbId',
      'descriptiveOntologyTerm',
    ],
  ],
  ['variants', ['referenceDbId', 'referenceSetDbId', 'variantDbId', 'variantSetDbId']],
  ['callsets', ['germplasmDbId', 'sampleDbId', 'callSetDbId', 'callSetName', 'variantSetDbId']],
  [
    'samples',
    [
      ...study,
      'germplasmDbId',
      'observationUnitDbId',
      'plateDbId',
      'plateName',
      'sampleDbId',
      'sampleName',
      'sampleGroupDbId',
    ],
  ],
]);
const searchOnly = new Map<string, string[]>([
  [
    'locations',
    [
      'abbreviations',
      'countryCodes',
      'countryNames',
      'instituteAddresses',
      'instituteNames',
      'programNames',
      'altitudeMax',
      'altitudeMin',
      'coordinates',
    ],
  ],
  [
    'images',
    [
      'imageFileNames',
      'mimeTypes',
      'programNames',
      'imageFileSizeMax',
      'imageFileSizeMin',
      'imageHeightMax',
      'imageHeightMin',
      'imageLocation',
      'imageTimeStampRangeEnd',
      'imageTimeStampRangeStart',
      'imageWidthMax',
      'imageWidthMin',
    ],
  ],
  [
    'studies',
    [
      'programNames',
      'trialNames',
      'locationNames',
      'germplasmNames',
      'observationVariableNames',
      'observationVariablePUIs',
    ],
  ],
  [
    'observations',
    [
      'programNames',
      'studyNames',
      'trialNames',
      'locationNames',
      'germplasmNames',
      'observationVariableNames',
      'observationVariablePUIs',
      'observationLevelRelationships',
    ],
  ],
  [
    'observationunits',
    [
      'programNames',
      'studyNames',
      'trialNames',
      'locationNames',
      'germplasmNames',
      'observationVariableNames',
      'observationVariablePUIs',
      'observationVariableDbIds',
      'observationLevelRelationships',
    ],
  ],
  [
    'variables',
    [
      'programNames',
      'studyNames',
      'trialNames',
      'dataTypes',
      'traitAttributePUIs',
      'traitAttributes',
      'traitEntities',
      'traitEntityPUIs',
    ],
  ],
  ['germplasm', ['programNames', 'studyNames', 'trialNames', 'familyCodes', 'instituteCodes']],
  [
    'variants',
    [
      'callSetDbIds',
      'commonCropNames',
      'programDbIds',
      'programNames',
      'studyDbIds',
      'studyNames',
      'trialDbIds',
      'trialNames',
    ],
  ],
]);
const exceptions = new Map([
  ['observationUnitLevelName', 'observationLevels'],
  ['traitClass', 'traitClasses'],
  ['genus', 'genus'],
  ['species', 'species'],
]);
const unsupported = new Map([['images', new Set(['studyDbId', 'studyDbIds'])]]);
const getKeys = new Map<string, Map<string, string>>();
const postKeys = new Map<string, Map<string, string>>();
for (const [endpoint, names] of identifiers) {
  const get = new Map<string, string>();
  const post = new Map<string, string>();
  for (const name of [
    ...names,
    'externalReferenceId',
    'externalReferenceID',
    'externalReferenceSource',
  ]) {
    const plural = exceptions.get(name) ?? `${name}s`;
    get.set(name, name);
    get.set(plural, name);
    post.set(name, plural);
    post.set(plural, plural);
  }
  for (const key of searchOnly.get(endpoint) ?? []) post.set(key, key);
  if (endpoint === 'germplasm') post.set('familyCode', 'familyCodes');
  getKeys.set(endpoint, get);
  postKeys.set(endpoint, post);
}

/** Catalog labels and finder routing share the same GET spelling. */
export function specGetKey(endpoint: string, key: string) {
  return getKeys.get(endpoint)?.get(key);
}

const scalar = createSingularizingDialect({
  id: 'spec',
  label: 'BrAPI v2.1',
  pluralToSingular: Object.fromEntries(
    [...getKeys].map(([endpoint, keys]) => [endpoint, Object.fromEntries(keys)]),
  ),
});

/** GET list filters are scalars. Search filters usually take arrays. */
export const specDialect: BrapiDialect = {
  id: 'spec',
  adaptGetFilters(endpoint, filters) {
    const kept: Record<string, unknown> = Object.create(null);
    const dropped: string[] = [];
    for (const [key, value] of Object.entries(filters)) {
      if (
        unsupported.get(endpoint)?.has(key) ||
        (!specGetKey(endpoint, key) && postKeys.get(endpoint)?.has(key))
      )
        dropped.push(key);
      else kept[key] = value;
    }
    const adapted = scalar.adaptGetFilters(endpoint, kept);
    return {
      ...adapted,
      dropped,
      warnings: [
        ...adapted.warnings,
        ...dropped.map(
          (key) =>
            `BrAPI v2.1 dropped filter '${key}' because GET /${endpoint} does not define it.`,
        ),
      ],
    };
  },
  adaptSearchBody(endpoint, filters) {
    const body: Record<string, unknown> = Object.create(null);
    const dropped: string[] = [];
    for (const [key, value] of Object.entries(filters)) {
      if (unsupported.get(endpoint)?.has(key)) {
        dropped.push(key);
        continue;
      }
      const name = postKeys.get(endpoint)?.get(key);
      if (!name || (endpoint === 'variables' && key === 'studyDbId' && !Array.isArray(value))) {
        body[key] = value;
        continue;
      }
      const list = Array.isArray(value) ? value : [value];
      body[name] =
        name === 'observationLevels'
          ? list.map((level) => (typeof level === 'string' ? { levelName: level } : level))
          : list;
    }
    return {
      filters: body,
      dropped,
      warnings: dropped.map(
        (key) =>
          `BrAPI v2.1 dropped filter '${key}' because POST /search/${endpoint} does not define it.`,
      ),
    };
  },
};

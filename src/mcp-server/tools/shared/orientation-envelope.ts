/**
 * @fileoverview Shared builder for the BrAPI orientation envelope returned
 * by both `brapi_connect` (inlined after registration) and
 * `brapi_server_info` (on-demand). Pulls from CapabilityRegistry and the
 * active ServerRegistry entry, then layers in cheap opportunistic counts via
 * `pageSize=1` probes. Counts degrade silently — a server that doesn't
 * honor the probe just omits the field rather than failing the whole call.
 * Also names the entry-point `brapi_find_*` tools the server can serve, by
 * the same route rule those tools resolve with.
 *
 * @module mcp-server/tools/shared/orientation-envelope
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { sameBaseUrl } from '@/config/alias-credentials.js';
import { findBuiltinAlias } from '@/config/builtin-aliases.js';
import type { BrapiClient, BrapiRequestOptions } from '@/services/brapi-client/index.js';
import {
  type BrapiDialect,
  detectDialectId,
  dialectEnvVar,
  getDialectById,
} from '@/services/brapi-dialect/index.js';
import type {
  CapabilityLookupOptions,
  CapabilityRegistry,
} from '@/services/capability-registry/index.js';
import type { CapabilityProfile } from '@/services/capability-registry/types.js';
import type { RegisteredServer } from '@/services/server-registry/index.js';
import { hasFindRoute } from './find-helpers.js';
import { literal } from './markdown-literals.js';
import { paginationBound } from './pagination.js';

/**
 * Finders an agent can open with from nothing but an alias, in suggestion
 * order. Anchored finders (observations, images, variants, genotype calls)
 * need a DbId the envelope does not have, so they are never suggested.
 */
const ENTRY_POINT_FINDERS = [
  {
    toolName: 'brapi_find_studies',
    noun: 'studies',
    reason: 'The server exposes studies; start here to find study DbIds.',
  },
  {
    toolName: 'brapi_find_germplasm',
    noun: 'germplasm',
    reason: 'The server exposes germplasm; start here to find germplasm DbIds.',
  },
  {
    toolName: 'brapi_find_variables',
    noun: 'variables',
    reason:
      'The server exposes observation variables; start here to find observationVariable DbIds for traits.',
  },
  {
    toolName: 'brapi_find_locations',
    noun: 'locations',
    reason: 'The server exposes locations; start here to find location DbIds.',
  },
] as const;

/**
 * BrAPI endpoints we treat as the "common floor" — their absence is worth
 * surfacing as a notable gap in the orientation envelope so the agent knows
 * which tools will fail before they call them.
 */
const COMMON_FLOOR = [
  'studies',
  'germplasm',
  'observations',
  'observationunits',
  'variables',
  'programs',
  'trials',
  'locations',
  'seasons',
  'search/studies',
  'search/germplasm',
  'search/observations',
];

export const ServerIdentitySchema = z
  .object({
    name: z.string().optional().describe('Server display name from /serverinfo.'),
    description: z.string().optional().describe('Free-form server description.'),
    organizationName: z.string().optional().describe('Hosting organization.'),
    organizationURL: z.string().optional().describe('Organization website.'),
    documentationURL: z.string().optional().describe('Documentation URL for this server.'),
    contactEmail: z.string().optional().describe('Contact email for the operator.'),
    brapiVersion: z.string().optional().describe('Highest BrAPI version the server reports.'),
  })
  .describe('Normalized identity fields from /serverinfo. Every field is optional.');

export const OrientationAuthSchema = z
  .object({
    mode: z
      .enum(['none', 'sgn', 'oauth2', 'api_key', 'bearer'])
      .describe('Auth mode of the active connection.'),
    headerName: z.string().optional().describe('HTTP header carrying credentials.'),
    expiresAt: z.string().optional().describe('ISO 8601 token-expiry timestamp, when known.'),
  })
  .describe('Auth summary for the active connection — no secrets returned.');

export const OrientationCapabilitiesSchema = z
  .object({
    supportedCount: z
      .number()
      .int()
      .nonnegative()
      .describe('Total distinct services the server advertises in /serverinfo or /calls.'),
    supported: z
      .array(z.string().describe('BrAPI service name (e.g. "studies", "search/germplasm").'))
      .describe('Sorted list of supported service names.'),
    notableGaps: z
      .array(z.string().describe('Common-floor service the server does not expose.'))
      .describe('Common-floor services this server does NOT expose.'),
  })
  .describe('Capability profile summary. Downstream tools pre-flight against `supported`.');

export const OrientationDialectSchema = z
  .object({
    id: z.string().describe('Active dialect id (e.g. "spec", "cassavabase").'),
    source: z
      .enum(['env-override', 'url-pattern', 'server-name', 'organization-name', 'fallback'])
      .describe(
        'Where the dialect id came from: env-var override, URL host match, /serverinfo serverName, organizationName, or the spec passthrough fallback.',
      ),
    envVar: z
      .string()
      .describe(
        'Env var that pins the dialect for this alias (e.g. BRAPI_DEFAULT_DIALECT) when detection misfires.',
      ),
    disabledSearchEndpoints: z
      .array(z.string().describe('A POST /search/{noun} route the dialect routes around.'))
      .describe(
        'POST /search nouns the active dialect treats as known-dead. Tools using these routes will refuse with a recovery hint.',
      ),
    notes: z
      .array(z.string().describe('Verified compatibility note exposed by the active dialect.'))
      .describe('Dialect-level compatibility notes for this server family.'),
    verifiedMappingCount: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        'Filter translations verified against a live server. Absent when the dialect publishes no mapping summary.',
      ),
    inferredMappingCount: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        'Filter translations inferred from naming conventions, unverified; when non-zero, some narrowing on this server may not fire.',
      ),
  })
  .describe('Active dialect summary — declares known quirks for this server family.');

export const OrientationContentSchema = z
  .object({
    crops: z
      .array(z.string().describe('Common crop name as returned by /commoncropnames.'))
      .describe('Crops the server declares via /commoncropnames.'),
    studyCount: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Total studies hosted, when the server exposes a cheap count.'),
    germplasmCount: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Total germplasm hosted, when the server exposes a cheap count.'),
    programCount: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Total programs hosted, when the server exposes a cheap count.'),
    locationCount: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Total locations hosted, when the server exposes a cheap count.'),
  })
  .describe('Content summary. Counts are populated only when the server supports cheap totals.');

export const OrientationAttributionSchema = z
  .object({
    homepage: z.string().describe('Public homepage of the upstream dataset.'),
    license: z
      .string()
      .describe('License under which the upstream dataset is published (e.g. "CC-BY").'),
    citation: z
      .string()
      .describe('Citation requested by the upstream when data is reused in publications.'),
    isDemo: z
      .boolean()
      .optional()
      .describe('True when this server hosts demo / sample data, not production records.'),
  })
  .describe(
    'Attribution metadata for connections served from the built-in known-server registry. Surfaces license + citation alongside the data so reuse terms (e.g. CC-BY attribution) can be satisfied. Absent when the connection uses a custom baseUrl — those carry no curated attribution.',
  );

export const NextToolSuggestionSchema = z
  .object({
    toolName: z
      .enum(ENTRY_POINT_FINDERS.map((f) => f.toolName))
      .describe('Entry-point finder tool this server can serve.'),
    reason: z.string().describe('Why this tool applies to the connected server.'),
    args: z
      .object({
        alias: z.string().describe('Connection alias to pass to the suggested tool.'),
      })
      .describe('Arguments to start the tool with (alias only).'),
  })
  .describe('A finder the connected server supports, with the arguments to start it.');

export const OrientationEnvelopeSchema = z.object({
  alias: z.string().describe('Connection alias.'),
  baseUrl: z.string().describe('BrAPI v2 base URL for this connection.'),
  server: ServerIdentitySchema.describe('Normalized server identity block.'),
  auth: OrientationAuthSchema.describe('Auth summary for the active connection.'),
  capabilities: OrientationCapabilitiesSchema.describe(
    'Capability profile derived from /serverinfo or /calls.',
  ),
  dialect: OrientationDialectSchema.describe(
    'Active dialect adapter — translates outbound filters and declares known-dead routes for this server.',
  ),
  content: OrientationContentSchema.describe('Content summary (crops + optional totals).'),
  attribution: OrientationAttributionSchema.optional().describe(
    'Attribution metadata for built-in known-server connections. Absent when the alias is not built-in or points away from its built-in base URL.',
  ),
  nextToolSuggestions: z
    .array(NextToolSuggestionSchema)
    .describe(
      'Entry-point finders (studies, germplasm, variables, locations — in that order) whose GET or POST /search route this server exposes under the active dialect. Empty when none apply.',
    ),
  notes: z
    .array(z.string().describe('Server-specific quirk or degradation note.'))
    .describe('Server-specific quirks or degradation notes.'),
  fetchedAt: z.string().describe('ISO 8601 timestamp of when this envelope was composed.'),
});

export type OrientationEnvelope = z.infer<typeof OrientationEnvelopeSchema>;

export interface BuildEnvelopeDeps {
  client: BrapiClient;
  registry: CapabilityRegistry;
}

/**
 * Compose the orientation envelope for a connected server. Runs the
 * CapabilityRegistry profile (cached after the first call) plus a parallel
 * set of cheap `pageSize=1` probes for totals. BrAPI v2.1 mandates
 * `pageSize >= 1` — strict servers reject `pageSize=0` with HTTP 400, so
 * we ask for one row and ignore it; only `metadata.pagination.totalCount`
 * matters here.
 */
export async function buildOrientationEnvelope(
  ctx: Context,
  connection: RegisteredServer,
  deps: BuildEnvelopeDeps,
): Promise<OrientationEnvelope> {
  const baseRequestOptions: BrapiRequestOptions = {};
  if (connection.resolvedAuth) baseRequestOptions.auth = connection.resolvedAuth;

  const capabilityLookup: CapabilityLookupOptions = {};
  if (connection.resolvedAuth) capabilityLookup.auth = connection.resolvedAuth;
  const profile = await deps.registry.profile(connection.baseUrl, ctx, capabilityLookup);

  const supportedServices = Object.keys(profile.supported).sort();
  const supportedSet = new Set(supportedServices);
  const notableGaps = COMMON_FLOOR.filter((svc) => !supportedSet.has(svc));

  const notes: string[] = [];
  if (profile.warnings?.length) {
    notes.push(...profile.warnings);
  }
  if (supportedServices.length === 0) {
    notes.push(
      'Server did not advertise any calls via /serverinfo or /calls — downstream tools will fail until the cached profile is refreshed (brapi_connect forces it).',
    );
  }
  if (!profile.server.brapiVersion) {
    notes.push(
      'Server did not declare a BrAPI version; treating as v2 by default. Behavior may vary.',
    );
  }

  const counts = await fetchOpportunisticCounts(
    deps.client,
    connection.baseUrl,
    ctx,
    supportedSet,
    baseRequestOptions,
  );

  const content: OrientationEnvelope['content'] = { crops: profile.crops };
  if (counts.studyCount !== undefined) content.studyCount = counts.studyCount;
  if (counts.germplasmCount !== undefined) content.germplasmCount = counts.germplasmCount;
  if (counts.programCount !== undefined) content.programCount = counts.programCount;
  if (counts.locationCount !== undefined) content.locationCount = counts.locationCount;

  const auth: OrientationEnvelope['auth'] = { mode: connection.authMode };
  if (connection.resolvedAuth?.headerName) auth.headerName = connection.resolvedAuth.headerName;
  if (connection.resolvedAuth?.expiresAt) auth.expiresAt = connection.resolvedAuth.expiresAt;

  const detection = detectDialectId(connection.alias, profile);
  const activeDialect = getDialectById(detection.id);
  const dialect = buildDialectSummary(connection, detection, activeDialect);
  // Curated attribution describes the built-in server, not whatever URL the alias now points at.
  const aliasBuiltin = findBuiltinAlias(connection.alias);
  const builtin =
    aliasBuiltin && sameBaseUrl(connection.baseUrl, aliasBuiltin.baseUrl)
      ? aliasBuiltin
      : undefined;
  if (builtin?.isDemo) {
    notes.push(
      `Alias '${connection.alias}' points at a demo Breedbase instance (${builtin.homepage}) — sample data only, not production records.`,
    );
  }

  const envelope: OrientationEnvelope = {
    alias: connection.alias,
    baseUrl: connection.baseUrl,
    server: { ...profile.server },
    auth,
    capabilities: {
      supportedCount: supportedServices.length,
      supported: supportedServices,
      notableGaps,
    },
    dialect,
    content,
    nextToolSuggestions: suggestEntryPointFinders(connection.alias, profile, activeDialect),
    notes,
    fetchedAt: new Date().toISOString(),
  };
  if (builtin) {
    const attribution: z.infer<typeof OrientationAttributionSchema> = {
      homepage: builtin.homepage,
      license: builtin.license,
      citation: builtin.citation,
    };
    if (builtin.isDemo) attribution.isDemo = true;
    envelope.attribution = attribution;
  }
  return envelope;
}

/**
 * Entry-point finders the server can serve, decided by the rule each finder's
 * own route resolution applies. `args` carries the alias only: servers report
 * crop names on `/commoncropnames` that often do not match the values on their
 * records, so pre-filling a crop would narrow to nothing.
 */
function suggestEntryPointFinders(
  alias: string,
  profile: CapabilityProfile,
  dialect: BrapiDialect,
): OrientationEnvelope['nextToolSuggestions'] {
  return ENTRY_POINT_FINDERS.filter((finder) => hasFindRoute(profile, dialect, finder.noun)).map(
    ({ toolName, reason }) => ({ toolName, reason, args: { alias } }),
  );
}

function buildDialectSummary(
  connection: RegisteredServer,
  detection: ReturnType<typeof detectDialectId>,
  dialect: BrapiDialect,
): OrientationEnvelope['dialect'] {
  const summary: OrientationEnvelope['dialect'] = {
    id: detection.id,
    source: detection.source,
    envVar: dialectEnvVar(connection.alias),
    disabledSearchEndpoints: dialect.disabledSearchEndpoints
      ? Array.from(dialect.disabledSearchEndpoints).sort()
      : [],
    notes: dialect.notes ? [...dialect.notes] : [],
  };
  if (dialect.mappingSummary) {
    summary.verifiedMappingCount = dialect.mappingSummary.verified;
    summary.inferredMappingCount = dialect.mappingSummary.inferred;
  }
  return summary;
}

interface OpportunisticCounts {
  germplasmCount?: number;
  locationCount?: number;
  programCount?: number;
  studyCount?: number;
}

async function fetchOpportunisticCounts(
  client: BrapiClient,
  baseUrl: string,
  ctx: Context,
  supportedSet: Set<string>,
  baseOptions: BrapiRequestOptions,
): Promise<OpportunisticCounts> {
  const probes: Array<{ key: keyof OpportunisticCounts; path: string; service: string }> = [
    { key: 'studyCount', path: '/studies', service: 'studies' },
    { key: 'germplasmCount', path: '/germplasm', service: 'germplasm' },
    { key: 'programCount', path: '/programs', service: 'programs' },
    { key: 'locationCount', path: '/locations', service: 'locations' },
  ];

  const attempts = probes
    .filter((probe) => supportedSet.has(probe.service))
    .map(async (probe) => {
      try {
        const env = await client.get<unknown>(baseUrl, probe.path, ctx, {
          ...baseOptions,
          params: { pageSize: 1 },
        });
        const total = paginationBound(env.metadata?.pagination?.totalCount);
        if (total !== undefined) {
          return { key: probe.key, total };
        }
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        ctx.log.debug('Opportunistic count probe failed', {
          path: probe.path,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    });

  const settled = await Promise.all(attempts);
  const result: OpportunisticCounts = {};
  for (const entry of settled) {
    if (!entry) continue;
    result[entry.key] = entry.total;
  }
  return result;
}

export function formatOrientationEnvelope(envelope: OrientationEnvelope): string {
  const lines: string[] = [];
  const title = envelope.server.name ?? envelope.alias;
  // When the server advertises zero services, the connection is registered
  // but unreachable from a capability standpoint — every downstream tool
  // will fail. "Connected" misrepresents that state to an agent skimming
  // the headline; use "Registered" to signal "alias is bound, server is
  // not responding usefully."
  const headlineVerb = envelope.capabilities.supportedCount === 0 ? 'Registered' : 'Connected';
  lines.push(literal`# ${headlineVerb}: ${title}`);
  lines.push('');
  lines.push(literal`- **Alias:** ${envelope.alias}`);
  lines.push(literal`- **Base URL:** ${envelope.baseUrl}`);
  lines.push(literal`- **BrAPI version:** ${envelope.server.brapiVersion ?? 'unknown'}`);
  if (envelope.server.organizationName)
    lines.push(literal`- **Organization:** ${envelope.server.organizationName}`);
  if (envelope.server.description)
    lines.push(literal`- **Description:** ${envelope.server.description}`);
  if (envelope.server.documentationURL)
    lines.push(literal`- **Docs:** ${envelope.server.documentationURL}`);
  if (envelope.server.contactEmail)
    lines.push(literal`- **Contact:** ${envelope.server.contactEmail}`);
  if (envelope.server.organizationURL)
    lines.push(literal`- **Organization URL:** ${envelope.server.organizationURL}`);

  lines.push('');
  lines.push(
    `**Auth:** ${envelope.auth.mode}${envelope.auth.headerName ? ` (header: ${envelope.auth.headerName})` : ''}${envelope.auth.expiresAt ? ` · expires ${envelope.auth.expiresAt}` : ''}`,
  );

  lines.push('');
  lines.push('## Capabilities');
  lines.push(`- ${envelope.capabilities.supportedCount} service(s) advertised`);
  if (envelope.capabilities.supported.length > 0) {
    lines.push(literal`- Supported: ${envelope.capabilities.supported.join(', ')}`);
  }
  if (envelope.capabilities.notableGaps.length > 0) {
    lines.push(
      `- Notable gaps (missing from the common floor): ${envelope.capabilities.notableGaps.join(', ')}`,
    );
  }

  lines.push('');
  lines.push('## Dialect');
  lines.push(`- **Active:** \`${envelope.dialect.id}\` (detected from ${envelope.dialect.source})`);
  lines.push(`- **Pin override:** \`${envelope.dialect.envVar}\``);
  if (
    envelope.dialect.verifiedMappingCount !== undefined ||
    envelope.dialect.inferredMappingCount !== undefined
  ) {
    const v = envelope.dialect.verifiedMappingCount ?? 0;
    const i = envelope.dialect.inferredMappingCount ?? 0;
    lines.push(
      `- **Filter mappings:** ${v} verified, ${i} inferred — inferred mappings may not narrow as expected; check distributions before trusting result counts.`,
    );
  }
  if (envelope.dialect.disabledSearchEndpoints.length > 0) {
    lines.push(
      `- **POST /search routes routed around:** ${envelope.dialect.disabledSearchEndpoints.join(', ')}`,
    );
  }
  if (envelope.dialect.notes.length > 0) {
    for (const note of envelope.dialect.notes) lines.push(literal`- ${note}`);
  }

  lines.push('');
  lines.push('## Content');
  if (envelope.content.crops.length > 0) {
    lines.push(
      literal`- **Crops (${envelope.content.crops.length}):** ${envelope.content.crops.join(', ')}`,
    );
  } else {
    lines.push('- Crops: — (none reported by /commoncropnames)');
  }
  if (envelope.content.studyCount !== undefined)
    lines.push(`- Studies: ${envelope.content.studyCount}`);
  if (envelope.content.germplasmCount !== undefined)
    lines.push(`- Germplasm: ${envelope.content.germplasmCount}`);
  if (envelope.content.programCount !== undefined)
    lines.push(`- Programs: ${envelope.content.programCount}`);
  if (envelope.content.locationCount !== undefined)
    lines.push(`- Locations: ${envelope.content.locationCount}`);

  if (envelope.attribution) {
    lines.push('');
    lines.push('## Attribution');
    lines.push(literal`- **License:** ${envelope.attribution.license}`);
    lines.push(literal`- **Homepage:** ${envelope.attribution.homepage}`);
    lines.push(literal`- **Citation:** ${envelope.attribution.citation}`);
    if (envelope.attribution.isDemo)
      lines.push('- **Demo dataset** — sample data, not production.');
  }

  lines.push('');
  lines.push('## Suggested next tools');
  if (envelope.nextToolSuggestions.length === 0) {
    lines.push(
      '- None — this server exposes none of studies, germplasm, variables, or locations, so no entry-point finder applies.',
    );
  }
  for (const suggestion of envelope.nextToolSuggestions) {
    lines.push(
      literal`- \`${suggestion.toolName}\` \`${JSON.stringify(suggestion.args)}\` — ${suggestion.reason}`,
    );
  }

  if (envelope.notes.length > 0) {
    lines.push('');
    lines.push('## Notes');
    for (const note of envelope.notes) lines.push(literal`- ${note}`);
  }

  lines.push('');
  lines.push(`_Fetched at ${envelope.fetchedAt}._`);
  return lines.join('\n');
}

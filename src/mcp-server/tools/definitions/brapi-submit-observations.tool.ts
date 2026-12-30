/**
 * @fileoverview `brapi_submit_observations` — submit new or updated
 * observations for a study. Preview checks available scales and study
 * membership independently and returns a routing breakdown
 * (POST for new rows, PUT for rows carrying `observationDbId`); `mode: 'apply'`
 * asks the caller to confirm via a multi-round-trip `input_required` result,
 * then fans the rows out to POST + PUT in parallel and verifies the post-state
 * with a cheap `pageSize=1` count. Additive write — no observation is destroyed
 * by this tool.
 *
 * The confirmation is a consent gate: asking stores a `ctx.state` record of
 * what the prompt confirmed (operation, caller, target, hash of the rows) under
 * a random id sent as `requestState`, and a write proceeds only on the round
 * that redeems a matching record.
 *
 * @module mcp-server/tools/definitions/brapi-submit-observations.tool
 */

import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { type Context, inputRequired, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, requestCancelled } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import {
  CHECK_STUDY_HINT,
  NOT_SENT_HINT,
  RESEND_UPDATES_HINT,
  TOO_EARLY_HINT,
} from '@/services/brapi-client/brapi-client.js';
import { type BrapiClient, getBrapiClient } from '@/services/brapi-client/index.js';
import { type BrapiDialect, resolveDialect } from '@/services/brapi-dialect/index.js';
import { DISCOVERY_NOT_FOUND_ERROR } from '@/services/capability-registry/capability-registry.js';
import { getCapabilityRegistry } from '@/services/capability-registry/index.js';
import type { CapabilityProfile } from '@/services/capability-registry/types.js';
import type { RegisteredServer } from '@/services/server-registry/types.js';
import {
  AliasInput,
  buildRequestOptions,
  fetchValidatedScopedCount,
  NonBlankString,
  requireRegisteredConnection,
} from '../shared/find-helpers.js';
import { code, literal, prose } from '../shared/markdown-literals.js';
import { reviewStudyRows } from '../shared/observation-review.js';
import { settleObservationWrites } from '../shared/observation-writes.js';
import {
  lookupRecord,
  RECORD_LOOKUP_INCONCLUSIVE,
  UPSTREAM_ERROR_STATUS,
} from '../shared/record-lookup.js';

const ObservationRowSchema = z
  .object({
    observationDbId: NonBlankString.optional().describe(
      'Server-assigned identifier of an existing observation. When present, the row updates that observation; when absent, the row creates a new one.',
    ),
    observationUnitDbId: NonBlankString.describe(
      'FK to the observation unit (plot / plant / sample) the value applies to. Required.',
    ),
    observationVariableDbId: NonBlankString.describe(
      'FK to the observation variable (trait) being measured. Required.',
    ),
    value: z
      .string()
      .describe(
        'Recorded measurement value, stringified per BrAPI convention. Empty strings are flagged as warnings.',
      ),
    collector: z.string().optional().describe('Name or ID of the person who collected the value.'),
    observationTimeStamp: z
      .string()
      .optional()
      .describe('ISO 8601 timestamp the observation was taken.'),
    season: z
      .object({
        seasonDbId: z.string().optional().describe('Server-side season identifier.'),
        year: z.string().optional().describe('Calendar year (e.g. "2024").'),
        season: z.string().optional().describe('Season label (e.g. "wet", "dry", "Q1").'),
      })
      .optional()
      .describe('Season block. Most servers tolerate either seasonDbId or year+label.'),
    geoCoordinates: z
      .object({
        type: z.literal('Feature').describe('GeoJSON feature type (always "Feature").'),
        geometry: z
          .object({
            type: z.literal('Point').describe('GeoJSON geometry type (always "Point").'),
            coordinates: z
              .array(z.number())
              .length(2)
              .describe('[longitude, latitude] in WGS84 decimal degrees.'),
          })
          .describe('GeoJSON point geometry.'),
      })
      .optional()
      .describe('Optional GeoJSON Feature carrying lon/lat for this observation.'),
  })
  .describe('One observation row. observationDbId presence routes to PUT vs POST.');

const foldKey = (key: string) => key.replaceAll('_', '').toLowerCase();
const ROW_FIELDS = new Map(
  Object.keys(ObservationRowSchema.shape).map((key) => [foldKey(key), key]),
);

/**
 * Rename row keys that match a field apart from case and underscores. A nested
 * object drops the keys it doesn't know, so a mistyped `observationDbId` would
 * otherwise turn an update into a create.
 */
function canonicalRowKeys(row: unknown, ctx: z.RefinementCtx): unknown {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return row;
  const sources = new Map<string, string>();
  const renamed: [string, unknown][] = [];
  for (const [key, value] of Object.entries(row)) {
    const field = ROW_FIELDS.get(foldKey(key));
    if (field === undefined || key === field) {
      renamed.push([key, value]);
      continue;
    }
    if (Object.hasOwn(row, field)) continue;
    const first = sources.get(field);
    if (first === undefined) {
      sources.set(field, key);
      renamed.push([field, value]);
    } else if (!isDeepStrictEqual((row as Record<string, unknown>)[first], value)) {
      ctx.addIssue({
        code: 'custom',
        message: `${first} and ${key} both name ${field} and hold different values. Send ${field} once.`,
      });
    }
  }
  return sources.size === 0 ? row : Object.fromEntries(renamed);
}

const PerRowWarningSchema = z
  .object({
    rowIndex: z.number().int().nonnegative().describe('Zero-based index of the row in the input.'),
    observationVariableDbId: z
      .string()
      .optional()
      .describe('Variable DbId on the row, when present.'),
    observationUnitDbId: z.string().optional().describe('Unit DbId on the row, when present.'),
    warning: z.string().describe('What was unusual about this row.'),
  })
  .describe('Per-row validation warning — does not abort the batch.');

const PreviewBranchSchema = z
  .object({
    mode: z.literal('preview').describe('Discriminator — `preview` reports validation only.'),
    studyDbId: z.string().describe('Study the rows belong to.'),
    studyName: z.string().optional().describe('Display name of the study, when available.'),
    valid: z.number().int().nonnegative().describe('Structurally valid rows.'),
    flagged: z.number().int().nonnegative().describe('Rows with one or more advisory warnings.'),
    warnings: z
      .array(z.string())
      .optional()
      .describe('Incomplete or unavailable study and scale checks.'),
    invalid: z
      .number()
      .int()
      .nonnegative()
      .describe(
        'Rows with structural problems severe enough to skip on apply (missing required FKs, etc.).',
      ),
    routing: z
      .object({
        postCount: z
          .number()
          .int()
          .nonnegative()
          .describe('Rows that would be POSTed (no observationDbId).'),
        putCount: z
          .number()
          .int()
          .nonnegative()
          .describe('Rows that would be PUT, one per distinct observationDbId.'),
      })
      .describe('How rows would split across POST vs PUT.'),
    perRowWarnings: z
      .array(PerRowWarningSchema)
      .describe(
        'Warnings about empty values, scale violations, study membership and rows a later row replaces.',
      ),
    knownVariableCount: z
      .number()
      .int()
      .nonnegative()
      .describe(
        'Variables found in the study lookup. Zero when the lookup is skipped, even if scales were checked by ID.',
      ),
  })
  .describe('Preview output — no writes have occurred.');

const ApplyBranchSchema = z
  .object({
    mode: z.literal('apply').describe('Discriminator — `apply` reports post-write state.'),
    failure: z
      .object({
        method: z
          .enum(['POST', 'PUT'])
          .describe(
            'Method that did not confirm success. The other method succeeded even if it echoed no rows.',
          ),
        outcome: z
          .enum(['not_sent', 'rejected', 'unconfirmed'])
          .describe(
            '`not_sent`: nothing left this server, so no row was stored. `rejected`: the server refused the request. `unconfirmed`: the rows may have been stored.',
          ),
        rowIndexes: z
          .array(z.number().int().nonnegative())
          .describe('Zero-based positions in the original observations array.'),
        code: z.number().int().describe('JSON-RPC error code for this method.'),
        reason: z.string().optional().describe('Stable error reason when available.'),
        status: z.number().int().optional().describe('HTTP status when the server answered.'),
        networkCode: z
          .string()
          .optional()
          .describe('Network error code when the connection failed, such as ECONNREFUSED.'),
        upstreamMessage: z
          .string()
          .optional()
          .describe('Safe BrAPI status messages in response order.'),
        retryAfter: z.number().optional().describe('Minimum wait in seconds given by the server.'),
        recovery: z.string().describe('Next step for these rows only.'),
      })
      .optional()
      .describe('Partial apply. Do not replay the successful method.'),
    succeeded: z
      .array(
        z
          .object({
            method: z.enum(['POST', 'PUT']).describe('POST creates rows, PUT updates them.'),
            sent: z.number().int().nonnegative().describe('Rows in the request.'),
            returned: z
              .number()
              .int()
              .nonnegative()
              .describe('Rows in the answer. A lower number than `sent` does not mean unstored.'),
            note: z
              .string()
              .optional()
              .describe(
                'What to check when rows or observation IDs are missing or an error was reported.',
              ),
            upstreamMessage: z
              .string()
              .optional()
              .describe('Safe text of the errors the server reported with its success answer.'),
          })
          .describe('One request the server answered with success.'),
      )
      .optional()
      .describe('Requests answered with success. The evidence for what was sent and returned.'),
    studyDbId: z.string().describe('Study the rows belong to.'),
    studyName: z.string().optional().describe('Display name of the study, when available.'),
    posted: z
      .array(
        z
          .object({
            observationDbId: z
              .string()
              .optional()
              .describe('Server-assigned observationDbId (when echoed in the response).'),
            observationUnitDbId: z.string().optional().describe('FK echoed from the server.'),
            observationVariableDbId: z.string().optional().describe('FK echoed from the server.'),
            value: z.string().optional().describe('Value echoed from the server.'),
          })
          .describe('One create response row. Without an observationDbId, storage is unconfirmed.'),
      )
      .describe(
        'Rows returned by POST. Check `succeeded` for missing rows or IDs before resubmitting.',
      ),
    updated: z
      .array(
        z
          .object({
            observationDbId: z.string().describe('Existing observationDbId that was updated.'),
            observationUnitDbId: z.string().optional().describe('FK echoed from the server.'),
            observationVariableDbId: z.string().optional().describe('FK echoed from the server.'),
            value: z.string().optional().describe('New value echoed from the server.'),
          })
          .describe('One updated observation as echoed by the server.'),
      )
      .describe(
        'Updated rows the server returned with an observationDbId. It can store rows it does not return, see `succeeded`.',
      ),
    studyObservationCount: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Study observation total after the write; omitted with a warning if unscoped.'),
    latestObservationTimestamp: z
      .string()
      .optional()
      .describe('Latest `observationTimeStamp` among the submitted rows.'),
    perRowWarnings: z
      .array(PerRowWarningSchema)
      .describe(
        'Warnings about empty values, scale violations, study membership and rows a later row replaces.',
      ),
    warnings: z
      .array(z.string().describe('Connection-level diagnostic note (e.g. dialect translation).'))
      .optional()
      .describe(
        'Companion lookup notes, including dropped or downcast filters, unverified IDs and incomplete scale checks. Empty or absent when there are no notes.',
      ),
  })
  .describe('Apply output with successful echoes and any failed sibling request.');

const OutputSchema = z.object({
  alias: z.string().describe('Alias of the registered BrAPI connection the call used.'),
  result: z
    .discriminatedUnion('mode', [PreviewBranchSchema, ApplyBranchSchema])
    .describe('Mode-specific result — discriminated by `mode`.'),
});

type Output = z.infer<typeof OutputSchema>;

const SUBMIT_ERRORS = [
  UPSTREAM_ERROR_STATUS,
  {
    reason: 'upstream_too_early',
    code: JsonRpcErrorCode.Timeout,
    when: 'The BrAPI server refused the write with HTTP 425',
    recovery: TOO_EARLY_HINT,
    thrownBy: 'service',
  },
  {
    reason: 'create_outcome_unknown',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'POST was sent but the response does not establish whether the server stored the observations',
    recovery: CHECK_STUDY_HINT,
    retryable: false,
    thrownBy: 'service',
  },
  {
    reason: 'update_outcome_unknown',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'PUT was sent but the response does not establish whether the server stored the updates',
    recovery: RESEND_UPDATES_HINT,
    thrownBy: 'service',
  },
  {
    reason: 'write_not_sent',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'No connection to the BrAPI server could be made for the write, so nothing was sent or stored',
    recovery: NOT_SENT_HINT,
    thrownBy: 'service',
  },
  {
    reason: 'upstream_bad_request',
    code: JsonRpcErrorCode.ValidationError,
    when: 'The BrAPI server rejected the request with a client error',
    recovery:
      'Check the server requirements and correct the rejected rows before resubmitting them.',
    thrownBy: 'service',
  },
  {
    reason: 'study_unverified',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'The study lookup could not verify the exact studyDbId',
    recovery: 'Check the studyDbId with brapi_get_study before submitting observations.',
  },
  {
    reason: 'upstream_not_found',
    code: JsonRpcErrorCode.NotFound,
    when: 'The observation write request answered HTTP 404',
    recovery:
      'Check brapi_server_info for supported write endpoints and verify observation identifiers before retrying.',
    thrownBy: 'service',
  },
  {
    reason: 'upstream_rate_limited',
    code: JsonRpcErrorCode.RateLimited,
    when: 'The study lookup or observation write returned HTTP 429',
    recovery: 'Reduce concurrent requests and wait before retrying only the affected rows.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'unknown_alias',
    code: JsonRpcErrorCode.NotFound,
    when: 'No connection is registered under the requested alias, and the server has no base URL configured for it to connect on first use',
    recovery:
      'Run brapi_connect with this alias and a `baseUrl`, or pass an alias the brapi_connect `alias` field lists as built-in or operator-configured, before calling brapi_submit_observations.',
    thrownBy: 'service',
  },
  {
    reason: 'auth_token_exchange_failed',
    code: JsonRpcErrorCode.Forbidden,
    when: 'Connecting the alias on first use, the SGN or OAuth token exchange against the BrAPI /token endpoint failed',
    recovery:
      'Ask the operator to check the credentials configured for this alias and that the server exposes /token.',
    thrownBy: 'service',
  },
  {
    reason: 'auth_no_access_token',
    code: JsonRpcErrorCode.Forbidden,
    when: 'Connecting the alias on first use, the token endpoint answered without returning an access token',
    recovery:
      'Ask the operator to check that the credentials configured for this alias are valid and that the upstream IdP issues access tokens for this grant.',
    thrownBy: 'service',
  },
  DISCOVERY_NOT_FOUND_ERROR,
  {
    reason: 'capability_discovery_unavailable',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'Neither /serverinfo nor /calls listed any call, and at least one of them timed out, was unreachable, or answered 429 or a 5xx other than 501, so nothing was cached',
    recovery:
      'The BrAPI server is slow or unreachable right now. Retry brapi_submit_observations in a minute; if it keeps failing, the server may be down.',
    retryable: true,
    thrownBy: 'service',
  },
  {
    reason: 'upstream_unauthorized',
    code: JsonRpcErrorCode.Unauthorized,
    when: 'The BrAPI server answered HTTP 401: it requires credentials, or rejected the ones sent',
    recovery:
      'Use an alias with a configured login or ask the operator to configure credentials for this alias before resubmitting affected rows.',
    thrownBy: 'service',
  },
  {
    reason: 'upstream_forbidden',
    code: JsonRpcErrorCode.Forbidden,
    when: 'The BrAPI server answered HTTP 403: the credentials sent, or their absence, lack access',
    recovery:
      'Use an alias with access or ask the operator to check the permissions for this alias before resubmitting affected rows.',
    thrownBy: 'service',
  },
  {
    reason: 'alias_base_url_invalid',
    code: JsonRpcErrorCode.ConfigurationError,
    when: 'The base URL configured on the server for this alias is not an absolute http(s) URL, or carries credentials, a query string or a fragment',
    recovery:
      'Ask the operator to set the base URL configured for this alias to an absolute http(s) URL, then retry brapi_submit_observations.',
    retryable: false,
    thrownBy: 'service',
  },
  {
    reason: 'alias_base_url_unset',
    code: JsonRpcErrorCode.ConfigurationError,
    when: 'A login is configured on the server for this alias, but no base URL',
    recovery:
      'Ask the operator to set the base URL for this alias, then retry brapi_submit_observations.',
    retryable: false,
    thrownBy: 'service',
  },
  {
    reason: 'alias_login_invalid',
    code: JsonRpcErrorCode.ConfigurationError,
    when: 'This alias has an incomplete login, multiple logins or credentials that cannot be sent in a header',
    recovery:
      'Ask the operator to keep one valid login for this alias, then retry brapi_submit_observations.',
    retryable: false,
    thrownBy: 'service',
  },
  {
    reason: 'private_address_blocked',
    code: JsonRpcErrorCode.ValidationError,
    when: 'The base URL configured for this alias, or its token URL, is on a private or reserved address this server may not reach',
    recovery:
      'Ask the operator to point this alias at a publicly routable host, or to allow private addresses on this server, then retry brapi_submit_observations.',
    retryable: false,
    thrownBy: 'service',
  },
  {
    reason: 'observations_unsupported',
    code: JsonRpcErrorCode.ValidationError,
    when: 'BrAPI server does not advertise /observations',
    recovery:
      'Run brapi_server_info to inspect the advertised endpoints, or call brapi_connect with a different alias for a server that exposes /observations.',
  },
  {
    reason: 'study_not_found',
    code: JsonRpcErrorCode.NotFound,
    when: 'Upstream returned no study record for the requested studyDbId',
    recovery:
      'Verify the studyDbId on the target server, or run brapi_find_studies to discover valid IDs before retrying.',
  },
  {
    reason: 'post_unsupported',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Server does not advertise POST on /observations but new rows were submitted',
    recovery:
      'Remove the rows that lack observationDbId (those are the new rows) before retrying, or connect to a different server that supports POST on /observations.',
  },
  {
    reason: 'put_unsupported',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Server does not advertise PUT on /observations but update rows were submitted',
    recovery:
      'Connect to a different server that supports PUT on /observations — dropping observationDbId would route as POST and create duplicates instead of updating the existing rows.',
  },
  {
    reason: 'user_declined',
    code: JsonRpcErrorCode.Forbidden,
    when: 'The confirmation round came back declined, cancelled, or without a true `confirm` value',
    recovery:
      'Re-run brapi_submit_observations when the user is ready to confirm, or pass force=true with explicit out-of-band authorization.',
  },
] as const;

const ConfirmSchema = z.object({
  confirm: z
    .boolean()
    .describe('Set to true to commit the writes; false to abort with no side effects.'),
});

const OPERATION = 'brapi_submit_observations';
const CONSENT_KEY_PREFIX = 'brapi/consent/';
const CONSENT_TTL_SECONDS = 600;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const ConsentRecordSchema = z.object({
  operation: z.string().describe('Tool the record was minted for.'),
  clientId: z.string().describe('Authenticated client that was asked; empty without auth.'),
  subject: z.string().describe('Authenticated subject that was asked; empty without auth.'),
  target: z.string().describe('Alias, BrAPI base URL and requested and resolved study IDs.'),
  contentHash: z.string().describe('SHA-256 of the observation rows the user confirmed.'),
});

type ConsentRecord = z.infer<typeof ConsentRecordSchema>;

export const brapiSubmitObservations = tool('brapi_submit_observations', {
  description:
    'Submit observations for a study. Default `preview` checks scales and study membership independently without writing. Review warnings for incomplete checks. After confirmation, `apply` creates new rows once and updates rows with observationDbId. On partial success, review failure and resubmit only affected rows after checking the study.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  errors: SUBMIT_ERRORS,
  input: z.object({
    alias: AliasInput,
    studyDbId: NonBlankString.describe('Study the observations are submitted against.'),
    observations: z
      .array(z.preprocess(canonicalRowKeys, ObservationRowSchema))
      .min(1)
      .max(5_000)
      .describe('1 – 5000 observation rows. Mixed POST + PUT routing is supported.'),
    mode: z
      .enum(['preview', 'apply'])
      .default('preview')
      .describe('`preview` (default) validates only; `apply` writes after the caller confirms.'),
    force: z
      .boolean()
      .default(false)
      .describe(
        'Skip the confirmation round in apply mode. Use only when explicit user authorization for the write has been recorded out-of-band.',
      ),
  }),
  output: OutputSchema,
  auth: ['brapi:write:observations'],

  async handler(input, ctx) {
    const consent = await redeemConsent(ctx);
    const capabilities = getCapabilityRegistry();
    const client = getBrapiClient();
    const config = getServerConfig();

    const connection = await requireRegisteredConnection(ctx, input.alias);

    const capabilityLookup: { auth?: typeof connection.resolvedAuth } = {};
    if (connection.resolvedAuth) capabilityLookup.auth = connection.resolvedAuth;
    const profile = await capabilities.profile(connection.baseUrl, ctx, capabilityLookup);
    const dialect = await resolveDialect(connection, ctx, capabilityLookup);
    const companionWarnings: string[] = [];

    const obsDescriptor = profile.supported.observations;
    const supportsPost = obsDescriptor?.methods?.includes('POST') ?? false;
    const supportsPut = obsDescriptor?.methods?.includes('PUT') ?? false;
    if (!obsDescriptor) {
      throw ctx.fail(
        'observations_unsupported',
        `BrAPI server at ${connection.baseUrl} does not advertise '/observations'. Cannot submit observations.`,
        { baseUrl: connection.baseUrl },
      );
    }

    const studyLookup = await fetchStudyExistence(
      input.studyDbId,
      connection,
      client,
      ctx,
      profile,
    );
    if (studyLookup.exists === 'unknown')
      throw ctx.fail(
        'study_unverified',
        'Could not verify the requested study. No observations were submitted.',
        { studyDbId: input.studyDbId },
      );
    if (!studyLookup.exists) {
      throw ctx.fail(
        'study_not_found',
        `Study '${input.studyDbId}' not found on ${connection.baseUrl}.`,
        { studyDbId: input.studyDbId, baseUrl: connection.baseUrl },
      );
    }
    const { studyName, studyDbId } = studyLookup;
    const review = await reviewStudyRows(
      { ...input, studyDbId },
      connection,
      profile,
      dialect,
      config,
      client,
      ctx,
    );
    companionWarnings.push(...review.notes);
    const { flagged, perRowWarnings } = review;
    const valid = input.observations.length;
    const postRows = input.observations.filter((row) => !row.observationDbId);
    const putRows = input.observations.filter((row) => row.observationDbId);
    const postCount = postRows.length;
    const putCount = putRows.length - review.replaced.size;

    if (input.mode === 'preview') {
      const branch: z.infer<typeof PreviewBranchSchema> = {
        mode: 'preview',
        studyDbId,
        valid,
        invalid: 0,
        flagged,
        ...(companionWarnings.length > 0 && { warnings: companionWarnings }),
        routing: { postCount, putCount },
        perRowWarnings,
        knownVariableCount: review.knownVariableCount,
      };
      if (studyName) branch.studyName = studyName;
      return { alias: connection.alias, result: branch };
    }

    if (postCount > 0 && !supportsPost) {
      throw ctx.fail(
        'post_unsupported',
        `Server does not advertise POST on /observations. ${postCount} new row(s) cannot be created.`,
        { baseUrl: connection.baseUrl, postCount },
      );
    }
    if (putCount > 0 && !supportsPut) {
      throw ctx.fail(
        'put_unsupported',
        `Server does not advertise PUT on /observations. ${putCount} update row(s) cannot be applied.`,
        { baseUrl: connection.baseUrl, putCount },
      );
    }

    if (!input.force) {
      const expected: ConsentRecord = {
        operation: OPERATION,
        clientId: ctx.auth?.clientId ?? '',
        subject: ctx.auth?.sub ?? '',
        // Two aliases can hold different logins on one URL.
        target: JSON.stringify([connection.alias, connection.baseUrl, input.studyDbId, studyDbId]),
        contentHash: hashRows(input.observations),
      };
      const answered = ctx.inputs.view('confirm');
      // An answer counts only on the round that redeemed a record matching this
      // exact write; anything else (no record, a mismatch, no answer) asks afresh.
      if (!isDeepStrictEqual(consent, expected) || answered.kind === 'missing') {
        const id = randomUUID();
        await ctx.state.set(`${CONSENT_KEY_PREFIX}${id}`, expected, { ttl: CONSENT_TTL_SECONDS });
        return ctx.requestInput({
          inputRequests: {
            confirm: inputRequired.elicit({
              message: [
                `Apply ${valid} observation row(s) to study \`${studyDbId}\`${studyName ? ` (${studyName})` : ''}?`,
                `POST ${postCount} new · PUT ${putCount} update · ${flagged} flagged for review.`,
                ...(review.replaced.size > 0
                  ? [
                      `Not sent, because a later row (in parentheses) updates the same observation: ${[...review.replaced].map(([row, winner]) => `row ${row} (row ${winner})`).join(', ')}.`,
                    ]
                  : []),
                ...(review.scaleNote ? [review.scaleNote] : []),
              ].join('\n'),
              requestedSchema: ConfirmSchema,
            }),
          },
          requestState: id,
        });
      }
      // Declined, cancelled, another response kind, or a payload the schema
      // rejects — all terminal. Re-asking would burn rounds without a new answer.
      const answer = ctx.inputs.accepted('confirm', ConfirmSchema);
      if (!answer?.confirm) {
        throw ctx.fail('user_declined', 'User declined to apply observation writes.', {
          studyDbId,
          action: answered.kind === 'elicit' ? answered.action : answered.kind,
        });
      }
    }

    const { posted, updated, succeeded, failure } = await settleObservationWrites(
      postCount > 0
        ? {
            rows: postCount,
            answer: client.post<unknown>(
              connection.baseUrl,
              '/observations',
              postRows.map((row) => ({ ...row, studyDbId })),
              ctx,
              buildRequestOptions(connection),
            ),
          }
        : undefined,
      putCount > 0
        ? {
            rows: putCount,
            answer: client.put<unknown>(
              connection.baseUrl,
              '/observations',
              buildPutBody(putRows, studyDbId),
              ctx,
              buildRequestOptions(connection),
            ),
          }
        : undefined,
      input.observations,
      ctx,
      connection.resolvedAuth,
    );

    const studyObservationCount = await fetchStudyObservationCount(
      studyDbId,
      connection,
      dialect,
      companionWarnings,
      client,
      ctx,
    );

    const latestTimestamp = pickLatestTimestamp(input.observations);

    const branch: z.infer<typeof ApplyBranchSchema> = {
      mode: 'apply',
      studyDbId,
      posted,
      updated,
      succeeded,
      ...(failure && { failure }),
      perRowWarnings,
    };
    if (studyName) branch.studyName = studyName;
    if (studyObservationCount !== undefined) branch.studyObservationCount = studyObservationCount;
    if (latestTimestamp) branch.latestObservationTimestamp = latestTimestamp;
    if (companionWarnings.length > 0) branch.warnings = companionWarnings;

    return { alias: connection.alias, result: branch } satisfies Output;
  },

  format: (output) => {
    const lines: string[] = [];
    if (output.result.mode === 'preview') {
      const r = output.result;
      lines.push(
        `# Preview · study ${code(r.studyDbId)}${r.studyName ? ` (${prose(r.studyName)})` : ''} — ${code(output.alias)}`,
      );
      lines.push('');
      lines.push(`- valid: ${r.valid}`);
      lines.push(`- invalid: ${r.invalid}`);
      lines.push(`- flagged: ${r.flagged}`);
      for (const warning of r.warnings ?? []) lines.push(literal`- ${warning}`);
      lines.push(`- routing: POST ${r.routing.postCount} · PUT ${r.routing.putCount}`);
      lines.push(`- knownVariableCount: ${r.knownVariableCount}`);
      lines.push('- mode: preview · no writes performed');
      if (r.perRowWarnings.length > 0) {
        lines.push('');
        lines.push('## Per-row warnings');
        for (const w of r.perRowWarnings) {
          const id = w.observationVariableDbId
            ? literal` var=\`${w.observationVariableDbId}\``
            : '';
          const unit = w.observationUnitDbId ? literal` unit=\`${w.observationUnitDbId}\`` : '';
          lines.push(`- row ${w.rowIndex}:${id}${unit} — ${prose(w.warning)}`);
        }
      }
    } else {
      const r = output.result;
      if (r.failure) {
        const f = r.failure;
        const outcome = { not_sent: 'not sent', rejected: 'failed', unconfirmed: 'not confirmed' }[
          f.outcome
        ];
        lines.push(
          `# Partial apply · ${f.method === 'POST' ? 'PUT' : 'POST'} succeeded · ${f.method} ${outcome}`,
          `- ${f.method} row indexes [${f.rowIndexes.join(', ')}] · outcome ${f.outcome} · code ${f.code}${f.reason ? ` · ${prose(f.reason)}` : ''}${f.status ? ` · HTTP ${f.status}` : ''}${f.networkCode ? ` · ${prose(f.networkCode)}` : ''}`,
        );
        if (f.upstreamMessage) lines.push(`- ${prose(f.upstreamMessage)}`);
        if (f.retryAfter !== undefined) lines.push(`- Retry after ${f.retryAfter} s`);
        lines.push(`- ${prose(f.recovery)} Do not replay the successful method.`, '');
      }
      lines.push(
        `# Apply · study ${code(r.studyDbId)}${r.studyName ? ` (${prose(r.studyName)})` : ''} — ${code(output.alias)}`,
      );
      lines.push('');
      for (const s of r.succeeded ?? []) {
        lines.push(
          `- ${s.method} succeeded: ${s.sent} sent, ${s.returned} returned by the server${s.note ? `. ${prose(s.note)}` : ''}`,
        );
        if (s.upstreamMessage)
          lines.push(`- ${s.method} server message: ${prose(s.upstreamMessage)}`);
      }
      // A bare 0 would read as "nothing was written".
      const count = (method: 'POST' | 'PUT', listed: number) => {
        const sent = r.succeeded?.find((s) => s.method === method)?.sent ?? 0;
        if (listed < sent) return `${listed} listed of ${sent} sent, see ${method} above`;
        return r.failure?.method === method ? `none confirmed, see ${method} above` : listed;
      };
      lines.push(`- posted: ${count('POST', r.posted.length)}`);
      lines.push(`- updated: ${count('PUT', r.updated.length)}`);
      lines.push(`- studyObservationCount: ${r.studyObservationCount ?? '—'}`);
      lines.push(literal`- latestObservationTimestamp: ${r.latestObservationTimestamp ?? '—'}`);
      lines.push('- mode: apply');
      if (r.posted.length > 0) {
        lines.push('');
        lines.push('## Rows returned by POST');
        for (const p of r.posted) {
          const parts: string[] = [];
          if (p.observationDbId) parts.push(literal`id=\`${p.observationDbId}\``);
          if (p.observationVariableDbId) parts.push(literal`var=${p.observationVariableDbId}`);
          if (p.observationUnitDbId) parts.push(literal`unit=${p.observationUnitDbId}`);
          if (p.value !== undefined) parts.push(literal`value=${p.value}`);
          lines.push(`- ${parts.join(' · ') || '_(server returned no fields)_'}`);
        }
      }
      if (r.updated.length > 0) {
        lines.push('');
        lines.push('## Updated');
        for (const u of r.updated) {
          const parts: string[] = [literal`id=\`${u.observationDbId}\``];
          if (u.observationVariableDbId) parts.push(literal`var=${u.observationVariableDbId}`);
          if (u.observationUnitDbId) parts.push(literal`unit=${u.observationUnitDbId}`);
          if (u.value !== undefined) parts.push(literal`value=${u.value}`);
          lines.push(`- ${parts.join(' · ')}`);
        }
      }
      if (r.perRowWarnings.length > 0) {
        lines.push('');
        lines.push('## Per-row warnings');
        for (const w of r.perRowWarnings) {
          const id = w.observationVariableDbId
            ? literal` var=\`${w.observationVariableDbId}\``
            : '';
          const unit = w.observationUnitDbId ? literal` unit=\`${w.observationUnitDbId}\`` : '';
          lines.push(`- row ${w.rowIndex}:${id}${unit} — ${prose(w.warning)}`);
        }
      }
      if (r.warnings && r.warnings.length > 0) {
        lines.push('');
        lines.push('## Warnings');
        for (const w of r.warnings) {
          lines.push(literal`- ${w}`);
        }
      }
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/**
 * Reads and deletes the consent record named by this round's `requestState`,
 * so a record confirms at most one call. `ctx.state` has no atomic take, so
 * concurrent retries carrying the same id can each read it before the delete
 * lands — the guarantee covers a sequential replay only.
 */
async function redeemConsent(ctx: Context): Promise<ConsentRecord | null> {
  const id = ctx.inputs.state<unknown>();
  if (typeof id !== 'string' || !UUID_PATTERN.test(id)) return null;
  const key = `${CONSENT_KEY_PREFIX}${id}`;
  const record = await ctx.state.get(key, ConsentRecordSchema);
  if (record) await ctx.state.delete(key);
  return record;
}

function hashRows(rows: z.infer<typeof ObservationRowSchema>[]): string {
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

async function fetchStudyExistence(
  studyDbId: string,
  connection: RegisteredServer,
  client: BrapiClient,
  ctx: Context,
  profile: CapabilityProfile,
): Promise<
  | { exists: true; studyDbId: string; studyName?: string }
  | { exists: false }
  | { exists: 'unknown' }
> {
  try {
    const study = await lookupRecord({
      client,
      connection,
      ctx,
      profile,
      noun: 'studies',
      id: studyDbId,
      preflight: true,
    });
    if (!study) return { exists: false };
    const name = study.studyName;
    return {
      exists: true,
      studyDbId: String(study.studyDbId),
      ...(typeof name === 'string' && name.length > 0 && { studyName: name }),
    };
  } catch (err) {
    if (err instanceof McpError && err.data?.reason === RECORD_LOOKUP_INCONCLUSIVE.reason)
      return { exists: 'unknown' };
    throw err;
  }
}

/**
 * Post-write study total, omitted with a warning when the server can't scope
 * `/observations` to the study or the probe fails, so the server-wide total is
 * never reported as the study's. Caller cancellation propagates.
 */
async function fetchStudyObservationCount(
  studyDbId: string,
  connection: RegisteredServer,
  dialect: BrapiDialect,
  warnings: string[],
  client: BrapiClient,
  ctx: Context,
): Promise<number | undefined> {
  try {
    return await fetchValidatedScopedCount({
      client,
      connection,
      ctx,
      dialect,
      label: 'studyObservationCount',
      path: '/observations',
      scopeDescription: 'study filter',
      scopeFilter: { studyDbIds: [studyDbId] },
      service: 'observations',
      warnings,
    });
  } catch (err) {
    if (ctx.signal.aborted) throw requestCancelled('Study observation count cancelled by caller.');
    warnings.push(
      `studyObservationCount probe failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }
}

function buildPutBody(
  rows: z.infer<typeof ObservationRowSchema>[],
  studyDbId: string,
): Record<string, unknown> {
  const map: Record<string, unknown> = Object.create(null);
  for (const row of rows) {
    if (!row.observationDbId) continue;
    map[row.observationDbId] = { ...row, studyDbId };
  }
  return map;
}

function pickLatestTimestamp(rows: z.infer<typeof ObservationRowSchema>[]): string | undefined {
  let best: string | undefined;
  for (const row of rows) {
    if (typeof row.observationTimeStamp !== 'string') continue;
    if (!best || row.observationTimeStamp > best) best = row.observationTimeStamp;
  }
  return best;
}

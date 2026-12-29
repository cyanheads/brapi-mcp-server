/**
 * @fileoverview `brapi_dataframe_describe` — list dataframes (or describe one)
 * with column schema, row count, and originating-source provenance.
 * Auto-registered spillover dataframes (`df_<uuid>`) carry full provenance
 * (originating tool, baseUrl, query, expiry); user-derived dataframes
 * created via `brapi_dataframe_query({ registerAs })` only show structural info.
 *
 * Start here after a find_* tool spillover — the dataframe handle on the
 * find result and `brapi_dataframe_describe` together orient you to schema +
 * provenance before you write the first SQL query.
 *
 * @module mcp-server/tools/definitions/brapi-dataframe-describe.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { config } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getCanvasBridge } from '@/services/canvas-bridge/index.js';
import { joinWithinBudget, MAX_LIST_LINE, NonBlankString } from '../shared/find-helpers.js';
import { literal } from '../shared/markdown-literals.js';

const ColumnSchema = z.object({
  name: z.string().describe('Column name.'),
  type: z.string().describe('SQL column type (VARCHAR, INTEGER, DOUBLE, BOOLEAN, etc.).'),
  nullable: z.boolean().optional().describe('True when NULL values are allowed.'),
});

const ProvenanceSchema = z.object({
  source: z
    .string()
    .describe('Tool/operation that produced the dataframe (e.g. find_observations).'),
  baseUrl: z.string().describe('BrAPI base URL the rows were pulled from.'),
  query: z.unknown().describe('Original filter map / search body.'),
  createdAt: z.string().describe('ISO 8601 dataframe creation time.'),
  expiresAt: z.string().describe('ISO 8601 expiry — when the dataframe metadata will be evicted.'),
});

const DescribedTableSchema = z.object({
  name: z.string().describe('Dataframe name. Use this in SQL queries.'),
  rowCount: z.number().int().nonnegative().describe('Rows currently registered.'),
  columns: z
    .array(ColumnSchema.describe('Column declaration.'))
    .describe('Schema in declaration order.'),
  approxSizeBytes: z.number().int().nonnegative().optional().describe('Approximate size in bytes.'),
  provenance: ProvenanceSchema.optional().describe(
    'Originating-source provenance — present only for auto-registered dataframes (`df_*`).',
  ),
});

const OutputSchema = z.object({
  tables: z
    .array(DescribedTableSchema.describe('Dataframe description.'))
    .describe('All described dataframes.'),
});

const InputSchema = z.object({
  dataframe: NonBlankString.optional().describe(
    'When set, return only the named dataframe. Omit to list all dataframes.',
  ),
});

export const brapiDataframeDescribe = tool('brapi_dataframe_describe', {
  description:
    'Start here after a spillover. Lists dataframes (or describes one) with columns, row counts, and originating-source provenance. The dataframe name appears inline on every find_* response that spilled (`result.dataframe.tableName`) — pass it as `dataframe` to inspect schema and provenance before writing the first brapi_dataframe_query. On a shared HTTP endpoint without per-caller auth, listing without a name is available only where each MCP session has its own workspace, and never to a request without a session; pass a known name instead.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  errors: [
    {
      reason: 'list_all_disabled_on_shared_http',
      code: JsonRpcErrorCode.Forbidden,
      when: "Listing was requested on a shared HTTP endpoint without per-caller auth, from a request with no session-scoped workspace — the listing would expose other clients' dataframes, since those requests all share one tenant workspace",
      recovery:
        'Pass `dataframe` with a specific name — either from a prior find_* spillover result (`result.dataframe.tableName`) or one you registered via `brapi_dataframe_query` with `registerAs`. Listing all dataframes is not available to this request.',
    },
  ] as const,
  input: InputSchema,
  output: OutputSchema,

  async handler(input, ctx) {
    const bridge = getCanvasBridge();
    // A session-scoped canvas holds only this session's dataframes, so listing
    // it is safe; a session-less request (or isolation off) resolves the
    // tenant-wide canvas every shared-tenant caller writes to.
    if (
      input.dataframe === undefined &&
      ctx.tenantId === 'default' &&
      config.mcpTransportType === 'http' &&
      !bridge.isSessionScoped(ctx)
    ) {
      throw ctx.fail('list_all_disabled_on_shared_http');
    }
    const describeOpts: { tableName?: string } = {};
    if (input.dataframe !== undefined) describeOpts.tableName = input.dataframe;
    const tables = await bridge.describe(ctx, describeOpts);
    return { tables };
  },

  format: (result) => [{ type: 'text', text: renderDescribe(result.tables) }],
});

function renderDescribe(tables: z.infer<typeof DescribedTableSchema>[]): string {
  const lines: string[] = [];
  lines.push(literal`# ${tables.length} dataframe(s)`);
  if (tables.length === 0) {
    lines.push('');
    lines.push(
      '_No dataframes. Run a find_* tool whose results[] holds fewer rows than it matched, or use brapi_dataframe_query with `registerAs` to materialize one._',
    );
    return lines.join('\n');
  }
  for (const table of tables) {
    lines.push('');
    lines.push(literal`## \`${table.name}\``);
    lines.push(literal`- rowCount: ${table.rowCount}`);
    if (table.approxSizeBytes !== undefined) {
      lines.push(literal`- approxSizeBytes: ${table.approxSizeBytes}`);
    }
    lines.push(literal`- columns: ${table.columns.length}`);
    // Width-aware budget on the per-column listing: a normal find_* dataframe
    // (~18 columns) renders every column with its type, while a wide genotype
    // matrix (one column per variant, up to hundreds of thousands) caps instead
    // of emitting a line per variant into content[]. Safe to omit here because
    // the full column set stays retrievable — brapi_dataframe_query renders it
    // uncapped via `SELECT * FROM <table> LIMIT 0`, and the complete schema is
    // in structuredContent.tables[].columns regardless of what this renders.
    const { omitted } = joinWithinBudget(
      table.columns.map((col) => col.name),
      MAX_LIST_LINE,
    );
    const shownCount = table.columns.length - omitted;
    for (const col of table.columns.slice(0, shownCount)) {
      const nullable = col.nullable === undefined ? '' : ` (nullable: ${col.nullable})`;
      lines.push(literal`  - ${col.name}: ${col.type}${nullable}`);
    }
    if (omitted > 0) {
      lines.push(
        `  - …+${omitted} more column(s) not shown — list all columns via brapi_dataframe_query: \`SELECT * FROM ${table.name} LIMIT 0\``,
      );
    }
    if (table.provenance) {
      lines.push('- provenance:');
      lines.push(literal`  - source: ${table.provenance.source}`);
      lines.push(literal`  - baseUrl: ${table.provenance.baseUrl}`);
      lines.push(literal`  - createdAt: ${table.provenance.createdAt}`);
      lines.push(literal`  - expiresAt: ${table.provenance.expiresAt}`);
      lines.push(literal`  - query: \`${JSON.stringify(table.provenance.query)}\``);
    }
  }
  return lines.join('\n');
}

/**
 * @fileoverview Optional text handling for tools that change local state.
 * @module mcp-server/tools/shared/omit-empty-text
 */

/** Preserve whitespace for validation and apply defaults only to exact empty strings. */
export function omitEmptyText(value: unknown): unknown {
  return value === '' ? undefined : value;
}

/**
 * @fileoverview Numeric summaries shared by phenotype cells and per-study statistics.
 * @module mcp-server/tools/shared/observation-statistics
 */

/** A nonempty set of finite measurements has a finite mean even when its sum overflows. */
export function mean(values: readonly number[]): number {
  const sum = values.reduce((total, n) => total + n, 0);
  if (Number.isFinite(sum)) return sum / values.length;
  const scale = values.reduce((max, n) => Math.max(max, Math.abs(n)), 0);
  const scaled = values.reduce((total, n) => total + n / scale, 0);
  return (scaled / values.length) * scale;
}

/** Expects a nonempty, ascending sequence of finite measurements. */
export function median(sorted: readonly number[]): number {
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid];
  if (hi === undefined) throw new Error('median of empty array');
  return sorted.length % 2 ? hi : mean(sorted.slice(mid - 1, mid + 1));
}

/**
 * @fileoverview Compare display names locally and build broader SGN candidates.
 * @module mcp-server/tools/shared/name-match
 */

const separator = /[\s_\p{Dash_Punctuation}]/u;
const number = /\p{Nd}/u;
const letter = /\p{L}/u;

function fold(value: string, candidate = false): string {
  let result = '';
  let separated = false;
  let previous = '';
  // Strip existing marks before decomposition so comparison never pays to
  // reorder marks it discards. Decomposition also exposes composed accents.
  for (const char of value.toLowerCase().replace(/\p{M}/gu, '').normalize('NFD')) {
    if (/\p{M}/u.test(char)) continue;
    if (separator.test(char)) {
      separated = true;
      continue;
    }
    if (candidate) {
      if (
        previous &&
        (separated ||
          (letter.test(previous) && number.test(char)) ||
          (number.test(previous) && letter.test(char)))
      )
        result += '%';
    } else if (separated && number.test(previous) && number.test(char)) result += ' ';
    result += char;
    previous = char;
    separated = false;
  }
  return result;
}

/** Keep a boundary between numeric groups. A query made only of separators never matches everything. */
export function nameKey(value: string): string {
  return fold(value);
}

/** A candidate always includes literal data. The local comparison decides membership. */
export function sgnNamePattern(value: string): string | undefined {
  if (value.includes('%')) return;
  const pattern = fold(value, true);
  if (pattern) return `%${pattern}%`;
  return;
}

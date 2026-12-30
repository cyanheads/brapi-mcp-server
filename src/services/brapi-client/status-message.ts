/**
 * @fileoverview The explanations a BrAPI server gives in `metadata.status`, minus any that carry a credential.
 * @module services/brapi-client/status-message
 */
import { z } from '@cyanheads/mcp-ts-core';
import type { ResolvedAuth } from './types.js';

const Status = z.object({ message: z.string().trim().min(1) });
const Envelope = z.object({
  metadata: z.object({
    status: z.union([z.array(z.unknown()), Status.transform((item) => [item])]),
  }),
});

const LABEL =
  '(?:passw(?:or)?d|passphrase|secret|token|credentials?|authorization|cookie|jwt|session[-_ ]?id|(?:api|access|private)[-_ ]?key)';

/**
 * Each pattern needs a value beside the label, so "Invalid page token" stays readable.
 * A value has no known end, which is why the whole message goes.
 */
const CREDENTIAL = [
  // password: x, accessToken=x, {"token":"x"}
  new RegExp(`${LABEL}["'\`]?\\s*[:=]\\s*\\S`, 'i'),
  // password "x y z"
  new RegExp(`${LABEL}\\s+["'\`‘“]`, 'i'),
  // password hunter42, credential you sent hunter42
  new RegExp(`${LABEL}(?:\\s+[a-z]+){0,2}\\s+(?=\\S*\\d)(?=\\S*[a-z])[\\w+/=.~-]{6,}`, 'i'),
  /\bbearer\s+(?!(?:token|auth\w*|scheme|credentials?|is|was|must|or|and|not)\b)\S/i,
  // Basic aGk6aGk=, not "basic filters"
  /\b[Bb]asic\s+[\w+/-]*(?:[\d=]|[a-z][A-Z])/,
  /\beyJ[\w-]{5}/,
  // https://user:x@host
  /:\/\/[^\s/?#]*@/,
  /<[!/?a-z]/i,
];

/** The request's own login in the forms a server could repeat it. */
function loginForms(headers: RequestInit['headers']): string[] {
  return Object.entries(headers ?? {}).flatMap(([name, value]) => {
    if (name === 'Accept' || name === 'Content-Type' || typeof value !== 'string') return [];
    const login = value.replace(/^(?:Basic|Bearer) /i, '');
    const secrets = /^Basic /i.test(value)
      ? [
          login,
          Buffer.from(login, 'base64')
            .toString()
            .replace(/^[^:]*:/, ''),
        ]
      : [login];
    return secrets
      .filter(Boolean)
      .flatMap((secret) => [
        secret,
        encodeURIComponent(secret),
        Buffer.from(secret).toString('base64').replace(/=+$/, ''),
      ]);
  });
}

/**
 * The `ERROR` statuses a server sent with a success answer, `undefined` when
 * there are none. `message` is absent when none of them can be shown.
 */
export function reportedErrors(
  metadata: unknown,
  login: ResolvedAuth | undefined,
): { message: string | undefined } | undefined {
  const status = (metadata as { status?: unknown } | null | undefined)?.status;
  // SGN also writes the type in lowercase.
  const errors = (Array.isArray(status) ? status : [status]).filter(
    (entry: { messageType?: unknown } | null) =>
      String(entry?.messageType).toUpperCase() === 'ERROR',
  );
  if (errors.length === 0) return;
  return {
    message: statusMessage(
      JSON.stringify({ metadata: { status: errors } }),
      login && { [login.headerName]: login.headerValue },
    ),
  };
}

/** Only string messages are eligible, regardless of the provider's messageType. */
export function statusMessage(body: unknown, headers: RequestInit['headers']): string | undefined {
  if (typeof body !== 'string') return;
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  const parsed = Envelope.safeParse(raw);
  if (!parsed.success) return;
  const login = loginForms(headers);
  const messages = parsed.data.metadata.status.flatMap((entry) => {
    const result = Status.safeParse(entry);
    if (!result.success) return [];
    const { message } = result.data;
    if (login.some((form) => message.includes(form))) return [];
    if (CREDENTIAL.some((pattern) => pattern.test(message))) return [];
    return [message.replace(/https?:\/\/\S*/gi, (url) => url.replace(/[?#].*$/, ''))];
  });
  return messages.length ? messages.join('\n') : undefined;
}

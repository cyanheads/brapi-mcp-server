/**
 * @fileoverview Which BrAPI status messages a caller may read, and what is withheld.
 * @module tests/services/status-message.test
 */
import { describe, expect, it } from 'vitest';
import { reportedErrors, statusMessage } from '@/services/brapi-client/status-message.js';

const body = (...messages: unknown[]) =>
  JSON.stringify({ metadata: { status: messages.map((message) => ({ message })) } });
const read = (message: string, headers: Record<string, string> = {}) =>
  statusMessage(body(message), headers);

describe('statusMessage', () => {
  it('checks a single status object for explicit errors and filters its message', () => {
    const status = { message: 'Try later' };
    expect(statusMessage(JSON.stringify({ metadata: { status } }), {})).toBe('Try later');
    expect(reportedErrors({ status }, undefined)).toBeUndefined();
    expect(reportedErrors({ status: { ...status, messageType: 'error' } }, undefined)).toEqual({
      message: 'Try later',
    });
    const unsafe = { message: 'token=hidden', messageType: 'ERROR' };
    expect(statusMessage(JSON.stringify({ metadata: { status: unsafe } }), {})).toBeUndefined();
    expect(reportedErrors({ status: unsafe }, undefined)).toEqual({ message: undefined });
  });

  it.each([
    'Duplicate key value violates unique constraint',
    'Unknown foreign key observationUnitDbId',
    'The germplasmDbId key must be defined for each row.',
    'Trial at position 3 is invalid because additionalInfo value with key: notes must not exceed length of 255.',
    'Only basic filters are supported',
    'Basic authentication is required',
    'A Bearer token is required',
    'Invalid page token',
    'Token Endpoint is required.',
    'Password is required.',
    'The passwords entered do not match. Please try again.',
    'Grant Type Not Supported. Valid grant type: password',
    'Parameter client_id not supported. Please use a username and password.',
    "Parameter 'token' is unknown",
    'Your token has expired',
    'You must login and have permission to access this BrAPI call.',
    'Authorization failed for this crop',
    'Expected plot count < 5 or > 10',
    'Contact admin@example.org for access',
    'See https://brapi.org/specification for the accepted filters',
  ])('keeps an ordinary sentence: %s', (message) => {
    expect(read(message, { Authorization: 'Bearer synthetic-login-1' })).toBe(message);
  });

  it('keeps a documentation link without its query string or fragment', () => {
    expect(read('See https://brapi.org/docs?user=casey#studies for the filters')).toBe(
      'See https://brapi.org/docs for the filters',
    );
  });

  it.each([
    ['a bearer value', 'Rejected Bearer hidden'],
    ['a basic value', 'Rejected Basic aGlkZGVuOmhpZGRlbg=='],
    ['a labeled value', 'password: hidden'],
    ['a label inside a name', 'accessToken=hidden'],
    ['a label with a separator in its name', 'client_secret = hidden'],
    ['an API key label', 'api-key: hidden'],
    ['a session label', 'sessionId=hidden'],
    ['a quoted label', '{"token":"hidden"}'],
    ['a cookie', 'Cookie: sgn_session_id=hidden'],
    ['a quoted value of several words', 'Invalid password "hidden horse battery"'],
    ['a value after its label', 'Invalid password hidden333 for user bob'],
    ['a value two words after its label', 'The credential you sent hidden333 was refused'],
    ['a JWT', 'Expired: eyJhbGciOiJIUzI1NiJ9.hidden.hidden'],
    ['a login in a link', 'Moved to https://bob:hidden@example.org/brapi'],
    ['a credential in a link', 'Moved to https://example.org/brapi?access_token=hidden'],
    ['markup', '<html>hidden</html>'],
  ])('withholds a message with %s', (_, message) => {
    expect(read(message)).toBeUndefined();
  });

  it.each([
    ['as sent', 'Rejected synthetic login/1 for this crop'],
    ['URL-encoded', 'No route /studies/synthetic%20login%2F1'],
    ['in base64', `Rejected ${btoa('synthetic login/1')} for this crop`],
  ])("withholds a message with the request's own login %s", (_, message) => {
    expect(read(message, { Authorization: 'Bearer synthetic login/1' })).toBeUndefined();
    expect(read(message, { 'X-Auth': 'synthetic login/1' })).toBeUndefined();
  });

  it("withholds the user name and password behind the request's Basic login", () => {
    const headers = { Authorization: `Basic ${btoa('bob:correct-horse')}` };
    expect(read('User bob sent correct-horse', headers)).toBeUndefined();
    expect(read('User bob is not allowed here', headers)).toBe('User bob is not allowed here');
  });

  it('withholds only the entry that carries a credential', () => {
    expect(
      statusMessage(body('First', 'token=hidden', null, 4, '  ', 'Invalid page token'), {}),
    ).toBe('First\nInvalid page token');
  });

  it.each([
    ['repeated links', 'https://a'],
    ['repeated labels', 'token '],
    ['a label before spaces', `token${' '.repeat(40)}`],
    ['repeated quotes', `password "`],
    ['repeated schemes', 'Basic a'],
    ['repeated openers', '://'],
    ['line breaks', 'token  \r\n'],
  ])(
    'reads %s in linear time',
    (_, unit) => {
      const cost = (size: number) => {
        const text = body(unit.repeat(Math.ceil(size / unit.length)));
        let least = Number.POSITIVE_INFINITY;
        for (let run = 0; run < 5; run++) {
          const from = process.threadCpuUsage();
          for (let i = 0; i < 4; i++) statusMessage(text, { Authorization: 'Bearer synthetic' });
          const used = process.threadCpuUsage(from);
          least = Math.min(least, used.user + used.system);
        }
        return least;
      };
      let growth = Number.POSITIVE_INFINITY;
      for (let pair = 0; pair < 3; pair++) {
        const small = Math.max(cost(1000), 20);
        growth = Math.min(growth, cost(64_000) / small);
      }
      expect(growth).toBeLessThan(256);
    },
    0,
  );
});

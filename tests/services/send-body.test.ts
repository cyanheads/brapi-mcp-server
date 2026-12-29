/**
 * @fileoverview Where a request body and its login may travel when a server redirects a write.
 * @module tests/services/send-body.test
 */
import { createServer, type IncomingHttpHeaders } from 'node:http';
import {
  type AddressInfo,
  createServer as createSocketServer,
  type Server as SocketServer,
} from 'node:net';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type SendBodyOptions, sendBody } from '@/services/brapi-client/send-body.js';

interface Hit {
  body: string;
  headers: IncomingHttpHeaders;
  method: string;
  path: string;
}

const BODY = '[{"value":"é"}]';

describe('sendBody', () => {
  const servers: SocketServer[] = [];
  let home: string;
  let away: string;
  let homeHits: Hit[];
  let awayHits: Hit[];
  /** Answer for a home path: a status and, for a redirect, its target. */
  let answers: Record<string, [status: number, location?: string]>;

  async function listen(hits: Hit[], answer: (path: string) => [number, string?]) {
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const path = req.url ?? '';
        hits.push({ method: req.method ?? '', path, headers: req.headers, body });
        const [status, location] = answer(path);
        res.writeHead(status, location ? { Location: location } : {}).end('{}');
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  beforeEach(async () => {
    homeHits = [];
    awayHits = [];
    answers = {};
    home = await listen(homeHits, (path) => answers[path] ?? [200]);
    away = await listen(awayHits, () => [200]);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
  });

  const send = (
    options: Partial<SendBodyOptions> = {},
    offHost: 'refuse' | 'without-login' = 'without-login',
  ) =>
    sendBody(
      `${home}/start`,
      5_000,
      createMockContext(),
      {
        method: 'POST',
        body: BODY,
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'synthetic' },
        ...options,
      },
      offHost,
    );

  it('states the body length in bytes instead of sending it chunked', async () => {
    await send();
    expect(homeHits).toHaveLength(1);
    expect(homeHits[0]?.body).toBe(BODY);
    expect(homeHits[0]?.headers['content-length']).toBe('16');
    expect(homeHits[0]?.headers['transfer-encoding']).toBeUndefined();
  });

  it.each([
    ['POST', 307],
    ['POST', 308],
    ['PUT', 301],
    ['PUT', 302],
    ['PUT', 307],
    ['PUT', 308],
  ] as const)(
    'sends a %s answered %i on to a path on the same host once',
    async (method, status) => {
      answers = { '/start': [status, '/moved'] };
      const response = await send({ method });
      expect(response.status).toBe(200);
      expect(homeHits.map((h) => [h.method, h.path, h.body])).toEqual([
        [method, '/start', BODY],
        [method, '/moved', BODY],
      ]);
      expect(homeHits[1]?.headers['x-api-key']).toBe('synthetic');
    },
  );

  it.each([301, 302, 303])('never repeats a POST answered %i', async (status) => {
    answers = { '/start': [status, '/moved'] };
    await expect(send()).rejects.toMatchObject({ data: { status } });
    expect(homeHits).toHaveLength(1);
  });

  it('sends the body to another host without the login', async () => {
    answers = { '/start': [308, `${away}/start`] };
    await send({ headers: { 'X-Api-Key': 'synthetic', Authorization: 'Bearer synthetic' } });
    expect(awayHits).toHaveLength(1);
    expect(awayHits[0]?.body).toBe(BODY);
    expect(JSON.stringify(awayHits[0]?.headers)).not.toContain('synthetic');
  });

  it('refuses another host without sending it anything, and keeps the target out of the error', async () => {
    answers = { '/start': [307, `${away}/start?ticket=synthetic`] };
    const error = await send({}, 'refuse').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({ data: { status: 307 } });
    expect(JSON.stringify([(error as McpError).message, (error as McpError).data])).not.toContain(
      'ticket',
    );
    expect(awayHits).toHaveLength(0);
  });

  it('gives up after five redirects', async () => {
    answers = { '/start': [307, '/start'] };
    await expect(send()).rejects.toMatchObject({ data: { status: 307 } });
    expect(homeHits).toHaveLength(6);
  });

  describe('whether the body left', () => {
    /** A port that hangs up: before it reads anything, or once the first bytes arrive. */
    async function hangUp(when: 'connection' | 'data') {
      const server = createSocketServer((socket) => {
        socket.on('error', () => undefined);
        if (when === 'connection') socket.destroy();
        else socket.once('data', () => socket.destroy());
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      return `127.0.0.1:${(server.address() as AddressInfo).port}`;
    }
    async function closedPort() {
      const server = createSocketServer();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      await new Promise((done) => server.close(done));
      return `127.0.0.1:${port}`;
    }
    const failure = async (url: string, options: Partial<SendBodyOptions> = {}) => {
      const error = await sendBody(
        url,
        2_000,
        createMockContext(),
        { method: 'POST', body: BODY, ...options },
        'without-login',
      ).catch((e: unknown) => e);
      if (!(error instanceof McpError)) throw new Error('Expected the request to fail');
      return error;
    };

    it.each([
      ['a refused connection', async () => `http://${await closedPort()}/`],
      ['a refused TLS connection', async () => `https://${await closedPort()}/`],
      ['a server that does not speak TLS', async () => home.replace('http:', 'https:')],
      ['a TLS handshake cut short', async () => `https://${await hangUp('data')}/`],
    ])('says nothing was sent after %s', async (_label, url) => {
      expect((await failure(await url())).data).toMatchObject({ sent: false });
      expect(homeHits).toHaveLength(0);
    });

    it.each(['connection', 'data'] as const)(
      'leaves it open when the server hangs up on %s',
      async (when) => {
        const { data } = await failure(`http://${await hangUp(when)}/`);
        expect(data).not.toHaveProperty('sent');
      },
    );

    it('leaves it open for a request the server answered with an error', async () => {
      answers = { '/start': [503] };
      expect((await failure(`${home}/start`)).data).not.toHaveProperty('sent');
    });

    it('says nothing was sent when a 307 names an address that refuses the connection', async () => {
      answers = { '/start': [307, `http://${await closedPort()}/`] };
      expect((await failure(`${home}/start`)).data).toMatchObject({ sent: false });
      expect(homeHits).toHaveLength(1);
    });
  });

  describe('under the private-address guard', () => {
    const ORIGIN = 'http://8.8.8.8';
    /** One scripted answer per request, which reads the body as a server does; nothing leaves the process. */
    function script(...answers: (Response | Error)[]) {
      const network = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const answer = answers.shift();
        if (answer instanceof Error) throw answer;
        await new Response(init?.body).arrayBuffer();
        return answer;
      });
      vi.stubGlobal('fetch', network);
      return network;
    }
    const guarded = (offHost: 'refuse' | 'without-login' = 'refuse') =>
      sendBody(
        `${ORIGIN}/start`,
        5_000,
        createMockContext(),
        {
          method: 'POST',
          body: BODY,
          headers: { Authorization: 'Bearer synthetic' },
          rejectPrivateIPs: true,
        },
        offHost,
      );
    const redirect = (status: number, location: string) =>
      new Response(null, { status, headers: { Location: location } });

    it('keeps the login on the HTTPS address of the same host', async () => {
      const network = script(redirect(308, 'https://8.8.8.8/start'), new Response('{}'));
      await guarded();
      expect(network).toHaveBeenCalledTimes(2);
      expect(new Headers(network.mock.calls[1]?.[1]?.headers).get('authorization')).toBe(
        'Bearer synthetic',
      );
    });

    it('refuses a private target before anything is sent to it', async () => {
      const network = script(redirect(307, 'http://10.0.0.1/start'), new Response('{}'));
      await expect(guarded('without-login')).rejects.toMatchObject({
        data: { reason: 'private_address_blocked', sent: false },
      });
      expect(network).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['names a private address', [redirect(303, 'http://10.0.0.1/list')]],
      ['names an address that fails', [redirect(303, '/list'), new TypeError('refused')]],
    ])('never says nothing was sent when a 303 %s', async (_label, answers) => {
      script(...answers);
      const error = await guarded().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(McpError);
      expect((error as McpError).data).not.toHaveProperty('sent');
    });

    it('marks a response read by a later GET as redirected', async () => {
      const network = script(redirect(303, '/list'), new Response('{}'));
      const response = await guarded();
      expect(response.redirected).toBe(true);
      expect(network.mock.calls.map((c) => c[1]?.method)).toEqual(['POST', 'GET']);
    });
  });
});

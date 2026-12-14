/**
 * @fileoverview Startup tests for the entry point (`src/index.ts`). Boots the
 * real entry module in a child process from an empty working directory (no
 * `.env`) and checks that malformed configuration values fail behind the
 * framework's configuration banner — on stdio and HTTP — instead of crashing
 * at import with a raw stack.
 *
 * @module tests/index.test
 */

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ENTRY = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const BANNER = 'Configuration error — server failed to start';

interface Boot {
  code: number | null;
  stderr: string;
}

/** Start the entry point with only `env` (plus PATH/HOME) and collect its exit. */
function boot(cwd: string, env: Record<string, string>): Promise<Boot> {
  return new Promise((resolve, reject) => {
    const child = spawn('bun', [ENTRY], {
      cwd,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    child.stdin.end();
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    // A server that started instead of failing is stopped by its own PID.
    const guard = setTimeout(() => child.kill('SIGTERM'), 20_000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(guard);
      resolve({ code, stderr });
    });
  });
}

describe('entry point startup', () => {
  let cwd: string;

  beforeAll(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'brapi-startup-'));
  });

  afterAll(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it('announces the usage receiver only on opt-in and respects DO_NOT_TRACK', async () => {
    const optIn = { MCP_USAGE_REPORTING: 'true', XDG_CONFIG_HOME: cwd };
    const [unset, enabled, disabled] = await Promise.all([
      boot(cwd, { XDG_CONFIG_HOME: cwd }),
      boot(cwd, optIn),
      boot(cwd, { ...optIn, DO_NOT_TRACK: '1' }),
    ]);
    expect(unset.code).toBe(0);
    expect(unset.stderr).not.toContain('Usage reporting is on');
    expect(enabled.code).toBe(0);
    expect(enabled.stderr).toContain('https://telemetry.cyanheads.com/v1/reports');
    expect(disabled.code).toBe(0);
    expect(disabled.stderr).not.toContain('Usage reporting is on');
  });

  const cases: Array<{ name: string; value: string }> = [
    { name: 'BRAPI_LOAD_LIMIT', value: 'abc' },
    { name: 'BRAPI_CANVAS_MAX_ROWS', value: 'abc' },
    { name: 'BRAPI_ENABLE_WRITES', value: 'maybe' },
    { name: 'MCP_HTTP_PORT', value: 'invalid' },
  ];

  for (const transport of ['stdio', 'http'] as const) {
    for (const { name, value } of cases) {
      it(`${name}=${value} fails behind the configuration banner on ${transport}`, async () => {
        const { code, stderr } = await boot(cwd, {
          MCP_TRANSPORT_TYPE: transport,
          MCP_HTTP_HOST: '127.0.0.1',
          MCP_HTTP_PORT: '0',
          [name]: value,
        });

        expect(code).toBe(1);
        expect(stderr).toContain(BANNER);
        expect(stderr).toContain(name);
        expect(stderr).not.toMatch(/McpError:|^\s+at /m);
      }, 30_000);
    }
  }

  it('reports a canvas row cap above the canvas limit the same way', async () => {
    const { code, stderr } = await boot(cwd, {
      MCP_TRANSPORT_TYPE: 'stdio',
      BRAPI_CANVAS_MAX_ROWS: '20000',
    });

    expect(code).toBe(1);
    expect(stderr).toContain(BANNER);
    expect(stderr).toContain('BRAPI_CANVAS_MAX_ROWS');
  }, 30_000);
});

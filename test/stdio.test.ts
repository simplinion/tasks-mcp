import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));

// End-to-end over real stdio against a local HTTP stub. Needs `npm run build` first (CI does that).
describe.skipIf(!existsSync(entry))('stdio binary', () => {
  let http: ReturnType<typeof createServer>;
  let seenAuth = '';
  let url = '';

  beforeAll(async () => {
    http = createServer((req, res) => {
      seenAuth = String(req.headers.authorization ?? '');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify([{ id: 'p1', itemPrefix: 'PROJ', name: 'Demo', status: 'active' }]));
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => http.close(() => r())));

  it('serves tools over stdio and calls the API with the token', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env: { PATH: process.env.PATH ?? '', TASKS_API_URL: url, TASKS_API_TOKEN: 'stk_e2e' },
    });
    const client = new Client({ name: 'e2e', version: '0' });
    await client.connect(transport);
    try {
      const res = (await client.callTool({ name: 'list_projects', arguments: {} })) as { content: { text: string }[] };
      expect(JSON.parse(res.content[0]!.text)[0].prefix).toBe('PROJ');
      expect(seenAuth).toBe('Bearer stk_e2e');
    } finally {
      await client.close();
    }
  });

  it('exits with a hint when not configured', async () => {
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync(process.execPath, [entry], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('TASKS_API_TOKEN');
    expect(r.stdout).toBe('');
  });
});

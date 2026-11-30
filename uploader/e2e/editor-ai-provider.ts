import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { expect } from '@playwright/test';

interface Call {
  path: string; receivedAt: number; disconnected: boolean;
  payload: Record<string, unknown>; input: Record<string, unknown>;
  reply(content: string, status?: number): void;
}
export interface LocalProvider {
  origin: string; calls: Call[]; violations: string[];
  call(number: number): Promise<Call>;
  close(): Promise<void>;
}

// Only the model is simulated. Chromium opens a real cross-origin connection;
// keeping the HTTP response open lets the test observe progress and wire aborts.
export async function startProvider(studioOrigin: string): Promise<LocalProvider> {
  const calls: Call[] = [], violations: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.headers.origin !== studioOrigin || req.headers.cookie || req.headers.authorization || req.headers.referer ||
        !/^\/(?:first|second)\/v1\/chat\/completions$/.test(req.url ?? '')) {
      violations.push('Unexpected origin, credential, referrer or path'); res.writeHead(403).end(); return;
    }
    res.setHeader('Access-Control-Allow-Origin', studioOrigin);
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'POST');
      res.setHeader('Access-Control-Allow-Headers', 'content-type');
      res.writeHead(204).end(); return;
    }
    if (req.method !== 'POST') { violations.push('Unexpected method'); res.writeHead(405).end(); return; }
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = JSON.parse(Buffer.concat(chunks).toString());
      const input = JSON.parse(payload.messages.find((m: { role: string }) => m.role === 'user').content);
      const call: Call = { path: req.url!, receivedAt: Date.now(), disconnected: false, payload, input,
        reply(content, status = 200) {
          res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }));
        },
      };
      res.once('close', () => { call.disconnected = !res.writableEnded; });
      calls.push(call);
    } catch { violations.push('Malformed request'); res.writeHead(400).end(); }
  });
  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject);
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    origin: `http://127.0.0.1:${address.port}`, calls, violations,
    async call(number: number) {
      await expect.poll(() => calls.length, { message: `Local provider request ${number}` }).toBe(number);
      return calls[number - 1]!;
    },
    async close() {
      const closed = Promise.withResolvers<void>();
      server.close(error => error ? closed.reject(error) : closed.resolve());
      server.closeAllConnections();
      await closed.promise;
    },
  };
}

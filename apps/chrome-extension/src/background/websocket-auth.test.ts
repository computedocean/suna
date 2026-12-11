import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The API reads what this copy writes: one byte of drift is a bridge the API refuses.
test('the extension WebSocket credential rules equal the api-contract copy, byte for byte', () => {
  const extension = readFileSync(join(import.meta.dir, 'websocket-auth.ts'), 'utf8');
  const contract = readFileSync(join(import.meta.dir, '../../../../packages/api-contract/src/websocket-auth.ts'), 'utf8');
  expect(extension.length).toBeGreaterThan(1000);
  expect(extension).toBe(contract);
});

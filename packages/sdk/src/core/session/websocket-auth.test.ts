import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The API reads what this copy writes: one byte of drift is a socket the API refuses.
test('the SDK WebSocket credential rules equal the api-contract copy, byte for byte', () => {
  const sdk = readFileSync(join(import.meta.dir, 'websocket-auth.ts'), 'utf8');
  const contract = readFileSync(join(import.meta.dir, '../../../../api-contract/src/websocket-auth.ts'), 'utf8');
  expect(sdk.length).toBeGreaterThan(1000);
  expect(sdk).toBe(contract);
});

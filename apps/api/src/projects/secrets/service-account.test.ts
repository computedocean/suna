import { expect, test } from 'bun:test';
import { materializeSecretDelivery } from '../secrets';
import { resolveAppRuntimeEnvironment } from '../../apps/environment';
test('App-only credential reaches an App but never sandbox plaintext or broker handle', async () => {
  const row = { secretId: 'secret', identifier: 'APP_TOKEN', key: 'APP_TOKEN', value: 'synthetic-bearer', strategy: 'runtime' as const, consumer: 'connector' as const };
  expect(resolveAppRuntimeEnvironment({ secrets: { TOKEN: 'APP_TOKEN' }, availableSecrets: [row] }).env).toEqual({ TOKEN: 'synthetic-bearer' });
  for (const grantEnv of ['all' as const, ['APP_TOKEN']]) {
    const env: Record<string, string> = { APP_TOKEN: row.value };
    const delivered = await materializeSecretDelivery([row], env, { sessionId: 'session', grantEnv, unscopedGrantDeliversHandles: true, mintHandleFor: async () => { throw new Error('must not mint a handle'); } });
    expect(env).toEqual({});
    expect(delivered).toEqual([]);
  }
});

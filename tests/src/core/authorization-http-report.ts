const callers = ['person', 'my-kortix', 'named-agent', 'child', 'cron', 'service-account'];
const roles = ['owner', 'manager', 'member', 'none'];
const policies = ['allow', 'ask-approve', 'ask-deny', 'deny'];
const expected = callers.length * roles.length * policies.length;

interface Operation {
  id: string;
  exposure: string;
  family: string;
}
interface Verdict {
  operation: string;
  caller: string;
  personRole: string;
  policy: string;
  agentPolicyApplies: boolean;
  result: 'pass' | 'fail' | 'not-run';
}
interface Shard {
  inventory: Operation[];
  cases: Verdict[];
}

/** Combine only shards from a single run, never from a previous workspace tree. */
export function authorizationHttpReport(shards: Shard[], missingSuites: string[] = []) {
  const inventory = [...(shards[0]?.inventory ?? [])].sort((a, b) => a.id.localeCompare(b.id));
  if (!inventory.length && (shards.length > 0 || !missingSuites.length)) throw new Error('Authorization HTTP registry is empty');
  const inventoryKey = JSON.stringify(inventory);
  const registered = new Map(inventory.map(row => [row.id, row]));
  if (registered.size !== inventory.length) throw new Error('Duplicate registry operation');
  const cases: Verdict[] = [];
  const byOperation = new Map<string, Verdict[]>();
  for (const shard of shards) {
    if (JSON.stringify([...shard.inventory].sort((a, b) => a.id.localeCompare(b.id))) !== inventoryKey) {
      throw new Error('Authorization HTTP shards disagree on the registry');
    }
    const owned = new Set(shard.cases.map(row => row.operation));
    for (const id of owned) {
      if (!registered.has(id)) throw new Error(`Unknown authorization operation: ${id}`);
      if (byOperation.has(id)) throw new Error(`Duplicate authorization shard ownership: ${id}`);
      byOperation.set(id, []);
    }
    const keys = new Set<string>();
    for (const row of shard.cases) {
      const { operation, caller, personRole, policy, result, agentPolicyApplies } = row;
      if (!callers.includes(caller) || !roles.includes(personRole) || !policies.includes(policy) || !['pass', 'fail', 'not-run'].includes(result) || typeof agentPolicyApplies !== 'boolean') {
        throw new Error(`Invalid authorization verdict for ${operation}`);
      }
      const key = `${operation}/${caller}/${personRole}/${policy}`;
      if (keys.has(key)) throw new Error(`Duplicate authorization verdict: ${key}`);
      keys.add(key);
      const verdict = { operation, caller, personRole, policy, agentPolicyApplies, result };
      byOperation.get(operation)?.push(verdict);
      cases.push(verdict);
    }
  }
  const uncovered: string[] = [];
  const families = new Map<string, { registered: number; passed: number; failed: number; notRun: number }>();
  for (const { id, family } of inventory) {
    const tally = families.get(family) ?? { registered: 0, passed: 0, failed: 0, notRun: 0 };
    tally.registered++;
    const rows = byOperation.get(id) ?? [];
    if (rows.some(row => row.result === 'fail')) tally.failed++;
    else if (rows.length === expected && rows.every(row => row.result === 'pass')) tally.passed++;
    else tally.notRun++;
    if (!rows.length) uncovered.push(id);
    families.set(family, tally);
  }
  return { cases, inventory, families: Object.fromEntries(families), uncovered, missingSuites };
}

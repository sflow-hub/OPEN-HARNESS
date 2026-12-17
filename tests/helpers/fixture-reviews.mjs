import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Hermes hashes json.dumps(args, sort_keys=True). These fixtures use flat ASCII
// strings only. The operator preview redacts credential references.
export function assertFixtureReview(payload, expected) {
  assert.ok(expected, `Unexpected approval request for ${payload.tool || 'a command'}.`);
  assert.equal(payload.managedReview, true);
  assert.equal(payload.tool, expected.tool);
  const fields = Object.keys(expected.args).sort().map(key => `${JSON.stringify(key)}: ${JSON.stringify(expected.args[key])}`);
  const hash = createHash('sha256').update(`{${fields.join(', ')}}`).digest('hex');
  assert.equal(payload.argumentHash, hash, `Unexpected arguments for ${expected.tool}.`);
}

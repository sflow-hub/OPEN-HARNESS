import assert from 'node:assert/strict';
import test from 'node:test';
import { assertFixtureReview } from './helpers/fixture-reviews.mjs';

test('container fixtures accept only the expected managed tool and exact arguments', () => {
  const tool = 'mcp__open_harness__api_request';
  const args = { url: 'https://other.example.test/account', method: 'GET', credentialRef: 'COMPOSE_API_KEY' };
  // Digest from the Python policy, including the reference hidden by the preview.
  const payload = { managedReview: true, tool, argumentHash: 'f90e5a9f38160246d0713237b79f151ad2aace05741195abf942fa901519b998' };
  assertFixtureReview(payload, { tool, args });
  assert.throws(() => assertFixtureReview(payload, undefined));
  assert.throws(() => assertFixtureReview({ ...payload, managedReview: false }, { tool, args }));
  assert.throws(() => assertFixtureReview({ ...payload, tool: 'terminal' }, { tool, args }));
  assert.throws(() => assertFixtureReview(payload, { tool, args: { ...args, credentialRef: 'NOT_GRANTED' } }));
});

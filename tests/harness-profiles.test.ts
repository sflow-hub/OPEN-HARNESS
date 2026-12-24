import test from 'node:test';
import assert from 'node:assert/strict';
import { draftProfile, type AgentProfile } from '../lib/agent-profile';
import { HARNESS_CATALOG, isHarnessId } from '../lib/harness';
import { Store } from '../runtime/db';
import { Profiles, validateProfile } from '../runtime/profiles';

const agent = { id: 'atlas', name: 'Atlas', role: 'Assistant', description: '', tone: 0, instructions: 'Keep working.', memory: [] };

test('new and imported legacy agents select Hermes without changing their settings', () => {
  const draft = draftProfile(agent);
  assert.equal(draft.harness, 'hermes');
  const legacy = { ...draft } as Partial<AgentProfile>; delete legacy.harness;
  const imported = draftProfile({ ...agent, profile: legacy as AgentProfile });
  assert.equal(imported.harness, 'hermes');
  assert.deepEqual(imported.allowedTools, draft.allowedTools);
  assert.equal(validateProfile(legacy as AgentProfile).harness, 'hermes');
});

test('legacy stored profiles and run snapshots remain Hermes after an upgrade', () => {
  const store = new Store(':memory:');
  try {
    const profiles = new Profiles(store.db), saved = profiles.import(agent);
    const snapshot = profiles.snapshot('legacy-run', saved);
    const legacy = { ...saved } as Partial<AgentProfile>; delete legacy.harness;
    const legacySnapshot = { ...snapshot } as Partial<typeof snapshot>; delete legacySnapshot.harness;
    store.db.prepare('UPDATE agent_profiles SET json=? WHERE id=?').run(JSON.stringify(legacy), agent.id);
    store.db.prepare('UPDATE run_profiles SET json=? WHERE run_id=?').run(JSON.stringify(legacySnapshot), 'legacy-run');
    assert.equal(profiles.get(agent.id)?.harness, 'hermes');
    assert.equal(profiles.list()[0].harness, 'hermes');
    assert.equal(profiles.runSnapshot('legacy-run')?.harness, 'hermes');
    assert.equal(profiles.snapshot('new-run', legacy as AgentProfile).harness, 'hermes');
  } finally { store.db.close(); }
});

test('harness swaps persist by revision while active snapshots retain their original harness', () => {
  const store = new Store(':memory:');
  try {
    const profiles = new Profiles(store.db), original = profiles.import({ ...agent, profile: { ...draftProfile(agent), model: { inherit: false, provider: 'anthropic', model: 'claude-test', credentialRef: '', baseUrl: '' } } });
    profiles.snapshot('active-run', original);
    const claude = profiles.save({ ...original, harness: 'claude-code' });
    assert.equal(profiles.get(agent.id)?.harness, 'claude-code');
    assert.equal(claude.revision, original.revision + 1);
    assert.deepEqual(claude.allowedTools, original.allowedTools);
    assert.deepEqual(claude.model, original.model);
    assert.deepEqual(claude.prompt, original.prompt);
    assert.equal(profiles.runSnapshot('active-run')?.harness, 'hermes');
    assert.equal(profiles.snapshot('queued-run', profiles.get(agent.id)!).harness, 'claude-code');
    const codex = profiles.save({ ...claude, harness: 'codex', model: { ...claude.model, provider: 'openai', model: 'codex-test' } });
    assert.equal(profiles.get(agent.id)?.harness, 'codex');
    const restored = profiles.save({ ...codex, harness: 'hermes' });
    assert.deepEqual(restored.allowedTools, original.allowedTools);
    assert.throws(() => profiles.save({ ...claude, harness: 'hermes' }), /changed elsewhere/);
  } finally { store.db.close(); }
});

test('unsupported harness IDs and unsupported computer modes are rejected', () => {
  const draft = draftProfile(agent);
  assert.deepEqual(HARNESS_CATALOG.map(item => item.id), ['hermes', 'claude-code', 'codex']);
  for (const harness of ['', 'custom', '../codex', null, 1, {}]) {
    assert.equal(isHarnessId(harness), false);
    assert.throws(() => validateProfile({ ...draft, harness } as AgentProfile), /supported agent harness/);
  }
  for (const harness of ['claude-code', 'codex'] as const) {
    const selected = { ...draft, harness, model: { ...draft.model, inherit: false, provider: harness === 'claude-code' ? 'anthropic' : 'openai' } };
    assert.equal(isHarnessId(harness), true);
    assert.equal(validateProfile(selected).harness, harness);
    assert.throws(() => validateProfile({ ...selected, computer: { ...draft.computer, access: 'direct' } }), /isolated workspace/);
    assert.throws(() => validateProfile({ ...selected, computer: { ...draft.computer, desktop: 'virtual' } }), /desktop access turned off/);
    assert.throws(() => validateProfile({ ...selected, computer: { ...draft.computer, access: 'direct', desktop: 'existing' } }), /desktop access turned off/);
  }
});

test('harness model, connector, and tool requirements reject unsupported settings without widening access', () => {
  const draft = draftProfile(agent), connector = { id: 'test', name: 'test', command: 'test', args: [], secretRef: '', enabled: true };
  for (const harness of ['claude-code', 'codex'] as const) {
    assert.throws(() => validateProfile({ ...draft, harness }), /explicit .* model/);
    assert.throws(() => validateProfile({ ...draft, harness, model: { ...draft.model, inherit: false, provider: 'custom' } }), /explicit .* model/);
    const selected = { ...draft, harness, model: { ...draft.model, inherit: false, provider: harness === 'claude-code' ? 'anthropic' : 'openai' } };
    assert.throws(() => validateProfile({ ...selected, connectors: [connector] }), /Turn off these connections or choose Hermes/);
    assert.equal(validateProfile({ ...selected, connectors: [{ ...connector, enabled: false }] }).connectors[0].enabled, false);
    if (harness === 'codex') for (const tool of ['terminal', 'read_file', 'write_file', 'patch', 'search_files']) {
      const restricted = { ...selected, allowedTools: selected.allowedTools.filter(id => id !== tool) };
      assert.throws(() => validateProfile(restricted), /Codex requires/);
      assert.equal(restricted.allowedTools.includes(tool), false);
    }
    else assert.deepEqual(validateProfile({ ...selected, allowedTools: [] }).allowedTools, ['mcp__open_harness__task']);
  }
});

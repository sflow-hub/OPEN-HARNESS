export const HARNESS_CATALOG = [
  { id: 'hermes', name: 'Hermes', description: 'General-purpose agents with tools, memory, skills, and computer access.' },
  { id: 'claude-code', name: 'Claude Code', description: 'Anthropic’s coding harness for work in an isolated workspace.' },
  { id: 'codex', name: 'Codex', description: 'OpenAI’s coding harness for work in an isolated workspace.' },
] as const;

export type HarnessId = typeof HARNESS_CATALOG[number]['id'];
export const DEFAULT_HARNESS: HarnessId = 'hermes';
export function isHarnessId(value: unknown): value is HarnessId { return HARNESS_CATALOG.some(harness => harness.id === value); }
export type HarnessInstallation = {
  harness: HarnessId;
  state: 'not-installed' | 'queued' | 'installing' | 'ready' | 'failed';
  detail: string;
  updatedAt: string;
};

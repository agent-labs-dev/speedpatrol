import { describe, expect, it } from 'vitest';
import { cliPreset } from './agents.js';

describe('cliPreset', () => {
  it('sets approval_policy=never on codex roles while keeping sandbox restrictions', () => {
    const optimizer = cliPreset('codex', 'optimizer');
    expect(optimizer).toContain('--sandbox workspace-write');
    expect(optimizer).toContain('-c approval_policy=never');

    for (const role of ['scout', 'analyst'] as const) {
      const command = cliPreset('codex', role);
      expect(command).toContain('--sandbox read-only');
      expect(command).toContain('-c approval_policy=never');
    }
  });
});

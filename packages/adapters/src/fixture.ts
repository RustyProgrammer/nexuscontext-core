import type { AgentAdapter, AgentResult, Profile, Receipt } from '../../core/src/types.ts';

/** Deterministic offline test adapter. Does not simulate a successful real AI invocation. */
export class FixtureAdapter implements AgentAdapter {
  readonly id = 'fixture';
  readonly capabilities = { execution: false, streaming: false, resume: false, costReporting: true };
  async invoke(input: { receipt: Receipt; profile: Profile; signal: AbortSignal }): Promise<AgentResult> {
    input.signal.throwIfAborted();
    return {
      text: `[OFFLINE FIXTURE — no model called] ${input.profile.label}: received ${input.receipt.atoms.length} context records; digest ${input.receipt.promptSha256}.`,
      proposedChanges: [], usage: { costUsd: 0 },
    };
  }
}

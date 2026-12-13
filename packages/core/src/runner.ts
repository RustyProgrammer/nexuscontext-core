import { ContextEngine, ensure, nonempty } from './engine.ts';
import type { Actor, AgentAdapter, AgentResult, Profile } from './types.ts';

// M1 runner is deliberately restricted to non-executing adapters. Live process execution belongs to M2.
export class AgentRunner {
  #active = new Map<string, number>();
  async run(engine: ContextEngine, input: {
    sessionId: string; profile: Profile; adapter: AgentAdapter; signal: AbortSignal; actor: Actor;
  }): Promise<AgentResult> {
    const { profile, adapter } = input;
    nonempty(profile.id, 'Profile id'); nonempty(profile.instructions, 'Profile instructions');
    ensure(profile.adapterId === adapter.id, 'Adapter/profile mismatch');
    ensure(!adapter.capabilities.execution, 'Executing adapters are not enabled in milestone M1');
    ensure(Number.isFinite(profile.maxCostUsd) && profile.maxCostUsd >= 0, 'Invalid cost ceiling');
    ensure(Number.isSafeInteger(profile.maxParallelRuns) && profile.maxParallelRuns > 0, 'Invalid concurrency limit');
    ensure(adapter.capabilities.costReporting, 'Adapter cannot enforce this profile cost policy');
    const count = this.#active.get(profile.id) ?? 0;
    ensure(count < profile.maxParallelRuns, 'Agent concurrency limit reached');
    const session = engine.session(input.sessionId); ensure(session.status === 'active', 'Session closed');
    ensure(session.agentId === profile.id, 'Session/profile mismatch');
    const receipt = engine.receipt(session.receiptId); engine.assertRevisions(receipt.scopeRevisions);
    input.signal.throwIfAborted(); this.#active.set(profile.id, count + 1);
    try {
      const result = await adapter.invoke({ receipt, profile: structuredClone(profile), signal: input.signal });
      input.signal.throwIfAborted();
      ensure(result.usage.costUsd !== null && Number.isFinite(result.usage.costUsd) && result.usage.costUsd >= 0 && result.usage.costUsd <= profile.maxCostUsd, 'Adapter violated cost policy');
      nonempty(result.text, 'Agent result');
      engine.appendMessage(session.id, 'assistant', result.text, input.actor);
      // Output is retained as conversation evidence. It never silently becomes accepted context.
      return result;
    } finally { this.#active.set(profile.id, (this.#active.get(profile.id) ?? 1) - 1); }
  }
}

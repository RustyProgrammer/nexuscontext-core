import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../packages/storage/src/database.ts';
import { ContextEngine, sha256 } from '../packages/core/src/engine.ts';
import { compileContext } from '../packages/core/src/compiler.ts';
import { AgentRunner } from '../packages/core/src/runner.ts';
import { FixtureAdapter } from '../packages/adapters/src/fixture.ts';
import type { Actor, AgentAdapter, AgentResult, AtomDraft, Checkpoint, Profile, WorkspaceRef } from '../packages/core/src/types.ts';

const human: Actor = { kind: 'human', id: 'owner' };
const agent: Actor = { kind: 'agent', id: 'maintainer' };
const workspace: WorkspaceRef = { branch: 'main', commit: 'abc123', dirtyHash: 'clean' };
function fixture(t: { after(fn: () => void): void }) {
  const store = new Store(); t.after(() => store.close());
  const engine = new ContextEngine(store);
  const project = engine.createProject('Test project', resolve('.'), human);
  const scope = engine.createScope(project.rootScopeId, 'Auth', human);
  const source = engine.addSource(project.id, 'conversation://owner/1', 'Owner decided: preserve full context. Use finally to release the lock.', human);
  const draft = (key: string, content = key, kind: AtomDraft['kind'] = 'decision'): AtomDraft => ({
    key, content, kind, evidence: [{ sourceId: source.id, quote: source.content }], validFor: null,
  });
  const compile = (options: Partial<Parameters<typeof compileContext>[1]> = {}) => compileContext(engine, {
    scopeId: scope.id, request: 'Review authentication', workspace, budgetBytes: 50_000, actor: human, ...options,
  });
  return { store, engine, project, scope, source, draft, compile };
}

test('full source-backed content, including Markdown tails, reaches the exact hashed prompt', t => {
  const f = fixture(t);
  const long = '# Design\n' + 'Long context section. '.repeat(80) + '\nCRITICAL_TAIL: release in finally.';
  const source = f.engine.addSource(f.project.id, 'file://design.md', long, human);
  const draft = { ...f.draft('long', long), evidence: [{ sourceId: source.id, quote: 'CRITICAL_TAIL: release in finally.' }] };
  f.engine.addAtom(f.scope.id, draft, human);
  const packet = f.compile();
  assert.equal(packet.atoms[0]!.content, long);
  assert.ok(packet.prompt.includes('CRITICAL_TAIL'));
  assert.equal(packet.promptSha256, sha256(packet.prompt));
  assert.equal(packet.utf8Bytes, Buffer.byteLength(packet.prompt));
  assert.deepEqual(f.engine.receipt(packet.id), packet);
  assert.equal(f.engine.source(source.id).content, long);
});

test('inherited constraints are mandatory and sibling scopes do not leak', t => {
  const f = fixture(t);
  const rule = f.engine.addAtom(f.project.rootScopeId, f.draft('no-secrets', 'Never expose credentials.', 'constraint'), human);
  const sibling = f.engine.createScope(f.project.rootScopeId, 'Payments', human);
  f.engine.addAtom(sibling.id, f.draft('payment-secret', 'SIBLING_PRIVATE_CONTEXT'), human);
  const packet = f.compile();
  assert.ok(packet.atoms.some(atom => atom.id === rule.id));
  assert.ok(!packet.prompt.includes('SIBLING_PRIVATE_CONTEXT'));
  assert.throws(() => f.compile({ budgetBytes: 50 }), /Required context exceeds budget/);
});

test('budgets count UTF-8 bytes and disclose omitted optional atoms', t => {
  const f = fixture(t);
  f.engine.addAtom(f.project.rootScopeId, f.draft('must', 'Preserve the rules 🔐.', 'constraint'), human);
  const base = f.compile();
  const optional = f.engine.addAtom(f.scope.id, f.draft('big', '🔐'.repeat(1000)), human);
  const packet = f.compile({ budgetBytes: base.utf8Bytes });
  assert.ok(packet.utf8Bytes <= base.utf8Bytes);
  assert.deepEqual(packet.excluded, [{ atomId: optional.id, reason: 'budget' }]);
});

test('agents only propose; human acceptance is atomic, idempotent and audited', t => {
  const f = fixture(t);
  assert.throws(() => f.engine.addAtom(f.scope.id, f.draft('bad'), agent), /Human approval/);
  const proposal = f.engine.propose(f.scope.id, [{ op: 'add', draft: f.draft('accepted') }], 'Observed decision', agent);
  assert.equal(f.engine.atoms(f.scope.id).length, 0);
  assert.throws(() => f.engine.accept(proposal.id, agent), /Human approval/);
  const accepted = f.engine.accept(proposal.id, human);
  const events = f.store.events().length;
  assert.deepEqual(f.engine.accept(proposal.id, human), accepted);
  assert.equal(f.engine.atoms(f.scope.id).length, 1);
  assert.equal(f.store.events().length, events);
  assert.equal(f.store.pendingEvents(), events);
});

test('manual edits lock records; old versions remain available and optimistic updates reject races', t => {
  const f = fixture(t);
  const atom = f.engine.addAtom(f.scope.id, f.draft('policy', 'Original'), human);
  const edited = f.engine.editAtom(atom.id, 1, f.draft('policy', 'Manual correction'), human);
  assert.ok(edited.locked);
  assert.throws(() => f.engine.editAtom(atom.id, 1, f.draft('policy'), human), /version conflict/);
  const proposal = f.engine.propose(f.scope.id, [{ op: 'revise', atomId: atom.id, expectedVersion: 2, draft: f.draft('policy', 'Agent change') }], 'Replace', agent);
  assert.throws(() => f.engine.accept(proposal.id, human), /Locked atom/);
  assert.equal(f.engine.atom(atom.id).content, 'Manual correction');
  assert.deepEqual(f.store.history<{ content: string }>(atom.id).map(version => version.content), ['Original', 'Manual correction']);
});

test('stale ancestor or origin context invalidates a merge proposal', t => {
  const f = fixture(t);
  const merge = f.engine.propose(f.project.rootScopeId, [{ op: 'add', draft: f.draft('contract') }], 'Promote contract', agent, f.scope.id);
  f.engine.addAtom(f.scope.id, f.draft('new-evidence'), human);
  assert.throws(() => f.engine.accept(merge.id, human), /Stale context/);
  assert.equal(f.engine.atoms(f.project.rootScopeId).length, 0);
  const local = f.engine.propose(f.scope.id, [{ op: 'add', draft: f.draft('other') }], 'Local', agent);
  f.engine.addAtom(f.project.rootScopeId, f.draft('global-rule', 'No data loss', 'constraint'), human);
  assert.throws(() => f.engine.accept(local.id, human), /Stale context/);
});

test('semantic collisions roll back all changes, audit and scope versions', t => {
  const f = fixture(t);
  f.engine.addAtom(f.scope.id, f.draft('existing'), human);
  const proposal = f.engine.propose(f.scope.id, [{ op: 'add', draft: f.draft('new') }, { op: 'add', draft: f.draft('existing') }], 'Conflicting batch', agent);
  const revision = f.engine.scope(f.scope.id).revision; const events = f.store.events().length;
  assert.throws(() => f.engine.accept(proposal.id, human), /collision/);
  assert.deepEqual(f.engine.atoms(f.scope.id).map(atom => atom.key), ['existing']);
  assert.equal(f.engine.proposal(proposal.id).status, 'pending');
  assert.equal(f.engine.scope(f.scope.id).revision, revision);
  assert.equal(f.store.events().length, events);
});

test('transaction rollback also survives a database constraint failure after an earlier write', t => {
  const f = fixture(t);
  const a = f.engine.addAtom(f.scope.id, f.draft('a'), human);
  const b = f.engine.addAtom(f.scope.id, f.draft('b'), human);
  const p = f.engine.propose(f.scope.id, [
    { op: 'add', draft: f.draft('new') },
    { op: 'revise', atomId: a.id, expectedVersion: 1, draft: f.draft('b') },
    { op: 'revise', atomId: b.id, expectedVersion: 1, draft: f.draft('a') },
  ], 'Key swap unsupported in M1', agent);
  const events = f.store.events().length;
  assert.throws(() => f.engine.accept(p.id, human), /UNIQUE/);
  assert.equal(f.engine.atoms(f.scope.id).length, 2);
  assert.equal(f.store.history(a.id).length, 1);
  assert.equal(f.store.events().length, events);
});

test('source integrity and project boundaries are checked before persistence', t => {
  const f = fixture(t);
  assert.throws(() => f.engine.addAtom(f.scope.id, { ...f.draft('fake'), evidence: [{ sourceId: f.source.id, quote: 'invented quotation' }] }, human), /quote not found/);
  const other = f.engine.createProject('Other', resolve('other'), human);
  assert.throws(() => f.engine.addAtom(other.rootScopeId, f.draft('leak'), human), /Cross-project/);
  assert.throws(() => f.engine.propose(other.rootScopeId, [{ op: 'add', draft: f.draft('cross') }], 'Merge', agent, f.scope.id), /ancestor/);
  assert.equal(f.engine.atoms(f.scope.id).length, 0);
});

test('workspace-specific facts are excluded and stale required context blocks invocation', t => {
  const f = fixture(t);
  const fact = f.engine.addAtom(f.scope.id, { ...f.draft('code-fact'), validFor: workspace }, human);
  const changed = { ...workspace, dirtyHash: 'changed' };
  assert.deepEqual(f.compile({ workspace: changed }).excluded, [{ atomId: fact.id, reason: 'workspace_mismatch' }]);
  f.engine.setLock(fact.id, 1, true, human);
  assert.throws(() => f.compile({ workspace: changed }), /Required context is stale/);
});

test('contradicting inherited semantic keys are surfaced instead of overriding global context', t => {
  const f = fixture(t);
  f.engine.addAtom(f.project.rootScopeId, f.draft('auth', 'Use cookies', 'constraint'), human);
  f.engine.addAtom(f.scope.id, f.draft('auth', 'Use localStorage'), human);
  assert.throws(() => f.compile(), /inherited conflict/);
});

test('required dependency closure is preserved and linked sibling scope needs explicit resolution', t => {
  const f = fixture(t);
  const dependency = f.engine.addAtom(f.scope.id, f.draft('dependency'), human);
  const required = f.engine.addAtom(f.scope.id, f.draft('required', 'Goal', 'goal'), human);
  f.engine.link(required.id, dependency.id, 'depends_on', human);
  assert.equal(f.compile().atoms.length, 2);
  const sibling = f.engine.createScope(f.project.rootScopeId, 'Other', human);
  const external = f.engine.addAtom(sibling.id, f.draft('external'), human);
  f.engine.link(required.id, external.id, 'depends_on', human);
  assert.throws(() => f.compile(), /Dependency unavailable/);
});

test('retired atoms leave retrieval but remain in version history', t => {
  const f = fixture(t);
  const old = f.engine.addAtom(f.scope.id, f.draft('old'), human);
  const proposal = f.engine.propose(f.scope.id, [{ op: 'retire', atomId: old.id, expectedVersion: 1 }], 'Superseded', agent);
  f.engine.accept(proposal.id, human);
  assert.equal(f.compile().atoms.length, 0);
  assert.deepEqual(f.compile().excluded, [{ atomId: old.id, reason: 'inactive' }]);
  assert.equal(f.store.history(old.id).length, 2);
});

test('session rollover is atomic and transfers the checkpoint into the actual prompt', t => {
  const f = fixture(t); const packet = f.compile();
  const session = f.engine.startSession(f.scope.id, 'reviewer', packet.id, human);
  f.engine.appendMessage(session.id, 'user', 'Original raw transcript', human);
  const checkpoint: Checkpoint = { objective: 'Fix refresh lock', completed: ['Reproduced race'], nextSteps: ['Test failure path'], openQuestions: ['TTL?'] };
  assert.throws(() => f.engine.rollover(session.id, packet.id, checkpoint, human), /exact checkpoint/);
  assert.equal(f.engine.session(session.id).status, 'active');
  const fresh = f.compile({ checkpoint });
  const next = f.engine.rollover(session.id, fresh.id, checkpoint, human);
  assert.equal(next.previousId, session.id); assert.deepEqual(next.checkpoint, checkpoint);
  assert.equal(f.engine.session(session.id).status, 'closed');
  assert.ok(f.engine.receipt(next.receiptId).prompt.includes('Test failure path'));
  assert.ok(!fresh.prompt.includes('Original raw transcript'));
  assert.throws(() => f.engine.rollover(session.id, fresh.id, checkpoint, human), /already rolled/);
  assert.throws(() => f.engine.appendMessage(session.id, 'user', 'Late write', human), /closed/);
});

test('restart preserves context, receipts and proposal state', () => {
  const directory = mkdtempSync(join(tmpdir(), 'nexuscontext-test-')); const path = join(directory, 'context.db');
  let store = new Store(path);
  try {
    let engine = new ContextEngine(store);
    const project = engine.createProject('Persistent', resolve('.'), human);
    const source = engine.addSource(project.id, 'human://1', 'Persist evidence', human);
    const draft: AtomDraft = { key: 'persist', kind: 'goal', content: 'Persist evidence', evidence: [{ sourceId: source.id, quote: source.content }], validFor: null };
    const proposal = engine.propose(project.rootScopeId, [{ op: 'add', draft }], 'Persist', agent);
    engine.accept(proposal.id, human);
    const packet = compileContext(engine, { scopeId: project.rootScopeId, request: 'Continue', workspace, budgetBytes: 10000, actor: human });
    store.close(); store = new Store(path); engine = new ContextEngine(store);
    assert.equal(engine.receipt(packet.id).promptSha256, sha256(packet.prompt));
    assert.equal(engine.proposal(proposal.id).status, 'accepted');
    assert.equal(engine.atoms(project.rootScopeId).length, 1);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('fixture invocation is explicit and rejects stale receipts and aborted work', async t => {
  const f = fixture(t); const packet = f.compile();
  const profile: Profile = { id: 'reviewer', label: 'Reviewer', instructions: 'Inspect evidence', adapterId: 'fixture', tools: [], maxCostUsd: 0, maxParallelRuns: 1 };
  const session = f.engine.startSession(f.scope.id, profile.id, packet.id, human);
  const runner = new AgentRunner(); const adapter = new FixtureAdapter();
  const input = { sessionId: session.id, profile, adapter, signal: new AbortController().signal, actor: agent };
  const result = await runner.run(f.engine, input);
  assert.ok(result.text.includes('OFFLINE FIXTURE')); assert.equal(f.engine.atoms(f.scope.id).length, 0);
  await assert.rejects(runner.run(f.engine, { ...input, signal: AbortSignal.abort() }));
  f.engine.addAtom(f.project.rootScopeId, f.draft('new-global'), human);
  await assert.rejects(runner.run(f.engine, input), /Stale context/);
});

test('budget selection cannot hide an explicit contradiction', t => {
  const f = fixture(t);
  const rule = f.engine.addAtom(f.project.rootScopeId, f.draft('required', 'Preserve safety', 'constraint'), human);
  const baseline = f.compile();
  const contradicting = f.engine.addAtom(f.scope.id, f.draft('contrary', 'Contradiction '.repeat(1000)), human);
  f.engine.link(rule.id, contradicting.id, 'contradicts', human);
  assert.throws(() => f.compile({ budgetBytes: baseline.utf8Bytes }), /Unresolved contradiction/);
});

test('extra fields in external drafts cannot rewrite atom identity or scope', t => {
  const f = fixture(t);
  const atom = f.engine.addAtom(f.scope.id, f.draft('identity'), human);
  const malicious = { ...f.draft('identity', 'New content'), id: 'rewritten', scopeId: f.project.rootScopeId, status: 'superseded', locked: false };
  const edited = f.engine.editAtom(atom.id, 1, malicious, human);
  assert.equal(edited.id, atom.id); assert.equal(edited.scopeId, f.scope.id);
  assert.equal(edited.status, 'active'); assert.equal(edited.locked, true);
});

test('runner enforces concurrent-run limits and releases its slot after failure', async t => {
  const f = fixture(t); const packet = f.compile();
  const profile: Profile = { id: 'limited', label: 'Limited', instructions: 'Review', adapterId: 'controlled', tools: [], maxCostUsd: 0, maxParallelRuns: 1 };
  const session = f.engine.startSession(f.scope.id, profile.id, packet.id, human);
  let rejectWork!: (error: Error) => void;
  const pending = new Promise<AgentResult>((_resolve, reject) => { rejectWork = reject; });
  const adapter: AgentAdapter = { id: 'controlled', capabilities: { execution: false, streaming: false, resume: false, costReporting: true }, invoke: async () => pending };
  const runner = new AgentRunner();
  const input = { sessionId: session.id, profile, adapter, signal: new AbortController().signal, actor: agent };
  const first = runner.run(f.engine, input);
  await assert.rejects(runner.run(f.engine, input), /concurrency limit/);
  const failed = assert.rejects(first, /adapter failed/); rejectWork(new Error('adapter failed')); await failed;
  const healthy: AgentAdapter = { ...adapter, invoke: async () => ({ text: 'Recovered', proposedChanges: [], usage: { costUsd: 0 } }) };
  assert.equal((await runner.run(f.engine, { ...input, adapter: healthy })).text, 'Recovered');
});

test('reviewed promotion becomes canonical without silently losing dependencies or newer local edits',t=>{
  const f=fixture(t);const source=f.engine.addAtom(f.scope.id,f.draft('contract','Local contract','goal'),human);
  const dependency=f.engine.addAtom(f.scope.id,f.draft('dependency','Required dependency'),human);
  f.engine.link(source.id,dependency.id,'depends_on',human);
  const proposal=f.engine.propose(f.project.rootScopeId,[{op:'add',draft:f.draft('contract','Project-level contract','goal')}],'Promote',agent,f.scope.id);
  const accepted=f.engine.accept(proposal.id,human);const packet=f.compile();
  assert.ok(packet.atoms.some(atom=>atom.id===accepted.acceptedAtomIds[0]));assert.ok(packet.atoms.some(atom=>atom.id===dependency.id));
  assert.ok(packet.excluded.some(item=>item.atomId===source.id&&item.reason==='promoted'));
  f.engine.editAtom(source.id,1,f.draft('contract','New local evidence','goal'),human);
  assert.throws(()=>f.compile(),/inherited conflict/);
});
test('promotion cannot replace a manually protected origin with a different interpretation',t=>{
  const f=fixture(t);f.engine.addAtom(f.scope.id,f.draft('contract','Pinned local contract'),human,true);
  const proposal=f.engine.propose(f.project.rootScopeId,[{op:'add',draft:f.draft('contract','Different interpretation')}],'Promote',agent,f.scope.id);
  assert.throws(()=>f.engine.accept(proposal.id,human),/Locked origin atom/);
});

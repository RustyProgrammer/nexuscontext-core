import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { Store, id, now } from '../../storage/src/database.ts';
import type { Actor, Atom, AtomDraft, Change, Checkpoint, Edge, Message, Project, Proposal, Receipt, Scope, Session, Source } from './types.ts';

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
export function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
export function nonempty(value: unknown, label: string): asserts value is string {
  ensure(typeof value === 'string' && value.trim().length > 0, `${label} must be nonempty`);
}
const kinds = new Set(['goal', 'constraint', 'decision', 'problem', 'failed_attempt', 'fact', 'hypothesis']);
function atomFields(draft: AtomDraft): AtomDraft {
  return {
    key: draft.key, kind: draft.kind, content: draft.content,
    evidence: draft.evidence.map(item => ({ sourceId: item.sourceId, quote: item.quote })),
    validFor: draft.validFor === null ? null : { branch: draft.validFor.branch, commit: draft.validFor.commit, dirtyHash: draft.validFor.dirtyHash },
  };
}

export class ContextEngine {
  readonly store: Store;
  constructor(store: Store) { this.store = store; }

  private actor(actor: Actor, humanOnly = false): void {
    ensure(actor && ['human', 'agent'].includes(actor.kind), 'Invalid actor');
    nonempty(actor.id, 'Actor id');
    ensure(!humanOnly || actor.kind === 'human', 'Human approval required');
  }
  private bump(scopeId: string): void {
    const scope = this.scope(scopeId);
    this.store.update('scopes', { ...scope, revision: scope.revision + 1 });
  }
  project(projectId: string): Project { return this.store.get('projects', projectId); }
  scope(scopeId: string): Scope { return this.store.get('scopes', scopeId); }
  atom(atomId: string): Atom { return this.store.get('atoms', atomId); }
  source(sourceId: string): Source { return this.store.get('sources', sourceId); }
  proposal(proposalId: string): Proposal { return this.store.get('proposals', proposalId); }
  session(sessionId: string): Session { return this.store.get('sessions', sessionId); }
  receipt(receiptId: string): Receipt { return this.store.get('receipts', receiptId); }
  atoms(scopeId: string): Atom[] { this.scope(scopeId); return this.store.all('atoms', 'scope_id', scopeId); }
  ancestors(scopeId: string): Scope[] {
    const result: Scope[] = [];
    let scope: Scope | null = this.scope(scopeId);
    while (scope) {
      ensure(!result.some(item => item.id === scope!.id), 'Scope cycle');
      result.push(scope);
      scope = scope.parentId ? this.scope(scope.parentId) : null;
    }
    return result.reverse();
  }
  revisions(scopeId: string): Record<string, number> {
    return Object.fromEntries(this.ancestors(scopeId).map(scope => [scope.id, scope.revision]));
  }
  assertRevisions(revisions: Record<string, number>): void {
    for (const [scopeId, revision] of Object.entries(revisions)) {
      ensure(this.scope(scopeId).revision === revision, `Stale context: ${scopeId} changed; rebuild and review`);
    }
  }
  createProject(name: string, rootPath: string, actor: Actor): Project {
    this.actor(actor, true); nonempty(name, 'Project name'); ensure(isAbsolute(rootPath), 'Project root must be absolute');
    return this.store.transaction(() => {
      const project: Project = { id: id('project'), name, rootPath, rootScopeId: id('scope') };
      this.store.insert('projects', project);
      const scope: Scope = { id: project.rootScopeId, projectId: project.id, parentId: null, name: 'Project', revision: 0 };
      this.store.insert('scopes', scope, { project_id: project.id, parent_id: null });
      this.store.event('project.created', project.id, actor, project);
      return project;
    });
  }
  createScope(parentId: string, name: string, actor: Actor): Scope {
    this.actor(actor, true); nonempty(name, 'Scope name');
    return this.store.transaction(() => {
      const parent = this.scope(parentId);
      const scope: Scope = { id: id('scope'), projectId: parent.projectId, parentId, name, revision: 0 };
      this.store.insert('scopes', scope, { project_id: scope.projectId, parent_id: parentId });
      this.store.event('scope.created', scope.id, actor, scope);
      return scope;
    });
  }
  addSource(projectId: string, uri: string, content: string, actor: Actor): Source {
    this.actor(actor); this.project(projectId); nonempty(uri, 'Source URI'); nonempty(content, 'Source content');
    return this.store.transaction(() => {
      const source: Source = { id: id('source'), projectId, uri, content, sha256: sha256(content), createdAt: now() };
      this.store.insert('sources', source, { project_id: projectId });
      this.store.event('source.captured', source.id, actor, { uri, sha256: source.sha256 });
      return source;
    });
  }
  private draft(projectId: string, draft: AtomDraft): void {
    ensure(draft && typeof draft === 'object', 'Invalid atom draft');
    nonempty(draft.key, 'Semantic key'); nonempty(draft.content, 'Atom content');
    ensure(kinds.has(draft.kind), 'Invalid atom kind');
    ensure(Array.isArray(draft.evidence) && draft.evidence.length > 0, 'At least one source is required');
    for (const evidence of draft.evidence) {
      nonempty(evidence.quote, 'Evidence quote');
      const source = this.source(evidence.sourceId);
      ensure(source.projectId === projectId, 'Cross-project evidence is forbidden');
      ensure(source.content.includes(evidence.quote), 'Evidence quote not found in immutable source');
    }
    if (draft.validFor !== null) {
      ensure(draft.validFor && typeof draft.validFor === 'object', 'Workspace reference must be explicit or null');
      nonempty(draft.validFor.branch, 'Branch'); nonempty(draft.validFor.commit, 'Commit');
      nonempty(draft.validFor.dirtyHash, 'Dirty hash');
    }
  }
  private writeAtom(scope: Scope, draft: AtomDraft, author: Actor, locked: boolean): Atom {
    this.draft(scope.projectId, draft);
    const atom: Atom = { ...atomFields(draft), id: id('atom'), projectId: scope.projectId, scopeId: scope.id,
      version: 1, status: 'active', locked, author };
    this.store.insert('atoms', atom, { project_id: scope.projectId, scope_id: scope.id });
    this.store.version(atom);
    return atom;
  }
  addAtom(scopeId: string, draft: AtomDraft, actor: Actor, locked = false): Atom {
    this.actor(actor, true); ensure(typeof locked === 'boolean', 'Lock must be boolean');
    return this.store.transaction(() => {
      const atom = this.writeAtom(this.scope(scopeId), draft, actor, locked);
      this.bump(scopeId); this.store.event('atom.created', atom.id, actor, atom); return atom;
    });
  }
  editAtom(atomId: string, expectedVersion: number, draft: AtomDraft, actor: Actor): Atom {
    this.actor(actor, true);
    return this.store.transaction(() => {
      const current = this.atom(atomId);
      ensure(current.version === expectedVersion, 'Atom version conflict');
      ensure(current.status === 'active', 'Cannot edit inactive atom');
      this.draft(current.projectId, draft);
      const atom: Atom = { ...current, ...atomFields(draft), version: current.version + 1, locked: true, author: actor };
      this.store.update('atoms', atom); this.store.version(atom); this.bump(atom.scopeId);
      this.store.event('atom.edited', atom.id, actor, atom); return atom;
    });
  }
  setLock(atomId: string, expectedVersion: number, locked: boolean, actor: Actor): Atom {
    this.actor(actor, true); ensure(typeof locked === 'boolean', 'Lock must be boolean');
    return this.store.transaction(() => {
      const current = this.atom(atomId);
      ensure(current.version === expectedVersion, 'Atom version conflict');
      const atom = { ...current, version: current.version + 1, locked };
      this.store.update('atoms', atom); this.store.version(atom); this.bump(atom.scopeId);
      this.store.event('atom.lock_changed', atom.id, actor, atom); return atom;
    });
  }
  restoreAtom(atomId: string, expectedVersion: number, historicalVersion: number, actor: Actor): Atom {
    this.actor(actor, true);
    return this.store.transaction(() => {
      const current = this.atom(atomId); ensure(current.version === expectedVersion, 'Atom version conflict');
      const historical = this.store.history<Atom>(atomId).find(item => item.version === historicalVersion);
      ensure(historical, 'Historical atom version not found');
      const restored: Atom = { ...current, ...atomFields(historical), status: 'active', version: current.version + 1, locked: true, author: actor };
      this.store.update('atoms', restored); this.store.version(restored); this.bump(restored.scopeId);
      this.store.event('atom.restored', atomId, actor, { historicalVersion, atom: restored }); return restored;
    });
  }
  unlink(edgeId: string, actor: Actor): void {
    this.actor(actor, true);
    this.store.transaction(() => {
      const edge = this.store.get<Edge>('edges', edgeId);
      this.store.removeEdge(edgeId); const a = this.atom(edge.from); const b = this.atom(edge.to);
      this.bump(a.scopeId); if (a.scopeId !== b.scopeId) this.bump(b.scopeId);
      this.store.event('edge.removed', edgeId, actor, edge);
    });
  }
  link(from: string, to: string, relation: Edge['relation'], actor: Actor): Edge {
    this.actor(actor, true);
    ensure(['depends_on', 'contradicts', 'derived_from', 'supersedes'].includes(relation), 'Invalid relation');
    return this.store.transaction(() => {
      const a = this.atom(from); const b = this.atom(to);
      ensure(a.projectId === b.projectId, 'Cross-project edges are forbidden');
      ensure(from !== to, 'Self edges are forbidden');
      const edge: Edge = { id: id('edge'), projectId: a.projectId, from, to, relation };
      this.store.insert('edges', edge, { project_id: a.projectId, from_id: from, to_id: to });
      this.bump(a.scopeId); if (b.scopeId !== a.scopeId) this.bump(b.scopeId);
      this.store.event('edge.created', edge.id, actor, edge); return edge;
    });
  }
  propose(scopeId: string, changes: Change[], reason: string, author: Actor, originScopeId: string | null = null,
    readRevisions: Record<string,number> = {}): Proposal {
    this.actor(author); nonempty(reason, 'Proposal reason');
    ensure(Array.isArray(changes) && changes.length > 0, 'Proposal must contain changes');
    return this.store.transaction(() => {
      const scope = this.scope(scopeId);
      const revisions = this.revisions(scopeId);
      // Dependencies read from explicitly connected scopes can sit outside the target's ancestry.
      this.assertRevisions(readRevisions);
      for (const [dependencyId, revision] of Object.entries(readRevisions)) {
        ensure(this.scope(dependencyId).projectId === scope.projectId, 'Dependency belongs to another project');
        revisions[dependencyId] = revision;
      }
      if (originScopeId) {
        ensure(originScopeId !== scopeId && this.ancestors(originScopeId).some(item => item.id === scopeId), 'Integration must target an ancestor');
        Object.assign(revisions, this.revisions(originScopeId));
      }
      const touched = new Set<string>();
      for (const change of changes) {
        ensure(['add', 'revise', 'retire'].includes(change.op), 'Unknown proposal operation');
        if (change.op !== 'retire') this.draft(scope.projectId, change.draft);
        if (change.op !== 'add') {
          const atom = this.atom(change.atomId);
          ensure(atom.scopeId === scopeId, 'Proposal atom must belong to target scope');
          ensure(atom.version === change.expectedVersion, 'Atom version conflict');
          ensure(!touched.has(atom.id), 'Duplicate change target'); touched.add(atom.id);
        }
      }
      const proposal: Proposal = { id: id('proposal'), projectId: scope.projectId, scopeId, originScopeId,
        reason, author, status: 'pending', baseRevisions: revisions, changes: structuredClone(changes), acceptedAtomIds: [], createdAt: now() };
      this.store.insert('proposals', proposal, { project_id: scope.projectId, scope_id: scopeId });
      this.store.event('proposal.created', proposal.id, author, proposal); return proposal;
    });
  }
  conflicts(proposal: Proposal): string[] {
    const result: string[] = [];
    if (proposal.originScopeId) {
      const origin = this.atoms(proposal.originScopeId).filter(atom => atom.status === 'active');
      for (const change of proposal.changes) if (change.op !== 'retire') {
        const pinned = origin.find(atom => atom.key === change.draft.key && atom.locked);
        if (pinned && (pinned.content !== change.draft.content || pinned.kind !== change.draft.kind)) result.push(`Locked origin atom: ${pinned.key}`);
      }
    }
    const keys = new Map(this.atoms(proposal.scopeId).filter(atom => atom.status === 'active').map(atom => [atom.key, atom.id]));
    for (const change of proposal.changes) {
      if (change.op !== 'add') {
        const atom = this.atom(change.atomId);
        if (atom.locked) result.push(`Locked atom: ${atom.key}`);
        if (atom.version !== change.expectedVersion || atom.status !== 'active') result.push(`Changed atom: ${atom.key}`);
        keys.delete(atom.key);
      }
    }
    for (const change of proposal.changes) {
      if (change.op !== 'retire') {
        if (keys.has(change.draft.key)) result.push(`Semantic key collision: ${change.draft.key}`);
        keys.set(change.draft.key, 'proposed');
      }
    }
    return result;
  }
  accept(proposalId: string, reviewer: Actor): Proposal {
    this.actor(reviewer, true);
    return this.store.transaction(() => {
      const proposal = this.proposal(proposalId);
      if (proposal.status === 'accepted') return proposal; // Safe retry after unknown commit outcome.
      ensure(proposal.status === 'pending', 'Proposal already rejected');
      this.assertRevisions(proposal.baseRevisions);
      const conflicts = this.conflicts(proposal); ensure(conflicts.length === 0, conflicts.join('; '));
      const scope = this.scope(proposal.scopeId);
      const changedIds: string[] = [];
      // Retire first so an atomic replacement may reuse a semantic key.
      for (const change of proposal.changes) {
        if (change.op !== 'retire') continue;
        const old = this.atom(change.atomId);
        const atom: Atom = { ...old, version: old.version + 1, status: 'superseded' };
        this.store.update('atoms', atom); this.store.version(atom); changedIds.push(atom.id);
        this.store.event('atom.superseded', atom.id, reviewer, atom);
      }
      for (const change of proposal.changes) {
        if (change.op === 'retire') continue;
        let atom: Atom;
        if (change.op === 'add') atom = this.writeAtom(scope, change.draft, proposal.author, false);
        else {
          const old = this.atom(change.atomId);
          atom = { ...old, ...atomFields(change.draft), version: old.version + 1, author: proposal.author };
          this.store.update('atoms', atom); this.store.version(atom);
        }
        changedIds.push(atom.id); this.store.event('atom.accepted', atom.id, reviewer, { proposalId, atom });
        if (proposal.originScopeId) {
          const origin = this.atoms(proposal.originScopeId).find(source => source.key === atom.key && source.status === 'active');
          if (origin) {
            const edge: Edge = { id: id('edge'), projectId: atom.projectId, from: atom.id, to: origin.id, relation: 'promoted_from',sourceVersion: origin.version };
            this.store.insert('edges',edge,{project_id:atom.projectId,from_id:atom.id,to_id:origin.id});
            this.store.event('atom.promoted',atom.id,reviewer,{proposalId,edge});
          }
        }
      }
      const accepted: Proposal = { ...proposal, status: 'accepted', acceptedAtomIds: changedIds };
      this.store.update('proposals', accepted); this.bump(scope.id);
      if (proposal.originScopeId) this.bump(proposal.originScopeId);
      this.store.event('proposal.accepted', proposalId, reviewer, accepted); return accepted;
    });
  }
  reject(proposalId: string, reviewer: Actor): Proposal {
    this.actor(reviewer, true);
    return this.store.transaction(() => {
      const proposal = this.proposal(proposalId);
      ensure(proposal.status === 'pending', 'Proposal already decided');
      const rejected: Proposal = { ...proposal, status: 'rejected' };
      this.store.update('proposals', rejected); this.store.event('proposal.rejected', proposalId, reviewer, rejected); return rejected;
    });
  }
  startSession(scopeId: string, agentId: string, receiptId: string, actor: Actor): Session {
    this.actor(actor); nonempty(agentId, 'Agent id');
    return this.store.transaction(() => this.writeSession(scopeId, agentId, receiptId, actor, null, null));
  }
  private writeSession(scopeId: string, agentId: string, receiptId: string, actor: Actor, previousId: string | null, checkpoint: Checkpoint | null): Session {
    const scope = this.scope(scopeId); const receipt = this.receipt(receiptId);
    ensure(receipt.scopeId === scopeId, 'Receipt scope mismatch'); this.assertRevisions(receipt.scopeRevisions);
    const session: Session = { id: id('session'), projectId: scope.projectId, scopeId, agentId,
      status: 'active', previousId, receiptId, checkpoint: checkpoint ?? receipt.checkpoint };
    this.store.insert('sessions', session, { project_id: scope.projectId, scope_id: scopeId, receipt_id: receiptId, previous_id: previousId });
    this.store.event('session.started', session.id, actor, session); return session;
  }
  appendMessage(sessionId: string, role: Message['role'], content: string, actor: Actor): Message {
    this.actor(actor); nonempty(content, 'Message'); ensure(['user', 'assistant'].includes(role), 'Invalid message role');
    return this.store.transaction(() => {
      ensure(this.session(sessionId).status === 'active', 'Session closed');
      const message: Message = { id: id('message'), sessionId, role, content, createdAt: now() };
      this.store.insert('messages', message, { session_id: sessionId });
      this.store.event('message.appended', message.id, actor, { sessionId, role }); return message;
    });
  }
  rollover(sessionId: string, receiptId: string, checkpoint: Checkpoint, actor: Actor): Session {
    this.actor(actor, true); nonempty(checkpoint.objective, 'Checkpoint objective');
    for (const items of [checkpoint.completed, checkpoint.nextSteps, checkpoint.openQuestions]) {
      ensure(Array.isArray(items) && items.every(item => typeof item === 'string' && item.trim()), 'Invalid checkpoint items');
    }
    ensure(checkpoint.nextSteps.length > 0, 'Continuation needs a next step');
    return this.store.transaction(() => {
      const old = this.session(sessionId); ensure(old.status === 'active', 'Session already rolled over');
      const packetCheckpoint = this.receipt(receiptId).checkpoint;
      ensure(JSON.stringify(packetCheckpoint) === JSON.stringify(checkpoint), 'Continuation receipt must contain the exact checkpoint');
      const next = this.writeSession(old.scopeId, old.agentId, receiptId, actor, old.id, structuredClone(checkpoint));
      this.store.update('sessions', { ...old, status: 'closed', checkpoint: structuredClone(checkpoint) });
      this.store.event('session.rolled_over', old.id, actor, { nextSessionId: next.id, checkpoint }); return next;
    });
  }
}

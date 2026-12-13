export type AtomKind = 'goal' | 'constraint' | 'decision' | 'problem' | 'failed_attempt' | 'fact' | 'hypothesis';
export type AtomStatus = 'active' | 'superseded' | 'archived';
export type Actor = { kind: 'human' | 'agent'; id: string };
export type WorkspaceRef = { branch: string; commit: string; dirtyHash: string };
export type Evidence = { sourceId: string; quote: string };
export type Project = { id: string; name: string; rootPath: string; rootScopeId: string };
export type Scope = { id: string; projectId: string; parentId: string | null; name: string; revision: number };
export type Source = { id: string; projectId: string; uri: string; content: string; sha256: string; createdAt: string };
export type AtomDraft = {
  key: string;
  kind: AtomKind;
  content: string;
  evidence: Evidence[];
  validFor: WorkspaceRef | null;
};
export type Atom = AtomDraft & {
  id: string; projectId: string; scopeId: string; version: number;
  status: AtomStatus; locked: boolean; author: Actor;
};
export type Edge = {
  id: string; projectId: string; from: string; to: string;
  sourceVersion?: number;
  relation: 'depends_on' | 'contradicts' | 'derived_from' | 'supersedes' | 'promoted_from';
};
export type Change =
  | { op: 'add'; draft: AtomDraft }
  | { op: 'revise'; atomId: string; expectedVersion: number; draft: AtomDraft }
  | { op: 'retire'; atomId: string; expectedVersion: number };
export type Proposal = {
  id: string; projectId: string; scopeId: string; originScopeId: string | null;
  reason: string; author: Actor; status: 'pending' | 'accepted' | 'rejected';
  baseRevisions: Record<string, number>; changes: Change[];
  acceptedAtomIds: string[]; createdAt: string;
};
export type Exclusion = { atomId: string; reason: 'inactive' | 'workspace_mismatch' | 'budget' | 'promoted' };
export type Receipt = {
  id: string; projectId: string; scopeId: string; request: string; workspace: WorkspaceRef;
  checkpoint: Checkpoint | null;
  scopeRevisions: Record<string, number>; atoms: Atom[]; sources: Omit<Source, 'content'>[];
  excluded: Exclusion[]; prompt: string; promptSha256: string; utf8Bytes: number;
  budgetBytes: number; createdAt: string;
};
export type Checkpoint = { objective: string; completed: string[]; nextSteps: string[]; openQuestions: string[] };
export type Session = {
  id: string; projectId: string; scopeId: string; agentId: string;
  status: 'active' | 'closed'; previousId: string | null; receiptId: string;
  checkpoint: Checkpoint | null;
};
export type Message = { id: string; sessionId: string; role: 'user' | 'assistant'; content: string; createdAt: string };
export type Event = { sequence: number; type: string; aggregateId: string; actor: Actor; data: unknown; createdAt: string };
export type Profile = {
  id: string; label: string; instructions: string; adapterId: string;
  tools: string[]; maxCostUsd: number; maxParallelRuns: number;
};
export type AgentResult = { text: string; proposedChanges: Change[]; usage: { costUsd: number | null } };
export interface AgentAdapter {
  readonly id: string;
  readonly capabilities: { execution: boolean; streaming: boolean; resume: boolean; costReporting: boolean };
  invoke(input: { receipt: Receipt; profile: Profile; signal: AbortSignal }): Promise<AgentResult>;
}

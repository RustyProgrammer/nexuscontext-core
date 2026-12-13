import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { Store } from './packages/storage/src/database.ts';
import { ContextEngine, sha256 } from './packages/core/src/engine.ts';
import { compileContext } from './packages/core/src/compiler.ts';

const store = new Store();
try {
  const engine = new ContextEngine(store);
  const actor = { kind: 'human', id: 'demo' } as const;
  const project = engine.createProject('Bookshop', resolve('.'), actor);
  const checkout = engine.createScope(project.rootScopeId, 'Checkout', actor);
  const catalog = engine.createScope(project.rootScopeId, 'Catalog', actor);

  function rule(scopeId: string, key: string, content: string) {
    const source = engine.addSource(project.id, 'demo://' + key, content, actor);
    engine.addAtom(scopeId, {
      key, content, kind: 'constraint', validFor: null,
      evidence: [{ sourceId: source.id, quote: content }],
    }, actor);
  }

  rule(project.rootScopeId, 'money', 'Keep amounts in integer cents.');
  rule(checkout.id, 'retry', 'Reuse the order ID on retries.');
  rule(catalog.id, 'sort', 'Sort new arrivals first.');

  const receipt = compileContext(engine, {
    scopeId: checkout.id, actor, request: 'Review payment retries.',
    workspace: { branch: 'main', commit: 'demo', dirtyHash: 'clean' },
    budgetBytes: 8192,
  });
  assert.deepEqual(receipt.atoms.map(a => a.key).sort(), ['money', 'retry']);
  assert.equal(sha256(receipt.prompt), receipt.promptSha256);
  console.table(receipt.atoms.map(({ key, content }) => ({ key, content })));
  console.log('Packet size in bytes:', receipt.utf8Bytes);
  console.log('SHA-256:', receipt.promptSha256);
} finally {
  store.close();
}

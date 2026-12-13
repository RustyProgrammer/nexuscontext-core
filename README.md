# NexusContext Core

A TypeScript engine that builds a scoped, auditable packet of context for a coding agent. This is a standalone extraction from my NexusContext desktop project. It runs locally on Node.js and SQLite.

## Try it in a minute

Use Node.js 24.12 or later in the 24.x line. The demo and tests use Node's built-in TypeScript support.

```sh
node demo.ts
node --test test/context.test.ts
```

For strict type checking, run `npm ci` and `npm run check`.

The [demo](demo.ts) creates a bookshop with a global money rule, a retry policy under Checkout and a sorting rule under Catalog. A request to review checkout receives the first two rules. An assertion catches accidental inclusion of the third. The receipt contains a SHA-256 digest of the exact UTF-8 prompt. IDs and timestamps vary across runs.

## Design choices

| Problem | Behavior |
| --- | --- |
| A rule belongs to a different feature | Walk the selected scope and its ancestors. Extra scopes require an explicit connection. |
| A required rule is stale or too large | Fail before dispatch. Include optional records only when their dependencies fit. |
| An agent suggests a change | Preserve the proposal and source evidence for review. Check versions and manual locks on acceptance. |
| A write fails halfway through | Commit records, versions, audit events and outbox entries in a single SQLite transaction. |

The byte budget makes serialization measurable across providers. Token counts depend on the target model. A receipt shows what the compiler assembled. It cannot prove how a provider processed the prompt or whether a source is true.

## Code tour

1. [Compiler](packages/core/src/compiler.ts) selects records, resolves dependencies and stores the packet.
2. [Engine](packages/core/src/engine.ts) validates evidence and applies reviewed changes.
3. [Storage](packages/storage/src/database.ts) contains the schema, event outbox and FTS5 projection.
4. [Tests](test/context.test.ts) exercise scope isolation, stale evidence, rollback, protected edits and concurrent runs.

The included [adapter](packages/adapters/src/fixture.ts) is a deterministic test fixture. The demo uses an in-memory database and makes no model calls. The desktop UI, provider credentials and live sessions are outside this repository.

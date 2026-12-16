# Engineering Discipline: Deep Modules, Seams & TDD

Consult this reference during `spec-apply` to keep the codebase AI-maintainable and prevent self-serving tests.

## 1. Deep Modules & Public Seams

- **Deep Modules**: Hide substantial behaviour behind a small, simple public interface (`small interface + deep implementation`). Apply the deletion test: if removing a wrapper does not push complexity onto its callers, delete the pass-through layer.
- **Boundary Discipline**: Concentrate external adapters and validation at system edges (network, Feishu SDK, child-process CLIs, filesystem, SQLite). Keep core state transitions and domain rules pure or behind clean injected interfaces so behavioural tests run fast and deterministically.
- **Test Only at Public Seams**: Exercise modules through the exact public interface real callers use. Never reach inside to test private helpers or assert against hidden internal state.

## 2. Four Banned Testing Anti-Patterns

1. **Implementation-Coupled Tests**: Mocking internal collaborators rather than external boundaries, causing tests to break during behaviour-preserving refactors.
2. **Tautological Assertions**: Recomputing the expected output with the same formula as production code so the test passes by construction. Derive expected values from independent literals or worked examples in the spec.
3. **Mock Drift**: Returning invented payloads at external boundaries (e.g., Feishu events, ACP JSON-RPC frames) that the real external service never emits. Ground boundary fixtures in official schemas or recorded payloads.
4. **Horizontal Batching**: Writing dozens of tests upfront before any implementation. Work strictly one vertical tracer-bullet slice at a time (`1 failing behavioural test -> minimal passing code -> next slice`).

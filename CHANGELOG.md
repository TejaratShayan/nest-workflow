# Changelog

## 0.1.4

### Bug fixes and test hardening

- Fix stale released database client binding in `AsyncLocalStorage` across nested `runInTransaction` / `runWithoutTransaction` calls, discard poisoned leases before re-acquiring, and prevent spurious `ROLLBACK` after a failed `COMMIT`.
- Guard `AbstractWorkflowResolver.resolve()` against non-advancing cursors and unbounded `GOTO` cycles (`WF_1005`).
- Fix duplicate `stepKey` override lookup inconsistency, block prototype traversal (`__proto__`, `constructor`, `prototype`) in `skipCondition` paths, and guard non-positive timeouts in `WorkflowExecutor`.
- Harden `WorkflowCompiler` metadata validation (`externalInTransaction.reason`, non-finite timeouts/delays), `isWorkflowPlan` null safety, circular `WorkflowPlan` cycle detection, `StepExecutionException` HTTP status preservation, frozen error logging marker, and optional `WorkflowModuleOptions.providers`.
- Expanded automated test suite from 106 to 162 tests.

## 0.1.3

- Link the full GitHub Wiki, API reference, architecture and implementation scenarios from the npm README.
- Documentation-only release; runtime code unchanged. The Wiki reference signatures describe the preceding runtime-identical version.

## 0.1.2

### Documentation and packaging

- Complete npm README with installation, configuration, integration examples, API behavior, troubleshooting and known limitations.
- Added package discovery metadata, changelog and contribution guidance.
- Added links to the combined NestJS integration guide. No runtime source changes.

## 0.1.1

- Initial supported public npm release with MIT license.
- Generic example and test-fixture cleanup; GitHub CI and release preparation.

The 0.0.0-stage version is an npm staging placeholder, not a functional release.

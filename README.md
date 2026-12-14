# Nest Infra Workflow

[![npm](https://img.shields.io/npm/v/@nest-infra/workflow)](https://www.npmjs.com/package/@nest-infra/workflow) [![CI](https://github.com/TejaratShayan/nest-workflow/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/TejaratShayan/nest-workflow/actions/workflows/ci.yml) [![License](https://img.shields.io/badge/license-MIT-blue)](https://github.com/TejaratShayan/nest-workflow/blob/main/LICENSE)

A reusable in-process workflow compiler and executor for NestJS, with ordered steps, transaction boundaries, controlled retries, compensation, and application-owned persistence/outbox adapters.

**Version documented:** 0.1.3. See the [combined integration guide](https://github.com/TejaratShayan/nest-workflow/blob/main/docs/integration.md).


## Documentation

- [Complete Wiki](https://github.com/TejaratShayan/nest-workflow/wiki)
- [Public API reference](https://github.com/TejaratShayan/nest-workflow/wiki/API-Index)
- [Architecture and internals](https://github.com/TejaratShayan/nest-workflow/wiki/Deep-Dive)
- [Implementation scenarios](https://github.com/TejaratShayan/nest-workflow/wiki/Implementation-Scenarios)

## Contents

- [1. Install](#1-install)
- [2. Concepts and execution flow](#2-concepts-and-execution-flow)
- [3. Complete read-only example](#3-complete-read-only-example)
- [4. Step metadata](#4-step-metadata)
- [5. Production NestJS adapters](#5-production-nestjs-adapters)
- [6. Conditional and dynamic workflows](#6-conditional-and-dynamic-workflows)
- [7. Errors, observability and testing](#7-errors-observability-and-testing)
- [8. Troubleshooting](#8-troubleshooting)
- [Development](#development)

## 1. Install

```bash
npm install @nest-infra/workflow@0.1.3
```

Peer dependencies: NestJS common 11 or 12, reflect-metadata 0.2 and RxJS 7.8. The release was built and tested with Node 24.21 and NestJS 12. The workflow package does not provision a database, queue, worker, workflow-state store or dashboard.

## 2. Concepts and execution flow

```text
Controller/resolver -> Application use case
                     -> WorkflowCompiler.compile(key)
                     -> WorkflowExecutor.execute(plan, input, overrides?)
                     -> ordered step groups
                         -> host transaction / no-transaction adapter
                         -> step execution + retry / timeout
                         -> optional recorded external call / recovery outbox
                     -> resulting state or exception
```

A step has metadata, an asynchronous execute(request, state) method and an optional compensate(request, state). Input is read-only by convention/type; state is created for each execution. Keep business logic and dependencies in your application, and use state for intermediate results rather than global variables. Compilation validates definitions, rejects duplicate and unknown keys, and produces an immutable plan.

## 3. Complete read-only example

The example has no database or outbox; the adapters deliberately fail if a step accidentally requires either. Do not use these adapters for write workflows.

```ts
import 'reflect-metadata';
import { Injectable, Module, OnModuleInit } from '@nestjs/common';
import {
  WorkflowModule, WorkflowCompiler, WorkflowExecutor, WorkflowDefinition,
  ExecutionBoundary, StepCapability, WORKFLOW_TRANSACTION_MANAGER,
  WORKFLOW_OUTBOX, AbstractUseCase,
} from '@nest-infra/workflow';

type Input = { name: string };
type State = { name: string; greeting: string };

const greetingWorkflow: WorkflowDefinition<Input, State> = {
  key: 'greet',
  createInitialState: () => ({ name: '', greeting: '' }),
  steps: [
    {
      metadata: {
        key: 'normalize', name: 'Normalize name', version: 1,
        capability: StepCapability.Validate,
        boundary: ExecutionBoundary.NoTransaction,
      },
      async execute(input, state) {
        state.name = input.name.trim();
        if (!state.name) throw new Error('Name is required');
      },
    },
    {
      metadata: {
        key: 'greet', name: 'Build greeting', version: 1,
        capability: StepCapability.Read,
        boundary: ExecutionBoundary.NoTransaction,
      },
      async execute(_input, state) {
        state.greeting = 'Hello ' + state.name;
      },
    },
  ],
};

@Injectable()
export class GreetingUseCase
  extends AbstractUseCase<Input, State> implements OnModuleInit {
  constructor(
    private readonly compiler: WorkflowCompiler,
    private readonly executor: WorkflowExecutor,
  ) { super(); }

  onModuleInit() {
    this.compiler.register(greetingWorkflow);
    this.compiler.compile<Input, State>('greet');
  }

  execute(input: Input): Promise<State> {
    return this.executor.execute(
      this.compiler.compile<Input, State>('greet'), input,
    );
  }
}

const forbidden = async (): Promise<never> => {
  throw new Error('Database transactions and outbox are disabled');
};

@Module({
  imports: [WorkflowModule.register({
    providers: [
      {
        provide: WORKFLOW_TRANSACTION_MANAGER,
        useValue: {
          runWithoutTransaction: <T>(fn: () => Promise<T>) => fn(),
          runInTransaction: forbidden,
        },
      },
      {
        provide: WORKFLOW_OUTBOX,
        useValue: { enqueue: forbidden, dispatchSync: forbidden },
      },
    ],
  })],
  providers: [GreetingUseCase],
  exports: [GreetingUseCase],
})
export class GreetingModule {}
```

Import GreetingModule in the root module and inject GreetingUseCase in a controller. Calling execute({ name: ' Ada ' }) returns { name: 'Ada', greeting: 'Hello Ada' }. Register each definition once, not for each request. Register WorkflowModule once for the application; it is global by default (global: false opts out). AbstractUseCase itself is a lightweight typed base class; it does not automatically compile/execute a workflow.

## 4. Step metadata

| Field | Meaning |
|---|---|
| key, name, version | Required stable step identity, label and version. |
| description, tags | Optional descriptive metadata. |
| capability | Validate, Read, Write, External. |
| executionMode | Sync is supported. Async is reserved and rejected by the compiler in this release. |
| boundary | Continue, CommitBefore, NoTransaction. |
| retry | maxAttempts, optional fixed/exponential backoff and delayMs, required retryOn predicate. |
| timeout | ms; allowed only on steps that are not Write or External. |
| externalInTransaction | Explicit justification for an external call that deliberately holds a DB transaction. |

The default path is transactional; for pure read/validation workflows set NoTransaction explicitly if no transaction adapter is available. Do not copy the exported legacy unreviewed waiver into new steps.

### Transactions, external calls and compensation

- Continue: keep work in the current transaction group.
- CommitBefore: commit prior work, then start a new transaction group.
- NoTransaction: commit open work, release the pinned connection, execute without a database transaction, then start a fresh group when needed. This applies to nested workflows too.
- The executor compensates already committed successful steps in reverse order when a later group fails; rolled-back steps do not need normal DB compensation. Compensation is application code, not automatic rollback of an external API. Failed compensation is logged and recovery recording is best effort; inspect and reconcile incomplete operations.
- External steps should use NoTransaction unless a documented, reviewed waiver is justified. Never keep a database transaction open across a slow network call.
- A workflow timeout is not a cancellation guarantee. The compiler rejects timeout metadata on Write and External steps, and rejects Write + NoTransaction. For external calls use a real deadline/AbortSignal in the HTTP client, not workflow timeout metadata. Make writes/external effects idempotent.
- Retry only errors explicitly classified as transient, and only when replay is safe. Never retry arbitrary validation/financial/business refusals.

```ts
// Metadata fragment for an idempotent external read.
const metadata = {
  key: 'fetch-metadata',
  name: 'Fetch metadata',
  version: 1,
  capability: StepCapability.External,
  boundary: ExecutionBoundary.NoTransaction,
  retry: {
    maxAttempts: 2,
    backoff: 'fixed' as const,
    delayMs: 200,
    retryOn: (error: Error) => error.name === 'TransientReadError',
  },
};
```

## 5. Production NestJS adapters

WorkflowModule.register({ imports, providers, global }) accepts ordinary NestJS providers. Bind WORKFLOW_TRANSACTION_MANAGER and WORKFLOW_OUTBOX to your infrastructure. Default WORKFLOW_LOGGER uses Nest Logger; WORKFLOW_STEP_SCOPE uses AsyncLocalStorage and STEP_REGISTRY stores step instances by workflow/step key.

Prisma integration uses PrismaWorkflowTransactionManager(pool, transactionContext). Inject the pinned pool exported by @nest-infra/prisma-generator; use its same exported transactionContext in all repositories. A pinned client is backed by exactly one connection. Do not replace it with a normal multi-connection pool or an interactive callback transaction: explicit BEGIN/COMMIT and early boundaries require connection affinity.

OutboxWorkflowAdapter adapts a host service with create({ type, payload, maxRetries? }) -> Promise<{id:string}> and flushSync(message, handler) -> Promise<void>. The host implements durable storage, retries, handler dispatch, duplicate prevention, restart recovery and cleanup. The package does not ship a ready-made database outbox or a separate worker. Use an explicit fail-closed outbox for a simple synchronous workflow that does not use recorded external effects. The compiler rejects Async steps; this adapter supports recorded external calls and recovery records, not a general async step scheduler.

[Combined implementation](https://github.com/TejaratShayan/nest-workflow/blob/main/docs/integration.md) shows concrete module wiring with Prisma and Logger.

## 6. Conditional and dynamic workflows

Pass an array of FlowStepOverride as the third execute argument:

```ts
import { StepControlAction, FlowStepOverride } from '@nest-infra/workflow';

const overrides: FlowStepOverride[] = [{
  stepKey: 'greet',
  stepOrder: 2,
  required: true,
  skipCondition: { field: 'input.name', op: 'eq', value: 'skip' },
  onSkip: StepControlAction.Skip,
  onFail: StepControlAction.Fail,
}];
```

Supported comparisons: eq, neq, gt, gte, lt, lte, in, nin. Overrides are ordered first, remaining steps retain original order; unknown step overrides are ignored in this version. Optional failure can skip, and Complete can terminate the flow early. Validate user-supplied override configurations in the host; never allow untrusted input to bypass required business/security checks.

For metadata-driven decisions, AbstractWorkflowResolver.resolve(payload, productId, chainId?) combines host ISchemaResolver, IBatchBuilder and IDecisionResolver with WorkflowExecutor, running batches and applying navigation decisions. StepRegistry, navigation and batch value objects are exported. The host owns the schema, decision logic, versioning and authorization. This is not a BPMN engine or durable scheduler.

## 7. Errors, observability and testing

StepExecutionException carries workflow and step context plus a wrapped error. Compiler errors include duplicate workflow/step keys, empty workflow and unknown workflow. Map to the consumer's HTTP/GraphQL contract at the boundary, retaining useful correlation and not exposing raw exception internals. Workflow has its own WorkflowBaseException, not the same base class as @nest-infra/exception.

currentWorkflowStep() returns the active workflowKey and stepKey when using AlsWorkflowStepScope. Pass it to Prisma configureHistoryStepResolver. Workflow logging and request logging are separate concerns.

Test compilation and every business step; test happy path, rollback, nested boundaries, commit-before compensation, idempotency, external deadlines, restart and outbox failures in the actual infrastructure. This release has 106 package tests; real database/outbox integration remains a host acceptance requirement.

## 8. Troubleshooting

| Symptom | Check |
|---|---|
| Nest cannot resolve transaction/outbox provider | Bind both exported tokens in WorkflowModule.register. |
| Duplicate workflow key | Register once during module initialization. |
| Slow step holds connection | Use NoTransaction and review compensation semantics. |
| Async step rejected | The current compiler rejects Async metadata; use synchronous steps or implement a separate durable worker in the host. |
| State lost after restart | This executor is in-process; implement durable state/recovery if required. |
| Error not mapped to the application's contract | Implement the application's exception mapping. |

## Development

```bash
npm ci --legacy-peer-deps --ignore-scripts
npm run type-check
npm test
npm run build
npm pack
```

See [source contracts](https://github.com/TejaratShayan/nest-workflow/blob/main/src/domain/types.ts), [ports](https://github.com/TejaratShayan/nest-workflow/blob/main/src/domain/ports.ts) and [tests](https://github.com/TejaratShayan/nest-workflow/tree/main/test/). MIT [LICENSE](https://github.com/TejaratShayan/nest-workflow/blob/main/LICENSE). CI and npm publication are separate workflows; configure npm Trusted Publishing before invoking publish.yml.

## Project resources

- [Runnable integration smoke example](https://github.com/TejaratShayan/nest-workflow/blob/main/examples/consumer-smoke.cjs)

- [Changelog](https://github.com/TejaratShayan/nest-workflow/blob/main/CHANGELOG.md)
- [Contributing](https://github.com/TejaratShayan/nest-workflow/blob/main/CONTRIBUTING.md)
- [Report an issue](https://github.com/TejaratShayan/nest-workflow/issues) (include versions and a minimal reproduction; never include private credentials or data).
- [MIT license](https://github.com/TejaratShayan/nest-workflow/blob/main/LICENSE)

The published package has a compiled JavaScript entry point and TypeScript declarations. See the version-specific npm page for exact contents. Documentation releases do not change runtime behavior. The historical 0.0.0-stage placeholder is not a supported release.

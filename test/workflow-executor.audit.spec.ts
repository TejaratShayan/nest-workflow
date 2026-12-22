import { WorkflowCompiler } from '../src/application/workflow-compiler.service';
import { WorkflowExecutor } from '../src/application/workflow-executor.service';
import {
  StepControlException,
  StepExecutionException,
} from '../src/domain/errors';
import {
  WorkflowLogger,
  WorkflowOutbox,
  WorkflowTransactionManager,
} from '../src/domain/ports';
import {
  ExecutionBoundary,
  ExecutionMode,
  flattenSteps,
  FlowStepOverride,
  isWorkflowPlan,
  SkipCondition,
  StepCapability,
  StepControlAction,
  WorkflowPlan,
  WorkflowStep,
} from '../src/domain/types';
import { WorkflowErrorCode } from '../src/domain/workflow-error-code.enum';
import {
  WORKFLOW_COMPENSATION_FAILED,
  WORKFLOW_STEP_TIMED_OUT,
} from '../src/domain/workflow-outbox-types';
import { isErrorLogged } from '../src/exceptions/error-logged.marker';
import {
  AlsWorkflowStepScope,
  currentWorkflowStep,
} from '../src/infrastructure/workflow-step-context';

interface TestState {
  log: string[];
  flag?: boolean;
  nested?: { count?: number; tag?: string };
}

function makeDeps() {
  const logs: Array<{ level: string; message: string; error?: unknown }> = [];
  const logger: WorkflowLogger = {
    debug: (message) => logs.push({ level: 'debug', message }),
    log: (message) => logs.push({ level: 'log', message }),
    warn: (message) => logs.push({ level: 'warn', message }),
    error: (message, error) => logs.push({ level: 'error', message, error }),
  };
  const outboxRows: Array<{ type: string; payload: Record<string, unknown> }> =
    [];
  const outbox: WorkflowOutbox = {
    enqueue: async (input) => {
      outboxRows.push({ type: input.type, payload: input.payload });
      return { id: `msg-${outboxRows.length}` };
    },
    dispatchSync: async (_msg, handler) => handler(),
  };
  const tx: WorkflowTransactionManager = {
    runInTransaction: (fn) => fn(),
    runWithoutTransaction: (fn) => fn(),
  };
  const scope = new AlsWorkflowStepScope();
  const executor = new WorkflowExecutor(tx, outbox, logger, scope);
  return { executor, logger, logs, outbox, outboxRows, tx, scope };
}

function makeOverride(
  stepKey: string,
  stepOrder: number,
  extra: Partial<FlowStepOverride> = {},
): FlowStepOverride {
  return {
    stepKey,
    stepOrder,
    required: true,
    skipCondition: null,
    onSkip: StepControlAction.Skip,
    onFail: StepControlAction.Fail,
    ...extra,
  };
}

describe('WorkflowExecutor — skipCondition, control actions & overrides', () => {
  it.each<[SkipCondition, Record<string, unknown>, Partial<TestState>, boolean]>([
    [{ field: 'input.amount', op: 'eq', value: 10 }, { amount: 10 }, {}, true],
    [{ field: 'input.amount', op: 'eq', value: 10 }, { amount: 11 }, {}, false],
    [{ field: 'input.amount', op: 'neq', value: 10 }, { amount: 11 }, {}, true],
    [{ field: 'input.amount', op: 'gt', value: 10 }, { amount: 11 }, {}, true],
    [{ field: 'input.amount', op: 'gt', value: 10 }, { amount: 10 }, {}, false],
    [{ field: 'input.amount', op: 'gte', value: 10 }, { amount: 10 }, {}, true],
    [{ field: 'input.amount', op: 'lt', value: 10 }, { amount: 9 }, {}, true],
    [{ field: 'input.amount', op: 'lte', value: 10 }, { amount: 10 }, {}, true],
    [{ field: 'input.amount', op: 'gt', value: 10 }, { amount: '20' }, {}, false],
    [{ field: 'input.amount', op: 'gt', value: 10 }, { amount: Number.NaN }, {}, false],
    [{ field: 'input.role', op: 'in', value: ['admin', 'ops'] }, { role: 'ops' }, {}, true],
    [{ field: 'input.role', op: 'in', value: ['admin'] }, { role: 'user' }, {}, false],
    [{ field: 'input.role', op: 'in', value: 'admin' }, { role: 'admin' }, {}, false],
    [{ field: 'input.role', op: 'nin', value: ['admin'] }, { role: 'user' }, {}, true],
    [{ field: 'input.role', op: 'nin', value: ['admin'] }, { role: 'admin' }, {}, false],
    [{ field: 'state.nested.count', op: 'gte', value: 5 }, {}, { nested: { count: 5 } }, true],
    [{ field: 'nested.tag', op: 'eq', value: 'vip' }, {}, { nested: { tag: 'vip' } }, true],
    [{ field: 'amount', op: 'eq', value: 42 }, { amount: 42 }, { nested: { count: 99 } }, true],
    [{ field: 'input.missing.deep', op: 'eq', value: undefined }, {}, {}, true],
    [{ field: 'input.amount', op: 'unknown' as SkipCondition['op'], value: 10 }, { amount: 10 }, {}, false],
  ])(
    'evaluates condition %j -> skipped=%s',
    async (condition, input, stateSeed, shouldSkip) => {
      const { executor } = makeDeps();
      const plan: WorkflowPlan<Record<string, unknown>, TestState> = {
        key: 'cond-wf',
        createInitialState: () => ({ log: [], ...stateSeed }),
        steps: [
          {
            metadata: { key: 'target', name: 'target', version: 1 },
            execute: async (_req, s) => {
              s.log.push('ran');
            },
          },
        ],
      };

      const state = await executor.execute(plan, input, [
        makeOverride('target', 1, {
          skipCondition: condition,
          onSkip: StepControlAction.Skip,
        }),
      ]);

      expect(state.log).toEqual(shouldSkip ? [] : ['ran']);
    },
  );

  it('blocks prototype traversal segments (__proto__, constructor, prototype) in skipCondition fields', async () => {
    const { executor } = makeDeps();
    const plan: WorkflowPlan<Record<string, unknown>, TestState> = {
      key: 'proto-wf',
      createInitialState: () => ({ log: [] }),
      steps: [
        {
          metadata: { key: 's', name: 's', version: 1 },
          execute: async (_req, s) => {
            s.log.push('ran');
          },
        },
      ],
    };

    for (const field of [
      'input.constructor',
      'input.__proto__',
      'input.constructor.prototype',
      'state.constructor',
    ]) {
      const state = await executor.execute(plan, {}, [
        makeOverride('s', 1, {
          skipCondition: { field, op: 'neq', value: undefined },
          onSkip: StepControlAction.Skip,
        }),
      ]);
      // Because prototype segments resolve to undefined, `neq undefined` is false -> step runs
      expect(state.log).toEqual(['ran']);
    }
  });

  it('throws StepControlException (WF_1007) and compensates committed groups when onSkip is Fail', async () => {
    const { executor } = makeDeps();
    const compensated: string[] = [];

    const plan: WorkflowPlan<{ block: boolean }, TestState> = {
      key: 'skip-fail-wf',
      createInitialState: () => ({ log: [] }),
      steps: [
        {
          metadata: { key: 's1', name: 's1', version: 1 },
          execute: async (_r, s) => {
            s.log.push('s1');
          },
          compensate: async () => {
            compensated.push('s1');
          },
        },
        {
          metadata: {
            key: 's2',
            name: 's2',
            version: 1,
            boundary: ExecutionBoundary.CommitBefore,
          },
          execute: async (_r, s) => {
            s.log.push('s2');
          },
        },
      ],
    };

    const error = await executor
      .execute(plan, { block: true }, [
        makeOverride('s1', 1),
        makeOverride('s2', 2, {
          skipCondition: { field: 'input.block', op: 'eq', value: true },
          onSkip: StepControlAction.Fail,
        }),
      ])
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StepControlException);
    expect((error as StepControlException).getResponse()).toMatchObject({
      devKey: WorkflowErrorCode.WF_1007,
      details: { workflowKey: 'skip-fail-wf', stepKey: 's2' },
    });
    expect(compensated).toEqual(['s1']);
  });

  it('completes flow early without compensation when onSkip is Complete', async () => {
    const { executor } = makeDeps();
    const compensated: string[] = [];

    const plan: WorkflowPlan<{ done: boolean }, TestState> = {
      key: 'skip-complete-wf',
      createInitialState: () => ({ log: [] }),
      steps: [
        {
          metadata: { key: 's1', name: 's1', version: 1 },
          execute: async (_r, s) => {
            s.log.push('s1');
          },
          compensate: async () => {
            compensated.push('s1');
          },
        },
        {
          metadata: { key: 's2', name: 's2', version: 1 },
          execute: async (_r, s) => {
            s.log.push('s2');
          },
        },
        {
          metadata: {
            key: 's3',
            name: 's3',
            version: 1,
            boundary: ExecutionBoundary.CommitBefore,
          },
          execute: async (_r, s) => {
            s.log.push('s3');
          },
        },
      ],
    };

    const state = await executor.execute(plan, { done: true }, [
      makeOverride('s1', 1),
      makeOverride('s2', 2, {
        skipCondition: { field: 'input.done', op: 'eq', value: true },
        onSkip: StepControlAction.Complete,
      }),
      makeOverride('s3', 3),
    ]);

    expect(state.log).toEqual(['s1']);
    expect(compensated).toEqual([]);
  });

  it('uses the lowest stepOrder override consistently when duplicate stepKey overrides are supplied unsorted', async () => {
    const { executor } = makeDeps();
    const plan: WorkflowPlan<Record<string, unknown>, TestState> = {
      key: 'dup-override-wf',
      createInitialState: () => ({ log: [] }),
      steps: [
        {
          metadata: { key: 's1', name: 's1', version: 1 },
          execute: async () => {
            throw new Error('fail');
          },
        },
        {
          metadata: { key: 's2', name: 's2', version: 1 },
          execute: async (_r, s) => {
            s.log.push('s2');
          },
        },
      ],
    };

    // Unsorted duplicate overrides for s1: stepOrder 10 (Fail) appears first in array,
    // stepOrder 1 (Skip) appears second -> sorted order picks stepOrder 1 (Skip)
    const state = await executor.execute(plan, {}, [
      makeOverride('s1', 10, { onFail: StepControlAction.Fail }),
      makeOverride('s1', 1, { onFail: StepControlAction.Skip }),
      makeOverride('s2', 2),
    ]);

    expect(state.log).toEqual(['s2']);
  });
});

describe('WorkflowExecutor — retry, timeout, compensation & concurrency', () => {
  it('stops retrying immediately when retryOn returns false (including for non-Error throws)', async () => {
    const { executor } = makeDeps();
    let attempts = 0;
    const seenErrors: Error[] = [];

    const plan: WorkflowPlan<unknown, TestState> = {
      key: 'retry-predicate',
      createInitialState: () => ({ log: [] }),
      steps: [
        {
          metadata: {
            key: 's1',
            name: 's1',
            version: 1,
            retry: {
              maxAttempts: 5,
              retryOn: (err) => {
                seenErrors.push(err);
                return false;
              },
            },
          },
          execute: async () => {
            attempts += 1;
            throw 'plain-failure';
          },
        },
      ],
    };

    await expect(executor.execute(plan, {})).rejects.toBeInstanceOf(
      StepExecutionException,
    );
    expect(attempts).toBe(1);
    expect(seenErrors).toHaveLength(1);
    expect(seenErrors[0]).toBeInstanceOf(Error);
    expect(seenErrors[0].message).toBe('plain-failure');
  });

  it('applies exponential backoff delays and logs each retry attempt', async () => {
    const { executor, logs } = makeDeps();
    let attempts = 0;

    const plan: WorkflowPlan<unknown, TestState> = {
      key: 'backoff-wf',
      createInitialState: () => ({ log: [] }),
      steps: [
        {
          metadata: {
            key: 'flaky',
            name: 'flaky',
            version: 1,
            retry: {
              maxAttempts: 4,
              backoff: 'exponential',
              delayMs: 5,
              retryOn: () => true,
            },
          },
          execute: async () => {
            attempts += 1;
            if (attempts < 4) throw new Error(`try ${attempts}`);
          },
        },
      ],
    };

    await executor.execute(plan, {});

    expect(attempts).toBe(4);
    const warns = logs.filter((l) => l.level === 'warn').map((l) => l.message);
    expect(warns).toEqual([
      'Step flaky failed (attempt 1/4) — retrying in 5ms: try 1',
      'Step flaky failed (attempt 2/4) — retrying in 10ms: try 2',
      'Step flaky failed (attempt 3/4) — retrying in 20ms: try 3',
    ]);
  });

  it('handles timeout + retry cleanly and records WORKFLOW_STEP_TIMED_OUT without unhandled rejections', async () => {
    const { executor, outboxRows } = makeDeps();
    let attempts = 0;
    const lateTimers: ReturnType<typeof setTimeout>[] = [];

    const plan: WorkflowPlan<unknown, TestState> = {
      key: 'timeout-retry-wf',
      createInitialState: () => ({ log: [] }),
      steps: [
        {
          metadata: {
            key: 'slow-then-fast',
            name: 'slow-then-fast',
            version: 1,
            capability: StepCapability.Read,
            timeout: { ms: 10 },
            retry: { maxAttempts: 2, delayMs: 0, retryOn: () => true },
          },
          execute: () => {
            attempts += 1;
            if (attempts === 1) {
              return new Promise<void>((_resolve, reject) => {
                lateTimers.push(
                  setTimeout(() => reject(new Error('late reject')), 30),
                );
              });
            }
            return Promise.resolve();
          },
        },
      ],
    };

    try {
      await executor.execute(plan, {});
      // Wait past late rejection to verify no unhandledRejection occurs
      await new Promise((r) => setTimeout(r, 45));

      expect(attempts).toBe(2);
      expect(outboxRows).toEqual([
        {
          type: WORKFLOW_STEP_TIMED_OUT,
          payload: {
            workflowKey: 'timeout-retry-wf',
            stepKey: 'slow-then-fast',
            timeoutMs: 10,
          },
        },
      ]);
    } finally {
      for (const t of lateTimers) clearTimeout(t);
    }
  });

  it('compensates every remaining committed step in reverse order even when multiple compensations fail', async () => {
    const { executor, outboxRows } = makeDeps();
    const order: string[] = [];

    const makeStep = (
      key: string,
      opts: {
        boundary?: ExecutionBoundary;
        failCompensate?: boolean;
        noCompensate?: boolean;
      } = {},
    ): WorkflowStep<string, unknown, TestState> => ({
      metadata: {
        key,
        name: key,
        version: 1,
        ...(opts.boundary && { boundary: opts.boundary }),
      },
      execute: async (_r, s) => {
        s.log.push(key);
      },
      ...(opts.noCompensate
        ? {}
        : {
            compensate: async () => {
              order.push(key);
              if (opts.failCompensate) {
                throw new Error(`${key} undo boom`);
              }
            },
          }),
    });

    const plan: WorkflowPlan<unknown, TestState> = {
      key: 'multi-comp-fail',
      createInitialState: () => ({ log: [] }),
      steps: [
        makeStep('a', { failCompensate: true }),
        makeStep('b', { noCompensate: true }),
        makeStep('c', { boundary: ExecutionBoundary.NoTransaction, failCompensate: true }),
        makeStep('d', { boundary: ExecutionBoundary.CommitBefore }),
        {
          metadata: {
            key: 'boom',
            name: 'boom',
            version: 1,
            boundary: ExecutionBoundary.CommitBefore,
          },
          execute: async () => {
            throw new Error('triggering failure');
          },
        },
      ],
    };

    await expect(executor.execute(plan, {})).rejects.toThrow(
      'triggering failure',
    );

    expect(order).toEqual(['d', 'c', 'a']);
    expect(outboxRows).toEqual([
      {
        type: WORKFLOW_COMPENSATION_FAILED,
        payload: {
          workflowKey: 'multi-comp-fail',
          stepKey: 'c',
          error: 'c undo boom',
        },
      },
      {
        type: WORKFLOW_COMPENSATION_FAILED,
        payload: {
          workflowKey: 'multi-comp-fail',
          stepKey: 'a',
          error: 'a undo boom',
        },
      },
    ]);
  });

  it('logs frozen (non-extensible) errors only once across nested workflows', async () => {
    const { executor, logs } = makeDeps();
    const frozenError = Object.freeze(new Error('frozen core error'));

    const inner: WorkflowPlan<unknown, TestState> = {
      key: 'inner-frozen',
      createInitialState: () => ({ log: [] }),
      steps: [
        {
          metadata: {
            key: 'ext',
            name: 'ext',
            version: 1,
            capability: StepCapability.External,
            executionMode: ExecutionMode.Sync,
            boundary: ExecutionBoundary.NoTransaction,
          },
          execute: async () => {
            throw frozenError;
          },
        },
      ],
    };

    const outer: WorkflowPlan<unknown, TestState> = {
      key: 'outer-frozen',
      createInitialState: () => ({ log: [] }),
      steps: [
        {
          metadata: { key: 'call-inner', name: 'call-inner', version: 1 },
          execute: async () => {
            await executor.execute(inner, {});
          },
        },
      ],
    };

    const thrown = await executor.execute(outer, {}).catch((e: unknown) => e);
    expect(isErrorLogged(frozenError)).toBe(true);
    expect(isErrorLogged(thrown)).toBe(true);

    const errorLogs = logs.filter((l) => l.level === 'error');
    expect(errorLogs).toHaveLength(2);
    expect(errorLogs[0].error).toBe(frozenError);
    expect(errorLogs[1].error).toBeUndefined();
    expect(errorLogs[1].message).toContain(
      '(stack logged by the inner workflow)',
    );
  });

  it('isolates state and step scope across 25 concurrent executions of the same compiled plan', async () => {
    const { executor } = makeDeps();
    const compiler = new WorkflowCompiler();
    compiler.register<{ id: number }, { trace: string[] }>({
      key: 'concurrent-wf',
      createInitialState: () => ({ trace: [] }),
      steps: [
        {
          metadata: { key: 's1', name: 's1', version: 1 },
          execute: async (req, state) => {
            await new Promise((r) => setImmediate(r));
            const ref = currentWorkflowStep();
            state.trace.push(`${req.id}:${ref?.workflowKey}/${ref?.stepKey}`);
          },
        },
        {
          metadata: { key: 's2', name: 's2', version: 1 },
          execute: async (req, state) => {
            await new Promise((r) => setImmediate(r));
            const ref = currentWorkflowStep();
            state.trace.push(`${req.id}:${ref?.workflowKey}/${ref?.stepKey}`);
          },
        },
      ],
    });

    const plan = compiler.compile<{ id: number }, { trace: string[] }>(
      'concurrent-wf',
    );
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, id) => executor.execute(plan, { id })),
    );

    results.forEach((state, id) => {
      expect(state.trace).toEqual([
        `${id}:concurrent-wf/s1`,
        `${id}:concurrent-wf/s2`,
      ]);
    });
  });

  it('handles nested WorkflowPlans, guards isWorkflowPlan(null), and rejects circular plans', () => {
    expect(isWorkflowPlan(null as unknown as WorkflowStep)).toBe(false);
    expect(isWorkflowPlan(undefined as unknown as WorkflowStep)).toBe(false);

    const stepA: WorkflowStep = {
      metadata: { key: 'a', name: 'a', version: 1 },
      execute: async () => undefined,
    };
    const stepB: WorkflowStep = {
      metadata: { key: 'b', name: 'b', version: 1 },
      execute: async () => undefined,
    };
    const subPlan: WorkflowPlan<unknown, unknown> = {
      key: 'sub',
      steps: [stepB],
      createInitialState: () => ({}),
    };
    expect(flattenSteps([stepA, subPlan]).map((s) => s.metadata.key)).toEqual([
      'a',
      'b',
    ]);

    const cyclic: WorkflowPlan<unknown, unknown> = {
      key: 'cycle',
      steps: [],
      createInitialState: () => ({}),
    };
    (cyclic as { steps: unknown[] }).steps = [cyclic];
    expect(() => flattenSteps([cyclic])).toThrow(
      'Circular workflow plan detected: "cycle"',
    );
  });
});

import { WorkflowCompiler } from '../src/application/workflow-compiler.service';
import { WorkflowExecutor } from '../src/application/workflow-executor.service';
import {
  WorkflowLogger,
  WorkflowOutbox,
  WorkflowTransactionManager,
} from '../src/domain/ports';
import {
  ExecutionBoundary,
  ExecutionMode,
  FlowStepOverride,
  StepCapability,
  StepControlAction,
  WorkflowDefinition,
  WorkflowStep,
} from '../src/domain/types';
import {
  WORKFLOW_COMPENSATION_FAILED,
  WORKFLOW_STEP_TIMED_OUT,
} from '../src/domain/workflow-outbox-types';

/**
 * What the engine does when something has already gone wrong.
 *
 * These are the paths nobody watches: a compensation that itself fails, a step that ran past its
 * timeout, an External step whose failure an override was supposed to absorb. Each used to end in
 * a log line or in nothing at all.
 */

const silentLogger: WorkflowLogger = {
  debug: () => undefined,
  log: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

class FakeTransactionManager implements WorkflowTransactionManager {
  runWithoutTransaction<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }

  runInTransaction<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }
}

interface State {
  log: string[];
}

interface Recorded {
  type: string;
  payload: Record<string, unknown>;
}

function makeOutbox(): { outbox: WorkflowOutbox; recorded: Recorded[] } {
  const recorded: Recorded[] = [];
  return {
    recorded,
    outbox: {
      enqueue: (input) => {
        recorded.push({ type: input.type, payload: input.payload });
        return Promise.resolve({ id: `msg-${recorded.length}` });
      },
      dispatchSync: (_message, handler) => handler(),
    },
  };
}

function makeExecutor(outbox: WorkflowOutbox): WorkflowExecutor {
  return new WorkflowExecutor(
    new FakeTransactionManager(),
    outbox,
    silentLogger,
  );
}

function workflowOf(
  steps: WorkflowStep<string, unknown, State>[],
  key = 'wf',
): WorkflowDefinition<unknown, State> {
  return { key, steps, createInitialState: () => ({ log: [] }) };
}

describe('WorkflowExecutor — a failed compensation is written down', () => {
  function setup() {
    const { outbox, recorded } = makeOutbox();
    const compiler = new WorkflowCompiler();

    const first: WorkflowStep<string, unknown, State> = {
      metadata: {
        key: 'first',
        name: 'first',
        version: 1,
        boundary: ExecutionBoundary.CommitBefore,
      },
      execute: (_request, state) => {
        state.log.push('first');
        return Promise.resolve();
      },
      compensate: () => Promise.reject(new Error('undo is impossible now')),
    };

    const second: WorkflowStep<string, unknown, State> = {
      metadata: {
        key: 'second',
        name: 'second',
        version: 1,
        boundary: ExecutionBoundary.CommitBefore,
      },
      execute: () => Promise.reject(new Error('second failed')),
    };

    compiler.register(workflowOf([first, second]));
    return { compiler, recorded, executor: makeExecutor(outbox) };
  }

  it('records the workflow, the step and the reason', async () => {
    const { compiler, executor, recorded } = setup();

    await expect(
      executor.execute(compiler.compile('wf'), {}),
    ).rejects.toThrow();

    expect(recorded).toEqual([
      {
        type: WORKFLOW_COMPENSATION_FAILED,
        payload: {
          workflowKey: 'wf',
          stepKey: 'first',
          error: 'undo is impossible now',
        },
      },
    ]);
  });

  it('still throws the failure that started it, not the compensation error', async () => {
    const { compiler, executor } = setup();

    await expect(executor.execute(compiler.compile('wf'), {})).rejects.toThrow(
      'second failed',
    );
  });

  it('records nothing when compensation succeeds', async () => {
    const { outbox, recorded } = makeOutbox();
    const compiler = new WorkflowCompiler();
    compiler.register(
      workflowOf([
        {
          metadata: {
            key: 'first',
            name: 'first',
            version: 1,
            boundary: ExecutionBoundary.CommitBefore,
          },
          execute: () => Promise.resolve(),
          compensate: () => Promise.resolve(),
        },
        {
          metadata: {
            key: 'second',
            name: 'second',
            version: 1,
            boundary: ExecutionBoundary.CommitBefore,
          },
          execute: () => Promise.reject(new Error('second failed')),
        },
      ]),
    );

    await expect(
      makeExecutor(outbox).execute(compiler.compile('wf'), {}),
    ).rejects.toThrow();

    expect(recorded).toEqual([]);
  });

  it('does not let a failed recording replace the failure', async () => {
    const compiler = new WorkflowCompiler();
    compiler.register(
      workflowOf([
        {
          metadata: {
            key: 'first',
            name: 'first',
            version: 1,
            boundary: ExecutionBoundary.CommitBefore,
          },
          execute: () => Promise.resolve(),
          compensate: () => Promise.reject(new Error('undo failed')),
        },
        {
          metadata: {
            key: 'second',
            name: 'second',
            version: 1,
            boundary: ExecutionBoundary.CommitBefore,
          },
          execute: () => Promise.reject(new Error('second failed')),
        },
      ]),
    );

    const executor = makeExecutor({
      enqueue: () => Promise.reject(new Error('outbox is down')),
      dispatchSync: (_message, handler) => handler(),
    });

    await expect(executor.execute(compiler.compile('wf'), {})).rejects.toThrow(
      'second failed',
    );
  });
});

describe('WorkflowExecutor — a timed-out step is written down', () => {
  it('records the step and its budget, because the call it gave up on is still running', async () => {
    const { outbox, recorded } = makeOutbox();
    const compiler = new WorkflowCompiler();
    compiler.register(
      workflowOf([
        {
          metadata: {
            key: 'slow',
            name: 'slow',
            version: 1,
            capability: StepCapability.Read,
            timeout: { ms: 5 },
          },
          execute: () => new Promise<void>(() => undefined),
        },
      ]),
    );

    await expect(
      makeExecutor(outbox).execute(compiler.compile('wf'), {}),
    ).rejects.toThrow();

    expect(recorded).toEqual([
      {
        type: WORKFLOW_STEP_TIMED_OUT,
        payload: { workflowKey: 'wf', stepKey: 'slow', timeoutMs: 5 },
      },
    ]);
  });

  it('records nothing when the step finishes in time', async () => {
    const { outbox, recorded } = makeOutbox();
    const compiler = new WorkflowCompiler();
    compiler.register(
      workflowOf([
        {
          metadata: {
            key: 'quick',
            name: 'quick',
            version: 1,
            capability: StepCapability.Read,
            timeout: { ms: 1000 },
          },
          execute: () => Promise.resolve(),
        },
      ]),
    );

    await makeExecutor(outbox).execute(compiler.compile('wf'), {});

    expect(recorded).toEqual([]);
  });
});

describe('WorkflowExecutor — an External step obeys the same overrides as any other', () => {
  function externalWorkflow(): WorkflowDefinition<unknown, State> {
    return workflowOf([
      {
        metadata: {
          key: 'call-core',
          name: 'call core',
          version: 1,
          capability: StepCapability.External,
          boundary: ExecutionBoundary.NoTransaction,
          executionMode: ExecutionMode.Sync,
        },
        execute: () => Promise.reject(new Error('core said no')),
      },
      {
        metadata: { key: 'after', name: 'after', version: 1 },
        execute: (_request, state) => {
          state.log.push('after');
          return Promise.resolve();
        },
      },
    ]);
  }

  const skipOverride: FlowStepOverride[] = [
    {
      stepKey: 'call-core',
      stepOrder: 0,
      required: false,
      skipCondition: null,
      onSkip: StepControlAction.Skip,
      onFail: StepControlAction.Fail,
    },
  ];

  it('skips an optional External step that failed, and carries on', async () => {
    const { outbox } = makeOutbox();
    const compiler = new WorkflowCompiler();
    compiler.register(externalWorkflow());

    const state = await makeExecutor(outbox).execute(
      compiler.compile<unknown, State>('wf'),
      {},
      skipOverride,
    );

    expect(state.log).toEqual(['after']);
  });

  it('still throws the raw core error when no override absorbs it', async () => {
    const { outbox } = makeOutbox();
    const compiler = new WorkflowCompiler();
    compiler.register(externalWorkflow());

    const error = await makeExecutor(outbox)
      .execute(compiler.compile('wf'), {})
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('core said no');
  });

  it('applies the retry policy of a recorded External step, which used to be ignored', async () => {
    const { outbox } = makeOutbox();
    const compiler = new WorkflowCompiler();
    let attempts = 0;

    compiler.register(
      workflowOf([
        {
          metadata: {
            key: 'flaky-core',
            name: 'flaky core',
            version: 1,
            capability: StepCapability.External,
            boundary: ExecutionBoundary.NoTransaction,
            executionMode: ExecutionMode.Sync,
            retry: { maxAttempts: 3, retryOn: () => true },
          },
          execute: () => {
            attempts += 1;
            return attempts < 3
              ? Promise.reject(new Error('core is flapping'))
              : Promise.resolve();
          },
        },
      ]),
    );

    await makeExecutor(outbox).execute(compiler.compile('wf'), {});

    expect(attempts).toBe(3);
  });
});

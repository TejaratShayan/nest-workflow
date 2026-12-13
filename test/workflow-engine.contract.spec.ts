import { WorkflowCompiler } from '../src/application/workflow-compiler.service';
import { WorkflowExecutor } from '../src/application/workflow-executor.service';
import {
  DuplicateStepKeyException,
  DuplicateWorkflowKeyException,
  EmptyWorkflowException,
  StepExecutionException,
  UnknownWorkflowException,
} from '../src/domain/errors';
import {
  WorkflowLogger,
  WorkflowOutbox,
  WorkflowTransactionManager,
} from '../src/domain/ports';
import {
  ExecutionBoundary,
  FlowStepOverride,
  StepControlAction,
  WorkflowDefinition,
  WorkflowStep,
} from '../src/domain/types';

/**
 * Contract test haye workflow engine.
 * Engine framework-agnostic ast pas in test ha bedoone NestJS/Prisma
 * va faghat ba fake port ha ejra mishavand — haman guarantee e hexagonal.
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

const fakeOutbox: WorkflowOutbox = {
  enqueue: () => Promise.resolve({ id: 'msg-1' }),
  dispatchSync: (_message, handler) => handler(),
};

interface TestRequest {
  amount: number;
}

interface TestState {
  log: string[];
}

function makeStep(
  key: string,
  run: (state: TestState) => void,
  extra?: Partial<WorkflowStep<string, TestRequest, TestState>['metadata']> & {
    compensate?: (state: TestState) => void;
  },
): WorkflowStep<string, TestRequest, TestState> {
  const { compensate, ...metadata } = extra ?? {};

  return {
    metadata: { key, name: key, version: 1, ...metadata },
    execute: (_request, state) => {
      run(state);
      return Promise.resolve();
    },
    compensate: compensate
      ? (_request, state) => {
          compensate(state);
          return Promise.resolve();
        }
      : undefined,
  };
}

function makeFailingStep(
  key: string,
  failTimes: number,
): {
  step: WorkflowStep<string, TestRequest, TestState>;
  attempts: () => number;
} {
  let attempts = 0;

  return {
    attempts: () => attempts,
    step: {
      metadata: { key, name: key, version: 1 },
      execute: () => {
        attempts++;
        return attempts <= failTimes
          ? Promise.reject(new Error(`${key} boom`))
          : Promise.resolve();
      },
    },
  };
}

function makeWorkflow(
  key: string,
  steps: WorkflowStep<string, TestRequest, TestState>[],
): WorkflowDefinition<TestRequest, TestState> {
  return {
    key,
    steps,
    createInitialState: () => ({ log: [] }),
  };
}

function makeOverride(
  stepKey: string,
  stepOrder: number,
  extra?: Partial<FlowStepOverride>,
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

describe('WorkflowEngine Contract', () => {
  let executor: WorkflowExecutor;

  beforeEach(() => {
    executor = new WorkflowExecutor(
      new FakeTransactionManager(),
      fakeOutbox,
      silentLogger,
    );
  });

  describe('WorkflowCompiler', () => {
    it('duplicate workflow key bayad DuplicateWorkflowKeyException partaab kone', () => {
      const compiler = new WorkflowCompiler();
      compiler.register(makeWorkflow('dup', [makeStep('a', () => undefined)]));

      expect(() =>
        compiler.register(
          makeWorkflow('dup', [makeStep('a', () => undefined)]),
        ),
      ).toThrow(DuplicateWorkflowKeyException);
    });

    it('unknown workflow key bayad UnknownWorkflowException partaab kone', () => {
      const compiler = new WorkflowCompiler();

      expect(() => compiler.compile('nope')).toThrow(UnknownWorkflowException);
    });

    it('duplicate step key bayad dar compile-time fail beshe', () => {
      const compiler = new WorkflowCompiler();
      compiler.register(
        makeWorkflow('dupstep', [
          makeStep('a', () => undefined),
          makeStep('a', () => undefined),
        ]),
      );

      expect(() => compiler.compile('dupstep')).toThrow(
        DuplicateStepKeyException,
      );
    });

    it('workflow e bedoone step bayad dar compile-time fail beshe', () => {
      const compiler = new WorkflowCompiler();
      compiler.register(makeWorkflow('empty', []));

      expect(() => compiler.compile('empty')).toThrow(EmptyWorkflowException);
    });

    it('plan bayad immutable bashe', () => {
      const compiler = new WorkflowCompiler();
      compiler.register(
        makeWorkflow('frozen', [makeStep('a', () => undefined)]),
      );

      const plan = compiler.compile('frozen');

      expect(Object.isFrozen(plan)).toBe(true);
      expect(Object.isFrozen(plan.steps)).toBe(true);
    });
  });

  describe('WorkflowExecutor', () => {
    it('step ha bayad be tartib va rooye state e definition ejra beshan', async () => {
      const compiler = new WorkflowCompiler();
      compiler.register(
        makeWorkflow('happy', [
          makeStep('a', (s) => s.log.push('a')),
          makeStep('b', (s) => s.log.push('b')),
        ]),
      );

      const state = await executor.execute(
        compiler.compile<TestRequest, TestState>('happy'),
        { amount: 1 },
      );

      expect(state.log).toEqual(['a', 'b']);
    });

    it('fail e step bayad StepExecutionException ba context partaab kone', async () => {
      const compiler = new WorkflowCompiler();
      compiler.register(makeWorkflow('ctx', [makeFailingStep('bad', 99).step]));

      const error = await executor
        .execute(compiler.compile<TestRequest, TestState>('ctx'), { amount: 1 })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(StepExecutionException);
      expect((error as StepExecutionException).context).toMatchObject({
        workflowKey: 'ctx',
        stepKey: 'bad',
      });
      expect((error as StepExecutionException).wrappedError).toBeInstanceOf(
        Error,
      );
    });

    it('compensation faghat baraye group haye COMMIT shode ejra mishe', async () => {
      const compiler = new WorkflowCompiler();
      const compensated: string[] = [];

      compiler.register(
        makeWorkflow('saga', [
          makeStep('g1', (s) => s.log.push('g1'), {
            compensate: () => compensated.push('g1'),
          }),
          makeStep('boundary', (s) => s.log.push('boundary'), {
            boundary: ExecutionBoundary.CommitBefore,
            compensate: () => compensated.push('boundary'),
          }),
          {
            metadata: { key: 'boom', name: 'boom', version: 1 },
            execute: () => Promise.reject(new Error('boom')),
            compensate: () => {
              compensated.push('boom');
              return Promise.resolve();
            },
          },
        ]),
      );

      await expect(
        executor.execute(compiler.compile<TestRequest, TestState>('saga'), {
          amount: 1,
        }),
      ).rejects.toBeInstanceOf(StepExecutionException);

      // group e fail-shode (boundary + boom) rollback shode pas
      // hich kodom compensation nemikhahand — faghat g1 e commit-shode
      expect(compensated).toEqual(['g1']);
    });

    it('compensation haye chand group e commit-shode bayad reverse bashand', async () => {
      const compiler = new WorkflowCompiler();
      const compensated: string[] = [];

      compiler.register(
        makeWorkflow('saga-reverse', [
          makeStep('a', () => undefined, {
            compensate: () => compensated.push('a'),
          }),
          makeStep('b', () => undefined, {
            boundary: ExecutionBoundary.CommitBefore,
            compensate: () => compensated.push('b'),
          }),
          makeStep('c', () => undefined, {
            boundary: ExecutionBoundary.CommitBefore,
            compensate: () => compensated.push('c'),
          }),
          {
            ...makeFailingStep('boom', 99).step,
            metadata: {
              key: 'boom',
              name: 'boom',
              version: 1,
              boundary: ExecutionBoundary.CommitBefore,
            },
          },
        ]),
      );

      await expect(
        executor.execute(
          compiler.compile<TestRequest, TestState>('saga-reverse'),
          { amount: 1 },
        ),
      ).rejects.toBeInstanceOf(StepExecutionException);

      expect(compensated).toEqual(['c', 'b', 'a']);
    });

    it('retry policy bayad ta maxAttempts talash kone va bad movafagh beshe', async () => {
      const compiler = new WorkflowCompiler();
      const flaky = makeFailingStep('flaky', 2);
      compiler.register(
        makeWorkflow('retry', [
          {
            ...flaky.step,
            metadata: {
              ...flaky.step.metadata,
              retry: { maxAttempts: 3, retryOn: () => true },
            },
          },
        ]),
      );

      await executor.execute(
        compiler.compile<TestRequest, TestState>('retry'),
        {
          amount: 1,
        },
      );

      expect(flaky.attempts()).toBe(3);
    });

    it('retry exhausted bayad StepExecutionError partaab kone', async () => {
      const compiler = new WorkflowCompiler();
      const always = makeFailingStep('always', 99);
      compiler.register(
        makeWorkflow('retry-exhausted', [
          {
            ...always.step,
            metadata: {
              ...always.step.metadata,
              retry: { maxAttempts: 2, retryOn: () => true },
            },
          },
        ]),
      );

      await expect(
        executor.execute(
          compiler.compile<TestRequest, TestState>('retry-exhausted'),
          { amount: 1 },
        ),
      ).rejects.toBeInstanceOf(StepExecutionException);

      expect(always.attempts()).toBe(2);
    });

    it('timeout policy bayad step e kond ra fail kone', async () => {
      const compiler = new WorkflowCompiler();
      compiler.register(
        makeWorkflow('timeout', [
          {
            metadata: {
              key: 'slow',
              name: 'slow',
              version: 1,
              timeout: { ms: 10 },
            },
            execute: () =>
              new Promise<void>((resolve) => setTimeout(resolve, 200)),
          },
        ]),
      );

      const error = await executor
        .execute(compiler.compile<TestRequest, TestState>('timeout'), {
          amount: 1,
        })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(StepExecutionException);
      expect((error as Error).message).toContain('timed out');
    });

    it('skipCondition e match-shode bayad step ra rad kone', async () => {
      const compiler = new WorkflowCompiler();
      compiler.register(
        makeWorkflow('skip', [
          makeStep('a', (s) => s.log.push('a')),
          makeStep('b', (s) => s.log.push('b')),
        ]),
      );

      const state = await executor.execute(
        compiler.compile<TestRequest, TestState>('skip'),
        { amount: 5 },
        [
          makeOverride('a', 1),
          makeOverride('b', 2, {
            skipCondition: { field: 'input.amount', op: 'eq', value: 5 },
            onSkip: StepControlAction.Skip,
          }),
        ],
      );

      expect(state.log).toEqual(['a']);
    });

    it('override ha bayad bar asas e stepOrder tartib ra avaz konand', async () => {
      const compiler = new WorkflowCompiler();
      compiler.register(
        makeWorkflow('reorder', [
          makeStep('a', (s) => s.log.push('a')),
          makeStep('b', (s) => s.log.push('b')),
          makeStep('c', (s) => s.log.push('c')),
        ]),
      );

      const state = await executor.execute(
        compiler.compile<TestRequest, TestState>('reorder'),
        { amount: 1 },
        [makeOverride('c', 1), makeOverride('a', 2)],
      );

      // step haye override-shode aval (ba tartib e stepOrder),
      // baqi be tartib e asli dar enteha
      expect(state.log).toEqual(['c', 'a', 'b']);
    });

    it('onFail Complete bayad flow ra ghat kone bedoone compensation', async () => {
      const compiler = new WorkflowCompiler();
      const compensated: string[] = [];

      compiler.register(
        makeWorkflow('complete', [
          makeStep('a', (s) => s.log.push('a'), {
            compensate: () => compensated.push('a'),
          }),
          makeFailingStep('x', 99).step,
          makeStep('never', (s) => s.log.push('never')),
        ]),
      );

      const state = await executor.execute(
        compiler.compile<TestRequest, TestState>('complete'),
        { amount: 1 },
        [
          makeOverride('a', 1),
          makeOverride('x', 2, { onFail: StepControlAction.Complete }),
          makeOverride('never', 3),
        ],
      );

      expect(state.log).toEqual(['a']);
      expect(compensated).toEqual([]);
    });

    it('step e optional (required=false) dar fail bayad Skip beshe', async () => {
      const compiler = new WorkflowCompiler();
      compiler.register(
        makeWorkflow('optional', [
          makeStep('a', (s) => s.log.push('a')),
          makeFailingStep('opt', 99).step,
          makeStep('c', (s) => s.log.push('c')),
        ]),
      );

      const state = await executor.execute(
        compiler.compile<TestRequest, TestState>('optional'),
        { amount: 1 },
        [
          makeOverride('a', 1),
          makeOverride('opt', 2, { required: false }),
          makeOverride('c', 3),
        ],
      );

      expect(state.log).toEqual(['a', 'c']);
    });

    it('override ba stepKey e nashnakhta bayad ignore beshe na crash', async () => {
      const compiler = new WorkflowCompiler();
      compiler.register(
        makeWorkflow('unknown-override', [
          makeStep('a', (s) => s.log.push('a')),
        ]),
      );

      const state = await executor.execute(
        compiler.compile<TestRequest, TestState>('unknown-override'),
        { amount: 1 },
        [makeOverride('ghost', 1)],
      );

      expect(state.log).toEqual(['a']);
    });
  });
  describe('ExecutionBoundary.NoTransaction', () => {
    /**
     * Models the real manager: one transaction per ROOT call, opened and closed explicitly, and
     * `runWithoutTransaction` COMMITS what is open instead of just skipping it. A nested
     * `runInTransaction` joins, and reopens when a NoTransaction step closed the previous one.
     */
    class RecordingTransactionManager implements WorkflowTransactionManager {
      transactions = 0;
      active = false;
      commits = 0;
      /** True once a root call is in progress, whether or not a transaction is open right now. */
      private rooted = false;

      async runWithoutTransaction<T>(fn: () => Promise<T>): Promise<T> {
        if (this.active) {
          this.commits++;
          this.active = false;
        }
        return fn();
      }

      async runInTransaction<T>(fn: () => Promise<T>): Promise<T> {
        if (this.rooted) {
          if (!this.active) {
            this.transactions++;
            this.active = true;
          }
          return fn();
        }
        this.rooted = true;
        this.transactions++;
        this.active = true;
        try {
          return await fn();
        } finally {
          if (this.active) this.commits++;
          this.active = false;
          this.rooted = false;
        }
      }
    }

    function makeRecorded(
      key: string,
      tm: RecordingTransactionManager,
      seen: Array<{ key: string; inTransaction: boolean }>,
      extra?: Partial<
        WorkflowStep<string, TestRequest, TestState>['metadata']
      > & {
        compensate?: (state: TestState) => void;
      },
    ): WorkflowStep<string, TestRequest, TestState> {
      return makeStep(
        key,
        (state) => {
          state.log.push(key);
          seen.push({ key, inTransaction: tm.active });
        },
        extra,
      );
    }

    /**
     * The 2026-09-21 change, agreed with the user. Before it, a NoTransaction step only skipped
     * opening a transaction of its own, so one its CALLER had opened stayed open across the slow
     * call and hit Prisma's 5 s timeout. Now the executor asks the manager to leave it, and the
     * manager commits what is open.
     */
    describe('escaping a transaction the caller opened', () => {
      it('runs the flagged step with no transaction even when started inside one', async () => {
        const tm = new RecordingTransactionManager();
        const ex = new WorkflowExecutor(tm, fakeOutbox, silentLogger);
        const seen: Array<{ key: string; inTransaction: boolean }> = [];
        const compiler = new WorkflowCompiler();
        compiler.register(
          makeWorkflow('nested-no-tx', [
            makeRecorded('inner-before', tm, seen),
            makeRecorded('inner-slow', tm, seen, {
              boundary: ExecutionBoundary.NoTransaction,
            }),
            makeRecorded('inner-after', tm, seen),
          ]),
        );

        // Stands in for the calling workflow: its own group already opened a transaction.
        await tm.runInTransaction(async () => {
          seen.push({ key: 'caller', inTransaction: tm.active });
          await ex.execute(
            compiler.compile<TestRequest, TestState>('nested-no-tx'),
            { amount: 1 },
          );
        });

        expect(seen).toEqual([
          { key: 'caller', inTransaction: true },
          { key: 'inner-before', inTransaction: true },
          { key: 'inner-slow', inTransaction: false },
          { key: 'inner-after', inTransaction: true },
        ]);
      });

      it('commits what is open before the flagged step runs', async () => {
        const tm = new RecordingTransactionManager();
        const ex = new WorkflowExecutor(tm, fakeOutbox, silentLogger);
        const commitsWhenSlowRan: number[] = [];
        const compiler = new WorkflowCompiler();
        compiler.register(
          makeWorkflow('commit-before-slow', [
            makeStep('write', (state) => {
              state.log.push('write');
            }),
            makeStep(
              'slow',
              (state) => {
                state.log.push('slow');
                commitsWhenSlowRan.push(tm.commits);
              },
              { boundary: ExecutionBoundary.NoTransaction },
            ),
          ]),
        );

        await ex.execute(
          compiler.compile<TestRequest, TestState>('commit-before-slow'),
          { amount: 1 },
        );

        // The write was already durable by the time the slow step started.
        expect(commitsWhenSlowRan).toEqual([1]);
      });

      it('opens a fresh transaction for the group after the flagged step', async () => {
        const tm = new RecordingTransactionManager();
        const ex = new WorkflowExecutor(tm, fakeOutbox, silentLogger);
        const seen: Array<{ key: string; inTransaction: boolean }> = [];
        const compiler = new WorkflowCompiler();
        compiler.register(
          makeWorkflow('reopen', [
            makeRecorded('slow', tm, seen, {
              boundary: ExecutionBoundary.NoTransaction,
            }),
            makeRecorded('after', tm, seen),
          ]),
        );

        await tm.runInTransaction(() =>
          ex.execute(compiler.compile<TestRequest, TestState>('reopen'), {
            amount: 1,
          }),
        );

        expect(seen).toEqual([
          { key: 'slow', inTransaction: false },
          { key: 'after', inTransaction: true },
        ]);
      });
    });

    it('runs the flagged step outside any transaction and its neighbours in separate ones', async () => {
      const tm = new RecordingTransactionManager();
      const ex = new WorkflowExecutor(tm, fakeOutbox, silentLogger);
      const seen: Array<{ key: string; inTransaction: boolean }> = [];
      const compiler = new WorkflowCompiler();
      compiler.register(
        makeWorkflow('no-tx', [
          makeRecorded('before-1', tm, seen),
          makeRecorded('before-2', tm, seen),
          makeRecorded('slow', tm, seen, {
            boundary: ExecutionBoundary.NoTransaction,
          }),
          makeRecorded('after', tm, seen),
        ]),
      );

      const state = await ex.execute(
        compiler.compile<TestRequest, TestState>('no-tx'),
        {
          amount: 1,
        },
      );

      expect(state.log).toEqual(['before-1', 'before-2', 'slow', 'after']);
      expect(seen).toEqual([
        { key: 'before-1', inTransaction: true },
        { key: 'before-2', inTransaction: true },
        { key: 'slow', inTransaction: false },
        { key: 'after', inTransaction: true },
      ]);
      // [before-1, before-2] and [after]: two transactions; the flagged step opened none.
      expect(tm.transactions).toBe(2);
    });

    it('a flagged first step and two flagged steps in a row each run alone, without a transaction', async () => {
      const tm = new RecordingTransactionManager();
      const ex = new WorkflowExecutor(tm, fakeOutbox, silentLogger);
      const seen: Array<{ key: string; inTransaction: boolean }> = [];
      const compiler = new WorkflowCompiler();
      compiler.register(
        makeWorkflow('no-tx-row', [
          makeRecorded('x', tm, seen, {
            boundary: ExecutionBoundary.NoTransaction,
          }),
          makeRecorded('y', tm, seen, {
            boundary: ExecutionBoundary.NoTransaction,
          }),
          makeRecorded('z', tm, seen),
        ]),
      );

      await ex.execute(compiler.compile<TestRequest, TestState>('no-tx-row'), {
        amount: 1,
      });

      expect(seen).toEqual([
        { key: 'x', inTransaction: false },
        { key: 'y', inTransaction: false },
        { key: 'z', inTransaction: true },
      ]);
      expect(tm.transactions).toBe(1);
    });

    it('a failing flagged step compensates the groups committed before it', async () => {
      const tm = new RecordingTransactionManager();
      const ex = new WorkflowExecutor(tm, fakeOutbox, silentLogger);
      const compensated: string[] = [];
      const compiler = new WorkflowCompiler();
      compiler.register(
        makeWorkflow('no-tx-fail', [
          makeStep('saved', () => undefined, {
            compensate: () => compensated.push('saved'),
          }),
          {
            metadata: {
              key: 'slow-fail',
              name: 'slow-fail',
              version: 1,
              boundary: ExecutionBoundary.NoTransaction,
            },
            execute: () => Promise.reject(new Error('core down')),
          },
          makeStep('never', () => {
            throw new Error('must not run');
          }),
        ]),
      );

      await expect(
        ex.execute(compiler.compile<TestRequest, TestState>('no-tx-fail'), {
          amount: 1,
        }),
      ).rejects.toBeInstanceOf(StepExecutionException);
      expect(compensated).toEqual(['saved']);
    });

    it('mixes with CommitBefore: [a] tx, [slow] no tx, [c, d] tx', async () => {
      const tm = new RecordingTransactionManager();
      const ex = new WorkflowExecutor(tm, fakeOutbox, silentLogger);
      const seen: Array<{ key: string; inTransaction: boolean }> = [];
      const compiler = new WorkflowCompiler();
      compiler.register(
        makeWorkflow('no-tx-mixed', [
          makeRecorded('a', tm, seen),
          makeRecorded('slow', tm, seen, {
            boundary: ExecutionBoundary.NoTransaction,
          }),
          makeRecorded('c', tm, seen, {
            boundary: ExecutionBoundary.CommitBefore,
          }),
          makeRecorded('d', tm, seen),
        ]),
      );

      await ex.execute(
        compiler.compile<TestRequest, TestState>('no-tx-mixed'),
        { amount: 1 },
      );

      expect(seen).toEqual([
        { key: 'a', inTransaction: true },
        { key: 'slow', inTransaction: false },
        { key: 'c', inTransaction: true },
        { key: 'd', inTransaction: true },
      ]);
      expect(tm.transactions).toBe(2);
    });

    it('an override can skip a flagged step; the rest still runs in its transaction', async () => {
      const tm = new RecordingTransactionManager();
      const ex = new WorkflowExecutor(tm, fakeOutbox, silentLogger);
      const seen: Array<{ key: string; inTransaction: boolean }> = [];
      const compiler = new WorkflowCompiler();
      compiler.register(
        makeWorkflow('no-tx-skip', [
          makeRecorded('a', tm, seen),
          makeRecorded('slow', tm, seen, {
            boundary: ExecutionBoundary.NoTransaction,
          }),
          makeRecorded('b', tm, seen),
        ]),
      );

      const state = await ex.execute(
        compiler.compile<TestRequest, TestState>('no-tx-skip'),
        { amount: 5 },
        [
          makeOverride('a', 1),
          makeOverride('slow', 2, {
            skipCondition: { field: 'input.amount', op: 'eq', value: 5 },
            onSkip: StepControlAction.Skip,
          }),
          makeOverride('b', 3),
        ],
      );

      expect(state.log).toEqual(['a', 'b']);
      expect(seen).toEqual([
        { key: 'a', inTransaction: true },
        { key: 'b', inTransaction: true },
      ]);
    });

    it('onFail Complete on a failing flagged step ends the flow without running later steps', async () => {
      const tm = new RecordingTransactionManager();
      const ex = new WorkflowExecutor(tm, fakeOutbox, silentLogger);
      const seen: Array<{ key: string; inTransaction: boolean }> = [];
      const compiler = new WorkflowCompiler();
      compiler.register(
        makeWorkflow('no-tx-complete', [
          makeRecorded('a', tm, seen),
          {
            metadata: {
              key: 'slow-fail',
              name: 'slow-fail',
              version: 1,
              boundary: ExecutionBoundary.NoTransaction,
            },
            execute: () => Promise.reject(new Error('core down')),
          },
          makeRecorded('never', tm, seen),
        ]),
      );

      const state = await ex.execute(
        compiler.compile<TestRequest, TestState>('no-tx-complete'),
        { amount: 1 },
        [
          makeOverride('a', 1),
          makeOverride('slow-fail', 2, { onFail: StepControlAction.Complete }),
          makeOverride('never', 3),
        ],
      );

      expect(state.log).toEqual(['a']);
      expect(seen.map((entry) => entry.key)).toEqual(['a']);
    });

    it('the flag follows the step when an override reorders it', async () => {
      const tm = new RecordingTransactionManager();
      const ex = new WorkflowExecutor(tm, fakeOutbox, silentLogger);
      const seen: Array<{ key: string; inTransaction: boolean }> = [];
      const compiler = new WorkflowCompiler();
      compiler.register(
        makeWorkflow('no-tx-reorder', [
          makeRecorded('a', tm, seen),
          makeRecorded('slow', tm, seen, {
            boundary: ExecutionBoundary.NoTransaction,
          }),
          makeRecorded('b', tm, seen),
        ]),
      );

      await ex.execute(
        compiler.compile<TestRequest, TestState>('no-tx-reorder'),
        { amount: 1 },
        [makeOverride('slow', 1), makeOverride('a', 2), makeOverride('b', 3)],
      );

      expect(seen).toEqual([
        { key: 'slow', inTransaction: false },
        { key: 'a', inTransaction: true },
        { key: 'b', inTransaction: true },
      ]);
      expect(tm.transactions).toBe(1);
    });
  });
});

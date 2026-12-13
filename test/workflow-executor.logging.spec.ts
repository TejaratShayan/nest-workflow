import { isErrorLogged } from '../src/exceptions/error-logged.marker';
import { WorkflowExecutor } from '../src/application/workflow-executor.service';
import { StepExecutionException } from '../src/domain/errors';
import {
  WorkflowLogger,
  WorkflowOutbox,
  WorkflowTransactionManager,
} from '../src/domain/ports';
import {
  ExecutionMode,
  FlowStepOverride,
  StepCapability,
  StepControlAction,
  WorkflowPlan,
  WorkflowStep,
  WorkflowStepMetadata,
} from '../src/domain/types';

type State = Record<string, never>;

interface LogEntry {
  level: 'debug' | 'log' | 'warn' | 'error';
  message: string;
  error?: unknown;
}

class RecordingLogger implements WorkflowLogger {
  readonly entries: LogEntry[] = [];

  debug(message: string): void {
    this.entries.push({ level: 'debug', message });
  }

  log(message: string): void {
    this.entries.push({ level: 'log', message });
  }

  warn(message: string): void {
    this.entries.push({ level: 'warn', message });
  }

  error(message: string, error?: unknown): void {
    this.entries.push({ level: 'error', message, error });
  }

  at(level: LogEntry['level']): LogEntry[] {
    return this.entries.filter((entry) => entry.level === level);
  }
}

function makeExecutor(logger: RecordingLogger): WorkflowExecutor {
  const transactionManager: WorkflowTransactionManager = {
    runWithoutTransaction: <T>(fn: () => Promise<T>): Promise<T> => fn(),
    runInTransaction: <T>(fn: () => Promise<T>): Promise<T> => fn(),
  };
  const outbox: WorkflowOutbox = {
    enqueue: () => Promise.resolve({ id: 'msg-1' }),
    dispatchSync: (_message, handler) => handler(),
  };
  return new WorkflowExecutor(transactionManager, outbox, logger);
}

function makeStep(
  key: string,
  run: () => Promise<void>,
  metadata: Partial<WorkflowStepMetadata> = {},
): WorkflowStep<string, unknown, State> {
  return {
    metadata: { key, name: key, version: 1, ...metadata },
    execute: run,
  };
}

function makePlan(
  key: string,
  ...steps: WorkflowStep<string, unknown, State>[]
): WorkflowPlan<unknown, State> {
  return { key, steps, createInitialState: () => ({}) };
}

const failWith = (error: unknown) => () => Promise.reject(error);
const succeed = () => Promise.resolve();

describe('WorkflowExecutor — every step failure is logged', () => {
  it('logs nothing at warn or error level for a successful run', async () => {
    const logger = new RecordingLogger();

    await makeExecutor(logger).execute(
      makePlan('wf', makeStep('s1', succeed)),
      {},
    );

    expect(logger.at('warn')).toEqual([]);
    expect(logger.at('error')).toEqual([]);
  });

  it('logs a failing step with workflow, step, message and the original error, then throws it wrapped and marked', async () => {
    const logger = new RecordingLogger();
    const cause = new Error('The column `products.description` does not exist');

    const run = makeExecutor(logger).execute(
      makePlan('list-products', makeStep('fetch-products', failWith(cause))),
      {},
    );

    const thrown = await run.catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(StepExecutionException);
    expect(isErrorLogged(thrown)).toBe(true);
    expect(logger.at('error')).toEqual([
      {
        level: 'error',
        message:
          'Workflow list-products: step fetch-products failed — The column `products.description` does not exist',
        error: cause,
      },
    ]);
  });

  it('logs the stack once for a nested workflow: the inner level with the stack, the outer level one line', async () => {
    const logger = new RecordingLogger();
    const executor = makeExecutor(logger);
    const cause = new Error('db down');
    const inner = makePlan('inner-wf', makeStep('inner-step', failWith(cause)));
    const outer = makePlan(
      'outer-wf',
      makeStep('call-inner', () =>
        executor.execute(inner, {}).then(() => undefined),
      ),
    );

    const thrown = await executor
      .execute(outer, {})
      .catch((error: unknown) => error);

    expect(isErrorLogged(thrown)).toBe(true);
    const errors = logger.at('error');
    expect(errors).toHaveLength(2);
    expect(errors[0]).toEqual({
      level: 'error',
      message: 'Workflow inner-wf: step inner-step failed — db down',
      error: cause,
    });
    expect(errors[1].message).toBe(
      'Workflow outer-wf: step call-inner failed — db down (stack logged by the inner workflow)',
    );
    expect(errors[1].error).toBeUndefined();
  });

  it('keeps the reason when an optional step failure is skipped', async () => {
    const logger = new RecordingLogger();
    const override: FlowStepOverride = {
      stepKey: 'optional',
      stepOrder: 1,
      required: false,
      skipCondition: null,
      onSkip: StepControlAction.Skip,
      onFail: StepControlAction.Skip,
    };

    await makeExecutor(logger).execute(
      makePlan('wf', makeStep('optional', failWith(new Error('core timeout')))),
      {},
      [override],
    );

    expect(logger.at('warn').map((entry) => entry.message)).toEqual([
      'Workflow wf: step optional failed — skipping: core timeout',
    ]);
    expect(logger.at('error')).toEqual([]);
  });

  it('keeps the reason when a step failure completes the flow', async () => {
    const logger = new RecordingLogger();
    const override: FlowStepOverride = {
      stepKey: 'last',
      stepOrder: 1,
      required: true,
      skipCondition: null,
      onSkip: StepControlAction.Skip,
      onFail: StepControlAction.Complete,
    };

    await makeExecutor(logger).execute(
      makePlan('wf', makeStep('last', failWith(new Error('nothing to do')))),
      {},
      [override],
    );

    expect(logger.at('warn').map((entry) => entry.message)).toEqual([
      'Workflow wf: step last failed — completing flow: nothing to do',
    ]);
  });

  it('says why a retried attempt failed', async () => {
    const logger = new RecordingLogger();
    let calls = 0;
    const flaky = makeStep(
      'flaky',
      () =>
        ++calls === 1
          ? Promise.reject(new Error('connection reset'))
          : Promise.resolve(),
      { retry: { maxAttempts: 2, retryOn: () => true } },
    );

    await makeExecutor(logger).execute(makePlan('wf', flaky), {});

    expect(logger.at('warn').map((entry) => entry.message)).toEqual([
      'Step flaky failed (attempt 1/2) — retrying in 0ms: connection reset',
    ]);
    expect(logger.at('error')).toEqual([]);
  });

  it('logs a failing external sync step and rethrows the same raw error, marked', async () => {
    const logger = new RecordingLogger();
    const cause = new Error('core 502');
    const external = makeStep('call-core', failWith(cause), {
      capability: StepCapability.External,
      executionMode: ExecutionMode.Sync,
    });

    const thrown = await makeExecutor(logger)
      .execute(makePlan('wf', external), {})
      .catch((error: unknown) => error);

    expect(thrown).toBe(cause);
    expect(isErrorLogged(cause)).toBe(true);
    expect(logger.at('error')).toEqual([
      {
        level: 'error',
        message: 'Workflow wf: step call-core failed — core 502',
        error: cause,
      },
    ]);
  });

  it('names the error type when its message is empty', async () => {
    const logger = new RecordingLogger();

    await makeExecutor(logger)
      .execute(makePlan('wf', makeStep('s1', failWith(new TypeError('')))), {})
      .catch(() => undefined);

    expect(logger.at('error')[0].message).toBe(
      'Workflow wf: step s1 failed — TypeError',
    );
  });

  it('describes a non-Error throw by its string form', async () => {
    const logger = new RecordingLogger();

    await makeExecutor(logger)
      .execute(makePlan('wf', makeStep('s1', failWith('plain string'))), {})
      .catch(() => undefined);

    expect(logger.at('error')[0].message).toBe(
      'Workflow wf: step s1 failed — plain string',
    );
  });
});

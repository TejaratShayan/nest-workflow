import { AlsWorkflowStepScope } from '../src/infrastructure/workflow-step-context';
import { WorkflowExecutor } from '../src/application/workflow-executor.service';
import {
  WorkflowLogger,
  WorkflowOutbox,
  WorkflowStepScope,
  WorkflowTransactionManager,
} from '../src/domain/ports';
import {
  ExecutionMode,
  StepCapability,
  WorkflowPlan,
  WorkflowStep,
} from '../src/domain/types';

type State = Record<string, never>;

const silentLogger: WorkflowLogger = {
  debug: () => undefined,
  log: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function makeExecutor(scope?: WorkflowStepScope): WorkflowExecutor {
  const tm: WorkflowTransactionManager = {
    runWithoutTransaction: <T>(fn: () => Promise<T>): Promise<T> => fn(),
    runInTransaction: <T>(fn: () => Promise<T>): Promise<T> => fn(),
  };
  const outbox: WorkflowOutbox = {
    enqueue: () => Promise.resolve({ id: 'msg-1' }),
    dispatchSync: (_message, handler) => handler(),
  };
  return new WorkflowExecutor(tm, outbox, silentLogger, scope);
}

function makeStep(
  key: string,
  run: () => Promise<void>,
): WorkflowStep<string, unknown, State> {
  return {
    metadata: { key, name: key, version: 1 },
    execute: run,
  };
}

function makePlan(
  key: string,
  ...steps: WorkflowStep<string, unknown, State>[]
): WorkflowPlan<unknown, State> {
  return { key, steps, createInitialState: () => ({}) };
}

describe('WorkflowExecutor — step scope', () => {
  it('with real AlsWorkflowStepScope a step sees its own workflowKey/stepKey', async () => {
    const scope = new AlsWorkflowStepScope();
    const executor = makeExecutor(scope);
    const captured: { workflowKey: string; stepKey: string }[] = [];

    const step = makeStep('fetch-products', async () => {
      const { currentWorkflowStep } =
        await import('../src/infrastructure/workflow-step-context');
      const ref = currentWorkflowStep();
      if (ref) {
        captured.push(ref);
      }
    });

    await executor.execute(makePlan('list-products', step), {});

    expect(captured).toEqual([
      { workflowKey: 'list-products', stepKey: 'fetch-products' },
    ]);
  });

  it('nested workflow step sees inner ref, outer step sees outer after inner returns', async () => {
    const scope = new AlsWorkflowStepScope();
    const executor = makeExecutor(scope);
    const captured: { workflowKey: string; stepKey: string }[] = [];

    const { currentWorkflowStep } =
      await import('../src/infrastructure/workflow-step-context');

    const innerPlan = makePlan(
      'inner-wf',
      makeStep('inner-step', async () => {
        const ref = currentWorkflowStep();
        if (ref) captured.push(ref);
      }),
    );

    const outer = makePlan(
      'outer-wf',
      makeStep('call-inner', async () => {
        const ref = currentWorkflowStep();
        if (ref) captured.push(ref);
        await executor.execute(innerPlan, {});
        const refAfter = currentWorkflowStep();
        if (refAfter) captured.push(refAfter);
      }),
    );

    await executor.execute(outer, {});

    expect(captured).toEqual([
      { workflowKey: 'outer-wf', stepKey: 'call-inner' },
      { workflowKey: 'inner-wf', stepKey: 'inner-step' },
      { workflowKey: 'outer-wf', stepKey: 'call-inner' },
    ]);
  });

  it('External Sync step is scoped too', async () => {
    const scope = new AlsWorkflowStepScope();
    const executor = makeExecutor(scope);
    const captured: { workflowKey: string; stepKey: string }[] = [];

    const { currentWorkflowStep } =
      await import('../src/infrastructure/workflow-step-context');

    const external = makeStep('call-core', async () => {
      const ref = currentWorkflowStep();
      if (ref) captured.push(ref);
    });
    external.metadata.capability = StepCapability.External;
    external.metadata.executionMode = ExecutionMode.Sync;

    await executor.execute(makePlan('wf', external), {});

    expect(captured).toEqual([{ workflowKey: 'wf', stepKey: 'call-core' }]);
  });

  it('executor built WITHOUT a scope still runs', async () => {
    const executor = makeExecutor();
    const { currentWorkflowStep } =
      await import('../src/infrastructure/workflow-step-context');

    let sawRef: ReturnType<typeof currentWorkflowStep> = undefined;
    const step = makeStep('s1', async () => {
      sawRef = currentWorkflowStep();
    });

    await executor.execute(makePlan('wf', step), {});

    expect(sawRef).toBeUndefined();
  });
});

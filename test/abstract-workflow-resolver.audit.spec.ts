import { AbstractWorkflowResolver } from '../src/application/abstract-workflow-resolver';
import { WorkflowExecutor } from '../src/application/workflow-executor.service';
import { WorkflowException } from '../src/domain/errors';
import { IBatchBuilder } from '../src/domain/ports/batch-builder.port';
import { IDecisionResolver } from '../src/domain/ports/decision-resolver.port';
import {
  EffectiveStep,
  ISchemaResolver,
} from '../src/domain/ports/schema-resolver.port';
import { Navigation } from '../src/domain/value-objects/navigation.vo';
import { WorkflowBatch } from '../src/domain/value-objects/workflow-batch.vo';

interface ResolverState {
  _outputs: Record<string, unknown>;
  executed: string[];
  _stoppedByDecision?: boolean;
  _decisionReason?: string;
}

class TestWorkflowResolver extends AbstractWorkflowResolver<
  Record<string, unknown> | null,
  ResolverState
> {
  readonly flowKey = 'test-flow';
}

function makeStep(stepKey: string, stepOrder: number): EffectiveStep {
  return {
    stepKey,
    stepOrder,
    required: true,
    visible: true,
    isDecisionPoint: false,
    onSkip: 'skip',
    onFail: 'fail',
    skipCondition: null,
    config: null,
  };
}

function makeEngine(): WorkflowExecutor {
  return new WorkflowExecutor(
    {
      runInTransaction: (fn) => fn(),
      runWithoutTransaction: (fn) => fn(),
    },
    {
      enqueue: async () => ({ id: '1' }),
      dispatchSync: async (_m, h) => h(),
    },
    {
      debug: () => undefined,
      log: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  );
}

function makeSingleStepBatchBuilder(): IBatchBuilder {
  return {
    build: (flowKey, flow, cursor, state) => {
      const step = flow[cursor];
      const plan = {
        key: `${flowKey}__${step.stepKey}`,
        createInitialState: () => ({
          ...state,
          executed: [...((state.executed as string[]) ?? [])],
        }),
        steps: [
          {
            metadata: { key: step.stepKey, name: step.stepKey, version: 1 },
            execute: async (
              input: Record<string, unknown>,
              s: Record<string, unknown>,
            ) => {
              (s.executed as string[]).push(step.stepKey);
              (s._outputs as Record<string, unknown>)[step.stepKey] = input;
            },
          },
        ],
      };
      return new WorkflowBatch(
        plan,
        cursor + 1,
        step.isDecisionPoint ? step : undefined,
      );
    },
  };
}

describe('AbstractWorkflowResolver', () => {
  it('runs all steps linearly across batches and enriches decision points', async () => {
    const schemaResolver: ISchemaResolver = {
      resolve: async () => ({
        source: 'BASE',
        flowKey: 'test-flow',
        version: 1,
        steps: [makeStep('s1', 1), makeStep('s2', 2), makeStep('s3', 3)],
      }),
    };
    const decisionResolver: IDecisionResolver = {
      hasDecisions: async () => false,
      resolve: async () => new Navigation('CONTINUE'),
    };

    const resolver = new TestWorkflowResolver(
      schemaResolver,
      makeSingleStepBatchBuilder(),
      decisionResolver,
      makeEngine(),
    );

    const state = await resolver.resolve({ user: 'ali' }, 'prod-1', 'chain-1');

    expect(state.executed).toEqual(['s1', 's2', 's3']);
    expect(state._outputs).toEqual({
      s1: { user: 'ali' },
      s2: { user: 'ali' },
      s3: { user: 'ali' },
    });
  });

  it('supports GOTO forward jump and bounded GOTO backward retry', async () => {
    const schemaResolver: ISchemaResolver = {
      resolve: async () => ({
        source: 'PRODUCT',
        flowKey: 'test-flow',
        version: 1,
        steps: [
          makeStep('s1', 1),
          makeStep('s2', 2),
          makeStep('s3', 3),
          makeStep('s4', 4),
        ],
      }),
    };

    let s3Visits = 0;
    const decisionResolver: IDecisionResolver = {
      hasDecisions: async (_p, _f, stepKey) =>
        stepKey === 's1' || stepKey === 's3',
      resolve: async (ctx) => {
        if (ctx.stepKey === 's1') {
          return new Navigation('GOTO', 's3', 'skip s2');
        }
        if (ctx.stepKey === 's3') {
          s3Visits += 1;
          if (s3Visits === 1) {
            return new Navigation('GOTO', 's3', 'retry s3 once');
          }
          return new Navigation('CONTINUE');
        }
        return new Navigation('BYPASS');
      },
    };

    const resolver = new TestWorkflowResolver(
      schemaResolver,
      makeSingleStepBatchBuilder(),
      decisionResolver,
      makeEngine(),
    );

    const state = await resolver.resolve({}, 'prod-1');

    expect(state.executed).toEqual(['s1', 's3', 's3', 's4']);
  });

  it('stops early on COMPLETE decision with custom and default reasons', async () => {
    const schemaResolver: ISchemaResolver = {
      resolve: async () => ({
        source: 'CHAIN',
        flowKey: 'test-flow',
        version: 1,
        steps: [makeStep('s1', 1), makeStep('s2', 2)],
      }),
    };

    const makeWithReason = (reason?: string) =>
      new TestWorkflowResolver(
        schemaResolver,
        makeSingleStepBatchBuilder(),
        {
          hasDecisions: async (_p, _f, key) => key === 's1',
          resolve: async () => new Navigation('COMPLETE', undefined, reason),
        },
        makeEngine(),
      );

    const withCustom = await makeWithReason('already approved').resolve(
      null,
      'prod-1',
    );
    expect(withCustom.executed).toEqual(['s1']);
    expect(withCustom._stoppedByDecision).toBe(true);
    expect(withCustom._decisionReason).toBe('already approved');
    expect(withCustom._outputs.s1).toEqual({});

    const withDefault = await makeWithReason(undefined).resolve(null, 'prod-1');
    expect(withDefault._stoppedByDecision).toBe(true);
    expect(withDefault._decisionReason).toBe('Decision completed');
  });

  it('returns initial state immediately for an empty effective flow', async () => {
    const resolver = new TestWorkflowResolver(
      {
        resolve: async () => ({
          source: 'BASE',
          flowKey: 'test-flow',
          version: 1,
          steps: [],
        }),
      },
      makeSingleStepBatchBuilder(),
      {
        hasDecisions: async () => false,
        resolve: async () => new Navigation('CONTINUE'),
      },
      makeEngine(),
    );

    const state = await resolver.resolve({}, 'prod-1');
    expect(state).toEqual({ _outputs: {} });
  });

  it('throws WorkflowException instead of infinite looping when a non-decision batch fails to advance cursor', async () => {
    const stuckBuilder: IBatchBuilder = {
      build: (flowKey, _flow, cursor, state) =>
        new WorkflowBatch(
          {
            key: flowKey,
            createInitialState: () => state,
            steps: [],
          },
          cursor, // does not advance!
        ),
    };

    const resolver = new TestWorkflowResolver(
      {
        resolve: async () => ({
          source: 'BASE',
          flowKey: 'test-flow',
          version: 1,
          steps: [makeStep('s1', 1)],
        }),
      },
      stuckBuilder,
      {
        hasDecisions: async () => false,
        resolve: async () => new Navigation('CONTINUE'),
      },
      makeEngine(),
    );

    await expect(resolver.resolve({}, 'prod-1')).rejects.toThrow(
      WorkflowException,
    );
  });

  it('throws WorkflowException instead of hanging forever on an infinite GOTO cycle', async () => {
    class SmallLimitResolver extends AbstractWorkflowResolver<
      Record<string, unknown>,
      ResolverState
    > {
      readonly flowKey = 'cyclic-flow';
      protected override readonly maxBatchIterations = 5;
    }

    const resolver = new SmallLimitResolver(
      {
        resolve: async () => ({
          source: 'BASE',
          flowKey: 'cyclic-flow',
          version: 1,
          steps: [makeStep('s1', 1)],
        }),
      },
      makeSingleStepBatchBuilder(),
      {
        hasDecisions: async () => true,
        resolve: async () => new Navigation('GOTO', 's1'),
      },
      makeEngine(),
    );

    await expect(resolver.resolve({}, 'prod-1')).rejects.toThrow(
      'exceeded maximum batch iterations (5)',
    );
  });
});

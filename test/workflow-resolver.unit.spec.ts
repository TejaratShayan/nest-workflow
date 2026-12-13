import { EffectiveStep } from '../src/domain/ports/schema-resolver.port';
import { WorkflowStep } from '../src/domain/types';
import { Navigation } from '../src/domain/value-objects/navigation.vo';
import { WorkflowBatch } from '../src/domain/value-objects/workflow-batch.vo';
import { StepRegistry } from '../src/infrastructure/step-registry';

function makeStep(key: string): WorkflowStep {
  return {
    metadata: { key, name: key, version: 1 },
    execute: () => Promise.resolve(),
  };
}

function makeFlowStep(overrides: Partial<EffectiveStep> = {}): EffectiveStep {
  return {
    stepKey: 'validate',
    stepOrder: 1,
    required: true,
    visible: true,
    isDecisionPoint: false,
    onSkip: 'skip',
    onFail: 'fail',
    skipCondition: null,
    config: null,
    ...overrides,
  };
}

function makePlan(): any {
  return {
    key: 'test__batch__1',
    steps: Object.freeze([]),
    createInitialState: () => ({}),
  };
}

describe('StepRegistry', () => {
  let registry: StepRegistry;

  beforeEach(() => {
    registry = new StepRegistry();
  });

  it('bayad step ro register va resolve kone', () => {
    const step = makeStep('validate-nc');
    registry.register('REGISTER_USER', 'validate-nc', step);
    expect(registry.resolve('REGISTER_USER', 'validate-nc')).toBe(step);
  });

  it('vaghti flowKey vojood nadare null bargarde', () => {
    expect(registry.resolve('UNKNOWN', 'x')).toBeNull();
  });

  it('vaghti stepKey vojood nadare null bargarde', () => {
    registry.register('FLOW', 'a', makeStep('a'));
    expect(registry.resolve('FLOW', 'b')).toBeNull();
  });

  it('bayad chand flow va chand step ro joda joda handle kone', () => {
    const s1 = makeStep('s1');
    const s2 = makeStep('s2');
    const s3 = makeStep('s3');

    registry.register('F1', 'a', s1);
    registry.register('F1', 'b', s2);
    registry.register('F2', 'a', s3);

    expect(registry.resolve('F1', 'a')).toBe(s1);
    expect(registry.resolve('F1', 'b')).toBe(s2);
    expect(registry.resolve('F2', 'a')).toBe(s3);
    expect(registry.resolve('F2', 'b')).toBeNull();
  });

  it('bayad override kone age dobare register beshe', () => {
    const old = makeStep('old');
    const updated = makeStep('updated');
    registry.register('FLOW', 's', old);
    registry.register('FLOW', 's', updated);
    expect(registry.resolve('FLOW', 's')).toBe(updated);
  });
});

describe('Navigation', () => {
  it('CONTINUE — action va properties dorost beshe', () => {
    const nav = new Navigation('CONTINUE');
    expect(nav.action).toBe('CONTINUE');
    expect(nav.targetStepKey).toBeUndefined();
  });

  it('BYPASS — action dorost beshe', () => {
    const nav = new Navigation('BYPASS');
    expect(nav.action).toBe('BYPASS');
  });

  it('COMPLETE — action dorost beshe', () => {
    const nav = new Navigation('COMPLETE');
    expect(nav.action).toBe('COMPLETE');
  });

  it('GOTO — targetStepKey va reason ham negah dashte beshe', () => {
    const nav = new Navigation('GOTO', 'step-high', 'priority 10 matched');
    expect(nav.action).toBe('GOTO');
    expect(nav.targetStepKey).toBe('step-high');
    expect(nav.reason).toBe('priority 10 matched');
  });

  it('GOTO — targetStepKey undefined bashe dorost kar kone', () => {
    const nav = new Navigation('GOTO', undefined);
    expect(nav.action).toBe('GOTO');
    expect(nav.targetStepKey).toBeUndefined();
  });

  it('apply — GOTO be target step jump kone', () => {
    const flow = [
      makeFlowStep({ stepKey: 'a', stepOrder: 1 }),
      makeFlowStep({
        stepKey: 'b',
        stepOrder: 2,
      }),
      makeFlowStep({ stepKey: 'c', stepOrder: 3 }),
    ];
    const nav = new Navigation('GOTO', 'c');
    expect(nav.apply(0, flow)).toBe(2);
  });

  it('apply — GOTO target vojod nadare → cursor taghir nakone', () => {
    const flow = [makeFlowStep({ stepKey: 'a', stepOrder: 1 })];
    const nav = new Navigation('GOTO', 'not-found');
    expect(nav.apply(0, flow)).toBe(0);
  });

  it('apply — CONTINUE va BYPASS cursor ro taghir nade', () => {
    const flow = [makeFlowStep({ stepKey: 'x', stepOrder: 1 })];
    expect(new Navigation('CONTINUE').apply(5, flow)).toBe(5);
    expect(new Navigation('BYPASS').apply(3, flow)).toBe(3);
  });
});

describe('WorkflowBatch', () => {
  it('hasDecision vaghti decisionStep vojod dare → true', () => {
    const step = makeFlowStep({ stepKey: 'decide', isDecisionPoint: true });
    const batch = new WorkflowBatch(makePlan(), 1, step);
    expect(batch.hasDecision()).toBe(true);
  });

  it('hasDecision vaghti decisionStep nist → false', () => {
    const batch = new WorkflowBatch(makePlan(), 3, undefined);
    expect(batch.hasDecision()).toBe(false);
  });

  it('nextCursor va plan ro dorost negah dare', () => {
    const plan = makePlan();
    const step = makeFlowStep({ stepKey: 'test', stepOrder: 1 });
    const batch = new WorkflowBatch(plan, 2, step);

    expect(batch.plan).toBe(plan);
    expect(batch.nextCursor).toBe(2);
    expect(batch.decisionStep).toBe(step);
  });
});

import { EffectiveStep } from '../ports/schema-resolver.port';
import { WorkflowPlan } from '../types';

export class WorkflowBatch {
  constructor(
    readonly plan: WorkflowPlan<any, any>,
    readonly nextCursor: number,
    readonly decisionStep?: EffectiveStep,
  ) {}

  hasDecision(): boolean {
    return this.decisionStep !== undefined;
  }
}

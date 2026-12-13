import { WorkflowBatch } from '../value-objects/workflow-batch.vo';
import { EffectiveStep } from './schema-resolver.port';

export const BATCH_BUILDER = 'BATCH_BUILDER';

export interface IBatchBuilder {
  build(
    flowKey: string,
    flow: EffectiveStep[],
    cursor: number,
    state: Record<string, unknown>,
  ): WorkflowBatch;
}

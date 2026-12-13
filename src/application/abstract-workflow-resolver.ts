import { WorkflowExecutor } from '../application/workflow-executor.service';
import { IBatchBuilder } from '../domain/ports/batch-builder.port';
import { IDecisionResolver } from '../domain/ports/decision-resolver.port';
import {
  EffectiveStep,
  ISchemaResolver,
} from '../domain/ports/schema-resolver.port';

export abstract class AbstractWorkflowResolver<TInput, TState> {
  abstract readonly flowKey: string;

  constructor(
    protected readonly schemaResolver: ISchemaResolver,
    protected readonly batchBuilder: IBatchBuilder,
    protected readonly decisionResolver: IDecisionResolver,
    protected readonly engine: WorkflowExecutor,
  ) {}

  async resolve(
    payload: TInput,
    productId: string,
    chainId?: string,
  ): Promise<TState> {
    const flow = await this.schemaResolver.resolve(
      this.flowKey,
      productId,
      chainId,
    );

    const enriched: EffectiveStep[] = [];
    for (const step of flow.steps) {
      const hasDecision = await this.decisionResolver.hasDecisions(
        productId,
        this.flowKey,
        step.stepKey,
        chainId,
      );
      enriched.push({ ...step, isDecisionPoint: !!hasDecision });
    }

    let cursor = 0;
    let state: Record<string, unknown> = { _outputs: {} };
    const safePayload: Record<string, unknown> =
      (payload as Record<string, unknown>) ?? {};

    while (cursor < enriched.length) {
      const batch = this.batchBuilder.build(
        this.flowKey,
        enriched,
        cursor,
        state,
      );
      state = await this.engine.execute(batch.plan, safePayload);
      cursor = batch.nextCursor;

      if (!batch.hasDecision()) continue;

      const navigation = await this.decisionResolver.resolve({
        flowKey: this.flowKey,
        productId,
        chainId,
        stepKey: batch.decisionStep!.stepKey,
        state,
      });

      if (navigation.action === 'COMPLETE') {
        state._stoppedByDecision = true;
        state._decisionReason = navigation.reason || 'Decision completed';
        break;
      }

      const nextCursor = navigation.apply(cursor, enriched);
      if (nextCursor !== cursor) cursor = nextCursor;
    }

    return state as unknown as TState;
  }
}

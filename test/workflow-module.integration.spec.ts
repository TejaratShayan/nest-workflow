import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import {
  WorkflowModule, WorkflowExecutor, WorkflowCompiler, STEP_REGISTRY,
  WORKFLOW_TRANSACTION_MANAGER, WORKFLOW_OUTBOX,
  WORKFLOW_STEP_SCOPE, AlsWorkflowStepScope, StepRegistry,
} from '../src';

describe('WorkflowModule', () => {
  it('resolves the public engine and default providers using host adapters', async () => {
    const tx = {
      runInTransaction: <T>(fn: () => Promise<T>) => fn(),
      runWithoutTransaction: <T>(fn: () => Promise<T>) => fn(),
    };
    const outbox = {
      enqueue: async () => ({ id: 'test' }),
      dispatchSync: async (_message: { id: string }, handler: () => Promise<void>) => handler(),
    };
    const module = await Test.createTestingModule({
      imports: [WorkflowModule.register({
        providers: [
          { provide: WORKFLOW_TRANSACTION_MANAGER, useValue: tx },
          { provide: WORKFLOW_OUTBOX, useValue: outbox },
        ],
      })],
    }).compile();
    try {
      expect(module.get(WorkflowExecutor)).toBeInstanceOf(WorkflowExecutor);
      expect(module.get(WorkflowCompiler)).toBeInstanceOf(WorkflowCompiler);
      expect(module.get(STEP_REGISTRY)).toBeInstanceOf(StepRegistry);
      expect(module.get(WORKFLOW_STEP_SCOPE)).toBeInstanceOf(AlsWorkflowStepScope);
    } finally {
      await module.close();
    }
  });
});

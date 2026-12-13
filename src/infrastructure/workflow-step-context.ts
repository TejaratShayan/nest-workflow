import { AsyncLocalStorage } from 'node:async_hooks';

import {
  WorkflowStepRef,
  WorkflowStepScope,
} from '../domain/ports';

const storage = new AsyncLocalStorage<WorkflowStepRef>();

export function currentWorkflowStep(): WorkflowStepRef | undefined {
  return storage.getStore();
}

export class AlsWorkflowStepScope implements WorkflowStepScope {
  async run<T>(step: WorkflowStepRef, fn: () => Promise<T>): Promise<T> {
    return storage.run(step, fn);
  }
}

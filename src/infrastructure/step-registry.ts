import { Injectable } from '@nestjs/common';

import { IStepRegistry } from '../domain/ports/step-registry.port';
import { WorkflowStep } from '../domain/types';

@Injectable()
export class StepRegistry implements IStepRegistry {
  private readonly registry = new Map<string, Map<string, WorkflowStep>>();

  register(flowKey: string, stepKey: string, step: WorkflowStep): void {
    if (!this.registry.has(flowKey)) {
      this.registry.set(flowKey, new Map());
    }
    this.registry.get(flowKey)!.set(stepKey, step);
  }

  resolve(flowKey: string, stepKey: string): WorkflowStep | null {
    return this.registry.get(flowKey)?.get(stepKey) ?? null;
  }
}

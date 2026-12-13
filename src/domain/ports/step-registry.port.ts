import { WorkflowStep } from '../types';

export const STEP_REGISTRY = 'STEP_REGISTRY';

export interface IStepRegistry {
  register(flowKey: string, stepKey: string, step: WorkflowStep): void;

  resolve(flowKey: string, stepKey: string): WorkflowStep | null;
}

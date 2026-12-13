import { EffectiveStep } from '../ports/schema-resolver.port';

export class Navigation {
  constructor(
    readonly action: 'CONTINUE' | 'GOTO' | 'COMPLETE' | 'BYPASS',
    readonly targetStepKey?: string,
    readonly reason?: string,
  ) {}

  apply(cursor: number, flow: EffectiveStep[]): number {
    if (this.action === 'GOTO' && this.targetStepKey) {
      const idx = flow.findIndex((s) => s.stepKey === this.targetStepKey);
      return idx !== -1 ? idx : cursor;
    }
    return cursor;
  }
}

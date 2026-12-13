export const SCHEMA_RESOLVER = 'SCHEMA_RESOLVER';

export interface ISchemaResolver {
  resolve(
    flowKey: string,
    productId: string,
    chainId?: string,
  ): Promise<EffectiveFlow>;
}

export interface EffectiveFlow {
  source: 'BASE' | 'PRODUCT' | 'CHAIN';
  flowKey: string;
  version: number;
  steps: EffectiveStep[];
}

export interface EffectiveStep {
  stepKey: string;
  stepOrder: number;
  required: boolean;
  visible: boolean;
  isDecisionPoint: boolean;
  onSkip: string;
  onFail: string;
  skipCondition: Record<string, unknown> | null;
  config: Record<string, unknown> | null;
}

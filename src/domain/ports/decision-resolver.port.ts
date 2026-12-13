import { Navigation } from '../value-objects/navigation.vo';

export const DECISION_RESOLVER = 'DECISION_RESOLVER';

export interface IDecisionResolver {
  hasDecisions(
    productId: string,
    flowKey: string,
    stepKey: string,
    chainId?: string,
  ): Promise<boolean>;

  resolve(ctx: DecisionContext): Promise<Navigation>;
}

export interface DecisionContext {
  flowKey: string;
  productId: string;
  chainId?: string;
  stepKey: string;
  state: Record<string, unknown>;
}

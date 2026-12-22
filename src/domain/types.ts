export enum StepCapability {
  Validate = 'Validate',
  Read = 'Read',
  Write = 'Write',
  External = 'External',
}

export enum ExecutionMode {
  Sync = 'Sync',
  Async = 'Async',
}

export enum ExecutionBoundary {
  Continue = 'Continue',
  CommitBefore = 'CommitBefore',
  /**
   * Opt-in for long external calls: commit the group before this step, run this
   * one step with NO database transaction, then start a new group after it.
   * A transaction has a short timeout (Prisma default 5s), so a slow step must
   * never hold one open.
   */
  NoTransaction = 'NoTransaction',
}

export enum StepResult {
  Ok = 'ok',
  Skip = 'skip',
  Complete = 'complete',
}

/**
 * Action haye controli ke override mitone rooye yek step emal kone.
 * Fail: khata partaab mishe (agar step required nabashad be Skip tabdil mishe)
 * Skip: step rad mishe
 * Complete: kol flow dar haman noghte tamam mishe
 */
export enum StepControlAction {
  Fail = 'fail',
  Skip = 'skip',
  Complete = 'complete',
}

export interface StepRetryPolicy {
  maxAttempts: number;
  backoff?: 'fixed' | 'exponential';
  delayMs?: number;
  /**
   * REQUIRED. The compiler refuses a retry policy without it.
   *
   * Without a predicate the engine would retry everything, including a business refusal — a
   * validation error or a 409 from core would be attempted three times and answered three times
   * slower, and a non-idempotent core command would be sent again. Say exactly which failures are
   * worth another attempt.
   */
  retryOn: (error: Error) => boolean;
}

export interface StepTimeoutPolicy {
  ms: number;
}

/**
 * Why an External step is allowed to run inside a transaction.
 *
 * An external call inside a transaction holds a Postgres connection for its whole duration, and
 * Prisma gives up after 5 s — the failure then surfaces as an unrelated-looking database error.
 * `ExecutionBoundary.NoTransaction` is the answer, so a step that does not use it has to say why
 * in writing. The engine refuses to register one that does not, which is what stops the choice
 * being made by omission.
 */
export interface ExternalInTransactionWaiver {
  /** A sentence a reviewer can judge: why is holding the transaction safe for THIS call? */
  reason: string;
}

/**
 * NOT an approval — an inventory.
 *
 * When the rule above was turned on (2026-09-23) twenty-one External steps already ran inside a
 * transaction, from before anyone had to say why. Changing them all to `NoTransaction` in one go
 * would have altered the transaction semantics of twenty-one live flows at once, each needing its
 * own judgement about what may no longer roll back, so they carry this marker instead: the rule is
 * enforced, the debt is written down, and `grep` lists it.
 *
 * Never put it on a NEW step. A new External step either uses `ExecutionBoundary.NoTransaction` or
 * carries a waiver whose reason a reviewer can actually judge.
 * `external-in-transaction-debt.spec.ts` asserts the count only ever falls.
 */
export const UNREVIEWED_EXTERNAL_IN_TRANSACTION: ExternalInTransactionWaiver = {
  reason:
    'NOT REVIEWED — predates the rule (2026-09-23). Holding the transaction across this call ' +
    'has never been justified; it is inventoried, not approved.',
};

export interface WorkflowStepMetadata<TKey extends string = string> {
  key: TKey;
  name: string;
  version: number;
  description?: string;

  capability?: StepCapability;
  executionMode?: ExecutionMode;
  boundary?: ExecutionBoundary;
  retry?: StepRetryPolicy;
  timeout?: StepTimeoutPolicy;
  /** Only for an External step that deliberately keeps the transaction open across its call. */
  externalInTransaction?: ExternalInTransactionWaiver;
  tags?: string[];
}

export interface WorkflowStep<
  TKey extends string = string,
  TRequest = unknown,
  TState = unknown,
> {
  readonly metadata: WorkflowStepMetadata<TKey>;

  execute(request: Readonly<TRequest>, state: TState): Promise<void>;

  compensate?(request: Readonly<TRequest>, state: TState): Promise<void>;
}

export interface WorkflowDefinition<TRequest = unknown, TState = unknown> {
  readonly key: string;
  readonly steps: ReadonlyArray<WorkflowStep<string, TRequest, TState>>;

  /**
   * Sahib e state definition ast na executor. Har execution
   * bayad az yek state e motmaen va kamel shoroo shavad.
   */
  createInitialState(): TState;
}

export type WorkflowStepOrPlan<TRequest, TState> =
  WorkflowStep<string, TRequest, TState> | WorkflowPlan<TRequest, TState>;

export interface WorkflowPlan<TRequest, TState> {
  readonly key: string;
  readonly steps: ReadonlyArray<WorkflowStepOrPlan<TRequest, TState>>;
  readonly createInitialState: () => TState;
}

export function isWorkflowPlan<TRequest, TState>(
  item: WorkflowStepOrPlan<TRequest, TState>,
): item is WorkflowPlan<TRequest, TState> {
  return (
    typeof item === 'object' &&
    item !== null &&
    'steps' in item &&
    Array.isArray((item as WorkflowPlan<TRequest, TState>).steps)
  );
}

export function flattenSteps<TRequest, TState>(
  items: ReadonlyArray<WorkflowStepOrPlan<TRequest, TState>>,
  visiting: Set<WorkflowPlan<TRequest, TState>> = new Set(),
): WorkflowStep<string, TRequest, TState>[] {
  const result: WorkflowStep<string, TRequest, TState>[] = [];

  for (const item of items) {
    if (isWorkflowPlan(item)) {
      if (visiting.has(item)) {
        throw new Error(`Circular workflow plan detected: "${item.key}"`);
      }
      visiting.add(item);
      try {
        result.push(...flattenSteps(item.steps, visiting));
      } finally {
        visiting.delete(item);
      }
    } else {
      result.push(item);
    }
  }

  return result;
}

export interface SkipCondition {
  field: string;
  op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'nin';
  value: unknown;
}

export interface FlowStepOverride {
  stepKey: string;
  stepOrder: number;
  required: boolean;
  skipCondition: SkipCondition | null;
  onSkip: StepControlAction;
  onFail: StepControlAction;
}

// ─── Transition Resolver ───

export enum TransitionAction {
  CONTINUE = 'CONTINUE',
  SKIP = 'SKIP',
  GOTO = 'GOTO',
  COMPLETE = 'COMPLETE',
  MANUAL_REVIEW = 'MANUAL_REVIEW',
  RETRY = 'RETRY',
}

export interface TransitionContext {
  workflowKey: string;
  currentStepKey: string;
  stepOutput: unknown;
  workflowState: Record<string, unknown>;
  workflowInput: unknown;
}

export interface TransitionResult {
  action: TransitionAction;
  targetStepKey?: string;
  reason?: string;
  metadata?: Record<string, unknown>;
}

export interface ITransitionResolver {
  resolve(context: TransitionContext): Promise<TransitionResult>;
}

export const TRANSITION_RESOLVER = 'TRANSITION_RESOLVER';

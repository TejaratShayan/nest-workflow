/**
 * Port haye workflow engine.
 * Engine (domain + application) hich vabastegi be framework ya
 * infrastructure nadarad; in interface ha tavasot adapter haye
 * layer e infrastructure implement va dar module wire mishavand.
 */

/**
 * Marz e transaction e yek gorooh az step ha.
 * Adapter masool e propagate kardan e context be repository hast.
 */
export interface WorkflowTransactionManager {
  runInTransaction<T>(fn: () => Promise<T>): Promise<T>;

  /**
   * Runs `fn` with NO transaction open, whichever level opened one.
   *
   * A `NoTransaction` step must never be inside a transaction, not even one its CALLER opened in
   * another workflow — a slow external call would hold it past Prisma's timeout. So this commits
   * whatever is open first, making the work so far durable, and the next `runInTransaction`
   * starts a fresh one.
   *
   * The commit is the point: everything before a NoTransaction step is committed and will NOT be
   * rolled back if a later step fails. That is what `ExecutionBoundary.NoTransaction` already
   * promises inside one plan; this extends the same promise across nested workflows.
   */
  runWithoutTransaction<T>(fn: () => Promise<T>): Promise<T>;
}

/**
 * Logger port — engine be framework e logging vabaste nist.
 */
export interface WorkflowLogger {
  debug(message: string): void;

  log(message: string): void;

  warn(message: string): void;

  error(message: string, error?: unknown): void;
}

/**
 * Hadde aghale outbox ke engine niaz darad.
 * TMessage opaque ast: executor haman message i ke az enqueue
 * migirad ra be dispatchSync pas midedad va be sakhtar e dakheli
 * an dastresi nadarad.
 * Adapter e gateway (OutboxService) in port ra implement mikonad.
 */
export interface WorkflowOutboxMessage {
  id: string;
}

export interface WorkflowOutbox<
  TMessage extends WorkflowOutboxMessage = WorkflowOutboxMessage,
> {
  enqueue(input: {
    type: string;
    payload: Record<string, unknown>;
    maxRetries?: number;
  }): Promise<TMessage>;

  dispatchSync(message: TMessage, handler: () => Promise<void>): Promise<void>;
}

export interface WorkflowStepRef {
  workflowKey: string;
  stepKey: string;
}

export interface WorkflowStepScope {
  run<T>(step: WorkflowStepRef, fn: () => Promise<T>): Promise<T>;
}

export const WORKFLOW_TRANSACTION_MANAGER = 'WORKFLOW_TRANSACTION_MANAGER';
export const WORKFLOW_LOGGER = 'WORKFLOW_LOGGER';
export const WORKFLOW_OUTBOX = 'WORKFLOW_OUTBOX';
export const WORKFLOW_STEP_SCOPE = 'WORKFLOW_STEP_SCOPE';

import {
  DuplicateStepKeyException,
  DuplicateWorkflowKeyException,
  EmptyWorkflowException,
  InvalidStepMetadataException,
  UnknownWorkflowException,
} from '../domain/errors';
import {
  ExecutionBoundary,
  ExecutionMode,
  flattenSteps,
  StepCapability,
  WorkflowDefinition,
  WorkflowPlan,
  WorkflowStep,
} from '../domain/types';

/**
 * Compiler: WorkflowDefinition (sahib e domain) ra be yek WorkflowPlan
 * e immutable va validated tabdil mikonad.
 *
 * Farz haye compile-time ke inja check mishavand:
 *  - key e workflow tekrari nabashad
 *  - workflow hadaghal yek step dashte bashad
 *  - key e step ha dar scope e yek workflow unique bashad
 *  - metadata e har step ghabel e ejra bashad (see `validateStepMetadata`)
 *
 * The metadata rules run at REGISTRATION, not on the first request: a workflow the engine cannot
 * run safely stops the app from booting, where it is seen, instead of failing at 2 a.m. under
 * load. Every rule below exists because breaking it fails silently rather than loudly.
 *
 * Plan ha cache mishavand; compile dar har request faghat yek lookup ast.
 *
 * In class framework-agnostic ast va be NestJS vabastegi nadarad.
 */
export class WorkflowCompiler {
  private readonly definitions = new Map<
    string,
    WorkflowDefinition<unknown, unknown>
  >();

  private readonly planCache = new Map<
    string,
    WorkflowPlan<unknown, unknown>
  >();

  register<TRequest, TState>(
    definition: WorkflowDefinition<TRequest, TState>,
  ): void {
    const key = definition.key;

    if (this.definitions.has(key)) {
      throw new DuplicateWorkflowKeyException(key);
    }

    for (const step of flattenSteps(definition.steps)) {
      this.validateStepMetadata(key, step);
    }

    this.definitions.set(key, definition);
    this.planCache.delete(key);
  }

  /**
   * What the engine refuses to run, and why each one is silent rather than loud:
   *
   * - **External without `NoTransaction` and without a written waiver.** The call holds a Postgres
   *   connection for its whole duration and Prisma gives up at 5 s, which surfaces as a database
   *   error that names neither the step nor the remote service.
   * - **Write with `NoTransaction`.** The write would commit on its own and no later failure could
   *   roll it back — a half-finished flow that still looks successful in the table.
   * - **`retry` without `retryOn`.** Everything gets retried, including a business refusal: a
   *   validation error answered three times slower, and a non-idempotent core command sent again.
   * - **`timeout` on a step that writes** (External or Write). `runWithTimeout` is a
   *   `Promise.race`; it stops WAITING but cannot cancel the call, so a timed-out write may still
   *   land while the flow treats it as failed.
   * - **`executionMode: Async`.** That path only enqueues an outbox message and never runs the
   *   step body, and nothing consumes a message typed by a step key. The step would silently do
   *   nothing.
   */
  private validateStepMetadata(
    workflowKey: string,
    step: WorkflowStep<string, unknown, unknown>,
  ): void {
    const { key, capability, boundary, retry, timeout, executionMode } =
      step.metadata;

    const refuse = (reason: string): never => {
      throw new InvalidStepMetadataException(workflowKey, key, reason);
    };

    const isExternal = capability === StepCapability.External;
    const isWrite = capability === StepCapability.Write;
    const holdsNoTransaction = boundary === ExecutionBoundary.NoTransaction;

    if (isExternal && !holdsNoTransaction) {
      const waiver = step.metadata.externalInTransaction;
      if (!waiver || typeof waiver.reason !== 'string' || !waiver.reason.trim()) {
        refuse(
          'an External step must use ExecutionBoundary.NoTransaction, or declare ' +
            'externalInTransaction: { reason } saying why holding the transaction across its ' +
            'call is safe',
        );
      }
    }

    if (isWrite && holdsNoTransaction) {
      refuse(
        'a Write step must not use ExecutionBoundary.NoTransaction: its write would commit on ' +
          'its own and no later failure could roll it back',
      );
    }

    if (retry) {
      if (typeof retry.retryOn !== 'function') {
        refuse('a retry policy must set retryOn, or every failure is retried');
      }
      if (!Number.isInteger(retry.maxAttempts) || retry.maxAttempts < 1) {
        refuse('retry.maxAttempts must be a whole number of at least 1');
      }
      if (
        retry.delayMs !== undefined &&
        (!Number.isFinite(retry.delayMs) || retry.delayMs < 0)
      ) {
        refuse('retry.delayMs must be a finite non-negative number');
      }
    }

    if (timeout) {
      if (!Number.isFinite(timeout.ms) || timeout.ms <= 0) {
        refuse('timeout.ms must be a finite number greater than 0');
      }
      if (isExternal || isWrite) {
        refuse(
          'a step that writes cannot carry a timeout: the engine stops waiting but cannot ' +
            'cancel the call, so the write may still land after the flow has given up',
        );
      }
    }

    if (executionMode === ExecutionMode.Async) {
      refuse(
        'executionMode Async is not supported: the engine only enqueues an outbox message and ' +
          'never runs the step body, so the step would silently do nothing',
      );
    }
  }

  compile<TRequest, TState>(key: string): WorkflowPlan<TRequest, TState> {
    const cached = this.planCache.get(key);
    if (cached) {
      return cached as WorkflowPlan<TRequest, TState>;
    }

    const definition = this.definitions.get(key);
    if (!definition) {
      throw new UnknownWorkflowException(key);
    }

    const plan = this.buildPlan(definition);
    this.planCache.set(key, plan);

    return plan as WorkflowPlan<TRequest, TState>;
  }

  private buildPlan(
    definition: WorkflowDefinition<unknown, unknown>,
  ): WorkflowPlan<unknown, unknown> {
    const steps = flattenSteps(definition.steps);

    if (steps.length === 0) {
      throw new EmptyWorkflowException(definition.key);
    }

    const seen = new Set<string>();
    for (const step of steps) {
      if (seen.has(step.metadata.key)) {
        throw new DuplicateStepKeyException(definition.key, step.metadata.key);
      }
      seen.add(step.metadata.key);
    }

    return Object.freeze({
      key: definition.key,
      steps: Object.freeze([...definition.steps]),
      createInitialState: () => definition.createInitialState(),
    });
  }
}

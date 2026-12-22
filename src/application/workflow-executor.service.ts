import {
  isErrorLogged,
  markErrorLogged,
} from '../exceptions/error-logged.marker';

import {
  StepControlException,
  StepExecutionException,
  StepTimeoutException,
} from '../domain/errors';
import {
  WorkflowLogger,
  WorkflowOutbox,
  WorkflowStepScope,
  WorkflowTransactionManager,
} from '../domain/ports';
import {
  ExecutionBoundary,
  ExecutionMode,
  flattenSteps,
  FlowStepOverride,
  SkipCondition,
  StepCapability,
  StepControlAction,
  StepResult,
  StepRetryPolicy,
  WorkflowPlan,
  WorkflowStep,
} from '../domain/types';
import {
  WORKFLOW_COMPENSATION_FAILED,
  WORKFLOW_STEP_TIMED_OUT,
} from '../domain/workflow-outbox-types';

/**
 * Executor: yek WorkflowPlan ra run mikonad.
 *
 * Masooliyat ha:
 *  - tartib e step ha (ba override)
 *  - marz e transaction per group (az taraf e port)
 *  - policy haye retry / timeout az rooye metadata
 *  - compensation faghat baraye step hayi ke transaction shan COMMIT shode
 *
 * In class framework-agnostic ast: na NestJS, na Prisma, na AsyncLocalStorage.
 * Tamame zirsakht az port ha (constructor) inject mishavad.
 */
export class WorkflowExecutor {
  private readonly stepScope: WorkflowStepScope;

  constructor(
    private readonly transactionManager: WorkflowTransactionManager,
    private readonly outbox: WorkflowOutbox,
    private readonly logger: WorkflowLogger,
    stepScope?: WorkflowStepScope,
  ) {
    this.stepScope = stepScope ?? { run: (_step, fn) => fn() };
  }

  async execute<TRequest, TState>(
    plan: WorkflowPlan<TRequest, TState>,
    input: TRequest,
    overrides?: FlowStepOverride[],
  ): Promise<TState> {
    const state = plan.createInitialState();
    const flat = flattenSteps(plan.steps);
    const { ordered, overrideMap } = this.applyOverrides(
      plan.key,
      flat,
      overrides,
    );
    const groups = this.splitIntoGroups(ordered);

    // Faghat step hayi ke group shan commit shode compensation mikhahand.
    // Step haye yek group e fail-shode rollback mishavand va compensation
    // bara shan mani nadarad (va mitavanad be data corruption monjar shavad).
    const committedSteps: WorkflowStep<string, TRequest, TState>[] = [];

    try {
      for (const group of groups) {
        const groupExecuted: WorkflowStep<string, TRequest, TState>[] = [];
        let flowCompleted = false;

        const runGroup = async (): Promise<void> => {
          for (const step of group) {
            const override = overrideMap.get(step.metadata.key);

            const result = await this.executeStep(
              plan.key,
              step,
              input,
              state,
              override,
            );

            if (result === StepResult.Complete) {
              flowCompleted = true;
              return;
            }
            if (result === StepResult.Skip) {
              continue;
            }

            groupExecuted.push(step);
          }
        };

        // A NoTransaction step is always a group of its own (splitIntoGroups). It must run with no
        // transaction open AT ALL — including one a calling workflow opened, which is why this
        // goes through the manager instead of simply skipping runInTransaction. The manager
        // commits what is open first.
        if (this.isNoTransactionGroup(group)) {
          await this.transactionManager.runWithoutTransaction(runGroup);
        } else {
          await this.transactionManager.runInTransaction(runGroup);
        }

        committedSteps.push(...groupExecuted);

        if (flowCompleted) {
          break;
        }
      }
    } catch (error) {
      await this.compensate(plan.key, committedSteps, input, state);
      throw error;
    }

    return state;
  }

  private async executeStep<TRequest, TState>(
    workflowKey: string,
    step: WorkflowStep<string, TRequest, TState>,
    input: TRequest,
    state: TState,
    override?: FlowStepOverride,
  ): Promise<StepResult> {
    this.logger.debug(`Executing step: ${step.metadata.key}`);

    return this.stepScope.run(
      { workflowKey, stepKey: step.metadata.key },
      async () => {
        if (
          override?.skipCondition &&
          this.evaluateCondition(override.skipCondition, input, state)
        ) {
          return this.applyControlAction(
            workflowKey,
            step.metadata.key,
            override.onSkip,
            'skip condition matched',
          );
        }

        // An External step marked Sync is recorded in the outbox as it runs. That is opt-in and
        // stays opt-in: it is an audit row per call, not something every core call should pay for.
        const recorded =
          step.metadata.capability === StepCapability.External &&
          step.metadata.executionMode === ExecutionMode.Sync;

        try {
          if (recorded) {
            await this.runRecordedExternal(workflowKey, step, input, state);
          } else {
            await this.runWithPolicies(workflowKey, step, input, state);
          }
          return StepResult.Ok;
        } catch (error) {
          const action = this.resolveFailureAction(override);
          const reason = this.describeError(error);

          if (action === StepControlAction.Skip) {
            this.logger.warn(
              `Workflow ${workflowKey}: step ${step.metadata.key} failed — skipping: ${reason}`,
            );
            return StepResult.Skip;
          }
          if (action === StepControlAction.Complete) {
            this.logger.warn(
              `Workflow ${workflowKey}: step ${step.metadata.key} failed — completing flow: ${reason}`,
            );
            return StepResult.Complete;
          }

          this.logFailure(workflowKey, step.metadata.key, error);

          // A RECORDED External step's error travels on UNCHANGED, and only that kind. Callers of
          // those use cases match on the core exception itself (CoreNotFoundException and friends)
          // to turn a 404 into a documented result, so wrapping it would break them.
          //
          // Every other step — an External one that did not ask to be recorded included — is
          // wrapped, because that is what callers already expect. Widening this to all External
          // steps broke three factor scenarios that assert `StepExecutionException`, which is
          // exactly the kind of thing the distinction exists to protect.
          if (recorded) {
            markErrorLogged(error);
            throw error;
          }

          const wrapped = new StepExecutionException(
            workflowKey,
            step.metadata.key,
            error,
          );
          markErrorLogged(wrapped);
          throw wrapped;
        }
      },
    );
  }

  /**
   * Every step failure that leaves the executor is logged here, with the
   * stack of the error the step actually threw. An error coming out of a
   * nested workflow was already logged with its stack by that workflow, so
   * only one line is added for this level.
   */
  private logFailure(
    workflowKey: string,
    stepKey: string,
    error: unknown,
  ): void {
    const message = `Workflow ${workflowKey}: step ${stepKey} failed — ${this.describeError(error)}`;
    if (isErrorLogged(error)) {
      this.logger.error(`${message} (stack logged by the inner workflow)`);
      return;
    }
    this.logger.error(message, error);
  }

  private describeError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return (
      message.trim() || (error instanceof Error ? error.name : 'unknown error')
    );
  }

  /**
   * Retry va timeout az rooye metadata e step emal mishavand.
   * Ghabl in metadata faqat zinati bood va hich runtime behaviori nadasht.
   */
  private async runWithPolicies<TRequest, TState>(
    workflowKey: string,
    step: WorkflowStep<string, TRequest, TState>,
    input: TRequest,
    state: TState,
  ): Promise<void> {
    const retry = step.metadata.retry;
    const maxAttempts = Math.max(1, retry?.maxAttempts ?? 1);

    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.runWithTimeout(workflowKey, step, input, state);
        return;
      } catch (error) {
        lastError = error;

        const canRetry =
          attempt < maxAttempts &&
          (!retry?.retryOn || retry.retryOn(this.asError(error)));

        if (!canRetry) {
          break;
        }

        const delayMs = this.computeRetryDelay(retry, attempt);
        this.logger.warn(
          `Step ${step.metadata.key} failed (attempt ${attempt}/${maxAttempts}) — retrying in ${delayMs}ms: ${this.describeError(error)}`,
        );
        if (delayMs > 0) {
          await this.sleep(delayMs);
        }
      }
    }

    throw lastError;
  }

  private async runWithTimeout<TRequest, TState>(
    workflowKey: string,
    step: WorkflowStep<string, TRequest, TState>,
    input: TRequest,
    state: TState,
  ): Promise<void> {
    const timeoutMs = step.metadata.timeout?.ms;

    if (!timeoutMs || timeoutMs <= 0) {
      await step.execute(input, state);
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;

    try {
      await Promise.race([
        step.execute(input, state),
        new Promise<never>((_resolve, reject) => {
          // reject (na throw) — throw dakhel e setTimeout app ra mikharabad
          timer = setTimeout(() => {
            timedOut = true;
            reject(
              new StepTimeoutException(
                workflowKey,
                step.metadata.key,
                timeoutMs,
              ),
            );
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      // The race only stops WAITING; the step's own promise is still running and cannot be
      // cancelled from here. So a timeout is written down: whatever it was doing may finish long
      // after the flow decided it had failed. The compiler already refuses a timeout on a step
      // that writes, which keeps that "whatever" to reads.
      if (timedOut) {
        await this.record(WORKFLOW_STEP_TIMED_OUT, {
          workflowKey,
          stepKey: step.metadata.key,
          timeoutMs,
        });
      }
    }
  }

  private resolveFailureAction(override?: FlowStepOverride): StepControlAction {
    if (!override) {
      return StepControlAction.Fail;
    }

    // Step e optional har giz Fail nemishavad — hamesha Skip
    if (override.onFail === StepControlAction.Fail && !override.required) {
      return StepControlAction.Skip;
    }

    return override.onFail;
  }

  private applyControlAction(
    workflowKey: string,
    stepKey: string,
    action: StepControlAction,
    reason: string,
  ): StepResult {
    switch (action) {
      case StepControlAction.Skip:
        this.logger.warn(`Step ${stepKey}: ${reason} — skipping`);
        return StepResult.Skip;
      case StepControlAction.Complete:
        this.logger.warn(`Step ${stepKey}: ${reason} — completing flow`);
        return StepResult.Complete;
      case StepControlAction.Fail:
        throw new StepControlException(workflowKey, stepKey, reason);
    }
  }

  /**
   * Override ha bar asas e stepOrder sort mishavand (na tartib e array).
   * Step haye bedoone override dar enteha be tartib e asli baqi mimanand.
   * Override e ba stepKey e nashnakhta ignore + log mishavad.
   */
  private applyOverrides<TRequest, TState>(
    workflowKey: string,
    steps: WorkflowStep<string, TRequest, TState>[],
    overrides?: FlowStepOverride[],
  ): {
    ordered: WorkflowStep<string, TRequest, TState>[];
    overrideMap: Map<string, FlowStepOverride>;
  } {
    const overrideMap = new Map<string, FlowStepOverride>();
    if (!overrides?.length) return { ordered: steps, overrideMap };

    const stepMap = new Map(steps.map((step) => [step.metadata.key, step]));
    const ordered: WorkflowStep<string, TRequest, TState>[] = [];

    const sorted = [...overrides].sort((a, b) => a.stepOrder - b.stepOrder);

    for (const override of sorted) {
      const step = stepMap.get(override.stepKey);
      if (step) {
        ordered.push(step);
        overrideMap.set(override.stepKey, override);
        stepMap.delete(override.stepKey);
      } else {
        this.logger.warn(
          `Workflow ${workflowKey}: override for unknown step "${override.stepKey}" ignored`,
        );
      }
    }

    for (const [, step] of stepMap) {
      ordered.push(step);
    }

    return { ordered, overrideMap };
  }

  private evaluateCondition<TRequest, TState>(
    condition: SkipCondition,
    input: TRequest,
    state: TState,
  ): boolean {
    const actual = this.resolveConditionField(condition.field, input, state);
    const expected = condition.value;

    switch (condition.op) {
      case 'eq':
        return actual === expected;
      case 'neq':
        return actual !== expected;
      case 'gt':
        return (
          typeof actual === 'number' &&
          typeof expected === 'number' &&
          actual > expected
        );
      case 'gte':
        return (
          typeof actual === 'number' &&
          typeof expected === 'number' &&
          actual >= expected
        );
      case 'lt':
        return (
          typeof actual === 'number' &&
          typeof expected === 'number' &&
          actual < expected
        );
      case 'lte':
        return (
          typeof actual === 'number' &&
          typeof expected === 'number' &&
          actual <= expected
        );
      case 'in':
        return Array.isArray(expected) && expected.includes(actual);
      case 'nin':
        return Array.isArray(expected) && !expected.includes(actual);
      default:
        return false;
    }
  }

  /**
   * Field path: "input.foo.bar" ya "state.foo".
   * Prefix e sarih dar nazar gerefte shavad; bedoone prefix
   * aval input va bad state check mishavad.
   */
  private resolveConditionField<TRequest, TState>(
    field: string,
    input: TRequest,
    state: TState,
  ): unknown {
    const segments = field.split('.');
    const root = segments[0];

    if (root === 'input') {
      return this.walkPath(input, segments.slice(1));
    }
    if (root === 'state') {
      return this.walkPath(state, segments.slice(1));
    }

    const fromInput = this.walkPath(input, segments);
    return fromInput !== undefined ? fromInput : this.walkPath(state, segments);
  }

  private walkPath(root: unknown, segments: string[]): unknown {
    let current: unknown = root;

    for (const segment of segments) {
      if (
        segment === '__proto__' ||
        segment === 'constructor' ||
        segment === 'prototype'
      ) {
        return undefined;
      }
      if (typeof current !== 'object' || current === null) {
        return undefined;
      }
      current = (current as Record<string, unknown>)[segment];
    }

    return current;
  }

  /**
   * An External step that asked to be recorded: an outbox row is written for the call and the step
   * runs inside the dispatch, so the row ends up carrying how it went.
   *
   * It goes through `runWithPolicies` like every other step. Before, this path called
   * `step.execute` directly, so an External step's retry and timeout metadata was silently
   * ignored — the one kind of step most likely to need them.
   *
   * `ExecutionMode.Async` used to have a path here too. It only ever enqueued a message typed by
   * the step key, which nothing consumes, and never ran the step body: the step silently did
   * nothing. The compiler now refuses that mode at registration instead.
   */
  private async runRecordedExternal<TRequest, TState>(
    workflowKey: string,
    step: WorkflowStep<string, TRequest, TState>,
    input: TRequest,
    state: TState,
  ): Promise<void> {
    const message = await this.outbox.enqueue({
      type: step.metadata.key,
      payload: { input, state } as Record<string, unknown>,
      maxRetries: 1,
    });
    await this.outbox.dispatchSync(message, async () => {
      await this.runWithPolicies(workflowKey, step, input, state);
    });
  }

  private splitIntoGroups<TRequest, TState>(
    steps: WorkflowStep<string, TRequest, TState>[],
  ): WorkflowStep<string, TRequest, TState>[][] {
    const groups: WorkflowStep<string, TRequest, TState>[][] = [];
    let current: WorkflowStep<string, TRequest, TState>[] = [];

    for (const step of steps) {
      if (step.metadata.boundary === ExecutionBoundary.NoTransaction) {
        if (current.length > 0) {
          groups.push(current);
          current = [];
        }
        groups.push([step]);
        continue;
      }
      if (
        step.metadata.boundary === ExecutionBoundary.CommitBefore &&
        current.length > 0
      ) {
        groups.push(current);
        current = [];
      }
      current.push(step);
    }

    if (current.length > 0) {
      groups.push(current);
    }

    return groups;
  }

  private isNoTransactionGroup<TRequest, TState>(
    group: WorkflowStep<string, TRequest, TState>[],
  ): boolean {
    return (
      group.length === 1 &&
      group[0].metadata.boundary === ExecutionBoundary.NoTransaction
    );
  }

  /**
   * Compensation be tartib e reverse va faghat baraye step haye
   * commit-shode. Error e compensation swallow mishavad vali log
   * migirad — state e naqes baraye recovery e manual baqi mimanad.
   */
  private async compensate<TRequest, TState>(
    workflowKey: string,
    committedSteps: WorkflowStep<string, TRequest, TState>[],
    input: TRequest,
    state: TState,
  ): Promise<void> {
    if (committedSteps.length === 0) {
      return;
    }

    this.logger.error(
      `Workflow ${workflowKey}: compensating ${committedSteps.length} step(s)`,
    );

    for (let i = committedSteps.length - 1; i >= 0; i--) {
      const step = committedSteps[i];
      if (step.compensate) {
        this.logger.warn(`Compensating: ${step.metadata.key}`);
        try {
          await step.compensate(input, state);
        } catch (compensateError) {
          this.logger.error(
            `Compensation failed: ${step.metadata.key}`,
            compensateError,
          );
          await this.record(WORKFLOW_COMPENSATION_FAILED, {
            workflowKey,
            stepKey: step.metadata.key,
            error: this.describeError(compensateError),
          });
        }
      }
    }
  }

  /**
   * Writes something down that a log line cannot carry: a durable row someone can find later.
   *
   * A failed compensation leaves work half-done — money moved in core with nothing in Gateway
   * saying so — and a log line is gone the moment the log rotates. The row goes to the outbox,
   * which is already the queue for work that needs picking up again.
   *
   * It never throws. It is called on paths that are already handling a failure, and losing the
   * note must not replace the failure that caused it.
   */
  private async record(
    type: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.outbox.enqueue({ type, payload });
    } catch (error) {
      this.logger.error(`Could not record ${type}`, error);
    }
  }

  private computeRetryDelay(
    retry: StepRetryPolicy | undefined,
    attempt: number,
  ): number {
    const base = retry?.delayMs ?? 0;

    if (retry?.backoff === 'exponential') {
      return base * 2 ** (attempt - 1);
    }

    return base;
  }

  private asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });
  }
}

/**
 * Outbox message types the engine itself writes.
 *
 * They are not events for anyone else to consume — they are a durable record of something that
 * went wrong in a way a log line cannot carry, left where an operator (or a future sweeper) can
 * find it. Neither has a routing config, so neither is published anywhere.
 */

/**
 * A step's `compensate()` threw.
 *
 * This is the worst thing the engine can find: the flow failed, the undo failed too, and the
 * system is now in a state nobody designed — typically money moved in core with nothing in Gateway
 * recording it. Payload: `{ workflowKey, stepKey, error }`.
 */
export const WORKFLOW_COMPENSATION_FAILED = 'workflow.compensation-failed';

/**
 * A step ran past its timeout.
 *
 * The engine stopped waiting; the call did not stop. Payload: `{ workflowKey, stepKey, timeoutMs }`.
 */
export const WORKFLOW_STEP_TIMED_OUT = 'workflow.step-timed-out';

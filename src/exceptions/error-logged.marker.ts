/**
 * Marks an error whose stack has already been logged.
 *
 * The rule: code that catches an error must either rethrow it unchanged or log
 * it with its stack. Once it is logged, mark it. The layers it then passes
 * through (an outer workflow, the exception filter) see the mark and log one
 * line without dumping the same stack again. That way no error goes unlogged,
 * and none is logged twice.
 */
const LOGGED = Symbol.for('nest-infra.error-logged');

export function markErrorLogged(error: unknown): void {
  if (
    typeof error === 'object' &&
    error !== null &&
    Object.isExtensible(error)
  ) {
    Object.defineProperty(error, LOGGED, {
      value: true,
      enumerable: false,
      configurable: true,
    });
  }
}

export function isErrorLogged(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { [LOGGED]?: boolean })[LOGGED] === true
  );
}

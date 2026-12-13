import { WorkflowCompiler } from '../src/application/workflow-compiler.service';
import { InvalidStepMetadataException } from '../src/domain/errors';
import {
  ExecutionBoundary,
  ExecutionMode,
  StepCapability,
  UNREVIEWED_EXTERNAL_IN_TRANSACTION,
  WorkflowDefinition,
  WorkflowStep,
  WorkflowStepMetadata,
} from '../src/domain/types';
import { WorkflowErrorCode } from '../src/domain/workflow-error-code.enum';

/**
 * Every rule the compiler enforces at REGISTRATION.
 *
 * Each one exists because breaking it fails silently at runtime: an external call that quietly
 * holds a transaction until Prisma gives up, a write nothing can roll back, a retry that repeats a
 * business refusal, a timeout on a call that cannot be cancelled, a step that never runs at all.
 * Boot is where those get caught.
 */

interface State {
  ran: boolean;
}

function makeStep(
  metadata: Partial<WorkflowStepMetadata<string>>,
): WorkflowStep<string, unknown, State> {
  return {
    metadata: { key: 'step-1', name: 'Step 1', version: 1, ...metadata },
    execute: (_request, state) => {
      state.ran = true;
      return Promise.resolve();
    },
  };
}

function makeWorkflow(
  step: WorkflowStep<string, unknown, State>,
  key = 'wf',
): WorkflowDefinition<unknown, State> {
  return { key, steps: [step], createInitialState: () => ({ ran: false }) };
}

function register(metadata: Partial<WorkflowStepMetadata<string>>): void {
  new WorkflowCompiler().register(makeWorkflow(makeStep(metadata)));
}

function refusalOf(
  metadata: Partial<WorkflowStepMetadata<string>>,
): InvalidStepMetadataException {
  try {
    register(metadata);
  } catch (error) {
    return error as InvalidStepMetadataException;
  }
  throw new Error('the compiler accepted metadata it should have refused');
}

describe('WorkflowCompiler — step metadata is validated at registration', () => {
  it('refuses an External step that neither leaves the transaction nor says why it stays', () => {
    const error = refusalOf({ capability: StepCapability.External });

    expect(error).toBeInstanceOf(InvalidStepMetadataException);
    expect(error.getResponse()).toMatchObject({
      devKey: WorkflowErrorCode.WF_1008,
    });
    expect(error.message).toContain('NoTransaction');
  });

  it('accepts an External step that leaves the transaction', () => {
    expect(() =>
      register({
        capability: StepCapability.External,
        boundary: ExecutionBoundary.NoTransaction,
      }),
    ).not.toThrow();
  });

  it('accepts an External step that stays, with a written reason', () => {
    expect(() =>
      register({
        capability: StepCapability.External,
        externalInTransaction: {
          reason: 'in-memory cache read, never a socket',
        },
      }),
    ).not.toThrow();
  });

  it('does not accept an empty reason as a reason', () => {
    const error = refusalOf({
      capability: StepCapability.External,
      externalInTransaction: { reason: '   ' },
    });

    expect(error).toBeInstanceOf(InvalidStepMetadataException);
  });

  it('accepts the inventoried debt marker, which is what keeps the app booting', () => {
    expect(() =>
      register({
        capability: StepCapability.External,
        externalInTransaction: UNREVIEWED_EXTERNAL_IN_TRANSACTION,
      }),
    ).not.toThrow();
  });

  it('refuses a Write step that would commit on its own', () => {
    const error = refusalOf({
      capability: StepCapability.Write,
      boundary: ExecutionBoundary.NoTransaction,
    });

    expect(error).toBeInstanceOf(InvalidStepMetadataException);
    expect(error.message).toContain('roll');
  });

  it('accepts a Write step inside a transaction', () => {
    expect(() => register({ capability: StepCapability.Write })).not.toThrow();
  });

  it('refuses a retry policy with no retryOn, which would retry a business refusal', () => {
    const error = refusalOf({
      retry: { maxAttempts: 3 } as never,
    });

    expect(error).toBeInstanceOf(InvalidStepMetadataException);
    expect(error.message).toContain('retryOn');
  });

  it.each([[0], [-1], [1.5]])('refuses maxAttempts %p', (maxAttempts) => {
    const error = refusalOf({
      retry: { maxAttempts, retryOn: () => true },
    });

    expect(error).toBeInstanceOf(InvalidStepMetadataException);
  });

  it('accepts a retry policy that says what is worth retrying', () => {
    expect(() =>
      register({ retry: { maxAttempts: 3, retryOn: () => true } }),
    ).not.toThrow();
  });

  it.each([
    [StepCapability.External, ExecutionBoundary.NoTransaction],
    [StepCapability.Write, undefined],
  ])(
    'refuses a timeout on a %s step, which cannot be cancelled',
    (capability, boundary) => {
      const error = refusalOf({
        capability,
        ...(boundary !== undefined && { boundary }),
        timeout: { ms: 1000 },
      });

      expect(error).toBeInstanceOf(InvalidStepMetadataException);
      expect(error.message).toContain('cancel');
    },
  );

  it('accepts a timeout on a read', () => {
    expect(() =>
      register({ capability: StepCapability.Read, timeout: { ms: 1000 } }),
    ).not.toThrow();
  });

  it.each([[0], [-5]])('refuses timeout.ms %p', (ms) => {
    const error = refusalOf({
      capability: StepCapability.Read,
      timeout: { ms },
    });

    expect(error).toBeInstanceOf(InvalidStepMetadataException);
  });

  it('refuses executionMode Async, whose step body never runs', () => {
    const error = refusalOf({
      capability: StepCapability.External,
      boundary: ExecutionBoundary.NoTransaction,
      executionMode: ExecutionMode.Async,
    });

    expect(error).toBeInstanceOf(InvalidStepMetadataException);
    expect(error.message).toContain('silently do nothing');
  });

  it('accepts executionMode Sync', () => {
    expect(() =>
      register({
        capability: StepCapability.External,
        boundary: ExecutionBoundary.NoTransaction,
        executionMode: ExecutionMode.Sync,
      }),
    ).not.toThrow();
  });

  it('names the workflow and the step, so the boot failure says where to look', () => {
    const error = refusalOf({ capability: StepCapability.External });

    expect(error.getResponse()).toMatchObject({
      details: { workflowKey: 'wf', stepKey: 'step-1' },
    });
  });

  it('refuses before the workflow is registered, so a bad one is never compilable', () => {
    const compiler = new WorkflowCompiler();

    expect(() =>
      compiler.register(
        makeWorkflow(makeStep({ capability: StepCapability.External })),
      ),
    ).toThrow(InvalidStepMetadataException);
    expect(() => compiler.compile('wf')).toThrow();
  });
});

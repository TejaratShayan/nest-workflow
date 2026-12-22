import 'reflect-metadata';
import { HttpException, HttpStatus, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  AlsWorkflowStepScope,
  currentWorkflowStep,
  ExecutionBoundary,
  InvalidStepMetadataException,
  NestWorkflowLogger,
  STEP_REGISTRY,
  StepCapability,
  StepExecutionException,
  StepRegistry,
  WORKFLOW_LOGGER,
  WORKFLOW_OUTBOX,
  WORKFLOW_STEP_SCOPE,
  WORKFLOW_TRANSACTION_MANAGER,
  WorkflowCompiler,
  WorkflowErrorCode,
  WorkflowException,
  WorkflowExecutor,
  WorkflowLogger,
  WorkflowModule,
} from '../src';

describe('WorkflowCompiler — additional validation edge cases', () => {
  it('refuses non-string externalInTransaction.reason with InvalidStepMetadataException (not TypeError)', () => {
    const compiler = new WorkflowCompiler();

    expect(() =>
      compiler.register({
        key: 'wf',
        createInitialState: () => ({}),
        steps: [
          {
            metadata: {
              key: 'ext',
              name: 'ext',
              version: 1,
              capability: StepCapability.External,
              externalInTransaction: {
                reason: undefined as unknown as string,
              },
            },
            execute: async () => undefined,
          },
        ],
      }),
    ).toThrow(InvalidStepMetadataException);
  });

  it.each([Number.POSITIVE_INFINITY, Number.NaN])(
    'refuses non-finite timeout.ms (%p)',
    (ms) => {
      const compiler = new WorkflowCompiler();
      expect(() =>
        compiler.register({
          key: 'wf',
          createInitialState: () => ({}),
          steps: [
            {
              metadata: {
                key: 'r',
                name: 'r',
                version: 1,
                capability: StepCapability.Read,
                timeout: { ms },
              },
              execute: async () => undefined,
            },
          ],
        }),
      ).toThrow(InvalidStepMetadataException);
    },
  );

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses invalid retry.delayMs (%p)',
    (delayMs) => {
      const compiler = new WorkflowCompiler();
      expect(() =>
        compiler.register({
          key: 'wf',
          createInitialState: () => ({}),
          steps: [
            {
              metadata: {
                key: 'r',
                name: 'r',
                version: 1,
                retry: { maxAttempts: 2, delayMs, retryOn: () => true },
              },
              execute: async () => undefined,
            },
          ],
        }),
      ).toThrow(InvalidStepMetadataException);
    },
  );

  it('caches compiled plans and returns the same frozen instance on repeated compile calls', () => {
    const compiler = new WorkflowCompiler();
    compiler.register({
      key: 'cached',
      createInitialState: () => ({}),
      steps: [
        {
          metadata: {
            key: 's1',
            name: 's1',
            version: 1,
            retry: { maxAttempts: 2, delayMs: 0, retryOn: () => true },
          },
          execute: async () => undefined,
        },
      ],
    });

    const p1 = compiler.compile('cached');
    const p2 = compiler.compile('cached');
    expect(p1).toBe(p2);
  });
});

describe('WorkflowException & StepExecutionException — edge cases', () => {
  it('preserves HttpException.getStatus() when devKey response omits statusCode', () => {
    const cause = new HttpException(
      { devKey: 'CUSTOM_422', message: 'unprocessable' },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );

    const wrapped = new StepExecutionException('wf', 'step', cause);
    expect(wrapped.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    expect(wrapped.getResponse()).toMatchObject({
      devKey: 'CUSTOM_422',
      statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
    });
  });

  it('handles non-Error causes, array details, and WorkflowException.context without details', () => {
    const plain = new StepExecutionException('wf', 'step', 'string cause');
    expect(plain.message).toBe('string cause');
    expect(plain.context).toEqual({ workflowKey: 'wf', stepKey: 'step' });

    const withArrayDetails = new HttpException(
      { devKey: 'ARR_1', details: ['a', 'b'], statusCode: 400 },
      HttpStatus.BAD_REQUEST,
    );
    const wrapped = new StepExecutionException('wf', 'step', withArrayDetails);
    expect(wrapped.context).toEqual({ workflowKey: 'wf', stepKey: 'step' });

    const noDetails = new WorkflowException({
      devKey: WorkflowErrorCode.WF_1001,
    });
    expect(noDetails.context).toEqual({});
    expect(noDetails.getStatus()).toBe(HttpStatus.NOT_FOUND);
  });
});

describe('WorkflowModule — NestJS DI & end-to-end execution', () => {
  it('allows overriding WORKFLOW_LOGGER and executes a compiled workflow with ALS step scope', async () => {
    const customLogs: string[] = [];
    const customLogger: WorkflowLogger = {
      debug: (m) => customLogs.push(`debug:${m}`),
      log: (m) => customLogs.push(`log:${m}`),
      warn: (m) => customLogs.push(`warn:${m}`),
      error: (m) => customLogs.push(`error:${m}`),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [
        WorkflowModule.register({
          global: false,
          providers: [
            { provide: WORKFLOW_LOGGER, useValue: customLogger },
            {
              provide: WORKFLOW_TRANSACTION_MANAGER,
              useValue: {
                runInTransaction: <T>(fn: () => Promise<T>) => fn(),
                runWithoutTransaction: <T>(fn: () => Promise<T>) => fn(),
              },
            },
            {
              provide: WORKFLOW_OUTBOX,
              useValue: {
                enqueue: async () => ({ id: 'o1' }),
                dispatchSync: async (_m: unknown, h: () => Promise<void>) => h(),
              },
            },
          ],
        }),
      ],
    }).compile();

    try {
      const compiler = moduleRef.get(WorkflowCompiler);
      const executor = moduleRef.get(WorkflowExecutor);
      const registry = moduleRef.get<StepRegistry>(STEP_REGISTRY);
      expect(moduleRef.get(WORKFLOW_STEP_SCOPE)).toBeInstanceOf(
        AlsWorkflowStepScope,
      );
      expect(registry).toBeInstanceOf(StepRegistry);

      let seenStep: ReturnType<typeof currentWorkflowStep>;
      compiler.register<{ n: number }, { doubled: number }>({
        key: 'di-wf',
        createInitialState: () => ({ doubled: 0 }),
        steps: [
          {
            metadata: {
              key: 'double',
              name: 'double',
              version: 1,
              boundary: ExecutionBoundary.NoTransaction,
            },
            execute: async (input, state) => {
              seenStep = currentWorkflowStep();
              state.doubled = input.n * 2;
            },
          },
        ],
      });

      const state = await executor.execute(
        compiler.compile<{ n: number }, { doubled: number }>('di-wf'),
        { n: 21 },
      );

      expect(state).toEqual({ doubled: 42 });
      expect(seenStep).toEqual({ workflowKey: 'di-wf', stepKey: 'double' });
      expect(customLogs).toContain('debug:Executing step: double');
    } finally {
      await moduleRef.close();
    }
  });

  it('supports providing adapters via imports with providers omitted', async () => {
    class InfraModule {}
    Module({
      providers: [
        {
          provide: WORKFLOW_TRANSACTION_MANAGER,
          useValue: {
            runInTransaction: <T>(fn: () => Promise<T>) => fn(),
            runWithoutTransaction: <T>(fn: () => Promise<T>) => fn(),
          },
        },
        {
          provide: WORKFLOW_OUTBOX,
          useValue: {
            enqueue: async () => ({ id: 'imp-1' }),
            dispatchSync: async (_m: unknown, h: () => Promise<void>) => h(),
          },
        },
      ],
      exports: [WORKFLOW_TRANSACTION_MANAGER, WORKFLOW_OUTBOX],
    })(InfraModule);

    const moduleRef = await Test.createTestingModule({
      imports: [WorkflowModule.register({ imports: [InfraModule] })],
    }).compile();

    try {
      expect(moduleRef.get(WorkflowExecutor)).toBeInstanceOf(WorkflowExecutor);
      expect(moduleRef.get(WORKFLOW_LOGGER)).toBeInstanceOf(NestWorkflowLogger);
    } finally {
      await moduleRef.close();
    }
  });

  it('NestWorkflowLogger delegates all log levels cleanly for Error and non-Error payloads', () => {
    const logger = new NestWorkflowLogger();
    expect(() => logger.debug('d')).not.toThrow();
    expect(() => logger.log('l')).not.toThrow();
    expect(() => logger.warn('w')).not.toThrow();
    expect(() => logger.error('e1', new Error('boom'))).not.toThrow();
    expect(() => logger.error('e2', 'non-error')).not.toThrow();
    expect(() => logger.error('e3')).not.toThrow();
  });
});

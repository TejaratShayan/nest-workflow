import { AsyncLocalStorage } from 'node:async_hooks';
import { WorkflowCompiler } from '../src/application/workflow-compiler.service';
import { WorkflowExecutor } from '../src/application/workflow-executor.service';
import { WorkflowLogger, WorkflowOutbox } from '../src/domain/ports';
import {
  ExecutionBoundary,
  WorkflowDefinition,
  WorkflowStep,
} from '../src/domain/types';
import {
  PinnedPrismaClient,
  PinnedPrismaClientPool,
  PrismaWorkflowTransactionManager,
  TransactionClient,
} from '../src/infrastructure/prisma-workflow-transaction-manager';

interface NamedLease extends PinnedPrismaClient<TransactionClient> {
  id: string;
  released: boolean;
  discarded: boolean;
}

function createHarness(options: {
  failOn?: (statement: string, leaseId: string, callIndex: number) => boolean;
} = {}) {
  const statements: Array<{ leaseId: string; statement: string }> = [];
  const acquired: NamedLease[] = [];
  const released: NamedLease[] = [];
  const discarded: NamedLease[] = [];
  const transactionContext = new AsyncLocalStorage<
    TransactionClient | undefined
  >();
  let seq = 0;
  let callIndex = 0;

  const pool: PinnedPrismaClientPool<TransactionClient, NamedLease> = {
    acquire: async () => {
      seq += 1;
      const id = `conn-${seq}`;
      const lease: NamedLease = {
        id,
        released: false,
        discarded: false,
        client: {
          $executeRawUnsafe: async (statement: string) => {
            callIndex += 1;
            statements.push({ leaseId: id, statement });
            if (options.failOn?.(statement, id, callIndex)) {
              throw new Error(`${statement} failed on ${id}`);
            }
            return 1;
          },
        },
      };
      acquired.push(lease);
      return lease;
    },
    release: (lease: NamedLease) => {
      lease.released = true;
      released.push(lease);
    },
    discard: (lease: NamedLease) => {
      lease.discarded = true;
      discarded.push(lease);
    },
  };

  const manager = new PrismaWorkflowTransactionManager(
    pool,
    transactionContext,
  );

  return {
    manager,
    transactionContext,
    statements,
    acquired,
    released,
    discarded,
  };
}

describe('PrismaWorkflowTransactionManager — deep audit & concurrency', () => {
  it('binds subsequent nested runInTransaction calls to the newly acquired client after NoTransaction (never the stale released one)', async () => {
    const { manager, transactionContext, acquired, released } = createHarness();
    const seenClients: Array<TransactionClient | undefined> = [];

    await manager.runInTransaction(async () => {
      seenClients.push(transactionContext.getStore());

      await manager.runWithoutTransaction(async () => {
        seenClients.push(transactionContext.getStore());
      });

      await manager.runInTransaction(async () => {
        seenClients.push(transactionContext.getStore());
      });

      // Second nested runInTransaction while scope.open === true must STILL see conn-2, NOT released conn-1
      await manager.runInTransaction(async () => {
        seenClients.push(transactionContext.getStore());
      });
    });

    expect(acquired).toHaveLength(2);
    expect(seenClients[0]).toBe(acquired[0].client);
    expect(seenClients[1]).toBeUndefined();
    expect(seenClients[2]).toBe(acquired[1].client);
    expect(seenClients[3]).toBe(acquired[1].client);
    expect(released).toEqual(acquired);
  });

  it('clears transactionContext for consecutive nested runWithoutTransaction calls', async () => {
    const { manager, transactionContext, acquired, released } = createHarness();
    const seenClients: Array<TransactionClient | undefined> = [];

    await manager.runInTransaction(async () => {
      seenClients.push(transactionContext.getStore());

      await manager.runWithoutTransaction(async () => {
        seenClients.push(transactionContext.getStore());
      });

      // Second consecutive runWithoutTransaction when scope.leased is already null
      await manager.runWithoutTransaction(async () => {
        seenClients.push(transactionContext.getStore());
      });

      await manager.runInTransaction(async () => {
        seenClients.push(transactionContext.getStore());
      });
    });

    expect(acquired).toHaveLength(2);
    expect(seenClients[0]).toBe(acquired[0].client);
    expect(seenClients[1]).toBeUndefined();
    expect(seenClients[2]).toBeUndefined();
    expect(seenClients[3]).toBe(acquired[1].client);
    expect(released).toEqual(acquired);
  });

  it('does not send a spurious ROLLBACK after COMMIT fails in root runInTransaction', async () => {
    const { manager, statements, discarded, released } = createHarness({
      failOn: (stmt) => stmt === 'COMMIT' || stmt === 'ROLLBACK',
    });

    await expect(
      manager.runInTransaction(async () => 'ok'),
    ).rejects.toThrow('COMMIT failed on conn-1');

    expect(statements).toEqual([
      { leaseId: 'conn-1', statement: 'BEGIN' },
      { leaseId: 'conn-1', statement: 'COMMIT' },
    ]);
    expect(discarded).toHaveLength(1);
    expect(released).toEqual([]);
  });

  it('does not send a spurious ROLLBACK after COMMIT fails inside runWithoutTransaction', async () => {
    const { manager, statements, discarded, released } = createHarness({
      failOn: (stmt) => stmt === 'COMMIT' || stmt === 'ROLLBACK',
    });

    await expect(
      manager.runInTransaction(async () => {
        await manager.runWithoutTransaction(async () => 'ok');
      }),
    ).rejects.toThrow('COMMIT failed on conn-1');

    expect(statements).toEqual([
      { leaseId: 'conn-1', statement: 'BEGIN' },
      { leaseId: 'conn-1', statement: 'COMMIT' },
    ]);
    expect(discarded).toHaveLength(1);
    expect(released).toEqual([]);
  });

  it('discards a poisoned lease before acquiring a fresh one if a nested BEGIN fails and caller recovers', async () => {
    let failSecondBegin = true;
    const { manager, transactionContext, acquired, released, discarded } =
      createHarness({
        failOn: (stmt, leaseId) => {
          if (stmt === 'BEGIN' && leaseId === 'conn-2' && failSecondBegin) {
            failSecondBegin = false;
            return true;
          }
          return false;
        },
      });

    let recoveredClient: TransactionClient | undefined;

    await manager.runInTransaction(async () => {
      await manager.runWithoutTransaction(async () => undefined);

      await expect(
        manager.runInTransaction(async () => undefined),
      ).rejects.toThrow('BEGIN failed on conn-2');

      // Caller catches the failed nested BEGIN and retries another nested transaction
      await manager.runInTransaction(async () => {
        recoveredClient = transactionContext.getStore();
      });
    });

    expect(acquired.map((l) => l.id)).toEqual(['conn-1', 'conn-2', 'conn-3']);
    expect(discarded.map((l) => l.id)).toEqual(['conn-2']);
    expect(released.map((l) => l.id)).toEqual(['conn-1', 'conn-3']);
    expect(recoveredClient).toBe(acquired[2].client);
  });

  it('isolates transactionContext and leases across 30 concurrent interleaved workflows with zero leaks', async () => {
    const { manager, transactionContext, acquired, released, discarded } =
      createHarness();

    const tick = () => new Promise<void>((r) => setImmediate(r));

    const results = await Promise.all(
      Array.from({ length: 30 }, (_, idx) =>
        manager.runInTransaction(async () => {
          const c1 = transactionContext.getStore();
          expect(c1).toBeDefined();
          await tick();
          expect(transactionContext.getStore()).toBe(c1);

          await manager.runWithoutTransaction(async () => {
            expect(transactionContext.getStore()).toBeUndefined();
            await tick();
            expect(transactionContext.getStore()).toBeUndefined();
          });

          await manager.runWithoutTransaction(async () => {
            expect(transactionContext.getStore()).toBeUndefined();
          });

          let c2: TransactionClient | undefined;
          await manager.runInTransaction(async () => {
            c2 = transactionContext.getStore();
            expect(c2).toBeDefined();
            expect(c2).not.toBe(c1);
            await tick();
          });

          await manager.runInTransaction(async () => {
            expect(transactionContext.getStore()).toBe(c2);
          });

          return idx;
        }),
      ),
    );

    expect(results).toHaveLength(30);
    expect(acquired).toHaveLength(60);
    expect(released).toHaveLength(60);
    expect(discarded).toHaveLength(0);
    expect(acquired.every((l) => l.released && !l.discarded)).toBe(true);
  });

  it('integrates cleanly with WorkflowExecutor for nested workflows mixing transactions and consecutive NoTransaction steps', async () => {
    const { manager, transactionContext, statements, acquired, released } =
      createHarness();

    const silentLogger: WorkflowLogger = {
      debug: () => undefined,
      log: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    };
    const outbox: WorkflowOutbox = {
      enqueue: async () => ({ id: 'm1' }),
      dispatchSync: async (_m, h) => h(),
    };
    const executor = new WorkflowExecutor(manager, outbox, silentLogger);
    const compiler = new WorkflowCompiler();

    const observed: Array<{
      step: string;
      hasClient: boolean;
      client: TransactionClient | undefined;
    }> = [];

    const recordStep = (
      key: string,
      boundary?: ExecutionBoundary,
    ): WorkflowStep<string, unknown, Record<string, unknown>> => ({
      metadata: { key, name: key, version: 1, ...(boundary && { boundary }) },
      execute: async () => {
        const client = transactionContext.getStore();
        observed.push({ step: key, hasClient: client !== undefined, client });
      },
    });

    const innerDef: WorkflowDefinition<unknown, Record<string, unknown>> = {
      key: 'inner',
      createInitialState: () => ({}),
      steps: [
        recordStep('inner-tx-1'),
        recordStep('inner-no-tx-1', ExecutionBoundary.NoTransaction),
        recordStep('inner-no-tx-2', ExecutionBoundary.NoTransaction),
        recordStep('inner-tx-2'),
        recordStep('inner-tx-3', ExecutionBoundary.CommitBefore),
      ],
    };
    compiler.register(innerDef);

    const outerDef: WorkflowDefinition<unknown, Record<string, unknown>> = {
      key: 'outer',
      createInitialState: () => ({}),
      steps: [
        recordStep('outer-before'),
        {
          metadata: { key: 'run-inner', name: 'run-inner', version: 1 },
          execute: async () => {
            await executor.execute(compiler.compile('inner'), {});
          },
        },
      ],
    };
    compiler.register(outerDef);

    await executor.execute(compiler.compile('outer'), {});

    expect(acquired).toHaveLength(2);
    expect(released).toEqual(acquired);
    expect(observed.map((o) => [o.step, o.hasClient])).toEqual([
      ['outer-before', true],
      ['inner-tx-1', true],
      ['inner-no-tx-1', false],
      ['inner-no-tx-2', false],
      ['inner-tx-2', true],
      ['inner-tx-3', true],
    ]);
    // inner-tx-2 and inner-tx-3 both run on conn-2 (NOT released conn-1)
    expect(observed[0].client).toBe(acquired[0].client);
    expect(observed[1].client).toBe(acquired[0].client);
    expect(observed[4].client).toBe(acquired[1].client);
    expect(observed[5].client).toBe(acquired[1].client);
    expect(statements).toEqual([
      { leaseId: 'conn-1', statement: 'BEGIN' },
      { leaseId: 'conn-1', statement: 'COMMIT' },
      { leaseId: 'conn-2', statement: 'BEGIN' },
      { leaseId: 'conn-2', statement: 'COMMIT' },
    ]);
  });
});

import { AsyncLocalStorage } from 'node:async_hooks';
import { PinnedPrismaClient as Lease, TransactionClient } from '../src/infrastructure/prisma-workflow-transaction-manager';
type PinnedPrismaClient = Lease<TransactionClient>;

import { PrismaWorkflowTransactionManager } from '../src/infrastructure/prisma-workflow-transaction-manager';

/**
 * What happens to the connection when a transaction-control statement fails.
 *
 * A `BEGIN`, `COMMIT` or `ROLLBACK` that threw leaves the connection in a state nobody can read
 * from here. Handing it back to the pool would start the NEXT workflow inside someone else's
 * unfinished transaction — a failure that would surface far away from its cause.
 */

function setup(options: { failOn?: string } = {}) {
  const statements: string[] = [];
  let created = 0;

  const makeClient = (): PinnedPrismaClient => {
    created += 1;
    const name = `client-${created}`;
    return {
      name,
      client: {
        $executeRawUnsafe: (statement: string) => {
          statements.push(statement);
          if (statement === options.failOn) {
            return Promise.reject(new Error(`${statement} failed`));
          }
          return Promise.resolve(1);
        },
      },
    } as unknown as PinnedPrismaClient;
  };

  const leased = makeClient();
  const acquired: PinnedPrismaClient[] = [];
  const released: PinnedPrismaClient[] = [];
  const discarded: PinnedPrismaClient[] = [];
  const pool = {
    acquire: () => {
      const next = acquired.length === 0 ? leased : makeClient();
      acquired.push(next);
      return Promise.resolve(next);
    },
    release: (client: PinnedPrismaClient) => released.push(client),
    discard: (client: PinnedPrismaClient) => discarded.push(client),
  };

  return {
    statements,
    acquired,
    released,
    discarded,
    leased,
    manager: new PrismaWorkflowTransactionManager(pool, new AsyncLocalStorage<TransactionClient | undefined>()),
  };
}

describe('PrismaWorkflowTransactionManager — the connection after a failure', () => {
  it('releases the connection after a clean commit', async () => {
    const { manager, released, discarded, statements } = setup();

    await manager.runInTransaction(() => Promise.resolve('ok'));

    expect(statements).toEqual(['BEGIN', 'COMMIT']);
    expect(released).toHaveLength(1);
    expect(discarded).toEqual([]);
  });

  it('releases the connection after a clean rollback', async () => {
    const { manager, released, discarded, statements } = setup();

    await expect(
      manager.runInTransaction(() => Promise.reject(new Error('step failed'))),
    ).rejects.toThrow('step failed');

    expect(statements).toEqual(['BEGIN', 'ROLLBACK']);
    expect(released).toHaveLength(1);
    expect(discarded).toEqual([]);
  });

  it('discards the connection when COMMIT fails', async () => {
    const { manager, released, discarded, leased } = setup({
      failOn: 'COMMIT',
    });

    await expect(
      manager.runInTransaction(() => Promise.resolve('ok')),
    ).rejects.toThrow('COMMIT failed');

    expect(discarded).toEqual([leased]);
    expect(released).toEqual([]);
  });

  it('discards the connection when ROLLBACK fails', async () => {
    const { manager, released, discarded, leased } = setup({
      failOn: 'ROLLBACK',
    });

    await expect(
      manager.runInTransaction(() => Promise.reject(new Error('step failed'))),
    ).rejects.toThrow();

    expect(discarded).toEqual([leased]);
    expect(released).toEqual([]);
  });

  it('discards the connection when BEGIN fails', async () => {
    const { manager, released, discarded, leased } = setup({ failOn: 'BEGIN' });

    await expect(
      manager.runInTransaction(() => Promise.resolve('ok')),
    ).rejects.toThrow('BEGIN failed');

    expect(discarded).toEqual([leased]);
    expect(released).toEqual([]);
  });

  it('commits what is open before a NoTransaction step and reopens for the next group', async () => {
    const { manager, statements } = setup();

    await manager.runInTransaction(async () => {
      await manager.runWithoutTransaction(() => Promise.resolve());
      await manager.runInTransaction(() => Promise.resolve());
    });

    expect(statements).toEqual(['BEGIN', 'COMMIT', 'BEGIN', 'COMMIT']);
  });

  it('hands the connection back for the length of a nested NoTransaction step', async () => {
    const { manager, released, acquired } = setup();
    let heldDuringTheCall = 0;

    await manager.runInTransaction(async () => {
      await manager.runWithoutTransaction(() => {
        // The slow external call happens here. Nothing should be held.
        heldDuringTheCall = acquired.length - released.length;
        return Promise.resolve();
      });
      await manager.runInTransaction(() => Promise.resolve());
    });

    expect(heldDuringTheCall).toBe(0);
  });

  it('takes a different connection for the group after it, and gives that one back too', async () => {
    const { manager, acquired, released } = setup();

    await manager.runInTransaction(async () => {
      await manager.runWithoutTransaction(() => Promise.resolve());
      await manager.runInTransaction(() => Promise.resolve());
    });

    expect(acquired).toHaveLength(2);
    expect(acquired[0]).not.toBe(acquired[1]);
    expect(released).toEqual(acquired);
  });

  it('discards rather than releases when the connection was already poisoned', async () => {
    const { manager, discarded, leased } = setup({ failOn: 'COMMIT' });

    await expect(
      manager.runInTransaction(() =>
        manager.runWithoutTransaction(() => Promise.resolve()),
      ),
    ).rejects.toThrow('COMMIT failed');

    expect(discarded).toContain(leased);
  });

  it('runs with no transaction at all when nothing was open', async () => {
    const { manager, statements } = setup();

    await manager.runWithoutTransaction(() => Promise.resolve('ok'));

    expect(statements).toEqual([]);
  });
});

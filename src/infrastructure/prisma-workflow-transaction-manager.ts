import { AsyncLocalStorage } from 'node:async_hooks';

import { WorkflowTransactionManager } from '../domain/ports';
export interface PinnedPrismaClient<TClient extends TransactionClient> {
  client: TClient;
}

export interface TransactionClient {
  $executeRawUnsafe(statement: string): Promise<unknown>;
}

export interface PinnedPrismaClientPool<TClient extends TransactionClient, TLease extends PinnedPrismaClient<TClient> = PinnedPrismaClient<TClient>> {
  acquire(): Promise<TLease>;
  release(lease: TLease): void;
  discard(lease: TLease): void;
}

/** What the root call owns for the whole workflow, however deeply it nests. */
interface WorkflowTransactionScope<TLease> {
  /**
   * Null while no transaction is open and the connection has been given back — see
   * `runWithoutTransaction`. The next `runInTransaction` leases a new one.
   */
  leased: TLease | null;
  /** True while a `BEGIN` has not yet been matched by a `COMMIT` or `ROLLBACK`. */
  open: boolean;
  /**
   * True once a BEGIN/COMMIT/ROLLBACK has failed, so this connection's transaction state is no
   * longer known. Such a connection is discarded rather than released.
   */
  poisoned: boolean;
}


/**
 * One transaction per ROOT call, opened and closed explicitly (the user, 2026-09-20).
 *
 * Prisma's `$transaction(callback)` commits only when the callback returns, so nothing inside it
 * can commit early — which is why a `NoTransaction` step used to end up running inside a
 * transaction its CALLER had opened, holding it past Prisma's 5 s timeout. Here the transaction is
 * `BEGIN`/`COMMIT` on a pinned single-connection client instead, so any level can close it.
 *
 * - `runInTransaction` opens one at the root and is a plain join further down, exactly as before.
 * - `runWithoutTransaction` commits what is open and runs with none; the next
 *   `runInTransaction` opens a fresh one on the same connection.
 *
 * Every level shares one connection, so the repositories — which read
 * `transactionContext.getStore()` — see the same client throughout, transaction or not.
 */
export class PrismaWorkflowTransactionManager<TClient extends TransactionClient, TLease extends PinnedPrismaClient<TClient> = PinnedPrismaClient<TClient>> implements WorkflowTransactionManager {
  private readonly scopeStorage = new AsyncLocalStorage<WorkflowTransactionScope<TLease>>();

  constructor(
    private readonly pool: PinnedPrismaClientPool<TClient, TLease>,
    private readonly transactionContext: AsyncLocalStorage<TClient | undefined>,
  ) {}

  async runInTransaction<T>(fn: () => Promise<T>): Promise<T> {
    const scope = this.scopeStorage.getStore();

    if (scope) {
      // Nested. Join the open transaction, or open a new one when a NoTransaction step committed
      // the previous one. Only the root commits.
      if (scope.open) {
        if (
          scope.leased &&
          this.transactionContext.getStore() !== scope.leased.client
        ) {
          return this.transactionContext.run(scope.leased.client, fn);
        }
        return fn();
      }

      if (scope.leased && scope.poisoned) {
        this.pool.discard(scope.leased);
        scope.leased = null;
        scope.poisoned = false;
      }

      // The previous group's NoTransaction step gave the connection back. Take another one and
      // put it where the repositories look, for the rest of this scope.
      if (!scope.leased) {
        scope.leased = await this.pool.acquire();
        scope.poisoned = false;
        return this.transactionContext.run(scope.leased.client, async () => {
          await this.begin(scope);
          return fn();
        });
      }

      if (this.transactionContext.getStore() !== scope.leased.client) {
        return this.transactionContext.run(scope.leased.client, async () => {
          await this.begin(scope);
          return fn();
        });
      }

      await this.begin(scope);
      return fn();
    }

    const leased = await this.pool.acquire();
    const root: WorkflowTransactionScope<TLease> = {
      leased,
      open: false,
      poisoned: false,
    };

    try {
      return await this.scopeStorage.run(root, () =>
        this.transactionContext.run(leased.client, async () => {
          await this.begin(root);
          try {
            const result = await fn();
            await this.commit(root);
            return result;
          } catch (error) {
            await this.rollback(root);
            throw error;
          }
        }),
      );
    } finally {
      // Whatever is held NOW, which is not necessarily what was leased at the start: a nested
      // NoTransaction step may have given one back and a later group taken another.
      const held = root.leased;
      if (held) {
        // A connection whose BEGIN/COMMIT/ROLLBACK failed may still hold an open transaction, and
        // nobody can tell from here. Handing it to the next workflow would run that workflow
        // inside someone else's unfinished transaction, so it is thrown away instead.
        if (root.poisoned) {
          this.pool.discard(held);
        } else {
          this.pool.release(held);
        }
      }
    }
  }

  /**
   * At the top level there is no scope at all, so a NoTransaction group already runs without
   * holding anything — the executor calls this once per group, and a lease is only taken by
   * `runInTransaction`.
   *
   * The case that matters is the NESTED one: a workflow called from inside another workflow's
   * transaction. There a connection IS held, and the slow external call is exactly when holding it
   * costs the most. So the transaction is committed AND the connection handed back, and the
   * repositories fall back to the shared Prisma client for the duration. The next
   * `runInTransaction` leases a fresh one.
   *
   * That is what keeps the pool sized by concurrent TRANSACTIONS rather than by concurrent
   * external calls, which is the difference between a ceiling you reach under load and one you do
   * not.
   */
  async runWithoutTransaction<T>(fn: () => Promise<T>): Promise<T> {
    const scope = this.scopeStorage.getStore();
    if (!scope) {
      // Nothing was open, so there is nothing to commit and nothing is being held.
      return fn();
    }

    // Make everything so far durable before the slow call. It will NOT roll back afterwards —
    // that is the deal NoTransaction already makes, and why such steps need compensation.
    await this.commit(scope);

    const leased = scope.leased;
    if (!leased) {
      return this.transactionContext.run(undefined, fn);
    }

    scope.leased = null;
    if (scope.poisoned) {
      this.pool.discard(leased);
    } else {
      this.pool.release(leased);
    }

    // Undefined store: `transactionContext.getStore() ?? prisma` in every repository then reads
    // through the shared client, which is correct — there is no transaction to stay inside of.
    return this.transactionContext.run(undefined, fn);
  }

  private async begin(scope: WorkflowTransactionScope<TLease>): Promise<void> {
    await this.run(scope, 'BEGIN');
    scope.open = true;
  }

  private async commit(scope: WorkflowTransactionScope<TLease>): Promise<void> {
    if (!scope.open) return;
    scope.open = false;
    await this.run(scope, 'COMMIT');
  }

  private async rollback(scope: WorkflowTransactionScope<TLease>): Promise<void> {
    if (!scope.open) return;
    scope.open = false;
    await this.run(scope, 'ROLLBACK');
  }

  /**
   * Every transaction-control statement goes through here so that a failure marks the connection
   * unusable before the error travels on. The error itself is rethrown unchanged — the caller
   * still has to deal with it; this only records that the connection cannot be reused.
   */
  private async run(
    scope: WorkflowTransactionScope<TLease>,
    statement: 'BEGIN' | 'COMMIT' | 'ROLLBACK',
  ): Promise<void> {
    const leased = scope.leased;
    if (!leased) {
      // Nothing is held, so there is no transaction to control. Reaching here would mean the
      // scope's bookkeeping disagrees with itself.
      throw new Error(
        `Cannot run ${statement}: the workflow holds no pinned connection`,
      );
    }

    try {
      await leased.client.$executeRawUnsafe(statement);
    } catch (error) {
      scope.poisoned = true;
      throw error;
    }
  }
}

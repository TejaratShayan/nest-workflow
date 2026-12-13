import { WorkflowOutboxService } from '../src/infrastructure/outbox-workflow-adapter';
interface OutboxEntity {
  id: string; type: string; payload: Record<string, unknown>; status: string;
  retryCount: number; maxRetries: number; error: string | null; createdAt: Date;
  processedAt: Date | null; nextAttemptAt: Date | null; deferCount: number;
}
type OutboxService = WorkflowOutboxService<OutboxEntity>;
import type { Mock } from 'vitest';

import { OutboxWorkflowAdapter } from '../src/infrastructure/outbox-workflow-adapter';

function makeMessage(overrides: Partial<OutboxEntity> = {}): OutboxEntity {
  return {
    id: 'msg-1',
    type: 'test.event',
    payload: { key: 'value' },
    status: 'PENDING',
    retryCount: 0,
    maxRetries: 3,
    error: null,
    createdAt: new Date('2025-01-01'),
    processedAt: null,
    nextAttemptAt: null,
    deferCount: 0,
    ...overrides,
  };
}

function makeFakeOutboxService(): OutboxService {
  return {
    create: vi.fn<(...args: [unknown]) => Promise<OutboxEntity>>(),
    flushSync:
      vi.fn<(...args: [OutboxEntity, () => Promise<void>]) => Promise<void>>(),
    claimNext: vi.fn<(...args: []) => Promise<OutboxEntity | null>>(),
  } as unknown as OutboxService;
}

describe('OutboxWorkflowAdapter', (): void => {
  let outbox: OutboxService;
  let adapter: OutboxWorkflowAdapter<OutboxEntity>;

  beforeEach((): void => {
    outbox = makeFakeOutboxService();
    adapter = new OutboxWorkflowAdapter(outbox);
  });

  describe('enqueue', (): void => {
    it('bayad be outbox.create delegate konad va message bargardanad', async (): Promise<void> => {
      const msg = makeMessage();
      (outbox.create as Mock).mockResolvedValue(msg);

      const input = {
        type: 'step.key',
        payload: { data: 1 },
        maxRetries: 2,
      };
      const result = await adapter.enqueue(input);

      expect(outbox.create).toHaveBeenCalledWith(input);
      expect(result).toEqual(msg);
    });
  });

  describe('dispatchSync', (): void => {
    it('bayad be outbox.flushSync delegate konad', async (): Promise<void> => {
      const msg = makeMessage();
      let handlerCalled = false;
      (outbox.flushSync as Mock).mockImplementation(
        async (
          _msg: OutboxEntity,
          handler: () => Promise<void>,
        ): Promise<void> => {
          await handler();
        },
      );

      await adapter.dispatchSync(msg, async (): Promise<void> => {
        handlerCalled = true;
      });

      expect(outbox.flushSync).toHaveBeenCalledWith(msg, expect.any(Function));
      expect(handlerCalled).toBe(true);
    });
  });
});

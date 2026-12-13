import { WorkflowOutbox, WorkflowOutboxMessage } from '../domain/ports';

export interface WorkflowOutboxService<TMessage extends WorkflowOutboxMessage> {
  create(input: { type: string; payload: Record<string, unknown>; maxRetries?: number }): Promise<TMessage>;
  flushSync(message: TMessage, handler: () => Promise<void>): Promise<void>;
}

export class OutboxWorkflowAdapter<TMessage extends WorkflowOutboxMessage> implements WorkflowOutbox<TMessage> {
  constructor(private readonly outbox: WorkflowOutboxService<TMessage>) {}

  enqueue(input: { type: string; payload: Record<string, unknown>; maxRetries?: number }): Promise<TMessage> {
    return this.outbox.create(input);
  }

  async dispatchSync(message: TMessage, handler: () => Promise<void>): Promise<void> {
    await this.outbox.flushSync(message, handler);
  }
}

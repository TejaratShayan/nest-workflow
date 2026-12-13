import { Injectable, Logger } from '@nestjs/common';
import { WorkflowLogger } from '../domain/ports';

/**
 * Adapter e NestJS Logger baraye WorkflowLogger port.
 * Tanha jayi ke engine be framework e logging vasel mishavad.
 */
@Injectable()
export class NestWorkflowLogger implements WorkflowLogger {
  private readonly logger = new Logger('Workflow');

  debug(message: string): void {
    this.logger.debug(message);
  }

  log(message: string): void {
    this.logger.log(message);
  }

  warn(message: string): void {
    this.logger.warn(message);
  }

  error(message: string, error?: unknown): void {
    if (error instanceof Error) {
      this.logger.error(message, error.stack);
      return;
    }
    this.logger.error(message);
  }
}

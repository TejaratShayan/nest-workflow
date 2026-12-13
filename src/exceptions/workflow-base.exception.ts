import { HttpException, HttpStatus } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

export function getWorkflowErrorResponse(error: unknown): Record<string, any> | null {
  if (!(error instanceof HttpException)) return null;
  const response = error.getResponse();
  if (!response || typeof response !== 'object' || !('devKey' in response)) return null;
  return response as Record<string, any>;
}

export class WorkflowBaseException extends HttpException {
  readonly traceId: string;

  constructor({ message, httpStatus, devKey, data, propertyKey, traceId }: {
    message: string; httpStatus: HttpStatus; devKey: string;
    data?: object; propertyKey?: string; traceId?: string;
  }) {
    const resolvedTraceId = traceId ?? randomUUID();
    super({
      statusCode: httpStatus,
      httpStatus: HttpStatus[httpStatus],
      ...(propertyKey && { propertyKey }),
      message, devKey, traceId: resolvedTraceId,
      ...(data && { details: data }),
    }, httpStatus);
    this.traceId = resolvedTraceId;
  }
}

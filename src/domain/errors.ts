import { HttpException, HttpStatus } from '@nestjs/common';
import { WorkflowBaseException, getWorkflowErrorResponse } from '../exceptions/workflow-base.exception';

import {
  WorkflowErrorCode,
  WorkflowErrorCodeMap,
} from './workflow-error-code.enum';

export class WorkflowException extends WorkflowBaseException {
  constructor(args: {
    message?: string;
    devKey: string;
    httpStatus?: HttpStatus;
    data?: object;
    propertyKey?: string;
  }) {
    const record = WorkflowErrorCodeMap[args.devKey as WorkflowErrorCode];

    super({
      message: args.message || record?.message || 'خطای گردش‌کار',
      httpStatus:
        args.httpStatus ?? record?.status ?? HttpStatus.INTERNAL_SERVER_ERROR,
      devKey: args.devKey,
      ...(args.propertyKey !== undefined && { propertyKey: args.propertyKey }),
      ...(args.data !== undefined && { data: args.data }),
    });
  }

  get context(): Record<string, unknown> {
    const response = this.getResponse();
    if (
      typeof response === 'object' &&
      response !== null &&
      'details' in response
    ) {
      return (response as Record<string, unknown>).details as Record<
        string,
        unknown
      >;
    }
    return {};
  }
}

export class UnknownWorkflowException extends WorkflowException {
  constructor(workflowKey: string) {
    super({
      devKey: WorkflowErrorCode.WF_1001,
      message: `گردش‌کار ناشناخته است: ${workflowKey}`,
      data: { workflowKey },
    });
  }
}

export class DuplicateWorkflowKeyException extends WorkflowException {
  constructor(workflowKey: string) {
    super({
      devKey: WorkflowErrorCode.WF_1002,
      message: `کلید گردش‌کار تکراری است: ${workflowKey}`,
      data: { workflowKey },
    });
  }
}

export class DuplicateStepKeyException extends WorkflowException {
  constructor(workflowKey: string, stepKey: string) {
    super({
      devKey: WorkflowErrorCode.WF_1003,
      message: `کلید گام تکراری است "${stepKey}" in workflow "${workflowKey}"`,
      data: { workflowKey, stepKey },
    });
  }
}

export class EmptyWorkflowException extends WorkflowException {
  constructor(workflowKey: string) {
    super({
      devKey: WorkflowErrorCode.WF_1004,
      message: `Workflow "${workflowKey}" has no steps`,
      data: { workflowKey },
    });
  }
}

export class StepExecutionException extends WorkflowException {
  readonly wrappedError: unknown;

  constructor(workflowKey: string, stepKey: string, cause: unknown) {
    const response = getWorkflowErrorResponse(cause);
    const isGatewayError = response !== null;

    super({
      devKey:
        isGatewayError && response?.devKey
          ? response.devKey
          : WorkflowErrorCode.WF_1005,
      httpStatus:
        isGatewayError && typeof response?.statusCode === 'number'
          ? response.statusCode
          : isGatewayError && cause instanceof HttpException
            ? cause.getStatus()
            : undefined,
      // Keep the field a validation step blamed, or the client cannot tell which input was wrong.
      propertyKey:
        isGatewayError && typeof response?.propertyKey === 'string'
          ? response.propertyKey
          : undefined,
      message: cause instanceof Error ? cause.message : String(cause),
      data: {
        ...(isGatewayError &&
        response?.details &&
        typeof response.details === 'object' &&
        !Array.isArray(response.details)
          ? (response.details as Record<string, unknown>)
          : {}),
        workflowKey,
        stepKey,
      },
    });
    this.wrappedError = cause;
  }
}

export class StepTimeoutException extends WorkflowException {
  constructor(workflowKey: string, stepKey: string, timeoutMs: number) {
    super({
      devKey: WorkflowErrorCode.WF_1006,
      message: `Step "${stepKey}" in workflow "${workflowKey}" timed out after ${timeoutMs}ms`,
      data: { workflowKey, stepKey, timeoutMs },
    });
  }
}

export class StepControlException extends WorkflowException {
  constructor(workflowKey: string, stepKey: string, reason: string) {
    super({
      devKey: WorkflowErrorCode.WF_1007,
      message: `Step "${stepKey}" in workflow "${workflowKey}": ${reason}`,
      data: { workflowKey, stepKey, reason },
    });
  }
}

/**
 * A step whose metadata describes something the engine cannot run safely.
 *
 * Thrown while the workflow is being registered, so the app refuses to boot rather than
 * discovering the problem under load. One throw site, one devKey; `reason` says which rule was
 * broken.
 */
export class InvalidStepMetadataException extends WorkflowException {
  constructor(workflowKey: string, stepKey: string, reason: string) {
    super({
      devKey: WorkflowErrorCode.WF_1008,
      message: `Step "${stepKey}" in workflow "${workflowKey}": ${reason}`,
      data: { workflowKey, stepKey, reason },
    });
  }
}

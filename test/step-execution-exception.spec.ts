import { HttpStatus } from '@nestjs/common';
import { WorkflowBaseException } from '../src/exceptions/workflow-base.exception';
import { StepExecutionException } from '../src/domain/errors';

describe('StepExecutionException', () => {
  it('keeps devKey, status and propertyKey of a gateway validation error, plus the workflow and step', () => {
    const cause = new WorkflowBaseException({
      message: 'ساعت باید در قالب HH:mm باشد',
      httpStatus: HttpStatus.BAD_REQUEST,
      devKey: 'VLD_APPCFG_1008',
      propertyKey: 'openTime',
    });

    const wrapped = new StepExecutionException(
      'app-config.update-app-config',
      'app-config.validate-input',
      cause,
    );

    expect(wrapped.getResponse()).toMatchObject({
      devKey: 'VLD_APPCFG_1008',
      statusCode: HttpStatus.BAD_REQUEST,
      propertyKey: 'openTime',
      details: {
        workflowKey: 'app-config.update-app-config',
        stepKey: 'app-config.validate-input',
      },
    });
    expect(wrapped.wrappedError).toBe(cause);
  });

  it('adds no propertyKey when the cause has none', () => {
    const cause = new WorkflowBaseException({
      message: 'not found',
      httpStatus: HttpStatus.NOT_FOUND,
      devKey: 'APPCFG_1001',
    });

    const wrapped = new StepExecutionException('wf', 'step', cause);

    expect(wrapped.getResponse()).not.toHaveProperty('propertyKey');
    expect(wrapped.getResponse()).toMatchObject({
      devKey: 'APPCFG_1001',
      statusCode: HttpStatus.NOT_FOUND,
    });
  });

  it('preserves structured details from a gateway error alongside workflow and step', () => {
    const cause = new WorkflowBaseException({
      message: 'حساب اصلی (مستر) هنوز تعیین نشده است.',
      httpStatus: HttpStatus.UNPROCESSABLE_ENTITY,
      devKey: 'UBSCR_1025',
      data: {
        missing: ['MASTER_ACCOUNT', 'TERMS_VERSION'],
      },
    });

    const wrapped = new StepExecutionException(
      'finalize-subscription',
      'finalize-subscription-check-account',
      cause,
    );

    expect(wrapped.getResponse()).toMatchObject({
      devKey: 'UBSCR_1025',
      statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
      details: {
        missing: ['MASTER_ACCOUNT', 'TERMS_VERSION'],
        workflowKey: 'finalize-subscription',
        stepKey: 'finalize-subscription-check-account',
      },
    });
  });

  it('falls back to WF_1005 for a non-gateway error', () => {
    const wrapped = new StepExecutionException(
      'wf',
      'step',
      new Error('db down'),
    );

    expect(wrapped.getResponse()).toMatchObject({ devKey: 'WF_1005' });
    expect(wrapped.getResponse()).not.toHaveProperty('propertyKey');
    expect(wrapped.message).toBe('db down');
  });
});

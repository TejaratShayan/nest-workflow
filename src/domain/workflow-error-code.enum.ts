import { HttpStatus } from '@nestjs/common';

export enum WorkflowErrorCode {
  WF_1001 = 'WF_1001',
  WF_1002 = 'WF_1002',
  WF_1003 = 'WF_1003',
  WF_1004 = 'WF_1004',
  WF_1005 = 'WF_1005',
  WF_1006 = 'WF_1006',
  WF_1007 = 'WF_1007',
  WF_1008 = 'WF_1008',
}

export const WorkflowErrorCodeMap: Record<
  WorkflowErrorCode,
  { message: string; status: HttpStatus }
> = {
  [WorkflowErrorCode.WF_1001]: {
    message: 'گردش‌کار ناشناخته است',
    status: HttpStatus.NOT_FOUND,
  },
  [WorkflowErrorCode.WF_1002]: {
    message: 'کلید گردش‌کار تکراری است',
    status: HttpStatus.INTERNAL_SERVER_ERROR,
  },
  [WorkflowErrorCode.WF_1003]: {
    message: 'کلید گام تکراری است',
    status: HttpStatus.INTERNAL_SERVER_ERROR,
  },
  [WorkflowErrorCode.WF_1004]: {
    message: 'گردش‌کار خالی است',
    status: HttpStatus.INTERNAL_SERVER_ERROR,
  },
  [WorkflowErrorCode.WF_1005]: {
    message: 'اجرای گام با خطا مواجه شد',
    status: HttpStatus.INTERNAL_SERVER_ERROR,
  },
  [WorkflowErrorCode.WF_1006]: {
    message: 'اجرای گام از زمان مجاز عبور کرد',
    status: HttpStatus.INTERNAL_SERVER_ERROR,
  },
  [WorkflowErrorCode.WF_1007]: {
    message: 'اقدام کنترلی گام',
    status: HttpStatus.BAD_REQUEST,
  },
  [WorkflowErrorCode.WF_1008]: {
    message: 'پیکربندی گام معتبر نیست',
    status: HttpStatus.INTERNAL_SERVER_ERROR,
  },
};

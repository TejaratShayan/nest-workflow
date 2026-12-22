import { DynamicModule, Module, ModuleMetadata, Provider } from '@nestjs/common';
import { WorkflowCompiler } from './application/workflow-compiler.service';
import { WorkflowExecutor } from './application/workflow-executor.service';
import {
  WORKFLOW_LOGGER, WORKFLOW_OUTBOX, WORKFLOW_STEP_SCOPE, WORKFLOW_TRANSACTION_MANAGER,
  WorkflowLogger, WorkflowOutbox, WorkflowStepScope, WorkflowTransactionManager,
} from './domain/ports';
import { STEP_REGISTRY } from './domain/ports/step-registry.port';
import { NestWorkflowLogger } from './infrastructure/nest-workflow-logger';
import { StepRegistry } from './infrastructure/step-registry';
import { AlsWorkflowStepScope } from './infrastructure/workflow-step-context';

export interface WorkflowModuleOptions {
  imports?: ModuleMetadata['imports'];
  providers?: Provider[];
  global?: boolean;
}

@Module({})
export class WorkflowModule {
  static register(options: WorkflowModuleOptions): DynamicModule {
    return {
      module: WorkflowModule,
      global: options.global ?? true,
      imports: options.imports ?? [],
      providers: [
        { provide: WORKFLOW_LOGGER, useClass: NestWorkflowLogger },
        { provide: WORKFLOW_STEP_SCOPE, useClass: AlsWorkflowStepScope },
        { provide: STEP_REGISTRY, useClass: StepRegistry },
        ...(options.providers ?? []),
        { provide: WorkflowCompiler, useFactory: () => new WorkflowCompiler() },
        {
          provide: WorkflowExecutor,
          useFactory: (tx: WorkflowTransactionManager, outbox: WorkflowOutbox,
            logger: WorkflowLogger, scope: WorkflowStepScope) =>
            new WorkflowExecutor(tx, outbox, logger, scope),
          inject: [WORKFLOW_TRANSACTION_MANAGER, WORKFLOW_OUTBOX, WORKFLOW_LOGGER, WORKFLOW_STEP_SCOPE],
        },
      ],
      exports: [WorkflowCompiler, WorkflowExecutor, STEP_REGISTRY, WORKFLOW_STEP_SCOPE],
    };
  }
}

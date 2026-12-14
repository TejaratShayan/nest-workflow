# Nest Infra integration guide

Build a modular NestJS application with shared validation, a generated PostgreSQL schema, workflow execution and optional logging. This guide targets Node 24.21.x, NestJS 12, Express 5 and Prisma 7.10.0.

## Package responsibilities

| Package | Responsibility |
|---|---|
| [Exception](https://github.com/TejaratShayan/nest-exception#readme) | Stable error codes, DTO and dynamic validation, error catalogs |
| [Prisma Generator](https://github.com/TejaratShayan/nest-prisma-generator#readme) | Descriptors, schema, migrations, history, seeders and database clients |
| [Workflow](https://github.com/TejaratShayan/nest-workflow#readme) | Use cases, steps, transactions, retries and compensation |
| [Logger](https://github.com/TejaratShayan/nest-logger#readme) | Request correlation, log delivery, masking, telemetry and log search |

```text
HTTP / GraphQL -> validation -> controller -> use case
    -> workflow -> step -> repository -> Prisma -> PostgreSQL
    -> result / exception

Logger observes the request boundary and explicit outbound/application events.
History helpers can record the active workflow and step.
```

These are libraries, not four separate services. Install only what you use. Your application owns its business rules, authentication, authorization, generated client, configuration and durable outbox.

## 1. Install

In an existing NestJS 12 app:

```bash
npm install @nest-infra/exception @nest-infra/workflow @nest-infra/prisma-generator @nest-infra/logger
npm install @prisma/client@7.10.0 class-validator@0.15.1 class-transformer@0.5.1
npm install -D prisma@7.10.0
```

Pin the resolved versions in your application lockfile. Ensure Nest common/core/platform-express 12.x, Express 5, reflect-metadata and RxJS are installed. Enable experimentalDecorators and emitDecoratorMetadata.

## 2. Database model and migration

Create tools/schemas/document.entity.ts:

```ts
import { defineEntity } from '@nest-infra/prisma-generator';

export default defineEntity({
  name: 'Document',
  table: 'documents',
  fields: [
    { name: 'id', type: 'uuid', primary: true, default: 'uuid' },
    { name: 'title', type: 'string', length: 200 },
  ],
});
```

Set DATABASE_URL to a disposable development PostgreSQL database. The example uses a simple model without history. Follow the Prisma guide for versioned history models and their write semantics.

Create prisma.config.ts:

```ts
import { defineConfig, env } from 'prisma/config';

export default defineConfig({
  schema: 'src/infrastructure/prisma/schema.prisma',
  datasource: { url: env('DATABASE_URL') },
});
```

```bash
npx nest-prisma-generator tools/schemas src/infrastructure/prisma/schema.prisma example_app
npx prisma generate --schema=src/infrastructure/prisma/schema.prisma
export NEST_INFRA_DB_SCHEMA=example_app
npx nest-create-migration create-migration initial
```

On Windows CMD use set NEST_INFRA_DB_SCHEMA=example_app instead of export. Review and commit the migration. In a separate deployment script, call applyMigrations(process.cwd(), process.env.DATABASE_URL!, 'example_app') from @nest-infra/prisma-generator. Run one migration job at a time; don't apply migrations during every replica's bootstrap.

## 3. Wire database and workflow

```ts
// database.module.ts
import { Module } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import {
  NestInfraPrismaModule, PinnedPrismaClientPool, transactionContext,
} from '@nest-infra/prisma-generator';
import {
  WorkflowModule, PrismaWorkflowTransactionManager,
  WORKFLOW_TRANSACTION_MANAGER, WORKFLOW_OUTBOX,
} from '@nest-infra/workflow';

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  return url;
}

@Module({
  imports: [
    NestInfraPrismaModule.forRoot({
      schema: 'example_app',
      connectionString: databaseUrl(),
      createClient: adapter => new PrismaClient({ adapter }),
      poolMax: 10,
      pinnedPool: { max: 5, maxWaiting: 20, acquireTimeoutMs: 10000 },
    }),
    WorkflowModule.register({
      providers: [
        {
          provide: WORKFLOW_TRANSACTION_MANAGER,
          inject: [PinnedPrismaClientPool],
          useFactory: (pool: PinnedPrismaClientPool<PrismaClient>) =>
            new PrismaWorkflowTransactionManager(pool, transactionContext),
        },
        {
          provide: WORKFLOW_OUTBOX,
          useValue: {
            enqueue: async () => { throw new Error('Outbox not configured'); },
            dispatchSync: async () => { throw new Error('Outbox not configured'); },
          },
        },
      ],
    }),
  ],
})
export class DatabaseModule {}
```

The modules are global by default. This synchronous example forbids outbox usage. Bind a real OutboxWorkflowAdapter to your durable host service before introducing recorded external effects. Async workflow step metadata is rejected by the compiler; use a separate host worker if background work is required. Pinned clients share the same transactionContext as repositories; do not use a normal multi-connection pool for explicit BEGIN/COMMIT. The current pool has a simultaneous-acquire limit caveat; test capacity before deployment.

## 4. DTO, repository, workflow and endpoint

```ts
// documents.module.ts
import {
  Body, Controller, HttpStatus, Inject, Injectable, Module, OnModuleInit, Post,
} from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import {
  IsStringFa, IsNotEmptyFa, NestInfraBaseException,
} from '@nest-infra/exception';
import {
  NEST_INFRA_PRISMA_CLIENT, transactionContext,
} from '@nest-infra/prisma-generator';
import {
  AbstractUseCase, WorkflowCompiler, WorkflowExecutor, WorkflowDefinition,
  ExecutionBoundary, StepCapability,
} from '@nest-infra/workflow';

class CreateDocumentDto {
  @IsNotEmptyFa({ fieldName: 'عنوان', devKey: 'VLD_DOC_1001' })
  @IsStringFa({ fieldName: 'عنوان', devKey: 'VLD_DOC_1002' })
  title!: string;
}
type Input = { title: string };
type Result = { id: string; title: string };
type State = { title: string; document: Result | null };

@Injectable()
class DocumentRepository {
  constructor(
    @Inject(NEST_INFRA_PRISMA_CLIENT)
    private readonly prisma: PrismaClient,
  ) {}
  private get db() {
    return (transactionContext.getStore() as PrismaClient | undefined)
      ?? this.prisma;
  }
  create(title: string): Promise<Result> {
    return this.db.document.create({
      data: { title }, select: { id: true, title: true },
    });
  }
}

@Injectable()
class CreateDocumentUseCase
  extends AbstractUseCase<Input, Result> implements OnModuleInit {
  constructor(
    private readonly repository: DocumentRepository,
    private readonly compiler: WorkflowCompiler,
    private readonly executor: WorkflowExecutor,
  ) { super(); }

  onModuleInit() {
    const definition: WorkflowDefinition<Input, State> = {
      key: 'document.create',
      createInitialState: () => ({ title: '', document: null }),
      steps: [
        {
          metadata: {
            key: 'validate', name: 'Validate title', version: 1,
            capability: StepCapability.Validate,
            boundary: ExecutionBoundary.Continue,
          },
          async execute(input, state) {
            state.title = input.title.trim();
            if (!state.title || state.title.length > 200) {
              throw new NestInfraBaseException({
                devKey: 'DOC_1001', message: 'Invalid document title',
                httpStatus: HttpStatus.BAD_REQUEST,
              });
            }
          },
        },
        {
          metadata: {
            key: 'persist', name: 'Persist document', version: 1,
            capability: StepCapability.Write,
            boundary: ExecutionBoundary.Continue,
          },
          execute: async (_input, state) => {
            state.document = await this.repository.create(state.title);
          },
        },
      ],
    };
    this.compiler.register(definition);
    this.compiler.compile<Input, State>(definition.key);
  }

  async execute(input: Input): Promise<Result> {
    const state = await this.executor.execute(
      this.compiler.compile<Input, State>('document.create'), input,
    );
    if (!state.document) throw new Error('Missing workflow result');
    return state.document;
  }
}

@Controller('documents')
class DocumentsController {
  constructor(private readonly createDocument: CreateDocumentUseCase) {}

  @Post()
  create(@Body() dto: CreateDocumentDto) {
    return this.createDocument.execute(dto);
  }
}

@Module({
  controllers: [DocumentsController],
  providers: [DocumentRepository, CreateDocumentUseCase],
})
export class DocumentsModule {}
```

This endpoint is a loopback-only learning example. Add real authentication/authorization before exposing it. Validate DTO shape at the API boundary and business invariants in the workflow. Use typed error catalogs as described in Exception. Map StepExecutionException.wrappedError to a safe public error in your own HTTP/GraphQL boundary. Unknown exceptions must not expose raw stack traces.

## 5. Logger and bootstrap

```ts
// app.module.ts
import { Module } from '@nestjs/common';
import { NestInfraLoggerModule } from '@nest-infra/logger';
import { DatabaseModule } from './database.module';
import { DocumentsModule } from './documents.module';

const fluentUrl = process.env.FLUENT_BIT_URL;
@Module({
  imports: [
    DatabaseModule,
    DocumentsModule,
    NestInfraLoggerModule.forRoot({
      serviceName: 'documents-api',
      environment: process.env.NODE_ENV ?? 'development',
      requestLogger: {
        enabled: true, rest: true,
        requestBody: false, responseBody: false, includeContext: false,
      },
      transport: { type: 'direct', maxPending: 512 },
      fluentBit: fluentUrl
        ? { enabled: true, url: fluentUrl, prefix: 'documents_logs' }
        : { enabled: false },
    }),
  ],
})
export class AppModule {}
```

```ts
// main.ts
import 'reflect-metadata';
import { ArgumentsHost, Catch, ExceptionFilter, HttpStatus, ValidationPipe }
  from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  configureExceptionTraceIdResolver, NestInfraBaseException,
  NestInfraValidationException,
} from '@nest-infra/exception';
import { currentRequestContext } from '@nest-infra/logger';
import { configureHistoryStepResolver } from '@nest-infra/prisma-generator';
import { currentWorkflowStep, StepExecutionException } from '@nest-infra/workflow';
import { AppModule } from './app.module';

// HTTP-only boundary; create a separate policy for GraphQL.
@Catch(StepExecutionException)
class WorkflowHttpFilter implements ExceptionFilter {
  catch(error: StepExecutionException, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse();
    const wrapped = error.wrappedError;
    const safe = wrapped instanceof NestInfraBaseException
      ? wrapped
      : new NestInfraBaseException({
          message: 'Operation failed', httpStatus: HttpStatus.INTERNAL_SERVER_ERROR,
          devKey: 'COMMON_1001',
        });
    response.status(safe.getStatus()).json(safe.getResponse());
  }
}

async function bootstrap() {
  configureExceptionTraceIdResolver(() => currentRequestContext()?.correlationId);
  configureHistoryStepResolver(currentWorkflowStep);
  const app = await NestFactory.create(AppModule);
  app.useGlobalFilters(new WorkflowHttpFilter());
  app.useGlobalPipes(new ValidationPipe({
    transform: true, whitelist: true, forbidNonWhitelisted: true,
    exceptionFactory(errors) {
      const first = errors[0];
      const rule = Object.entries(first?.constraints ?? {})[0];
      return new NestInfraValidationException({
        message: rule?.[1] ?? 'Invalid input',
        devKey: (rule && first?.contexts?.[rule[0]]?.devKey) ?? 'VLD_COMMON_1001',
        propertyKey: first?.property ?? 'input',
      });
    },
  }));
  app.enableShutdownHooks();
  await app.listen(3000, '127.0.0.1');
}
void bootstrap();
```

Use the recursive validation mapping from the Exception guide for nested DTOs. Add fallback codes to your catalog. Configure Fluent Bit's HTTP input and downstream routing if enabled. No external sink is used otherwise. Add BullMQ, Elasticsearch or OpenTelemetry only when needed.

## 6. Verify

After applying the reviewed migration and starting the app:

```bash
curl -i -X POST http://127.0.0.1:3000/documents -H "Content-Type: application/json" -d '{"title":"Example document"}'
```

Expect a document id/title and x-request-id header. Submit an empty title; expect a stable 400 error with devKey and traceId. Verify the inserted row. Introduce a failure after the write inside the same transaction group and verify rollback. Separately test CommitBefore and NoTransaction semantics with suitable compensation: previously committed work cannot roll back automatically.

## 7. Production acceptance

- Clean install and verify compatible dependency versions without legacy-peer-deps.
- Protect routes and log queries with real auth. Validate configuration and keep secrets outside source control.
- Review generated SQL, history semantics, upgrades and rollback on a disposable DB.
- Verify shared transaction context in every repository; test connection capacity and concurrency.
- Use durable outbox and idempotency for external effects; test compensation, deadlines, retries and recovery.
- Prefer metadata logs, verify masking and configure retention and restricted sink/index access.
- Test real HTTP/GraphQL/database behavior, not just package unit tests.

The full database example is an implementation guide, not a certification of production readiness. See each package's limitations and source tests. No production PostgreSQL, Fluent Bit/Elasticsearch or Redis Cluster deployment is implied.

## 8. Runnable smoke test (no database required)

In an existing NestJS 12 application with all four packages installed, run:

```bash
node node_modules/@nest-infra/workflow/examples/consumer-smoke.cjs
```

This executable example starts a temporary local Nest app, exercises the public workflow compiler/executor, creates a structured exception, generates a Prisma schema in an isolated temporary directory and checks the actual HTTP correlation header. It does not connect to PostgreSQL, Redis or Fluent Bit. The separate database example above needs its own migration and runtime acceptance tests.

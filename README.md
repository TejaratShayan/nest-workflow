# Nest Infra Workflow

Private NestJS workflow engine for reusable applications. Local development only; no registry is configured. Package name: `@nest-infra/workflow`.

## Development

```sh
npm install
npm run build
npm test
npm pack
```

The package includes the original compiler, executor and resolver, plus the NestJS logger, AsyncLocalStorage step scope, generic pinned Prisma transaction manager and outbox adapter.

## NestJS integration

Register the transaction and outbox providers using the existing application infrastructure:

```ts
WorkflowModule.register({
  imports: [DatabaseModule, OutboxModule],
  providers: [
    {
      provide: WORKFLOW_TRANSACTION_MANAGER,
      useFactory: (pool: AppPinnedPool) =>
        new PrismaWorkflowTransactionManager(pool, transactionContext),
      inject: [AppPinnedPool],
    },
    {
      provide: WORKFLOW_OUTBOX,
      useFactory: (outbox: AppOutboxService) =>
        new OutboxWorkflowAdapter(outbox),
      inject: [AppOutboxService],
    },
  ],
})
```

The host must provide its existing pinned pool and the same AsyncLocalStorage instance its repositories use. Do not substitute a callback transaction or a fake outbox. Default logger and step scope can be overridden by providers.

Application-specific steps, workflow schemas, decisions, repositories and database migrations remain in the application. Before switching Gateway to the package, verify exception filters, correlation IDs, shared step context, nested transaction behavior, outbox and compensation parity. No application has been migrated yet.

The package is intentionally private until a private package registry is configured. Remove the npm private flag only when private registry publication is set up.

## Use cases

AbstractUseCase<TInput, TResult> is exported from the package. The consumer can share transactionContext from @nest-infra/prisma-generator with its workflow transaction manager.


## Distribution status

This package is prepared for private source hosting. Registry publication and an open-source license require separate approval. The package scope is provisional.


## Continuous integration

GitHub Actions runs on pushes to main, pull requests targeting main, and manual dispatch. The workflow installs locked dependencies, type-checks, tests, builds and uploads the npm tarball as a seven-day artifact. It does not publish to any registry.


## License and releases

MIT (c) TejaratShayan. The npm package is configured for public publication. See [LICENSE](LICENSE).

Publishing uses the publish.yml GitHub Actions workflow and npm Trusted Publishing (OIDC). Set up the npm organization and authorize this exact repository and workflow before publishing. If the registry requires initial interactive publication, build and test the package and publish it from an authorized npm account first. No npm write token is stored in this repository. Releases must use a tag matching the package version; the workflow may also be run manually from main. Do not republish an existing npm version.

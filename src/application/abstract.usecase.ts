export abstract class AbstractUseCase<TInput, TResult> {
  abstract execute(input: TInput): TResult | Promise<TResult>;
}

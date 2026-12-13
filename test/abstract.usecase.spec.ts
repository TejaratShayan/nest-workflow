import { AbstractUseCase } from '../src/application/abstract.usecase';

class DoubleUseCase extends AbstractUseCase<number, number> {
  execute(input: number): number {
    return input * 2;
  }
}

class AsyncGreetUseCase extends AbstractUseCase<{ name: string }, string> {
  async execute(input: { name: string }): Promise<string> {
    return `salam ${input.name}`;
  }
}

describe('AbstractUseCase', (): void => {
  it('lets a subclass return a result synchronously', (): void => {
    const useCase: AbstractUseCase<number, number> = new DoubleUseCase();

    expect(useCase.execute(21)).toBe(42);
  });

  it('lets a subclass return a promise', async (): Promise<void> => {
    const useCase: AbstractUseCase<{ name: string }, string> =
      new AsyncGreetUseCase();

    await expect(useCase.execute({ name: 'ali' })).resolves.toBe('salam ali');
  });

  it('is the base class of its subclasses', (): void => {
    expect(new DoubleUseCase()).toBeInstanceOf(AbstractUseCase);
  });
});

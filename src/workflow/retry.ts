export interface RetryOptions {
  readonly attempts: number;
  readonly backoffMs: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly retryable?: (error: unknown) => boolean;
  readonly onAttempt?: (attempt: number, error: unknown) => Promise<void> | void;
}

export function isTransientFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /timeout|timed out|429|502|503|504|ECONNRESET|ECONNREFUSED|ETIMEDOUT|unavailable|temporar|network|server5xx|capacity|high[\s-]?demand/i.test(
    message,
  );
}

export async function withBoundedRetry<T>(run: () => Promise<T>, options: RetryOptions): Promise<T> {
  const attempts = Math.max(1, options.attempts);
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const retryable = options.retryable ?? isTransientFailure;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      lastError = error;
      await options.onAttempt?.(attempt, error);
      if (attempt >= attempts || !retryable(error)) {
        break;
      }
      await sleep(options.backoffMs * 2 ** (attempt - 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

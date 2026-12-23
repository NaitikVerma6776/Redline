export interface RetryOptions {
  readonly attempts: number;
  readonly backoffMs: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly retryable?: (error: unknown) => boolean;
  readonly onAttempt?: (attempt: number, error: unknown) => Promise<void> | void;
}

export function isTransientFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (/repository tests (failed|timed out)/i.test(message)) {
    return false;
  }
  return /timeout|timed out|rate[ -]?limit|429|502|503|504|ECONNRESET|ECONNREFUSED|ETIMEDOUT|unavailable|temporar|network|server5xx|capacity|high[\s-]?demand/i.test(
    message,
  );
}

export function isRetryableFixFailure(report: {
  readonly status: string;
  readonly reason: string;
  readonly changedFiles: readonly string[];
}): boolean {
  if (report.status !== "failed") {
    return false;
  }
  if (report.changedFiles.length > 0) {
    return false;
  }
  if (/repository tests (failed|timed out)/i.test(report.reason)) {
    return false;
  }
  if (/tirion timed out/i.test(report.reason)) {
    return false;
  }
  return isTransientFailure(report.reason);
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

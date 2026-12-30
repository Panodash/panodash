/**
 * Timeout-bounded HTTP helpers shared by OAuth flows, stream refresh, and
 * connectors so a hung upstream API can never stall a refresh or hold an MV3
 * service-worker alarm open indefinitely.
 */

export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
export const STREAM_REFRESH_TIMEOUT_MS = 20_000;

export function createTimeoutError(message = 'The operation timed out.'): DOMException {
  return new DOMException(message, 'TimeoutError');
}

export function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && err.name === 'TimeoutError';
}

/**
 * Drop-in `fetch` wrapper that aborts after `timeoutMs` while also respecting
 * any caller-provided `init.signal`, always cleaning up timers and listeners.
 */
export function fetchWithTimeout(
  input: RequestInfo | URL,
  init?: RequestInit,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const controller = new AbortController();
  const callerSignal = init?.signal;
  const onCallerAbort = () => controller.abort(callerSignal?.reason);

  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    controller.abort(createTimeoutError());
  }, timeoutMs);

  return fetchImpl(input, { ...init, signal: controller.signal }).finally(() => {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  });
}

/**
 * Bind a parent AbortSignal (e.g. a stream refresh budget) and per-request
 * timeout into a `fetch`-compatible function for connectors.
 */
export function createScopedFetch(
  parentSignal?: AbortSignal,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch,
): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (!parentSignal) {
      return fetchWithTimeout(input, init, timeoutMs, fetchImpl);
    }
    const callerSignal = init?.signal;
    if (!callerSignal) {
      return fetchWithTimeout(input, { ...init, signal: parentSignal }, timeoutMs, fetchImpl);
    }
    const merged = AbortSignal.any([parentSignal, callerSignal]);
    return fetchWithTimeout(input, { ...init, signal: merged }, timeoutMs, fetchImpl);
  };
}

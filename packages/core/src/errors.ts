export type ErrorKind =
  /** No credentials, or the provider rejected them. */
  | "auth"
  /** The account has no credit or the plan does not allow the request. */
  | "billing"
  | "rate_limit"
  | "overloaded"
  | "server"
  | "network"
  /** The request was invalid: unknown model, bad parameter, too large. */
  | "bad_request"
  | "context_exceeded"
  /** The model produced output that could not be parsed (for example a broken tool input). */
  | "invalid_output"
  | "aborted"
  | "unknown";

/** An error from a model provider or the agent loop, sorted into a kind a user interface can act on. */
export class EngineError extends Error {
  readonly kind: ErrorKind;
  readonly status: number | undefined;
  readonly retryable: boolean;

  constructor(
    kind: ErrorKind,
    message: string,
    options: { status?: number; retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "EngineError";
    this.kind = kind;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
  }
}

/** Thrown by a tool to report a failure to the model as an error result. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export function isAbortError(error: unknown): boolean {
  if (error instanceof EngineError) return error.kind === "aborted";
  return error instanceof Error && (error.name === "AbortError" || error.name === "APIUserAbortError");
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

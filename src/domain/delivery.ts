import { SIGNATURE_HEADER, type SigningSecrets, sign } from './signature.js';

/**
 * One webhook to deliver, as the code uses it.
 *
 * @remarks
 * The message on the queue is written in snake_case (see {@link parseJob}); this is its camelCase
 * mapping, so no snake_case name reaches the rest of the code.
 */
export interface WebhookJob {
  /** Stable across retries, so the receiver can deduplicate; `delivery_id` on the queue. */
  readonly deliveryId: string;
  /** The receiver; `https` only. */
  readonly url: string;
  /** Event name, sent in `X-Webhook-Event` (for example `order.paid`). */
  readonly event: string;
  /** Any JSON value; sent as `data` in the request body. */
  readonly payload: unknown;
  /** When the job was enqueued, RFC 3339 in UTC; `created_at` on the queue and in the body. */
  readonly createdAt: string;
}

/**
 * What happened to one attempt.
 *
 * - `delivered`: the receiver answered 2xx.
 * - `retry`: worth trying again later (network error, timeout, 5xx, 408, 429).
 * - `rejected`: retrying will not help (any other 4xx, or a job that cannot be parsed).
 */
export type DeliveryOutcome =
  | {
    readonly kind: 'delivered';
    readonly status: number;
  }
  | {
    readonly kind: 'retry';
    readonly reason: string;
    readonly retryAfterSeconds?: number;
  }
  | {
    readonly kind: 'rejected';
    readonly reason: string;
  };

/** What one delivery attempt needs besides the job itself. */
export interface DeliverDeps {
  readonly fetch: typeof globalThis.fetch;
  /** HMAC keys for the `X-Webhook-Signature` header: the current one, then the previous one. */
  readonly signingSecrets: SigningSecrets;
  /** Timeout of the request, in milliseconds. */
  readonly timeoutMs: number;
  /** Current time in unix seconds, signed into the request. */
  readonly nowSeconds: () => number;
}

const HTTP_OK_MIN = 200;
const HTTP_OK_END = 300;
const HTTP_SERVER_ERROR_MIN = 500;
const HTTP_REQUEST_TIMEOUT = 408;
const HTTP_TOO_EARLY = 425;
const HTTP_TOO_MANY_REQUESTS = 429;

/** The 4xx statuses that say "try again later" rather than "this request is wrong". */
const RETRYABLE_4XX = new Set([
  HTTP_REQUEST_TIMEOUT,
  HTTP_TOO_EARLY,
  HTTP_TOO_MANY_REQUESTS,
]);

/** The fields of a job on the queue, in the order the error message lists them. */
const JOB_FIELDS = [
  'delivery_id',
  'url',
  'event',
  'created_at',
  'payload',
] as const;

/** The job as it is written on the queue. */
type QueuedJob = Record<typeof JOB_FIELDS[number], unknown>;

/** RFC 3339 in UTC: date, time, optional fraction of a second and `Z`. */
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** Lists the fields of {@link JOB_FIELDS} that are missing, or not a string where one is required. */
function missingFields(candidate: Record<string, unknown>): string[] {
  return JOB_FIELDS.filter((field) => field === 'payload'
    ? !(field in candidate)
    : typeof candidate[field] !== 'string');
}

/** Tells whether a string is an RFC 3339 timestamp in UTC that names a real instant. */
function isUtcTimestamp(value: string): boolean {
  return (
    UTC_TIMESTAMP.test(value)
    && !Number.isNaN(Date.parse(value))
  );
}

/**
 * Parses and validates a message body taken from the delivery queue.
 *
 * @remarks
 * The job is written in snake_case, `{ delivery_id, url, event, created_at, payload }`, and mapped
 * here to the camelCase {@link WebhookJob}. A job in any other shape, the older camelCase one
 * included, is refused with the fields it lacks, so the reason in the dead-letter queue says what to
 * fix.
 *
 * @throws {@link SyntaxError} When the body is not JSON.
 * @throws {@link TypeError} When a field is missing, `created_at` is not RFC 3339 in UTC, or the URL
 * is invalid or not `https`.
 */
export function parseJob(raw: string): WebhookJob {
  const parsed: unknown = JSON.parse(raw);

  if (
    typeof parsed !== 'object'
    || parsed === null
    || Array.isArray(parsed)
  ) {
    throw new TypeError('job must be a JSON object');
  }

  const missing = missingFields(parsed as Record<string, unknown>);

  if (missing.length > 0) {
    throw new TypeError(`job must have ${JOB_FIELDS.join(', ')}; missing or not a string: ${missing.join(', ')}`);
  }

  const job = parsed as QueuedJob & Record<Exclude<keyof QueuedJob, 'payload'>, string>;

  if (!isUtcTimestamp(job.created_at)) {
    throw new TypeError(`created_at must be RFC 3339 in UTC (2026-12-06T12:00:00Z), got ${job.created_at}`);
  }

  const url = new URL(job.url);

  if (url.protocol !== 'https:') {
    throw new TypeError(`webhook URLs must use https, got ${url.protocol}`);
  }

  return {
    deliveryId: job.delivery_id,
    url: job.url,
    event: job.event,
    payload: job.payload,
    createdAt: job.created_at,
  };
}

/**
 * Makes one signed POST to the receiver and classifies the answer.
 *
 * @remarks
 * Never throws: a network error or a timeout is a `retry` outcome. Redirects are not followed,
 * so a `3xx` is `rejected` rather than a request to a URL nobody registered.
 * The `attempt` number (1 for the first try) is sent in `X-Webhook-Attempt`.
 */
export async function deliver(
  job: WebhookJob,
  attempt: number,
  deps: DeliverDeps,
): Promise<DeliveryOutcome> {
  const body = JSON.stringify({
    id: job.deliveryId,
    event: job.event,
    created_at: job.createdAt,
    data: job.payload,
  });

  const timestamp = deps.nowSeconds();

  let response: Response;

  try {
    response = await deps.fetch(
      job.url,
      {
        method: 'POST',
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(deps.timeoutMs),
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'sqs-webhook-dispatcher',
          'X-Webhook-Id': job.deliveryId,
          'X-Webhook-Event': job.event,
          'X-Webhook-Attempt': String(attempt),
          [SIGNATURE_HEADER]: sign(
            deps.signingSecrets,
            body,
            timestamp,
          ),
        },
      },
    );
  } catch (error) {
    // Timeouts, DNS failures and refused connections all land here, and all are transient.
    const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);

    return {
      kind: 'retry',
      reason,
    };
  }

  if (
    response.status >= HTTP_OK_MIN
    && response.status < HTTP_OK_END
  ) {
    return {
      kind: 'delivered',
      status: response.status,
    };
  }

  if (
    response.status >= HTTP_SERVER_ERROR_MIN
    || RETRYABLE_4XX.has(response.status)
  ) {
    const retryAfterSeconds = parseRetryAfter(response.headers.get('retry-after'));

    return retryAfterSeconds === undefined
      ? {
          kind: 'retry',
          reason: `HTTP ${response.status}`,
        }
      : {
          kind: 'retry',
          reason: `HTTP ${response.status}`,
          retryAfterSeconds,
        };
  }

  return {
    kind: 'rejected',
    reason: `HTTP ${response.status}`,
  };
}

/** Reads the delay-seconds form of Retry-After only; an HTTP date falls back to the backoff policy. */
function parseRetryAfter(value: string | null): number | undefined {
  if (
    value === null
    || !/^\d+$/.test(value.trim())
  ) {
    return undefined;
  }

  return Number(value.trim());
}

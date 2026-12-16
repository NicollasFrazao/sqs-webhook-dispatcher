import { SIGNATURE_HEADER, verify } from '../../src/domain/signature.js';

// The smoke receiver's decision for one request, apart from AWS so it is unit-tested: check the
// signature with the package's own `verify`, answer by path, and say what to record.

const ID_HEADER = 'X-Webhook-Id';
const ATTEMPT_HEADER = 'X-Webhook-Attempt';
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_GONE = 410;
const HTTP_SERVICE_UNAVAILABLE = 503;
const MILLISECONDS_PER_SECOND = 1000;
/** Records expire about a day after they are received, long after a smoke run has read them. */
const RECORD_TTL_SECONDS = 86_400;
const POSITIVE_WHOLE_NUMBER = /^[1-9]\d*$/;

/** The status each smoke path answers; the dispatcher classifies it as delivered, retry or give up. */
const STATUS_BY_PATH: Readonly<Record<string, number>> = {
  '/ok': HTTP_OK,
  '/flaky': HTTP_SERVICE_UNAVAILABLE,
  '/gone': HTTP_GONE,
};

/** The parts of an incoming request the receiver reads. */
export interface ReceivedRequest {
  /** The URL path, such as `/ok`, without the query string. */
  readonly path: string;
  /** The raw body, already decoded from base64 if the platform encoded it. */
  readonly body: string;
  /** The request headers; names are matched case-insensitively. */
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/** The key the receiver verifies with and the time of the request. */
export interface ReceiveContext {
  /** The dispatcher's signing secret. */
  readonly secret: string;
  /** Current time in unix seconds, used to check the signature's age and to date the record. */
  readonly nowSeconds: number;
}

/** What the receiver stores for one verified delivery attempt. */
interface DeliveryRecord {
  /** Value of `X-Webhook-Id`, the partition key. */
  readonly deliveryId: string;
  /** Value of `X-Webhook-Attempt`, starting at 1, the sort key. */
  readonly attempt: number;
  readonly path: string;
  /** The HTTP status the receiver answered. */
  readonly status: number;
  /** When the request arrived, as an RFC 3339 timestamp. */
  readonly receivedAt: string;
  /** Unix seconds after which DynamoDB deletes the record (its TTL attribute). */
  readonly expiresAt: number;
}

/** The answer to one request and, when it was verified, the record to store. */
export interface ReceiveResult {
  readonly status: number;
  /** Absent when the request is refused before it is recorded. */
  readonly record?: DeliveryRecord;
}

/** Finds a header by name, ignoring case, since function URLs lowercase every header name. */
function headerValue(
  headers: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const wanted = name.toLowerCase();

  return Object.entries(headers).find(([key]) => key.toLowerCase() === wanted)?.[1];
}

/**
 * Decides the answer to one smoke request and the record it leaves.
 *
 * @remarks
 * A request without `X-Webhook-Signature`, signed with another key or signed more than five minutes
 * away from `nowSeconds` gets 401 and no record. A verified request answers by path: `/ok` 200,
 * `/flaky` 503, `/gone` 410, anything else 404, and is recorded under its delivery id and attempt.
 * A verified request without a usable `X-Webhook-Id` or `X-Webhook-Attempt` cannot be keyed, so it
 * gets 400 and no record; the dispatcher always sends both.
 *
 * @param request - The path, raw body and headers of the request.
 * @param context - The signing secret and the current time.
 *
 * @returns The status to answer and, for a verified request, the record to store.
 */
export function receive(
  request: ReceivedRequest,
  context: ReceiveContext,
): ReceiveResult {
  const signature = headerValue(
    request.headers,
    SIGNATURE_HEADER,
  );

  if (
    signature === undefined
    || !verify(
      context.secret,
      request.body,
      signature,
      { nowSeconds: context.nowSeconds },
    )
  ) {
    return { status: HTTP_UNAUTHORIZED };
  }

  const deliveryId = headerValue(
    request.headers,
    ID_HEADER,
  );

  const attempt = headerValue(
    request.headers,
    ATTEMPT_HEADER,
  );

  if (
    !deliveryId
    || attempt === undefined
    || !POSITIVE_WHOLE_NUMBER.test(attempt)
  ) {
    return { status: HTTP_BAD_REQUEST };
  }

  const status = STATUS_BY_PATH[request.path] ?? HTTP_NOT_FOUND;

  return {
    status,
    record: {
      deliveryId,
      attempt: Number(attempt),
      path: request.path,
      status,
      receivedAt: new Date(context.nowSeconds * MILLISECONDS_PER_SECOND).toISOString(),
      expiresAt: context.nowSeconds + RECORD_TTL_SECONDS,
    },
  };
}

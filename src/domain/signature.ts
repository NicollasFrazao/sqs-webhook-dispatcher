import { createHmac, timingSafeEqual } from 'node:crypto';

// Request signing, so a receiver can check that a webhook came from us and was not replayed.
//
// The signed content is `${timestamp}.${body}`, and the header carries both parts:
// `t=<unix seconds>,v1=<hex HMAC-SHA256>`. Including the timestamp in the signature lets the
// receiver reject old requests without trusting a separate, unsigned header.
//
// During a secret rotation the header carries one `v1` entry per secret,
// `t=<t>,v1=<current>,v1=<previous>`, and a receiver accepts the request when any entry matches.

/** Name of the request header that carries the timestamp and the signature. */
export const SIGNATURE_HEADER = 'X-Webhook-Signature';

/**
 * The HMAC keys a request is signed with: the current one first, then the previous one while a
 * rotation is under way.
 */
export type SigningSecrets = readonly [string, ...string[]];

const MILLISECONDS_PER_SECOND = 1000;
const DEFAULT_TOLERANCE_SECONDS = 300;
const TIMESTAMP_KEY = 't';
const SCHEME_KEY = 'v1';

/** Computes the hex HMAC-SHA256 of `${timestamp}.${body}`, the `v1` scheme. */
function digest(
  secret: string,
  body: string,
  timestampSeconds: number,
): string {
  return createHmac(
    'sha256',
    secret,
  ).update(`${timestampSeconds}.${body}`).digest('hex');
}

/**
 * Signs a request body, with the time it is sent, for the `X-Webhook-Signature` header.
 *
 * @remarks
 * Each secret adds one `v1` entry, in the order given, so a receiver holding either the current
 * or the previous secret can verify the request during a rotation.
 *
 * @param secrets - The HMAC key, or the current and previous keys during a rotation.
 * @param body - The exact bytes that will be sent.
 * @param timestampSeconds - Unix seconds, signed together with the body.
 *
 * @returns The header value, `t=<timestamp>,v1=<hex HMAC-SHA256>[,v1=<hex HMAC-SHA256>…]`.
 */
export function sign(
  secrets: string | SigningSecrets,
  body: string,
  timestampSeconds: number,
): string {
  const keys = typeof secrets === 'string' ? [secrets] : secrets;

  const entries = keys.map((secret) => `${SCHEME_KEY}=${digest(
    secret,
    body,
    timestampSeconds,
  )}`);

  return [
    `${TIMESTAMP_KEY}=${timestampSeconds}`,
    ...entries,
  ].join(',');
}

/** Tuning of {@link verify}. */
export interface VerifyOptions {
  /** Oldest accepted signature, in seconds. Defaults to five minutes. */
  readonly toleranceSeconds?: number;
  /** Current time in unix seconds; injectable for tests. */
  readonly nowSeconds?: number;
}

/** The parts of a signature header that {@link verify} reads. */
interface ParsedHeader {
  /** Every `t` entry; a valid header has exactly one. */
  readonly timestamps: readonly string[];
  /** Every `v1` entry, in the order received. */
  readonly signatures: readonly string[];
}

/** Splits `t=...,v1=...,v1=...` into its entries, keeping every repeated key. */
function parseHeader(header: string): ParsedHeader {
  const timestamps: string[] = [];
  const signatures: string[] = [];

  for (const part of header.split(',')) {
    const [
      key = '',
      value = '',
    ] = part.split(
      '=',
      2,
    ).map((piece) => piece.trim());

    if (key === TIMESTAMP_KEY) {
      timestamps.push(value);
    } else if (key === SCHEME_KEY) {
      signatures.push(value);
    }
  }

  return {
    timestamps,
    signatures,
  };
}

/** Compares two hex digests in constant time, answering `false` when their lengths differ. */
function digestsMatch(
  expected: Buffer,
  receivedHex: string,
): boolean {
  const received = Buffer.from(
    receivedHex,
    'hex',
  );

  return (
    expected.length === received.length
    && timingSafeEqual(
      expected,
      received,
    )
  );
}

/**
 * Checks a signature header on the receiver side; it ships with the dispatcher so both ends share
 * one implementation.
 *
 * @remarks
 * The request is accepted when **any** `v1` entry matches, so a receiver keeps working while the
 * sender signs with both the current and the previous secret during a rotation. Digests are
 * compared in constant time, so the comparison does not leak how many leading characters matched.
 *
 * @param secret - The HMAC key shared with the dispatcher.
 * @param body - The raw request body, before any JSON parsing.
 * @param header - The value of `X-Webhook-Signature` as received.
 * @param options - Tolerance and clock, see {@link VerifyOptions}.
 * @param options.toleranceSeconds - Oldest accepted signature; five minutes by default.
 * @param options.nowSeconds - Current time in unix seconds; the system clock by default.
 *
 * @returns `false` for a malformed header, a timestamp outside the tolerance or no matching digest.
 */
export function verify(
  secret: string,
  body: string,
  header: string,
  {
    toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
    nowSeconds = Math.floor(Date.now() / MILLISECONDS_PER_SECOND),
  }: VerifyOptions = {},
): boolean {
  const {
    timestamps,
    signatures,
  } = parseHeader(header);

  // Two timestamps would leave it ambiguous which one the digests cover.
  if (timestamps.length !== 1) {
    return false;
  }

  const timestamp = Number(timestamps[0]);

  if (
    !Number.isInteger(timestamp)
    || Math.abs(nowSeconds - timestamp) > toleranceSeconds
  ) {
    return false;
  }

  const expected = Buffer.from(
    digest(
      secret,
      body,
      timestamp,
    ),
    'hex',
  );

  // Every entry is compared, so the time taken does not depend on which one matched.
  return signatures
    .map((received) => digestsMatch(
      expected,
      received,
    ))
    .includes(true);
}

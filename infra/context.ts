import { RemovalPolicy } from 'aws-cdk-lib';

import type { WebhookDispatcherStackProps } from './stack.js';

/**
 * The longest visibility timeout SQS accepts, which bounds every retry delay.
 *
 * @remarks
 * The same limit as `SQS_MAX_VISIBILITY_SECONDS` in `src/domain/backoff.ts`, repeated here because
 * `infra/` never imports `src/`.
 */
const SQS_MAX_VISIBILITY_SECONDS = 43_200;
const STACK_ID = 'WebhookDispatcher';
const SMOKE_STACK_ID = 'WebhookDispatcherSmoke';
const POSITIVE_WHOLE_NUMBER = /^[1-9]\d*$/;

/** A lookup of one CDK context value by its key, such as `app.node.tryGetContext`. */
export type ContextReader = (key: string) => unknown;

/** The stacks to create for a `cdk synth` or `cdk deploy`: the dispatcher's id and props, and the smoke flag. */
export interface Deployment {
  readonly stackId: string;
  readonly props: WebhookDispatcherStackProps;
  /** Whether `smoke=true` was given, which adds the smoke receiver stack next to the dispatcher. */
  readonly isSmoke: boolean;
}

/**
 * Reads an optional context value that must be a positive whole number.
 *
 * @remarks
 * `cdk -c key=2` gives the string `"2"`, `cdk.json` can give the number `2`; both are accepted.
 *
 * @throws {@link Error} When the value is set but is not a positive whole number.
 */
function readPositiveWholeNumber(
  readContext: ContextReader,
  key: string,
): number | undefined {
  const value = readContext(key);

  if (value === undefined) {
    return undefined;
  }

  const parsed = typeof value === 'string' && POSITIVE_WHOLE_NUMBER.test(value) ? Number(value) : value;

  if (
    typeof parsed !== 'number'
    || !Number.isSafeInteger(parsed)
    || parsed < 1
  ) {
    throw new Error(`invalid CDK context value ${key}: expected a positive whole number, got ${JSON.stringify(value)}`);
  }

  return parsed;
}

/**
 * Reads an optional backoff delay, a positive whole number of seconds within the SQS visibility limit.
 *
 * @throws {@link Error} When the value is set but is not a positive whole number or exceeds the limit.
 */
function readDelaySeconds(
  readContext: ContextReader,
  key: string,
): number | undefined {
  const delaySeconds = readPositiveWholeNumber(
    readContext,
    key,
  );

  if (
    delaySeconds !== undefined
    && delaySeconds > SQS_MAX_VISIBILITY_SECONDS
  ) {
    throw new Error(`invalid CDK context value ${key}: at most ${SQS_MAX_VISIBILITY_SECONDS} seconds, got ${delaySeconds}`);
  }

  return delaySeconds;
}

/**
 * Reads the `smoke` flag, off when unset.
 *
 * @throws {@link Error} When the value is set to anything but `true` or `false`.
 */
function readSmoke(readContext: ContextReader): boolean {
  const value = readContext('smoke');

  if (
    value === undefined
    || value === false
    || value === 'false'
  ) {
    return false;
  }

  if (
    value === true
    || value === 'true'
  ) {
    return true;
  }

  throw new Error(`invalid CDK context value smoke: expected true or false, got ${JSON.stringify(value)}`);
}

/**
 * Turns the CDK context of a `cdk synth` or `cdk deploy` into the stack to create.
 *
 * @remarks
 * Without context, the result is the normal deploy: the `WebhookDispatcher` stack with the stack's
 * and the function's defaults. `smoke=true` names the stack `WebhookDispatcherSmoke`, so it never
 * replaces the real one, and lets its signing secret be deleted with it. `backoffBaseSeconds` and
 * `backoffMaxSeconds` are compared with each other only when both are given; alone, each one is
 * checked against the SQS limit. `previousSigningSecretArn` is passed on when it is a non-empty
 * string and ignored otherwise.
 *
 * @param readContext - Returns the context value of a key, `undefined` when it is not set.
 *
 * @returns The stack id and the props for {@link WebhookDispatcherStack}, without `env`, and whether
 * this is a smoke deploy.
 *
 * @throws {@link Error} When `maxAttempts`, `backoffBaseSeconds`, `backoffMaxSeconds` or `smoke` is
 * invalid, or the base delay is larger than the maximum; the message names the key.
 */
export function readDeployment(readContext: ContextReader): Deployment {
  const maxAttempts = readPositiveWholeNumber(
    readContext,
    'maxAttempts',
  );

  const backoffBaseSeconds = readDelaySeconds(
    readContext,
    'backoffBaseSeconds',
  );

  const backoffMaxSeconds = readDelaySeconds(
    readContext,
    'backoffMaxSeconds',
  );

  const isSmoke = readSmoke(readContext);
  const previousSigningSecretArn = readContext('previousSigningSecretArn');

  if (
    backoffBaseSeconds !== undefined
    && backoffMaxSeconds !== undefined
    && backoffBaseSeconds > backoffMaxSeconds
  ) {
    throw new Error(`invalid CDK context value backoffBaseSeconds: ${backoffBaseSeconds} is larger than backoffMaxSeconds ${backoffMaxSeconds}`);
  }

  return {
    stackId: isSmoke ? SMOKE_STACK_ID : STACK_ID,
    props: {
      ...(maxAttempts !== undefined && { maxAttempts }),
      ...(backoffBaseSeconds !== undefined && { backoffBaseSeconds }),
      ...(backoffMaxSeconds !== undefined && { backoffMaxSeconds }),
      ...(isSmoke && { signingSecretRemovalPolicy: RemovalPolicy.DESTROY }),
      ...(typeof previousSigningSecretArn === 'string' && previousSigningSecretArn !== '' && { previousSigningSecretArn }),
    },
    isSmoke,
  };
}

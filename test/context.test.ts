import { RemovalPolicy } from 'aws-cdk-lib';
import { describe, expect, it } from 'vitest';

import { readDeployment } from '../infra/context.js';

function deploymentOf(context: Record<string, unknown>) {
  return readDeployment(key => context[key]);
}

describe('readDeployment', () => {
  it('makes the normal stack with no props from an empty context', () => {
    expect(deploymentOf({})).toEqual({
      stackId: 'WebhookDispatcher',
      props: {},
      isSmoke: false,
    });
  });

  it('parses valid values given as strings on the command line', () => {
    expect(deploymentOf({
      maxAttempts: '3',
      backoffBaseSeconds: '5',
      backoffMaxSeconds: '43200',
    })).toEqual({
      stackId: 'WebhookDispatcher',
      props: {
        maxAttempts: 3,
        backoffBaseSeconds: 5,
        backoffMaxSeconds: 43_200,
      },
      isSmoke: false,
    });
  });

  it('accepts numbers from cdk.json and a base equal to the maximum', () => {
    expect(deploymentOf({
      maxAttempts: 4,
      backoffBaseSeconds: 10,
      backoffMaxSeconds: 10,
    }).props).toEqual({
      maxAttempts: 4,
      backoffBaseSeconds: 10,
      backoffMaxSeconds: 10,
    });
  });

  it('accepts one backoff value without the other', () => {
    expect(deploymentOf({ backoffBaseSeconds: '7200' }).props).toEqual({ backoffBaseSeconds: 7200 });
    expect(deploymentOf({ backoffMaxSeconds: '1' }).props).toEqual({ backoffMaxSeconds: 1 });
  });

  it('names the smoke stack apart and lets its signing secret be deleted', () => {
    expect(deploymentOf({ smoke: 'true' })).toEqual({
      stackId: 'WebhookDispatcherSmoke',
      props: { signingSecretRemovalPolicy: RemovalPolicy.DESTROY },
      isSmoke: true,
    });

    expect(deploymentOf({ smoke: true }).stackId).toBe('WebhookDispatcherSmoke');
  });

  it('keeps the normal stack when smoke is false', () => {
    expect(deploymentOf({ smoke: 'false' })).toEqual({
      stackId: 'WebhookDispatcher',
      props: {},
      isSmoke: false,
    });

    expect(deploymentOf({ smoke: false }).stackId).toBe('WebhookDispatcher');
  });

  it('passes on a previous signing secret and ignores an empty or non-string one', () => {
    const previousSigningSecretArn = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:signing-previous-AbCdEf';

    expect(deploymentOf({ previousSigningSecretArn }).props).toEqual({ previousSigningSecretArn });
    expect(deploymentOf({ previousSigningSecretArn: '' }).props).toEqual({});
    expect(deploymentOf({ previousSigningSecretArn: 42 }).props).toEqual({});
  });

  it.each([
    'maxAttempts',
    'backoffBaseSeconds',
    'backoffMaxSeconds',
  ])('rejects a %s that is not a positive whole number, naming the key', (key) => {
    for (const value of [
      '0',
      '-1',
      '1.5',
      'abc',
      '',
      ' 2',
      '02',
      0,
      -3,
      2.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      true,
      null,
    ]) {
      expect(
        () => deploymentOf({ [key]: value }),
        JSON.stringify(value),
      ).toThrow(`invalid CDK context value ${key}:`);
    }
  });

  it.each([
    'backoffBaseSeconds',
    'backoffMaxSeconds',
  ])('rejects a %s beyond the SQS visibility limit', (key) => {
    expect(() => deploymentOf({ [key]: '43201' })).toThrow(`invalid CDK context value ${key}: at most 43200 seconds`);
  });

  it('rejects a base delay larger than the maximum', () => {
    expect(() => deploymentOf({
      backoffBaseSeconds: '9',
      backoffMaxSeconds: '8',
    })).toThrow('invalid CDK context value backoffBaseSeconds: 9 is larger than backoffMaxSeconds 8');
  });

  it.each([
    'yes',
    '1',
    'TRUE',
    1,
    '',
  ])('rejects a smoke value of %j', (value) => {
    expect(() => deploymentOf({ smoke: value })).toThrow('invalid CDK context value smoke:');
  });
});

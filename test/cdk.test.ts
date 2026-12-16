import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';

import {
  alarmName,
  deployCommand,
  destroyCommand,
  outputValue,
} from '../smoke/cdk.js';

const cdkCli = createRequire(import.meta.url).resolve('aws-cdk/bin/cdk');

describe('deployCommand', () => {
  it('deploys both smoke stacks with the short-retry context, without prompts', () => {
    const command = deployCommand();

    expect(command).toEqual({
      file: process.execPath,
      args: [
        cdkCli,
        'deploy',
        'WebhookDispatcherSmoke',
        'WebhookSmokeReceiver',
        '--require-approval',
        'never',
        '-c',
        'smoke=true',
        '-c',
        'maxAttempts=2',
        '-c',
        'backoffBaseSeconds=2',
        '-c',
        'backoffMaxSeconds=8',
      ],
    });
  });
});

describe('destroyCommand', () => {
  it('destroys both smoke stacks without the confirmation prompt', () => {
    const command = destroyCommand();

    expect(command).toEqual({
      file: process.execPath,
      args: [
        cdkCli,
        'destroy',
        'WebhookDispatcherSmoke',
        'WebhookSmokeReceiver',
        '--force',
        '-c',
        'smoke=true',
      ],
    });
  });
});

describe('outputValue', () => {
  it('finds an output by its key', () => {
    const value = outputValue(
      [
        {
          OutputKey: 'QueueUrl',
          OutputValue: 'https://sqs.example/queue',
        },
        {
          OutputKey: 'ReceiverUrl',
          OutputValue: 'https://receiver.example/',
        },
      ],
      'ReceiverUrl',
    );

    expect(value).toBe('https://receiver.example/');
  });

  it('throws when the output is missing', () => {
    expect(() => outputValue(
      [{ OutputKey: 'QueueUrl' }],
      'QueueUrl',
    )).toThrow('stack output QueueUrl not found');
  });
});

describe('alarmName', () => {
  it('finds the dead-letter alarm by its logical id and type', () => {
    const name = alarmName([
      {
        LogicalResourceId: 'DeadLetterQueue1F2E3D4C',
        ResourceType: 'AWS::SQS::Queue',
        PhysicalResourceId: 'queue',
      },
      {
        LogicalResourceId: 'DeadLettersAlarmA1B2C3D4',
        ResourceType: 'AWS::CloudWatch::Alarm',
        PhysicalResourceId: 'smoke-alarm',
      },
    ]);

    expect(name).toBe('smoke-alarm');
  });

  it('throws when the stack has no such alarm', () => {
    expect(() => alarmName([
      {
        LogicalResourceId: 'OtherAlarm',
        ResourceType: 'AWS::CloudWatch::Alarm',
        PhysicalResourceId: 'other',
      },
    ])).toThrow('DeadLettersAlarm not found in stack WebhookDispatcherSmoke');
  });
});

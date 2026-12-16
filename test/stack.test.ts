import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';

import { readDeployment } from '../infra/context.js';
import { WebhookDispatcherStack } from '../infra/stack.js';

// Skips esbuild bundling: these tests are about the infrastructure, not the bundle.
const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });

const template = Template.fromStack(new WebhookDispatcherStack(
  app,
  'Test',
  { maxAttempts: 5 },
));

describe('WebhookDispatcherStack', () => {
  it('reports partial batch failures from the SQS event source', () => {
    template.hasResourceProperties(
      'AWS::Lambda::EventSourceMapping',
      {
        FunctionResponseTypes: ['ReportBatchItemFailures'],
        ScalingConfig: { MaximumConcurrency: 10 },
      },
    );
  });

  it('redrives to the dead-letter queue as a safety net after the retry budget', () => {
    template.hasResourceProperties(
      'AWS::SQS::Queue',
      {
        RedrivePolicy: Match.objectLike({ maxReceiveCount: 7 }),
        VisibilityTimeout: 180,
      },
    );
  });

  it('runs the dispatcher on Node.js 22 / arm64 with the queue URLs and secret', () => {
    template.hasResourceProperties(
      'AWS::Lambda::Function',
      {
        Runtime: 'nodejs22.x',
        Architectures: ['arm64'],
        Environment: {
          Variables: Match.objectLike({
            QUEUE_URL: Match.anyValue(),
            DEAD_LETTER_QUEUE_URL: Match.anyValue(),
            SIGNING_SECRET_ARN: Match.anyValue(),
            MAX_ATTEMPTS: '5',
          }),
        },
      },
    );
  });

  it('has no previous signing secret outside a rotation', () => {
    const functions = JSON.stringify(template.findResources('AWS::Lambda::Function'));

    expect(functions).not.toContain('SIGNING_SECRET_PREVIOUS_ARN');
  });

  it('passes the previous signing secret to the function and lets it read it during a rotation', () => {
    const previousSigningSecretArn = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:signing-previous-AbCdEf';

    const rotating = Template.fromStack(new WebhookDispatcherStack(
      new App({ context: { 'aws:cdk:bundling-stacks': [] } }),
      'Rotating',
      { previousSigningSecretArn },
    ));

    rotating.hasResourceProperties(
      'AWS::Lambda::Function',
      { Environment: { Variables: Match.objectLike({ SIGNING_SECRET_PREVIOUS_ARN: previousSigningSecretArn }) } },
    );

    expect(JSON.stringify(rotating.findResources('AWS::IAM::Policy'))).toContain(previousSigningSecretArn);
  });

  it('alarms as soon as anything lands in the dead-letter queue', () => {
    template.hasResourceProperties(
      'AWS::CloudWatch::Alarm',
      {
        MetricName: 'ApproximateNumberOfMessagesVisible',
        Threshold: 1,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      },
    );
  });

  it('lets the function change visibility and send to the dead-letter queue', () => {
    const policies = JSON.stringify(template.findResources('AWS::IAM::Policy'));
    expect(policies).toContain('sqs:ChangeMessageVisibility');
    expect(policies).toContain('sqs:SendMessage');
    expect(policies).toContain('secretsmanager:GetSecretValue');
  });

  it('encrypts both queues with SQS-managed keys', () => {
    const queues = Object.values(template.findResources('AWS::SQS::Queue'));

    expect(queues).toHaveLength(2);

    for (const queue of queues) {
      expect(queue).toMatchObject({ Properties: { SqsManagedSseEnabled: true } });
    }
  });
});

/** Synthesizes the stack `infra/app.ts` would make from this CDK context. */
function templateFromContext(context: Record<string, unknown>): {
  stackName: string;
  template: Template;
} {
  const {
    stackId,
    props,
  } = readDeployment(key => context[key]);

  const stack = new WebhookDispatcherStack(
    new App({ context: { 'aws:cdk:bundling-stacks': [] } }),
    stackId,
    props,
  );

  return {
    stackName: stack.stackName,
    template: Template.fromStack(stack),
  };
}

describe('WebhookDispatcherStack without context', () => {
  const {
    stackName,
    template: defaultTemplate,
  } = templateFromContext({});

  it('is the WebhookDispatcher stack', () => {
    expect(stackName).toBe('WebhookDispatcher');
  });

  it('leaves the backoff to the function defaults and keeps eight attempts', () => {
    const functions = JSON.stringify(defaultTemplate.findResources('AWS::Lambda::Function'));

    expect(functions).not.toContain('BACKOFF_');

    defaultTemplate.hasResourceProperties(
      'AWS::Lambda::Function',
      { Environment: { Variables: Match.objectLike({ MAX_ATTEMPTS: '8' }) } },
    );

    defaultTemplate.hasResourceProperties(
      'AWS::SQS::Queue',
      { RedrivePolicy: Match.objectLike({ maxReceiveCount: 10 }) },
    );
  });

  it('retains the signing secret', () => {
    const secrets = Object.values(defaultTemplate.findResources('AWS::SecretsManager::Secret'));

    expect(secrets).toEqual([
      expect.objectContaining({
        DeletionPolicy: 'Retain',
        UpdateReplacePolicy: 'Retain',
      }),
    ]);
  });
});

describe('WebhookDispatcherStack for a smoke deploy', () => {
  const {
    stackName,
    template: smokeTemplate,
  } = templateFromContext({
    smoke: 'true',
    maxAttempts: '2',
    backoffBaseSeconds: '2',
    backoffMaxSeconds: '8',
  });

  it('is a stack apart from the real one', () => {
    expect(stackName).toBe('WebhookDispatcherSmoke');
  });

  it('takes short attempts and backoff from the context', () => {
    const functions = smokeTemplate.findResources(
      'AWS::Lambda::Function',
      {
        Properties: {
          Environment: {
            Variables: Match.objectLike({
              MAX_ATTEMPTS: '2',
              BACKOFF_BASE_SECONDS: '2',
              BACKOFF_MAX_SECONDS: '8',
            }),
          },
        },
      },
    );

    const queues = smokeTemplate.findResources(
      'AWS::SQS::Queue',
      { Properties: { RedrivePolicy: Match.objectLike({ maxReceiveCount: 4 }) } },
    );

    expect(Object.keys(functions)).toHaveLength(1);
    expect(Object.keys(queues)).toHaveLength(1);
  });

  it('deletes the signing secret with the stack', () => {
    const secrets = Object.values(smokeTemplate.findResources('AWS::SecretsManager::Secret'));

    expect(secrets).toEqual([expect.objectContaining({ DeletionPolicy: 'Delete' })]);
  });
});

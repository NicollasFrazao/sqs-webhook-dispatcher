import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';

import { WebhookSmokeReceiverStack } from '../infra/receiver-stack.js';
import { WebhookDispatcherStack } from '../infra/stack.js';

// Skips esbuild bundling: these tests are about the infrastructure, not the bundle.
const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });

const dispatcher = new WebhookDispatcherStack(
  app,
  'Dispatcher',
);

const template = Template.fromStack(new WebhookSmokeReceiverStack(
  app,
  'Receiver',
  { signingSecret: dispatcher.signingSecret },
));

interface PolicyStatement {
  readonly Action: string | string[];
  readonly Resource: unknown;
}

/** Every IAM statement of the receiver's policies, with its actions as a list. */
function statements(): {
  actions: string[];
  resource: string;
}[] {
  const policies = Object.values(template.findResources('AWS::IAM::Policy')) as {
    Properties: { PolicyDocument: { Statement: PolicyStatement[] } };
  }[];

  return policies.flatMap((policy) => policy.Properties.PolicyDocument.Statement.map((statement) => ({
    actions: [statement.Action].flat(),
    resource: JSON.stringify(statement.Resource),
  })));
}

describe('WebhookSmokeReceiverStack', () => {
  it('exposes the function through a URL that needs no AWS credentials', () => {
    template.hasResourceProperties(
      'AWS::Lambda::Url',
      { AuthType: 'NONE' },
    );
  });

  it('runs the receiver on Node.js 22 / arm64 with the secret and the table', () => {
    template.hasResourceProperties(
      'AWS::Lambda::Function',
      {
        Runtime: 'nodejs22.x',
        Architectures: ['arm64'],
        Environment: {
          Variables: {
            SIGNING_SECRET_ARN: Match.anyValue(),
            DELIVERIES_TABLE_NAME: Match.anyValue(),
          },
        },
      },
    );
  });

  it('keys the table by delivery id and attempt, on demand, with a TTL, and deletes it with the stack', () => {
    template.hasResource(
      'AWS::DynamoDB::Table',
      {
        DeletionPolicy: 'Delete',
        Properties: {
          BillingMode: 'PAY_PER_REQUEST',
          KeySchema: [
            {
              AttributeName: 'deliveryId',
              KeyType: 'HASH',
            },
            {
              AttributeName: 'attempt',
              KeyType: 'RANGE',
            },
          ],
          TimeToLiveSpecification: {
            AttributeName: 'expiresAt',
            Enabled: true,
          },
        },
      },
    );
  });

  it('deletes its log group with the stack', () => {
    template.hasResource(
      'AWS::Logs::LogGroup',
      { DeletionPolicy: 'Delete' },
    );
  });

  it('lets the receiver read the signing secret and write the table, and nothing more', () => {
    const granted = statements();

    expect(granted).toHaveLength(2);

    expect(granted).toContainEqual({
      actions: [
        'secretsmanager:GetSecretValue',
        'secretsmanager:DescribeSecret',
      ],
      resource: expect.stringContaining('SigningSecret') as string,
    });

    expect(granted).toContainEqual({
      actions: ['dynamodb:PutItem'],
      resource: expect.stringContaining('Deliveries') as string,
    });
  });

  it('outputs the receiver URL and the table name', () => {
    template.hasOutput(
      'ReceiverUrl',
      {},
    );

    template.hasOutput(
      'DeliveriesTableName',
      {},
    );
  });

  it('adds no resource to the dispatcher stack', () => {
    const dispatcherTemplate = Template.fromStack(dispatcher);

    expect(dispatcherTemplate.findResources('AWS::Lambda::Url')).toEqual({});
    expect(dispatcherTemplate.findResources('AWS::DynamoDB::Table')).toEqual({});
  });
});

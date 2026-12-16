import { fileURLToPath } from 'node:url';

import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import { Architecture, FunctionUrlAuthType, Runtime } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import type { ISecret } from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';

const FUNCTION_TIMEOUT_SECONDS = 10;
const FUNCTION_MEMORY_MB = 256;

/** Options of {@link WebhookSmokeReceiverStack}. */
export interface WebhookSmokeReceiverStackProps extends StackProps {
  /** The dispatcher's signing secret, which the receiver reads to verify every request. */
  readonly signingSecret: ISecret;
}

/**
 * The smoke receiver: a function URL that verifies each webhook and records it in a DynamoDB table.
 *
 * @remarks
 * Deployed only with `cdk deploy -c smoke=true`, next to the smoke dispatcher, and deleted with
 * everything it holds: the table and the log group are `DESTROY`. The URL needs no AWS credentials
 * (auth `NONE`), so the dispatcher can call it like any receiver; the function refuses every request
 * whose signature does not verify.
 */
export class WebhookSmokeReceiverStack extends Stack {
  /** Creates the deliveries table, the function with its URL and log group, and the outputs in `scope`. */
  constructor(
    scope: Construct,
    id: string,
    props: WebhookSmokeReceiverStackProps,
  ) {
    super(
      scope,
      id,
      props,
    );

    const table = new Table(
      this,
      'Deliveries',
      {
        partitionKey: {
          name: 'deliveryId',
          type: AttributeType.STRING,
        },
        sortKey: {
          name: 'attempt',
          type: AttributeType.NUMBER,
        },
        billingMode: BillingMode.PAY_PER_REQUEST,
        timeToLiveAttribute: 'expiresAt',
        removalPolicy: RemovalPolicy.DESTROY,
      },
    );

    const logGroup = new LogGroup(
      this,
      'ReceiverLogs',
      {
        retention: RetentionDays.ONE_WEEK,
        removalPolicy: RemovalPolicy.DESTROY,
      },
    );

    const receiver = new NodejsFunction(
      this,
      'Receiver',
      {
        entry: fileURLToPath(new URL(
          '../smoke/receiver/handler.ts',
          import.meta.url,
        )),
        handler: 'handler',
        runtime: Runtime.NODEJS_22_X,
        architecture: Architecture.ARM_64,
        memorySize: FUNCTION_MEMORY_MB,
        timeout: Duration.seconds(FUNCTION_TIMEOUT_SECONDS),
        logGroup,
        environment: {
          SIGNING_SECRET_ARN: props.signingSecret.secretArn,
          DELIVERIES_TABLE_NAME: table.tableName,
        },
        bundling: {
          format: OutputFormat.ESM,
          minify: true,
          sourceMap: true,
        },
      },
    );

    // Function URLs are HTTPS only; NONE means no SigV4, the signature check is the function's.
    const url = receiver.addFunctionUrl({ authType: FunctionUrlAuthType.NONE });

    props.signingSecret.grantRead(receiver);

    table.grant(
      receiver,
      'dynamodb:PutItem',
    );

    new CfnOutput(
      this,
      'ReceiverUrl',
      { value: url.url },
    );

    new CfnOutput(
      this,
      'DeliveriesTableName',
      { value: table.tableName },
    );
  }
}

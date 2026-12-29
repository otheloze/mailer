// Creates what delivery tracking needs: SES configuration set -> SNS topic -> SQS queue (+ a queue for failed events).
// Run on the server, from the release folder, once its AWS role is attached. Safe to run again.
// Prints the two settings to put in app.env. Creates no credentials.
import { createRequire } from "node:module";
const require = createRequire(process.cwd() + "/package.json");
const { SESv2Client, CreateConfigurationSetCommand, CreateConfigurationSetEventDestinationCommand, UpdateConfigurationSetEventDestinationCommand, GetAccountCommand, GetEmailIdentityCommand } = require("@aws-sdk/client-sesv2");
const { SNSClient, CreateTopicCommand, SetTopicAttributesCommand, SubscribeCommand } = require("@aws-sdk/client-sns");
const { SQSClient, CreateQueueCommand, GetQueueAttributesCommand, SetQueueAttributesCommand } = require("@aws-sdk/client-sqs");

const region = process.env.AWS_REGION || "eu-west-1", name = "mymailmarket", domain = "mymailmarket.com";
const ses = new SESv2Client({ region }), sns = new SNSClient({ region }), sqs = new SQSClient({ region });
const unlessExists = (promise) => promise.catch((error) => { if (error.name !== "AlreadyExistsException") throw error; });

async function queue(QueueName) {
  const { QueueUrl } = await sqs.send(new CreateQueueCommand({ QueueName }));
  const { Attributes } = await sqs.send(new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ["QueueArn"] }));
  return { url: QueueUrl, arn: Attributes.QueueArn };
}
const [events, failed, { TopicArn }] = await Promise.all([queue(`${name}-mail-events`), queue(`${name}-mail-events-failed`), sns.send(new CreateTopicCommand({ Name: `${name}-mail-events` }))]);
const account = TopicArn.split(":")[4];
const allow = (Service, Action, Resource, Condition) => JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { Service }, Action, Resource, Condition }] });

await Promise.all([
  sns.send(new SetTopicAttributesCommand({ TopicArn, AttributeName: "Policy", AttributeValue: allow("ses.amazonaws.com", "sns:Publish", TopicArn, { StringEquals: { "AWS:SourceAccount": account } }) })),
  sqs.send(new SetQueueAttributesCommand({ QueueUrl: failed.url, Attributes: { MessageRetentionPeriod: "1209600" } })),
  sqs.send(new SetQueueAttributesCommand({ QueueUrl: events.url, Attributes: {
    MessageRetentionPeriod: "1209600", VisibilityTimeout: "60",
    RedrivePolicy: JSON.stringify({ deadLetterTargetArn: failed.arn, maxReceiveCount: 20 }),
    Policy: allow("sns.amazonaws.com", "sqs:SendMessage", events.arn, { ArnEquals: { "aws:SourceArn": TopicArn } }),
  } })),
]);
await sns.send(new SubscribeCommand({ TopicArn, Protocol: "sqs", Endpoint: events.arn, Attributes: { RawMessageDelivery: "true" } }));

await unlessExists(ses.send(new CreateConfigurationSetCommand({ ConfigurationSetName: name, ReputationOptions: { ReputationMetricsEnabled: true }, SuppressionOptions: { SuppressedReasons: ["BOUNCE", "COMPLAINT"] } })));
const destination = { ConfigurationSetName: name, EventDestinationName: "mail-events", EventDestination: { Enabled: true, MatchingEventTypes: ["DELIVERY", "BOUNCE", "COMPLAINT", "REJECT", "OPEN", "CLICK", "DELIVERY_DELAY"], SnsDestination: { TopicArn } } };
// A new topic policy can take a few seconds to apply.
for (let attempt = 1; ; attempt++) {
  try {
    await ses.send(new CreateConfigurationSetEventDestinationCommand(destination)).catch((error) => { if (error.name !== "AlreadyExistsException") throw error; return ses.send(new UpdateConfigurationSetEventDestinationCommand(destination)); });
    break;
  } catch (error) { if (attempt === 6) throw error; await new Promise((resolve) => setTimeout(resolve, 5000)); }
}

const [status, identity] = await Promise.all([ses.send(new GetAccountCommand({})), ses.send(new GetEmailIdentityCommand({ EmailIdentity: domain }))]);
console.log(`Production access: ${status.ProductionAccessEnabled}; per day: ${status.SendQuota?.Max24HourSend}; per second: ${status.SendQuota?.MaxSendRate}; ${domain} verified: ${identity.VerifiedForSendingStatus}`);
console.log(`SES_CONFIGURATION_SET=${name}\nSES_EVENTS_QUEUE_URL=${events.url}`);

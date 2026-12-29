import { CreateEmailIdentityCommand, GetAccountCommand, GetEmailIdentityCommand, SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";

let client: SESv2Client | undefined;

/** Amazon SES. On the server the credentials come from its AWS role, so no key is stored. */
export function getMailClient() {
  client ??= new SESv2Client({
    region: process.env.AWS_REGION || "eu-west-1",
    requestHandler: { connectionTimeout: 5000, requestTimeout: 20000, throwOnRequestTimeout: true },
  });
  return client;
}

export type OutgoingEmail = {
  fromName?: string | null;
  fromEmail: string;
  to: string;
  subject: string;
  html?: string;
  text?: string;
  replyTo?: string | null;
  headers?: Record<string, string>;
  tags?: Record<string, string>;
};

const oneLine = (value: string) => value.replace(/[\r\n\t]+/g, " ").trim();

/** `Name <address>`; accents and emoji in the name are encoded as mail headers require. */
export function formatAddress(name: string | null | undefined, email: string) {
  const address = oneLine(email);
  const clean = oneLine(name ?? "");
  if (!clean) return address;
  if (/^[\x20-\x7e]*$/.test(clean)) return `"${clean.replace(/[\\"]/g, "\\$&")}" <${address}>`;
  // Each encoded word may be at most 75 characters, and must not split a character.
  const words: string[] = [];
  let chunk = "";
  for (const character of clean) {
    if (Buffer.byteLength(chunk + character) > 42) { words.push(chunk); chunk = ""; }
    chunk += character;
  }
  words.push(chunk);
  return `${words.map((word) => `=?UTF-8?B?${Buffer.from(word).toString("base64")}?=`).join(" ")} <${address}>`;
}

/** Sends one email and returns its message id. Throws when SES refuses it. */
export async function sendEmail(email: OutgoingEmail) {
  const part = (Data: string) => ({ Data, Charset: "UTF-8" });
  const { MessageId } = await getMailClient().send(new SendEmailCommand({
    FromEmailAddress: formatAddress(email.fromName, email.fromEmail),
    Destination: { ToAddresses: [email.to] },
    ReplyToAddresses: email.replyTo ? [oneLine(email.replyTo)] : undefined,
    ConfigurationSetName: process.env.SES_CONFIGURATION_SET || undefined,
    EmailTags: Object.entries(email.tags ?? {}).map(([Name, Value]) => ({ Name, Value })),
    Content: {
      Simple: {
        Subject: part(oneLine(email.subject)),
        Body: { ...(email.html ? { Html: part(email.html) } : {}), ...(email.text ? { Text: part(email.text) } : {}) },
        Headers: Object.entries(email.headers ?? {}).map(([Name, Value]) => ({ Name, Value })),
      },
    },
  }));
  if (!MessageId) throw new Error("The mail service did not return a message id.");
  return MessageId;
}

/** Emails per second, and how many may still go out in the current 24 hours. */
export async function getSendingAllowance() {
  const account = await getMailClient().send(new GetAccountCommand({}));
  const max = account.SendQuota?.Max24HourSend ?? 0;
  return {
    enabled: account.SendingEnabled !== false,
    perSecond: Math.max(1, account.SendQuota?.MaxSendRate ?? 1),
    max,
    // -1 means no daily limit.
    remaining: max < 0 ? Infinity : Math.max(0, max - (account.SendQuota?.SentLast24Hours ?? 0)),
  };
}

export type DomainStatus = { found: boolean; verified: boolean; records: { name: string; value: string }[] };

/** Whether SES may send from a domain, and the CNAME records that prove who owns it. */
export async function getDomainStatus(domain: string): Promise<DomainStatus> {
  try {
    const identity = await getMailClient().send(new GetEmailIdentityCommand({ EmailIdentity: domain }));
    return { found: true, verified: identity.VerifiedForSendingStatus === true, records: dkimRecords(domain, identity.DkimAttributes?.Tokens) };
  } catch (error) {
    if (error instanceof Error && error.name === "NotFoundException") return { found: false, verified: false, records: [] };
    throw error;
  }
}

/** Registers a domain with SES and returns the CNAME records its owner has to add. */
export async function registerDomain(domain: string) {
  const identity = await getMailClient().send(new CreateEmailIdentityCommand({ EmailIdentity: domain }));
  return dkimRecords(domain, identity.DkimAttributes?.Tokens);
}

function dkimRecords(domain: string, tokens: string[] | undefined) {
  return (tokens ?? []).map((token) => ({ name: `${token}._domainkey.${domain}`, value: `${token}.dkim.amazonses.com` }));
}

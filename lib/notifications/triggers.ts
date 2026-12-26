import type { ObjectId } from "mongo";
import { createHttpError, Status } from "oak";
import { ThunderSDK } from "triggers";
import { Env } from "@Core/common/env.ts";
import type { TNotification } from "@Lib/notifications.ts";

type send$body = Parameters<typeof ThunderSDK.notifications.send>[0]["body"];

// The Triggers backend, used when NOTIFICATIONS_PROVIDER is `triggers`. We
// send user ids (or phones) and Triggers reads each receiver's phone, email
// and push tokens back from our receiver endpoints. Also mints the inbox
// token, which needs only the Triggers connection, whichever provider is
// sending.

// --- connection ------------------------------------------------------------------

const TimeoutMs = 10_000;

// The connection the SDK's one client was last initialised for.
let connected: string | undefined;

/**
 * Reads the connection through Env and returns its host, with the SDK client
 * ready for it. The client is reused while host, key and workspace are
 * unchanged. `connected` is set before `ThunderSDK.init`, which creates the
 * client before its first await, so sends that arrive together initialise it
 * once. Rejects when a key is not set.
 */
const connect = async () => {
  const [host, apiKey, workspaceId] = await Promise.all([
    Env.get("TRIGGERS_HOST", true),
    Env.get("TRIGGERS_API_KEY", true),
    Env.get("TRIGGERS_WORKSPACE_ID", true),
  ]);

  const missing = Object.entries({
    TRIGGERS_HOST: host,
    TRIGGERS_API_KEY: apiKey,
    TRIGGERS_WORKSPACE_ID: workspaceId,
  }).filter(([, value]) => !value).map(([name]) => name);

  if (missing.length) {
    throw new Error(
      `Triggers is not configured: ${missing.join(", ")} is not set`,
    );
  }

  const connection = JSON.stringify([host, apiKey, workspaceId]);

  if (connected !== connection || !ThunderSDK._axios) {
    connected = connection;
    await ThunderSDK.init({
      axiosConfig: {
        baseURL: host,
        timeout: TimeoutMs,
        headers: { "X-API-KEY": apiKey!, "X-TENANT-ID": workspaceId! },
      },
    });
  }

  return host!;
};

// --- send bodies -----------------------------------------------------------------

/**
 * Triggers renders title and body as Handlebars templates; ours are final
 * strings. Makes every `{{` print literally. A backslash right before `{{` is
 * itself an escape in Handlebars, so that case is closed with an empty
 * comment `{{!}}` first.
 */
export const escapeTemplate = (text: string) =>
  text.replace(
    /(\\*)\{\{/g,
    (_match, slashes: string) => slashes ? `${slashes}\\{{!}}\\{{` : "\\{{",
  );

const escapeTexts = <T extends { title?: string; body?: string }>(
  content: T,
): T => ({
  ...content,
  ...(content.title !== undefined && { title: escapeTemplate(content.title) }),
  ...(content.body !== undefined && { body: escapeTemplate(content.body) }),
});

// Triggers passes the filter to our receiver endpoint in the query string, so
// a send carries at most this many recipients.
const ChunkSize = 50;

const chunks = <T>(items: T[]) =>
  Array.from(
    { length: Math.ceil(items.length / ChunkSize) },
    (_, index) => items.slice(index * ChunkSize, (index + 1) * ChunkSize),
  );

/**
 * The Triggers sends for a notification: its users in chunks, then its phones
 * in chunks. Phones need the contacts provider and are left out without it.
 */
export const buildTriggersSends = (
  notification: TNotification,
  contactsProviderId?: string,
): send$body[] => {
  const sms = notification.sms && escapeTexts(notification.sms);
  const email = notification.email && escapeTexts(notification.email);
  const providers = {
    ...(sms && { sms }),
    ...(email && { email }),
    ...(notification.push && { push: escapeTexts(notification.push) }),
    ...(notification.inApp && { "in-app": escapeTexts(notification.inApp) }),
  };
  const ids = Object.keys(providers).length
    ? (notification.users ?? []).map(String)
    : [];
  const phones = sms && contactsProviderId
    ? [...new Set(notification.phones)]
    : [];

  return [
    ...chunks(ids).map((ids) => ({
      receiverFilters: { _id: { $in: ids } },
      providers,
    })),
    ...chunks(phones).map((phones) => ({
      receiverProvider: contactsProviderId,
      receiverFilters: { phone: { $in: phones } },
      providers: { sms },
    })),
  ];
};

// --- one send, with one retry ------------------------------------------------------

type TTriggersError = {
  isAxiosError?: boolean;
  code?: string;
  message?: string;
  response?: {
    status?: number;
    headers?: Record<string, unknown>;
    data?: { code?: string; messages?: Array<{ message?: string }> };
  };
};

const MaxAttempts = 2;
const RetryDelayMs = 500;
const MaxRetryAfterMs = 5_000;
// A critical send is awaited inside a request (an OTP), so it gets less time.
const CriticalTimeoutMs = 5_000;

/**
 * Milliseconds to wait before trying again, or undefined when trying again
 * would not help: only 429, 5xx and network errors are retried.
 */
export const triggersRetryDelay = (error: unknown): number | undefined => {
  const { response, isAxiosError } = (error ?? {}) as TTriggersError;
  const status = response?.status;

  if (status === undefined ? !isAxiosError : status !== 429 && status < 500) {
    return;
  }

  const retryAfterSeconds = Number(response?.headers?.["retry-after"]);

  return retryAfterSeconds > 0
    ? Math.min(retryAfterSeconds * 1000, MaxRetryAfterMs)
    : RetryDelayMs;
};

/**
 * A Triggers failure as a plain Error: status, code and first message only.
 * The axios error itself is never kept, since its config holds the API key.
 */
export const triggersFailure = (error: unknown, what = "send") => {
  const { response, code, message } = (error ?? {}) as TTriggersError;
  const detail = response?.status === undefined
    ? `no response (${code ?? message ?? "unknown error"})`
    : [
      `status ${response.status}`,
      response.data?.code,
      response.data?.messages?.[0]?.message,
    ].filter(Boolean).join(" ");

  return new Error(`Triggers ${what} failed: ${detail}`);
};

/** Swapped in tests so a retry does not wait. */
export const triggersRuntime = {
  sleep: (ms: number) => new Promise<void>((done) => setTimeout(done, ms)),
};

const sendOne = async (
  body: send$body,
  { timeoutMs, critical }: TNotification,
) => {
  const request = {
    // One key for the send and its retry: if Triggers did receive the first
    // attempt, the retry is not delivered a second time.
    body: { ...body, idempotencyKey: crypto.randomUUID() },
    axiosConfig: {
      timeout: timeoutMs ?? (critical ? CriticalTimeoutMs : TimeoutMs),
    },
  };

  for (let attempt = 1;; attempt++) {
    try {
      return await ThunderSDK.notifications.send(request);
    } catch (error) {
      const delay = attempt < MaxAttempts
        ? triggersRetryDelay(error)
        : undefined;
      if (delay === undefined) throw triggersFailure(error);

      await triggersRuntime.sleep(delay);
    }
  }
};

export const sendThroughTriggers = async (notification: TNotification) => {
  await connect();

  const contactsProviderId = await Env.get(
    "TRIGGERS_CONTACTS_RECEIVER_PROVIDER_ID",
    true,
  );
  const errors: unknown[] = [];

  if (notification.sms && notification.phones?.length && !contactsProviderId) {
    errors.push(
      new Error(
        "TRIGGERS_CONTACTS_RECEIVER_PROVIDER_ID is not set: " +
          "SMS to phones that are not users was not sent",
      ),
    );
  }

  for (const body of buildTriggersSends(notification, contactsProviderId)) {
    try {
      await sendOne(body, notification);
    } catch (error) {
      errors.push(error);
    }
  }

  return errors;
};

// --- inbox token -----------------------------------------------------------------

// One hour, not the service's 24: the token keeps working after a logout or a
// block until it expires.
export const InboxTokenTtlSeconds = 60 * 60;

/**
 * A short-lived token that lets one user read their own Triggers inbox
 * (header `X-Inbox-Token`) without ever holding the API key. Independent of
 * NOTIFICATIONS_PROVIDER. Not retried; the route caches it per user. Rejects
 * with the HTTP error the route answers with.
 */
export const mintInboxToken = async (userId: string | ObjectId) => {
  const host = await connect().catch(() => {
    throw createHttpError(
      Status.ServiceUnavailable,
      "The notification inbox is not available right now.",
    );
  });

  try {
    const { token, expiresAt } = await ThunderSDK.notifications.inboxToken({
      body: { receiver: String(userId), ttlSeconds: InboxTokenTtlSeconds },
    });

    return {
      token,
      expiresAt: new Date(expiresAt).toISOString(),
      host: host.replace(/\/+$/, ""),
    };
  } catch (error) {
    console.error(
      "[notifications]",
      triggersFailure(error, "inbox token").message,
    );

    throw createHttpError(
      Status.BadGateway,
      "Could not get an inbox token. Try again shortly.",
    );
  }
};

import type { ObjectId } from "mongo";
import { Env } from "@Core/common/env.ts";
import { sendThroughNotify } from "@Lib/notifications/notify.ts";
import { sendThroughTriggers } from "@Lib/notifications/triggers.ts";

// The one place a notification is sent from. The caller says who gets
// it and what they get; NOTIFICATIONS_PROVIDER picks the one service that
// sends all of it: `notify` (default) or `triggers`. Never both, and no
// fallback from one to the other.
//
// Every setting is read through Env on each send, so a value kept in the `env`
// collection can change while the server runs. A key present in an env file
// always wins and needs a restart.

export type TNotification = {
  /** App users, by id. */
  users?: Array<ObjectId | string>;
  /** People who are not users. SMS only. */
  phones?: string[];
  sms?: { body: string };
  /** To `users`. Triggers only: Notify has no email channel, so there it fails. */
  email?: { title: string; body: string };
  push?: {
    title?: string;
    body?: string;
    imageUrl?: string;
    // FCM rejects anything but strings in a push data payload.
    metadata?: Record<string, string>;
    priority?: number;
  };
  inApp?: {
    title: string;
    body?: string;
    imageUrl?: string;
    metadata?: Record<string, unknown>;
  };
  /**
   * true: the operation needs this notification (an OTP), so a failed send
   * rejects. Default: a failed send is logged and the caller carries on.
   */
  critical?: boolean;
  timeoutMs?: number;
};

/** Email goes through Triggers only: Notify has no email channel. */
export const canSendEmail = async () =>
  (await Env.get("NOTIFICATIONS_PROVIDER", true))?.trim().toLowerCase() ===
    "triggers";

export const sendNotification = async (
  notification: TNotification,
): Promise<void> => {
  let errors: unknown[];

  try {
    const [disabled, ignored, provider] = await Promise.all([
      Env.enabled("NOTIFICATIONS_DISABLED"),
      Env.list("NOTIFY_IGNORE_LIST"),
      Env.get("NOTIFICATIONS_PROVIDER", true),
    ]);
    if (disabled) return;

    const name = provider?.trim().toLowerCase() || "notify";
    if (name !== "notify" && name !== "triggers") {
      console.error(
        `[notifications] NOTIFICATIONS_PROVIDER "${provider}" is unknown ` +
          "(known: notify, triggers): sending through notify.",
      );
    }

    const send = name === "triggers" ? sendThroughTriggers : sendThroughNotify;

    // Each backend sends everything it can and returns the errors of what
    // failed; it rejects only when nothing could be sent at all.
    errors = await send({
      ...notification,
      users: [...new Set(notification.users?.map(String))]
        .filter((id) => !ignored.includes(id)),
    });
  } catch (error) {
    errors = [error];
  }

  if (!errors.length) return;

  if (notification.critical) throw errors[0];

  // The message only: a Notify error carries the request's API key.
  for (const error of errors) {
    console.error(
      "[notifications] send failed:",
      error instanceof Error ? error.message : error,
    );
  }
};

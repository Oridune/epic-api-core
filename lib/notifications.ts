import { ObjectId } from "mongo";
import { Env } from "@Core/common/env.ts";
import { type TPushCategory, UserModel } from "@Models/user.ts";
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
   * Lets a user turn this phone alert off (User.mutedPush), alone or with its
   * whole kind. Only the push is dropped, never the in-app item, SMS or email;
   * a push with no in-app item becomes one, so nothing is lost. Left out:
   * always sent. Leave it out for codes, invites, money and staff work.
   */
  category?: TPushCategory;
  /** The in-app item is sent on its own, or not wanted: a muted push just ends. */
  pushOnly?: boolean;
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

/** The notification as it goes out: whole to `users`, without its push to `muted`. */
export const withoutMutedPush = (
  notification: TNotification,
  users: string[],
  muted: string[],
): TNotification[] => {
  if (!muted.length) return [{ ...notification, users }];

  const open = users.filter((id) => !muted.includes(id));
  const { push } = notification;
  const inApp = notification.inApp ??
    (push && !notification.pushOnly
      ? { ...push, title: push.title ?? "" }
      : undefined);

  return [
    ...(open.length || notification.phones?.length
      ? [{ ...notification, users: open }]
      : []),
    ...(inApp || notification.sms || notification.email
      ? [{
        ...notification,
        users: muted,
        phones: undefined,
        push: undefined,
        inApp,
      }]
      : []),
  ];
};

/**
 * Who turned this event, or its whole kind, off. A failed lookup mutes nobody:
 * better one alert too many.
 */
const mutedUsers = async (
  users: string[],
  category: TPushCategory,
): Promise<string[]> => {
  try {
    const found = await UserModel.find({
      _id: { $in: users.map((id) => new ObjectId(id)) },
      mutedPush: { $in: [category, category.split(".")[0]] },
    } as never).project({ _id: 1 });

    return found.map((user) => String(user._id));
  } catch (error) {
    console.error(
      "[notifications] muted lookup failed:",
      error instanceof Error ? error.message : error,
    );

    return [];
  }
};

/**
 * The app draws the in-app body as HTML, and comments and reasons go into it:
 * only the plain tags our own texts use stay tags.
 */
export const plainInApp = (notification: TNotification): TNotification =>
  notification.inApp?.body
    ? {
      ...notification,
      inApp: {
        ...notification.inApp,
        body: notification.inApp.body.replace(
          /<(?!\/?(?:p|b|br)\s*\/?>)/gi,
          "&lt;",
        ),
      },
    }
    : notification;

/**
 * A shipment's `metadata` is free text from the store, and the app takes a
 * nested `metadata` for ours: it reads the path to open from it.
 */
export const withoutStoreMetadata = (
  notification: TNotification,
): TNotification => {
  const strip = <T extends { metadata?: Record<string, unknown> }>(
    content?: T,
  ): T | undefined => {
    if (!content?.metadata || !("metadata" in content.metadata)) return content;

    const { metadata: _store, ...metadata } = content.metadata;

    return { ...content, metadata };
  };

  return {
    ...notification,
    push: strip(notification.push),
    inApp: strip(notification.inApp),
  };
};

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

    const users = [...new Set(notification.users?.map(String))]
      .filter((id) => !ignored.includes(id));
    const muted = notification.category && notification.push && users.length
      ? await mutedUsers(users, notification.category)
      : [];

    // Each backend sends everything it can and returns the errors of what
    // failed; it rejects only when nothing could be sent at all.
    errors = (await Promise.all(
      withoutMutedPush(notification, users, muted)
        .map(plainInApp)
        .map(withoutStoreMetadata)
        .map(send),
    )).flat();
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

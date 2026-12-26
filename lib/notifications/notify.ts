import { ObjectId } from "mongo";
import { Env } from "@Core/common/env.ts";
import { UserModel } from "@Models/user.ts";
import type { TNotification } from "@Lib/notifications.ts";

// The Notify backend, used when NOTIFICATIONS_PROVIDER is `notify` (the
// default). We read each user's phone and push tokens and send one Notify
// trigger per user.

type TUser = {
  _id: ObjectId | string;
  phone?: string;
  fcmDeviceTokens?: unknown[];
};

type TTriggerBody = {
  recipient: {
    contacts?: string[];
    targets?: string[];
    sseTarget?: { group: string; reference: string };
  };
  messages: Array<
    | { channel: "sse"; sse: NonNullable<TNotification["inApp"]> }
    | { channel: "push"; push: NonNullable<TNotification["push"]> }
    | { channel: "sms"; sms: NonNullable<TNotification["sms"]> }
  >;
};

/** One Notify trigger body per user with something to receive, then one for `phones`. */
export const buildNotifyTriggers = (
  notification: TNotification,
  users: TUser[],
  appId?: string,
): TTriggerBody[] => {
  const bodies: TTriggerBody[] = [];

  for (const user of users) {
    const body: TTriggerBody = { recipient: {}, messages: [] };

    if (notification.inApp && appId) {
      body.recipient.sseTarget = { group: appId, reference: String(user._id) };
      body.messages.push({ channel: "sse", sse: notification.inApp });
    }

    const targets = (user.fcmDeviceTokens ?? []).filter(
      (token): token is string => typeof token === "string" && !!token,
    );

    if (notification.push && targets.length) {
      body.recipient.targets = targets;
      body.messages.push({ channel: "push", push: notification.push });
    }

    if (notification.sms && user.phone) {
      body.recipient.contacts = [user.phone];
      body.messages.push({ channel: "sms", sms: notification.sms });
    }

    if (body.messages.length) bodies.push(body);
  }

  if (notification.sms && notification.phones?.length) {
    bodies.push({
      recipient: { contacts: notification.phones },
      messages: [{ channel: "sms", sms: notification.sms }],
    });
  }

  return bodies;
};

// The Notify client, initialised on first use.
const notifyClient = async () => {
  const { EpicSDK } = await import("notify");

  if (!EpicSDK._axios) {
    EpicSDK.init({
      axiosConfig: {
        baseURL: Env.getSync("NOTIFY_HOST", true) ?? "https://notify.sabil.ly",
        headers: {
          Authorization: `apikey ${Env.getSync("NOTIFY_API_KEY")}`,
        },
      },
    });
  }

  return EpicSDK;
};

// Notify is sent once, with no retry. Without a timeout a hung Notify would
// hold whatever awaits the send (an OTP request) for as long as it hangs.
const TimeoutMs = 10_000;

export const sendThroughNotify = async (notification: TNotification) => {
  const ids = (notification.users ?? []).map(String);

  // Phone and push tokens are read only when SMS or push needs them.
  const found: TUser[] = ids.length && (notification.sms || notification.push)
    ? await UserModel.find({
      _id: { $in: ids.map((id) => new ObjectId(id)) },
    } as never).project({ _id: 1, phone: 1, fcmDeviceTokens: 1 })
    : [];
  const byId = new Map(found.map((user) => [String(user._id), user]));

  const bodies = buildNotifyTriggers(
    notification,
    ids.map((_id) => byId.get(_id) ?? { _id }),
    await Env.get("NOTIFY_APP_ID", true),
  );
  const errors: unknown[] = [];

  if (notification.email) {
    errors.push(
      new Error(
        "Notify has no email channel: email needs NOTIFICATIONS_PROVIDER=triggers",
      ),
    );
  }

  const notify = bodies.length ? await notifyClient() : undefined;

  for (const body of bodies) {
    try {
      await notify!.triggers.trigger({
        body,
        axiosConfig: { timeout: notification.timeoutMs ?? TimeoutMs },
      } as never).raw;
    } catch (error) {
      errors.push(error);
    }
  }

  return errors;
};

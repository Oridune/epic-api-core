import { ThunderSDK } from "triggers";
import { ObjectId } from "mongo";
import { createHash, timingSafeEqual } from "node:crypto";

// Logic of the Triggers receiver endpoints (controllers/notificationReceivers.ts),
// kept free of database and env access so it can be unit tested on its own.

const { parseUserFilters, toMongoFilters, FilterError } =
  ThunderSDK.plugins.utils;

export { FilterError };

const MaxReceiversPage = 500;

// The Triggers dashboard's provider Test reads a few receivers with no filter.
const UnfilteredReceiversLimit = 10;

export const UserReceiverProjection = {
  _id: 1,
  fname: 1,
  lname: 1,
  email: 1,
  phone: 1,
  fcmDeviceTokens: 1,
  avatar: 1,
};

type TReceiverQueryInput = string | URL | URLSearchParams;

export const parseUserReceiversQuery = (input: TReceiverQueryInput) => {
  // Only what our own sends use: users by id. Whoever holds the secret could
  // otherwise search and page the whole user directory.
  const { filters, limit, offset } = parseUserFilters(input, {
    fields: { _id: { path: "_id", type: "objectId" as const } },
    maxLimit: MaxReceiversPage,
  });

  if (filters.kind !== "fields") {
    throw new FilterError("Only an _id filter is allowed");
  }

  for (const field of filters.fields) {
    if (
      field.not ||
      field.conditions.some(({ op }) => op !== "$eq" && op !== "$in")
    ) throw new FilterError("_id takes only $eq or $in");
  }

  const filtered = filters.fields.length > 0;

  return {
    where: {
      $and: [
        {
          isBlocked: { $ne: true },
          deletionAt: null,
          username: { $ne: "root" },
        },
        toMongoFilters(filters, { objectId: (hex) => new ObjectId(hex) }),
      ],
    },
    // No filter: one short page, so the directory can not be paged through.
    limit: filtered ? limit : Math.min(limit, UnfilteredReceiversLimit),
    offset: filtered ? offset : 0,
  };
};

type TUserReceiverSource = {
  _id: unknown;
  fname?: unknown;
  lname?: unknown;
  email?: unknown;
  phone?: unknown;
  fcmDeviceTokens?: unknown;
  avatar?: unknown;
};

type TUserReceiver = {
  _id: string;
  name?: string;
  email?: string;
  phone?: string;
  fcmTokens?: string[];
  avatar?: string;
};

const text = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

export const toUserReceiver = (user: TUserReceiverSource): TUserReceiver => {
  const name = [text(user.fname), text(user.lname)].filter(Boolean).join(" ");
  const email = text(user.email);
  const phone = text(user.phone);
  const fcmTokens = Array.isArray(user.fcmDeviceTokens)
    ? user.fcmDeviceTokens.filter((token): token is string => !!text(token))
    : [];
  const avatar = text((user.avatar as { url?: unknown } | undefined)?.url);

  return {
    _id: String(user._id),
    ...(name ? { name } : {}),
    ...(email ? { email } : {}),
    ...(phone ? { phone } : {}),
    ...(fcmTokens.length ? { fcmTokens } : {}),
    ...(avatar ? { avatar } : {}),
  };
};

const ContactPhonePattern = /^\+?\d{7,15}$/;

export const parseContactReceiversQuery = (input: TReceiverQueryInput) => {
  const { filters, limit, offset } = parseUserFilters(input, {
    fields: { phone: "phone" },
    maxLimit: MaxReceiversPage,
  });

  if (filters.kind !== "fields") {
    throw new FilterError("Only a phone filter is allowed");
  }

  const phones: unknown[] = [];

  for (const field of filters.fields) {
    const [condition, ...rest] = field.conditions;

    if (field.not || rest.length) {
      throw new FilterError("phone takes exactly one $eq or $in condition");
    }

    if (condition.op === "$eq") phones.push(condition.value);
    else if (condition.op === "$in") phones.push(...condition.value);
    else throw new FilterError(`Unsupported phone operator "${condition.op}"`);
  }

  for (const phone of phones) {
    if (typeof phone !== "string" || !ContactPhonePattern.test(phone)) {
      throw new FilterError(`Invalid phone "${String(phone)}"`);
    }
  }

  return {
    results: [...new Set(phones as string[])]
      .slice(offset, offset + limit)
      .map((phone) => ({ id: phone, contacts: [phone] })),
  };
};

const sha256 = (value: string) => createHash("sha256").update(value).digest();

const MinReceiverSecretLength = 32;

// A configured secret shorter than the minimum counts as unset: fail closed.
export const receiverSecretMatches = (
  expected: string | null | undefined,
  given: string | null | undefined,
) =>
  !!expected && expected.length >= MinReceiverSecretLength && !!given &&
  timingSafeEqual(sha256(expected), sha256(given));

import { isIP } from "node:net";
import e, { inferInput, inferOutput } from "validator";
import { InputDocument, Mongo, ObjectId, OutputDocument } from "mongo";
import { OauthAccessScopesValidator } from "@Models/oauthSession.ts";

/**
 * One spelling per address, so a stored entry and a request IP compare as
 * text: IPv4-mapped IPv6 becomes IPv4, IPv6 becomes its canonical short form.
 * Returns undefined for anything that is not a single IP address.
 */
export const normalizeIp = (ip: string) => {
  const Ip = ip.trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");

  switch (isIP(Ip)) {
    case 4:
      return Ip;
    case 6:
      try {
        return new URL(`http://[${Ip}]`).hostname.slice(1, -1);
      } catch {
        return; // zone ids (fe80::1%en0) are not routable addresses
      }
  }
};

export const OauthSecretSchema = e.object({
  _id: e.optional(e.instanceOf(ObjectId, { instantiate: true })),
  createdAt: e.optional(e.date()).default(() => new Date()),
  updatedAt: e.optional(e.date()).default(() => new Date()),
  expiresAt: e.optional(e.date()),
  createdBy: e.instanceOf(ObjectId, { instantiate: true }),
  oauthApp: e.instanceOf(ObjectId, { instantiate: true }),
  name: e.string().min(2).max(300),
  scopes: e.optional(OauthAccessScopesValidator),
  isBlocked: e.optional(e.boolean({ cast: true })).default(false),
  ipAllowList: e.optional(
    e.array(
      e.string().custom((ctx) => {
        const Ip = normalizeIp(ctx.output);

        if (!Ip) throw `Invalid IP address "${ctx.output}"!`;

        return Ip;
      }),
    ),
  ),
});

export type TOauthSecretInput = InputDocument<
  inferInput<typeof OauthSecretSchema>
>;
export type TOauthSecretOutput = OutputDocument<
  inferOutput<typeof OauthSecretSchema>
>;

export const OauthSecretModel = Mongo.model("oauthSecret", OauthSecretSchema);

OauthSecretModel.pre("update", (details) => {
  details.updates.$set = {
    ...details.updates.$set,
    updatedAt: new Date(),
  };
});

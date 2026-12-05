import {
  BaseController,
  Controller,
  Env,
  Get,
  type IRequestContext,
  type IRoute,
  Response,
  Versioned,
} from "@Core/common/mod.ts";
import { responseValidator } from "@Core/common/validators.ts";
import { createHttpError, type RouterContext, Status } from "oak";
import e from "validator";
import { UserModel } from "@Models/user.ts";
import {
  FilterError,
  parseContactReceiversQuery,
  parseUserReceiversQuery,
  receiverSecretMatches,
  toUserReceiver,
  UserReceiverProjection,
} from "@Helpers/notificationReceivers.ts";

// Receiver providers for Triggers: it calls these during a send to resolve
// recipients. No user session; they are granted to the `unauthenticated` role
// (jobs/syncOauthPolicies.ts) and guarded by the TRIGGERS_RECEIVER_SECRET
// shared secret in x-api-key. The query is validated by the Triggers SDK
// filter parser (allowlist, operators, limit/offset) instead of an e.* schema,
// a deliberate exception: that parser is the validator.

const QuerySample = e.object({
  filters: e.optional(e.record(e.any())),
  limit: e.optional(e.number()),
  offset: e.optional(e.number()),
});

const authorize = async (ctx: IRequestContext<RouterContext<string>>) => {
  if (
    !receiverSecretMatches(
      await Env.get("TRIGGERS_RECEIVER_SECRET", true),
      ctx.router.request.headers.get("x-api-key"),
    )
  ) ctx.router.throw(Status.Unauthorized);
};

const parse = <T>(fn: () => T) => {
  try {
    return fn();
  } catch (error) {
    if (error instanceof FilterError) {
      throw createHttpError(Status.BadRequest, error.message);
    }

    throw error;
  }
};

@Controller("/notification/receivers/", {
  group: "Notifications",
  name: "notificationReceivers",
})
export default class NotificationReceiversController extends BaseController {
  @Get("/")
  public get(_: IRoute) {
    return Versioned.add("1.0.0", {
      shape: () => ({
        query: QuerySample.toSample(),
        return: responseValidator(e.object({
          results: e.array(e.object({
            _id: e.string(),
            name: e.optional(e.string()),
            email: e.optional(e.string()),
            phone: e.optional(e.string()),
            fcmTokens: e.optional(e.array(e.string())),
            avatar: e.optional(e.string()),
          })),
        })).toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        await authorize(ctx);

        const { where, limit, offset } = parse(() =>
          parseUserReceiversQuery(ctx.router.request.url)
        );

        const Users = await UserModel.find(where)
          .project(UserReceiverProjection)
          .sort({ _id: 1 })
          .skip(offset)
          .limit(limit);

        return Response.data({ results: Users.map(toUserReceiver) });
      },
    });
  }

  @Get("/contacts/")
  public getContacts(_: IRoute) {
    return Versioned.add("1.0.0", {
      shape: () => ({
        query: QuerySample.toSample(),
        return: responseValidator(e.object({
          results: e.array(e.object({
            id: e.string(),
            contacts: e.array(e.string()),
          })),
        })).toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        await authorize(ctx);

        return Response.data(
          parse(() => parseContactReceiversQuery(ctx.router.request.url)),
        );
      },
    });
  }
}

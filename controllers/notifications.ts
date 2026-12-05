import {
  BaseController,
  Controller,
  Get,
  type IRequestContext,
  type IRoute,
  Response,
  Versioned,
} from "@Core/common/mod.ts";
import { responseValidator } from "@Core/common/validators.ts";
import { type RouterContext, Status } from "oak";
import e from "validator";
import { Store } from "@Core/common/store.ts";
import {
  InboxTokenTtlSeconds,
  mintInboxToken,
} from "@Lib/notifications/triggers.ts";

// A cached token is handed out until 10 minutes before it expires, so the app
// always gets one it can use, and repeat calls do not each go to Triggers.
const InboxTokenCacheMs = (InboxTokenTtlSeconds - 10 * 60) * 1000;

// Gives the signed-in user a short-lived token for their own Triggers inbox
// (header X-Inbox-Token), so apps never hold the server API key. The user id
// comes from the session only.

@Controller("/notifications/", {
  group: "Notifications",
  name: "notifications",
})
export default class NotificationsController extends BaseController {
  @Get("/inbox-token/")
  public inboxToken(route: IRoute) {
    const QuerySchema = e.object({});
    const ParamsSchema = e.object({});

    return Versioned.add("1.0.0", {
      shape: () => ({
        query: QuerySchema.toSample(),
        params: ParamsSchema.toSample(),
        return: responseValidator(e.object({
          token: e.string(),
          expiresAt: e.string(),
          host: e.string(),
        })).toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        if (!ctx.router.state.auth) ctx.router.throw(Status.Unauthorized);

        await QuerySchema.validate(
          Object.fromEntries(ctx.router.request.url.searchParams),
          { name: `${route.scope}.query` },
        );
        await ParamsSchema.validate(ctx.router.params, {
          name: `${route.scope}.params`,
        });

        const { userId } = ctx.router.state.auth;

        return Response.data(
          await Store.cache(
            ["triggersInboxToken", userId],
            () => mintInboxToken(userId),
            InboxTokenCacheMs,
          ),
        );
      },
    });
  }
}

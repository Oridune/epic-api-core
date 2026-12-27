import {
  BaseController,
  Controller,
  fetch,
  type IRequestContext,
  type IRoute,
  Post,
  RequestMethod,
  Response,
  Versioned,
} from "@Core/common/mod.ts";
import { responseValidator } from "@Core/common/validators.ts";
import { getClientIp } from "@Core/middlewares/rateLimiter.ts";
import { type RouterContext, Status } from "oak";
import e, { inferOutput } from "validator";

const RequestInputSchema = e.object({
  endpoint: e.optional(e.string()),
  method: e.optional(e.in(Object.values(RequestMethod))).default(
    RequestMethod.GET,
  ),
  headers: e.optional(e.record(e.string())),
  body: e.optional(e.any()),
  disabled: e.optional(e.boolean()),
});

export type TRequestInput = inferOutput<typeof RequestInputSchema>;

// Requests in one batch, counted over all its groups.
const MaxBatchRequests = 200;

/**
 * Headers of a sub-request. It is handled in-process, so it has no connection
 * of its own: the caller's IP is carried in cf-connecting-ip, and whatever the
 * caller sent as its own IP is dropped. Otherwise a sub-request could claim any
 * IP, and an API key with an ip allowlist would be refused (or let through).
 */
export const subRequestHeaders = (
  current: Record<string, string>,
  extra: Record<string, string> | undefined,
  clientIp: string,
) => {
  const Result = new Headers();

  for (
    const Key of [
      "user-agent",
      "authorization",
      "x-account-id",
      "x-api-version",
    ]
  ) if (current[Key]) Result.set(Key, current[Key]);

  for (const [Key, Value] of Object.entries(extra ?? {})) {
    Result.set(Key, Value);
  }

  Result.delete("x-forwarded-for");

  if (clientIp) Result.set("cf-connecting-ip", clientIp);
  else Result.delete("cf-connecting-ip");

  // Lets the batcher refuse a batch inside a batch.
  Result.set("x-sub-request", "1");

  return Result;
};

@Controller("/batcher/", { group: "System", name: "batcher" })
export default class BatcherController extends BaseController {
  @Post("/")
  public request(route: IRoute) {
    // Define Body Schema
    const BodySchema = e.object({
      requests: e.array(
        e.or([
          e.array(
            e.or([
              RequestInputSchema,
              e.string(),
            ]),
          ).min(1).max(MaxBatchRequests),
          RequestInputSchema,
          e.string(),
        ]),
      ).min(1).max(MaxBatchRequests),
    });

    return new Versioned()
      .add("1.0.0", {
        shape: () => ({
          body: BodySchema.toSample(),
          return: responseValidator(e.object({ responses: e.array(e.any()) }))
            .toSample(),
        }),
        handler: async (ctx: IRequestContext<RouterContext<string>>) => {
          if (ctx.router.request.headers.has("x-sub-request")) {
            ctx.router.throw(
              Status.BadRequest,
              "A batch cannot contain another batch!",
            );
          }

          // Body Validation
          const Body = await BodySchema.validate(
            await ctx.router.request.body.json(),
            { name: `${route.scope}.body` },
          );

          if (Body.requests.flat().length > MaxBatchRequests) {
            ctx.router.throw(
              Status.BadRequest,
              "Too many requests in one batch!",
            );
          }

          const CurrentHeaders = Object.fromEntries(
            ctx.router.request.headers.entries(),
          );

          return Response.data({
            responses: await Promise.all(
              Body.requests.map(async (subRequests) => {
                const SubRequests = subRequests instanceof Array
                  ? subRequests
                  : [subRequests];

                const Responses: Array<unknown> = [];

                for (const RawRequest of SubRequests) {
                  const RequestPayload = (typeof RawRequest === "string"
                    ? {
                      endpoint: RawRequest,
                      method: RequestMethod.GET,
                    }
                    : RawRequest) as TRequestInput;

                  try {
                    if (RequestPayload.disabled) {
                      Responses.push(null);

                      continue;
                    }

                    const FetchResponse = await fetch(
                      ctx.router.app,
                      new URL(
                        RequestPayload.endpoint
                          ? RequestPayload.endpoint.replace(/^\//g, "")
                          : "",
                        new URL("/api/", ctx.router.request.url.origin),
                      ),
                      {
                        method: RequestPayload.method,
                        headers: subRequestHeaders(
                          CurrentHeaders,
                          RequestPayload.headers,
                          getClientIp(ctx.router),
                        ),
                        body: typeof RequestPayload.body === "string"
                          ? RequestPayload.body
                          : JSON.stringify(RequestPayload.body ?? {}),
                      },
                    );

                    const Data = await FetchResponse?.json();

                    Responses.push(Data);
                  } catch (err) {
                    // deno-lint-ignore no-explicit-any
                    const error: any = err;

                    Responses.push(
                      Response.false().message(error?.message ?? error)
                        .getBody(),
                    );
                  }
                }

                return subRequests instanceof Array ? Responses : Responses[0];
              }),
            ),
          });
        },
      });
  }
}

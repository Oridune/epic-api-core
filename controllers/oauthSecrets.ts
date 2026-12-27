import {
  BaseController,
  Controller,
  Delete,
  Env,
  Get,
  type IRequestContext,
  type IRoute,
  parseQueryParams,
  Post,
  Response,
  Versioned,
} from "@Core/common/mod.ts";
import { Store } from "@Core/common/store.ts";
import {
  normalizeFilters,
  queryValidator,
  responseValidator,
} from "@Core/common/validators.ts";
import { type RouterContext, Status } from "oak";
import e from "validator";
import { ObjectId } from "mongo";
import { hash } from "ohash";

import OauthController, {
  OauthTokenType,
  OauthTokenVerifyOptions,
  TokenSchema,
} from "@Controllers/oauth.ts";
import { isUnlimited } from "@Helpers/keyScopes.ts";
import { normalizeIp, OauthSecretModel } from "@Models/oauthSecret.ts";

@Controller("/oauth/secrets/", { group: "Oauth", name: "oauthSecrets" })
export default class OauthSecretsController extends BaseController {
  /** `IP_ALLOW_LIST_FROM` is a ms timestamp. Unset keeps the allowlist optional. */
  static async ipAllowListRequired(now = Date.now()) {
    const From = await Env.get("IP_ALLOW_LIST_FROM", true);

    if (!From) return false;

    if (!/^\d+$/.test(From)) {
      throw new Error(
        `IP_ALLOW_LIST_FROM must be a timestamp in ms, got "${From}"!`,
      );
    }

    return now >= Number(From);
  }

  /**
   * Exact match on the normalized address (see normalizeIp).
   * ponytail: no CIDR ranges, add if customers need them.
   */
  static isIpAllowed(allowList: string[] | undefined, ip?: string) {
    if (!allowList?.length) return true;
    if (!ip) return false;

    const Ip = normalizeIp(ip);

    return !!Ip && allowList.includes(Ip);
  }

  /** A limited key, login or link must not create a stronger key. */
  static assertUnlimited(
    { requested, permitted }: { requested: string[]; permitted: string[] },
  ) {
    if (!isUnlimited(requested) || !isUnlimited(permitted)) {
      throw e.error("A limited key cannot create other keys!");
    }
  }

  static async createSecret(opts: {
    userId: ObjectId | string;
    oauthAppId: ObjectId | string;
    name: string;
    scopes?: Record<string, string[]>;
    ipAllowList?: string[];
    payload?: Record<
      string,
      string | string[] | number | boolean | null | undefined
    >;
    expiresInSeconds?: number;
  }) {
    if (
      !opts.ipAllowList?.length &&
      await OauthSecretsController.ipAllowListRequired()
    ) {
      throw e.error("At least one IP address is required in the ipAllowList!");
    }

    const Secret = await OauthSecretModel.create({
      createdBy: new ObjectId(opts.userId),
      oauthApp: new ObjectId(opts.oauthAppId),
      name: opts.name,
      scopes: opts.scopes,
      ipAllowList: opts.ipAllowList,
      expiresAt: opts.expiresInSeconds
        ? new Date(
          Date.now() + opts.expiresInSeconds * 1000,
        )
        : undefined,
    });

    const Payload = {
      secretId: Secret._id.toString(),
    };

    return {
      secret: await OauthController.createOauthToken({
        type: OauthTokenType.SECRET,
        payload: { ...opts.payload, ...Payload },
        expiresInSeconds: opts.expiresInSeconds,
      }),
    };
  }

  static async verifySecret(opts: {
    token: string;
    ip?: string;
    verifyOpts?: OauthTokenVerifyOptions;
  }) {
    const Claims = await OauthController.verifyToken({
      type: OauthTokenType.SECRET,
      token: opts.token,
      verifyOpts: opts.verifyOpts,
    });

    if (typeof Claims.secretId !== "string") {
      throw new Error(`No secret id claim!`);
    }

    const Secret = await OauthSecretModel.findOne(Claims.secretId);

    if (!Secret) throw new Error(`We didn't found that secret!`);

    if (Secret.isBlocked) throw new Error(`Your secret key has been blocked!`);

    if (!OauthSecretsController.isIpAllowed(Secret.ipAllowList, opts.ip)) {
      throw new Error(`Your IP address is not allowed to use this secret key!`);
    }

    return {
      claims: Claims,
      secret: Secret,
    };
  }

  @Post("/behalf/")
  public createFor(route: IRoute) {
    // Define Body Schema
    const BodySchema = e.object({
      userId: e.string(),
      name: e.string(),
      scopes: e.optional(
        e.or([
          e.record(e.array(e.string(), { cast: true })),
          e.array(e.string(), { cast: true }),
        ]),
      ),
      ttl: e.optional(e.number()),
      ipAllowList: e.optional(e.array(e.string())),
    });

    return Versioned.add("1.0.0", {
      shape: () => ({
        body: BodySchema.toSample(),
        return: responseValidator(e.object({
          secret: TokenSchema(),
        })).toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        if (!ctx.router.state.auth) ctx.router.throw(Status.Unauthorized);

        // Body Validation
        const Body = await BodySchema.validate(
          await ctx.router.request.body.json(),
          { name: `${route.scope}.body` },
        );

        OauthSecretsController.assertUnlimited(ctx.router.state.scopePipeline);

        return Response.data(
          await OauthSecretsController.createSecret({
            oauthAppId: ctx.router.state.auth.user.oauthApp,
            userId: Body.userId,
            name: Body.name,
            ipAllowList: Body.ipAllowList,
            ...(Body.scopes
              ? {
                scopes: Body.scopes instanceof Array
                  ? { [ctx.router.state.auth.accountId]: Body.scopes }
                  : Body.scopes,
              }
              : {}),
            expiresInSeconds: Body.ttl,
          }),
        );
      },
    });
  }

  @Post("/")
  public create(route: IRoute) {
    // Define Body Schema
    const BodySchema = e.object({
      name: e.string(),
      scopes: e.optional(
        e.or([
          e.record(e.array(e.string(), { cast: true })),
          e.array(e.string(), { cast: true }),
        ]),
      ),
      ttl: e.optional(e.number()),
      ipAllowList: e.optional(e.array(e.string())),
    });

    return Versioned.add("1.0.0", {
      shape: () => ({
        body: BodySchema.toSample(),
        return: responseValidator(e.object({
          secret: TokenSchema(),
        })).toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        if (!ctx.router.state.auth) ctx.router.throw(Status.Unauthorized);

        // Body Validation
        const Body = await BodySchema.validate(
          await ctx.router.request.body.json(),
          { name: `${route.scope}.body` },
        );

        // The new key could have more permissions, a later expiry or no IP list.
        if (ctx.router.state.auth.secretId) {
          ctx.router.throw(
            Status.Forbidden,
            "An API key cannot create API keys. Please use the app.",
          );
        }

        OauthSecretsController.assertUnlimited(ctx.router.state.scopePipeline);

        return Response.data(
          await OauthSecretsController.createSecret({
            oauthAppId: ctx.router.state.auth.user.oauthApp,
            userId: ctx.router.state.auth.userId,
            name: Body.name,
            ipAllowList: Body.ipAllowList,
            scopes: (Body.scopes instanceof Array || Body.scopes === undefined)
              ? {
                [ctx.router.state.auth.accountId]: Body.scopes ??
                  ctx.router.state.scopePipeline.requested,
              }
              : Body.scopes,
            expiresInSeconds: Body.ttl,
          }),
        );
      },
    });
  }

  @Get("/:id?/")
  public get(route: IRoute) {
    // Define Query Schema
    const QuerySchema = queryValidator();

    // Define Params Schema
    const ParamsSchema = e.object({
      id: e.optional(e.string()),
    });

    return Versioned.add("1.0.0", {
      shape: {
        query: QuerySchema.toSample(),
        params: ParamsSchema.toSample(),
        return: responseValidator(e.object({
          totalCount: e.optional(e.number()),
          results: e.array(OauthSecretModel.getSchema()),
        })).toSample(),
      },
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        if (!ctx.router.state.auth) ctx.router.throw(Status.Unauthorized);

        // Query Validation
        const Query = await QuerySchema.validate(
          parseQueryParams(ctx.router.request.url.search),
          { name: `${route.scope}.query` },
        );

        /**
         * It is recommended to keep the following validators in place even if you don't want to validate any data.
         * It will prevent the client from injecting unexpected data into the request.
         */

        // Params Validation
        const Params = await ParamsSchema.validate(ctx.router.params, {
          name: `${route.scope}.params`,
        });

        const OauthSecretsBaseFilters = {
          ...normalizeFilters(Query.filters),
          ...(Params.id ? { _id: new ObjectId(Params.id) } : {}),
          createdBy: new ObjectId(ctx.router.state.auth.userId),
          ...(Query.range instanceof Array
            ? {
              createdAt: {
                $gt: new Date(Query.range[0]),
                $lt: new Date(Query.range[1]),
              },
            }
            : {}),
        };

        const OauthSecretsListQuery = OauthSecretModel
          .search(Query.search)
          .filter(OauthSecretsBaseFilters)
          .sort(Query.sort)
          .skip(Query.offset)
          .limit(Query.limit);

        if (Query.project) OauthSecretsListQuery.project(Query.project);

        return Response.data({
          totalCount: Query.includeTotalCount
            ? await Store.cache(
              ["totalCount", "OauthSecret", hash(OauthSecretsBaseFilters)],
              () => OauthSecretModel.countDocuments(OauthSecretsBaseFilters),
              (await Env.number("GLOBAL_PAGINATION_COUNT_TTL")) * 1000,
            )
            : undefined,
          results: await OauthSecretsListQuery,
        });
      },
    });
  }

  @Delete("/:id/")
  public delete(route: IRoute) {
    // Define Params Schema
    const ParamsSchema = e.object({
      id: e.string(),
    });

    return Versioned.add("1.0.0", {
      shape: {
        params: ParamsSchema.toSample(),
      },
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        if (!ctx.router.state.auth) ctx.router.throw(Status.Unauthorized);

        // Params Validation
        const Params = await ParamsSchema.validate(ctx.router.params, {
          name: `${route.scope}.params`,
        });

        await OauthSecretModel.deleteOneOrFail({
          _id: new ObjectId(Params.id),
          createdBy: new ObjectId(ctx.router.state.auth.userId),
        });

        return Response.true();
      },
    });
  }
}

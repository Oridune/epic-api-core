import {
  BaseController,
  Controller,
  Delete,
  Env,
  Get,
  type IRequestContext,
  type IRoute,
  parseQueryParams,
  Patch,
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

import {
  OauthPolicyLayoutConfigSchema,
  OauthPolicyModel,
} from "@Models/oauthPolicy.ts";
import { UserModel } from "@Models/user.ts";

export const InputOauthPolicySchema = e.object({
  role: e.string(),
  scopes: e.array(e.string()),
  subRoles: e.optional(e.array(e.string())),
});

@Controller("/oauth/policies/", { group: "Oauth", name: "oauthPolicies" })
export default class OauthPoliciesController extends BaseController {
  @Post("/")
  public create(route: IRoute) {
    // Define Body Schema
    const BodySchema = InputOauthPolicySchema;

    return new Versioned().add("1.0.0", {
      shape: () => ({
        body: BodySchema.toSample(),
        return: responseValidator(OauthPolicyModel.getSchema()).toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        // Body Validation
        const Body = await BodySchema.validate(
          await ctx.router.request.body.json(),
          { name: `${route.scope}.body` },
        );

        return Response.statusCode(Status.Created).data(
          await OauthPolicyModel.create(Body),
        );
      },
    });
  }

  @Patch("/:id/")
  public update(route: IRoute) {
    // Define Params Schema
    const ParamsSchema = e.object({
      id: e.string(),
    });

    // Define Body Schema
    const BodySchema = e.partial(InputOauthPolicySchema);

    return new Versioned().add("1.0.0", {
      shape: () => ({
        params: ParamsSchema.toSample(),
        body: BodySchema.toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        // Params Validation
        const Params = await ParamsSchema.validate(ctx.router.params, {
          name: `${route.scope}.params`,
        });

        // Body Validation
        const Body = await BodySchema.validate(
          await ctx.router.request.body.json(),
          { name: `${route.scope}.body` },
        );

        await OauthPolicyModel.updateOne(Params.id, Body);

        return Response.true();
      },
    });
  }

  @Patch("/:id/layout/")
  public updateLayout(route: IRoute) {
    // Define Params Schema
    const ParamsSchema = e.object({
      id: e.string(),
    });

    // Define Body Schema
    const BodySchema = e.object({
      config: e.or([OauthPolicyLayoutConfigSchema, e.null()]),
    });

    return new Versioned().add("1.0.0", {
      shape: () => ({
        params: ParamsSchema.toSample(),
        body: BodySchema.toSample(),
        return: responseValidator(OauthPolicyModel.getSchema()).toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        // Params Validation
        const Params = await ParamsSchema.validate(ctx.router.params, {
          name: `${route.scope}.params`,
        });

        // Body Validation
        const Body = await BodySchema.validate(
          await ctx.router.request.body.json(),
          { name: `${route.scope}.body` },
        );

        // Replaces the whole layout, never merges.
        const Policy = await OauthPolicyModel.updateAndFindOne(
          Params.id,
          {
            layout: Body.config
              ? {
                config: Body.config,
                updatedBy: new ObjectId(ctx.router.state.auth!.userId),
                updatedAt: new Date(),
              }
              : null,
          },
        );

        if (!Policy) ctx.router.throw(Status.NotFound, "Policy not found!");

        return Response.data(Policy);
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
      shape: () => ({
        query: QuerySchema.toSample(),
        params: ParamsSchema.toSample(),
        return: responseValidator(e.object({
          totalCount: e.optional(e.number()),
          results: e.array(OauthPolicyModel.getSchema()),
        })).toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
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

        const OauthPoliciesListQuery = OauthPolicyModel.search(Query.search)
          .filter({
            ...normalizeFilters(Query.filters),
            ...(Params.id ? { _id: new ObjectId(Params.id) } : {}),
            ...(Query.range instanceof Array
              ? {
                createdAt: {
                  $gt: new Date(Query.range[0]),
                  $lt: new Date(Query.range[1]),
                },
              }
              : {}),
          })
          .sort(Query.sort)
          .skip(Query.offset)
          .limit(Query.limit)
          .fetchOne("layout.updatedBy", UserModel, {
            project: { fname: 1, mname: 1, lname: 1 },
          });

        if (Query.project) OauthPoliciesListQuery.project(Query.project);

        return Response.data({
          totalCount: Query.includeTotalCount
            ? await Store.cache(
              ["totalCount", "OauthPolicy"],
              () => OauthPolicyModel.countDocuments(),
              (await Env.number("GLOBAL_PAGINATION_COUNT_TTL")) * 1000,
            )
            : undefined,
          results: await OauthPoliciesListQuery,
        });
      },
    });
  }

  // Every permission a route asks for, by controller: the roles screen offers
  // them to choose from.
  @Get("/permissions/")
  public permissions() {
    return new Versioned().add("1.0.0", {
      shape: () => ({
        return: responseValidator(e.record(e.array(e.string()))).toSample(),
      }),
      handler: (ctx: IRequestContext<RouterContext<string>>) => {
        const Permissions: Record<string, string[]> = {};

        for (const { scope, options } of ctx.routes) {
          const Names = Permissions[scope] ??= [];
          if (!Names.includes(options.name)) Names.push(options.name);
        }

        return Response.data(Permissions);
      },
    });
  }

  @Get("/me/")
  public me() {
    return new Versioned().add("1.0.0", {
      shape: () => ({
        return: responseValidator(e.object({
          accountId: e.string(),
          expiresAt: e.optional(e.date()),
          policy: OauthPolicyModel.getSchema(),
          scopePipeline: e.array(e.array(e.string())),
        })).toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        if (!ctx.router.state.auth) ctx.router.throw(Status.Unauthorized);

        const Policy = await OauthPolicyModel.findOne({
          role: ctx.router.state.auth.resolvedRole,
        });

        if (!Policy) throw e.error("Policy not found!");

        return Response.data({
          accountId: ctx.router.state.auth.accountId,
          // From the cached auth, so after an early renewal this can lag by
          // up to the cache's lifetime.
          expiresAt: ctx.router.state.auth.collaborator.expiresAt,
          policy: Policy,
          scopePipeline: ctx.router.state.guard.toJSON().scopePipeline,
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
      shape: () => ({
        params: ParamsSchema.toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        // Params Validation
        const Params = await ParamsSchema.validate(ctx.router.params, {
          name: `${route.scope}.params`,
        });

        await OauthPolicyModel.deleteOne(Params.id);

        return Response.true();
      },
    });
  }
}

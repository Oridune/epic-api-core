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
import { Database } from "@Database";

import { AccountInviteModel } from "@Models/accountInvite.ts";
import {
  AccessDaysValidator,
  CollaboratorModel,
} from "@Models/collaborator.ts";
import { UserModel } from "@Models/user.ts";
import { OauthSessionModel } from "@Models/oauthSession.ts";
import { OauthSecretModel } from "@Models/oauthSecret.ts";
import { allowPopulate } from "@Helpers/utils.ts";
import { assertGrantableRole } from "@Helpers/grantableRole.ts";
import { AccountModel } from "@Models/account.ts";

@Controller("/collaborators/", { group: "Account", name: "collaborators" })
export default class CollaboratorsController extends BaseController {
  @Post("/:token/")
  public create(route: IRoute) {
    // Define Params Schema
    const ParamsSchema = e.object({
      token: e.string(),
    });

    return new Versioned().add("1.0.0", {
      shape: () => ({
        params: ParamsSchema.toSample(),
        return: responseValidator(CollaboratorModel.getSchema()).toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        if (!ctx.router.state.auth) ctx.router.throw(Status.Unauthorized);

        // Params Validation
        const Params = await ParamsSchema.validate(ctx.router.params, {
          name: `${route.scope}.params`,
        });

        const Invite = await AccountInviteModel.findOne(Params);

        if (
          !Invite ||
          ![
            ctx.router.state.auth.user.email,
            ctx.router.state.auth.user.username,
            ctx.router.state.auth.user.phone,
          ]
            .filter(Boolean)
            .map(($) => $.toLowerCase())
            .includes(Invite.recipient.toLowerCase())
        ) throw e.error("Invalid or expired invitation token!");

        if (ctx.router.state.auth!.userId === Invite.createdBy.toString()) {
          throw e.error("You cannot consume an invite token by yourself!");
        }

        const CreatedFor = new ObjectId(ctx.router.state.auth!.userId);

        if (
          await CollaboratorModel.exists({
            account: Invite.account,
            createdFor: CreatedFor,
          })
        ) {
          throw e.error("You already have access to this account!");
        }

        return Response.statusCode(Status.Created).data(
          await Database.transaction(async (session) => {
            await AccountInviteModel.deleteOne(Invite._id, { session });

            if (Invite.isCreatedFor) {
              await AccountModel.updateOne({
                _id: Invite.account,
              }, {
                $set: {
                  createdFor: CreatedFor,
                },
              }, { session });
            }
            
            const Collaborator = await CollaboratorModel.create(
              {
                createdBy: Invite.createdBy,
                createdFor: CreatedFor,
                account: Invite.account,
                role: Invite.role,
                isOwned: false,
                isPrimary: false,

                // An invite that carries no period creates a collaborator with
                // no expiry, as before. The host applies its own default after.
                ...(Invite.accessDays !== undefined
                  ? { accessDays: Invite.accessDays }
                  : {}),
                ...(typeof Invite.accessDays === "number"
                  ? {
                    expiresAt: new Date(
                      Date.now() + Invite.accessDays * 86400000,
                    ),
                  }
                  : {}),
              },
              { session },
            );

            await UserModel.updateOne(
              ctx.router.state.auth!.userId,
              {
                $push: {
                  collaborates: Collaborator._id,
                },
              },
              { session },
            );

            if (ctx.router.state.auth?.sessionId) {
              await OauthSessionModel.updateOneOrFail(
                ctx.router.state.auth.sessionId,
                {
                  [`scopes.${Invite.account.toString()}`]:
                    ctx.router.state.scopePipeline.requested,
                },
                { session },
              );
            }

            if (ctx.router.state.auth?.secretId) {
              await OauthSecretModel.updateOneOrFail(
                ctx.router.state.auth.secretId,
                {
                  [`scopes.${Invite.account.toString()}`]:
                    ctx.router.state.scopePipeline.requested,
                },
                { session },
              );
            }

            return Collaborator;
          }),
        );
      },
    });
  }

  @Patch("/:id/", {
    group: "public",
  })
  public update(route: IRoute) {
    // Define Params Schema
    const ParamsSchema = e.object({
      id: e.string(),
    });

    // Define Body Schema
    const BodySchema = e.object({
      role: e.string(),
    });

    return new Versioned().add("1.0.0", {
      shape: () => ({
        params: ParamsSchema.toSample(),
        body: BodySchema.toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        if (!ctx.router.state.auth) ctx.router.throw(Status.Unauthorized);

        // Params Validation
        const Params = await ParamsSchema.validate(ctx.router.params, {
          name: `${route.scope}.params`,
        });

        // Body Validation
        const Body = await BodySchema.validate(
          await ctx.router.request.body.json(),
          { name: `${route.scope}.body` },
        );

        await assertGrantableRole(ctx.router.state, Body.role);

        const CollaboratorId = new ObjectId(Params.id);
        const AccountId = new ObjectId(ctx.router.state.auth.accountId);
        const UserId = new ObjectId(ctx.router.state.auth.userId);

        // Either the account owner or the collaboration creator should be able to update
        await CollaboratorModel.updateOneOrFail(
          ctx.router.state.auth.isAccountOwned
            ? {
              _id: CollaboratorId,
              account: AccountId,
            }
            : {
              _id: CollaboratorId,
              account: AccountId,
              createdBy: UserId,
            },
          Body,
        );

        return Response.true();
      },
    });
  }

  @Post("/:id/renew/", {
    group: "public",
  })
  public renew(route: IRoute) {
    // Define Params Schema
    const ParamsSchema = e.object({
      id: e.string(),
    });

    // Define Body Schema
    const BodySchema = e.object({
      accessDays: AccessDaysValidator(),
    });

    return new Versioned().add("1.0.0", {
      shape: () => ({
        params: ParamsSchema.toSample(),
        body: BodySchema.toSample(),
        return: responseValidator(CollaboratorModel.getSchema()).toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        if (!ctx.router.state.auth) ctx.router.throw(Status.Unauthorized);

        // Params Validation
        const Params = await ParamsSchema.validate(ctx.router.params, {
          name: `${route.scope}.params`,
        });

        // Body Validation
        const Body = await BodySchema.validate(
          ctx.router.request.hasBody
            ? await ctx.router.request.body.json()
            : {},
          { name: `${route.scope}.body` },
        );

        // The same permission that sets a period on an invite, and for the
        // same reason: handing out access that never lapses is privileged.
        if (
          !ctx.router.state.guard.isPermitted("collaboratorExpiry", "override")
        ) {
          throw Response.statusCode(Status.Forbidden)
            .message(
              "You are not allowed to renew access for this collaborator!",
            )
            .data({ code: "access_override_forbidden" });
        }

        const Collaborator = await CollaboratorModel.findOne({
          _id: new ObjectId(Params.id),
          account: new ObjectId(ctx.router.state.auth.accountId),
        });

        if (!Collaborator) {
          throw Response.statusCode(Status.NotFound).message(
            "Collaborator not found!",
          );
        }

        if (
          Collaborator.createdFor.toString() === ctx.router.state.auth.userId
        ) {
          throw Response.statusCode(Status.Forbidden)
            .message("You cannot renew your own access!")
            .data({ code: "renew_self_forbidden" });
        }

        if (Collaborator.isOwned) {
          throw Response.statusCode(Status.BadRequest)
            .message("The account owner's access does not expire!")
            .data({ code: "renew_owner_forbidden" });
        }

        // An omitted period means "the same again", which needs one on record.
        if (
          Body.accessDays === undefined &&
          (Collaborator.accessDays ?? null) === null
        ) {
          throw Response.statusCode(Status.BadRequest)
            .message("This collaborator has no access period to renew!")
            .data({ code: "no_access_period" });
        }

        const AccessDays: number | null = Body.accessDays !== undefined
          ? Body.accessDays
          : Collaborator.accessDays ?? null;

        // Renewing early adds to what is left, it never shortens access.
        const Expires = AccessDays === null ? null : new Date(
          Math.max(Collaborator.expiresAt?.getTime() ?? 0, Date.now()) +
            AccessDays * 86400000,
        );

        await CollaboratorModel.updateOneOrFail(Collaborator._id, {
          accessDays: AccessDays,
          renewedAt: new Date(),
          renewedBy: new ObjectId(ctx.router.state.auth.userId),
          ...(Expires ? { expiresAt: Expires } : {}),

          // Warn again about the new expiry; drop it entirely when permanent.
          $unset: Expires
            ? { expiryWarnedFor: 1 }
            : { expiryWarnedFor: 1, expiresAt: 1 },
        });

        // updateOneOrFail returns modifications, not the document.
        const Updated = await CollaboratorModel.findOne(Collaborator._id);

        return Response.data(Updated!);
      },
    });
  }

  @Patch("/toggle/primary/:id/")
  public togglePrimary(route: IRoute) {
    // Define Params Schema
    const ParamsSchema = e.object({
      id: e.instanceOf(ObjectId, { instantiate: true }),
    });

    return new Versioned().add("1.0.0", {
      shape: () => ({
        params: ParamsSchema.toSample(),
        return: responseValidator().toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        if (!ctx.router.state.auth) ctx.router.throw(Status.Unauthorized);

        // Params Validation
        const Params = await ParamsSchema.validate(ctx.router.params, {
          name: `${route.scope}.params`,
        });

        const UserId = new ObjectId(ctx.router.state.auth.userId);

        await Database.transaction(async (session) => {
          await CollaboratorModel.updateOneOrFail({
            createdFor: UserId,
            isPrimary: true,
          }, {
            isPrimary: false,
          }, { session });

          await CollaboratorModel.updateOneOrFail({
            _id: Params.id,
            createdFor: UserId,
          }, {
            isPrimary: true,
          });
        });

        return Response.true();
      },
    });
  }

  @Patch("/toggle/blocked/:id/:isBlocked/")
  public toggleBlocked(route: IRoute) {
    // Define Params Schema
    const ParamsSchema = e.object({
      id: e.instanceOf(ObjectId, { instantiate: true }),
      isBlocked: e.boolean({ cast: true }),
    });

    return new Versioned().add("1.0.0", {
      shape: () => ({
        params: ParamsSchema.toSample(),
        return: responseValidator().toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        if (!ctx.router.state.auth) ctx.router.throw(Status.Unauthorized);

        // Params Validation
        const Params = await ParamsSchema.validate(ctx.router.params, {
          name: `${route.scope}.params`,
        });

        // Either the account owner or the collaboration creator should be able to block
        await CollaboratorModel.updateOneOrFail(Params.id, {
          isBlocked: Params.isBlocked,
        });

        return Response.true();
      },
    });
  }

  @Get("/:id?/", {
    group: "public",
  })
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
          results: e.array(
            e.object({
              createdFor: e.pick(UserModel.getSchema(), [
                "_id",
                "fname",
                "mname",
                "lname",
                "avatar",
              ]),
            }).extends(e.omit(CollaboratorModel.getSchema(), ["createdFor"])),
          ),
        })).toSample(),
      }),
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

        const CollaboratorsListQuery = CollaboratorModel.search(Query.search)
          .filter({
            ...normalizeFilters(Query.filters),
            ...(Params.id ? { _id: new ObjectId(Params.id) } : {}),
            account: new ObjectId(ctx.router.state.auth.accountId),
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
          .populateOne("createdFor", UserModel, {
            project: {
              fname: 1,
              mname: 1,
              lname: 1,
              avatar: 1,
            },
            disabled: !allowPopulate(/^createdFor.*/, Query.project),
          });

        if (Query.project) CollaboratorsListQuery.project(Query.project);

        return Response.data({
          totalCount: Query.includeTotalCount
            ? await Store.cache(
              ["totalCount", "Collaborator", ctx.router.state.auth.accountId],
              () =>
                CollaboratorModel.countDocuments({
                  account: new ObjectId(ctx.router.state.auth!.accountId),
                }),
              (await Env.number("GLOBAL_PAGINATION_COUNT_TTL")) * 1000,
            )
            : undefined,
          results: await CollaboratorsListQuery,
        });
      },
    });
  }

  @Delete("/:id/", {
    group: "public",
  })
  public delete(route: IRoute) {
    // Define Params Schema
    const ParamsSchema = e.object({
      id: e.instanceOf(ObjectId, { instantiate: true }),
    });

    return Versioned.add("1.0.0", {
      shape: () => ({
        params: ParamsSchema.toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        if (!ctx.router.state.auth) ctx.router.throw(Status.Unauthorized);

        // Params Validation
        const Params = await ParamsSchema.validate(ctx.router.params, {
          name: `${route.scope}.params`,
        });

        const AccountId = new ObjectId(ctx.router.state.auth.accountId);
        const UserId = new ObjectId(ctx.router.state.auth.userId);

        await Database.transaction(async (session) => {
          const collaborator = await CollaboratorModel.findOne({
            _id: Params.id,
            account: AccountId,
          }, { session }).project({
            _id: 1,
            createdBy: 1,
            createdFor: 1,
            isPrimary: 1,
          });

          if (!collaborator) throw new Error("Collaborator id is not correct!");

          if (
            !ctx.router.state.auth!.isAccountOwned &&
            !collaborator.createdBy.equals(UserId) &&
            !collaborator.createdFor.equals(UserId)
          ) {
            throw new Error(
              "You are not authorized to delete this collaborator!",
            );
          }

          // Either the account owner or the collaboration creator should be able to delete
          await CollaboratorModel.deleteOneOrFail(collaborator._id, {
            session,
          });

          if (collaborator.isPrimary) {
            await CollaboratorModel.updateOne(
              { createdFor: collaborator.createdFor },
              { isPrimary: true },
              { session },
            );
          }

          await UserModel.updateOne(
            collaborator.createdFor,
            {
              $pull: {
                collaborates: collaborator._id,
              },
            },
            { session },
          );
        });

        return Response.true();
      },
    });
  }
}

import {
  BaseController,
  Controller,
  Delete,
  Get,
  type IRequestContext,
  type IRoute,
  parseQueryParams,
  Put,
  RequestMethod,
  Response,
  Versioned,
} from "@Core/common/mod.ts";
import { type RouterContext, Status } from "oak";
import e from "validator";
import { Uploads } from "@Lib/uploads/mod.ts";
import { TFileInput, TFileOutput } from "@Models/file.ts";
import OauthController, { TokenPayload } from "@Controllers/oauth.ts";
import { ObjectCannedACL } from "aws-s3";
import { responseValidator } from "@Core/common/validators.ts";

export type SignUploadOptions = {
  allowedContentTypes?: string[] | RegExp;
  minContentLength?: number;
  maxContentLength?: number;
  location?:
    | string
    | ((
      ctx: IRequestContext<RouterContext<string>>,
    ) => string | Promise<string>);
  expiresInMs?: number;
};

// For routes without their own list: any signed-in user may upload there, and
// the file is public. No web pages, SVG or programs.
const DefaultContentTypes =
  /^(image\/(?!svg)[-+.\w]+|video\/[-+.\w]+|audio\/[-+.\w]+|application\/pdf)$/i;
const DefaultMaxContentLength = 200e6;

// The folder a route uploads to.
const resolveLocation = async (
  ctx: IRequestContext<RouterContext<string>>,
  options?: SignUploadOptions,
  query?: Record<string, unknown>,
) => {
  const Location = typeof options?.location === "function"
    ? await options.location(ctx)
    : typeof options?.location === "string"
    ? options.location
    : "/public/";

  const Injection: Record<string, unknown> = {
    ...query,
    ...ctx.router.state.auth,
    // Last: `account` is an id in the path, but the whole account in auth.
    ...ctx.router.params,
  };

  const Resolved = Location.replace(
    /{{\s*([^{}\s]*)\s*}}/g,
    (match, key) => Injection[key] !== undefined ? `${Injection[key]}` : match,
  );

  if (Resolved.split(/[\\/]/).includes("..")) {
    throw new Error("Invalid upload location!");
  }

  return Resolved;
};

@Controller("/uploads/", { group: "System", name: "uploads" })
export default class UploadsController extends BaseController {
  static UploadTokenType = "upload_request";

  @Get("/sign/")
  static sign(route: IRoute, options?: SignUploadOptions) {
    // Define Query Schema
    const QuerySchema = e
      .object({
        name: e.optional(e.string().max(150)),
        alt: e.optional(e.string().max(300)),
        contentType: options?.allowedContentTypes instanceof Array
          ? e.in(options.allowedContentTypes)
          : e
            .string()
            .matches(options?.allowedContentTypes ?? DefaultContentTypes),
        contentLength: e.number({ cast: true }).amount({
          min: options?.minContentLength,
          max: options?.maxContentLength ?? DefaultMaxContentLength,
        }),
      })
      .rest(e.any);

    return Versioned.add("1.0.0", {
      shape: () => ({
        query: QuerySchema.toSample(),
        return: responseValidator(e.object({
          method: e.string(),
          url: e.optional(e.string()),
          getUrl: e.string(),
          expiresInSeconds: e.number(),
          token: e.string(),
        })).toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        // Query Validation
        const Query = await QuerySchema.validate(
          parseQueryParams(ctx.router.request.url.search),
          { name: `${route.scope}.query` },
        );

        const Location = await resolveLocation(ctx, options, Query);

        const { name, alt, contentType, contentLength, ...restQuery } = Query;

        const UploadRequest = await Uploads.signUploadUrl({
          awsS3ACL: ObjectCannedACL.public_read,
          contentType,
          contentLength,
          location: Location,
          // While the address works, the file can still be replaced.
          expiresInMs: options?.expiresInMs ?? 15 * 60_000,
        });

        return Response.data({
          ...UploadRequest,
          token: (
            await OauthController.createToken({
              type: UploadsController.UploadTokenType,
              payload: {
                name,
                url: UploadRequest.getUrl,
                mimeType: contentType,
                sizeInBytes: contentLength,
                alt,
                metadata: {
                  ...restQuery,
                  ...ctx.router.params,
                } as Record<string, string>,
              },
              secret:
                `${ctx.router.state.auth?.accountId}:${ctx.router.state.auth?.userId}`,
              // Longer than the address: some forms send the permit only when
              // they are submitted.
              expiresInSeconds: Math.max(UploadRequest.expiresInSeconds, 3600) +
                30,
            })
          ).token,
        });
      },
    });
  }

  @Get("/")
  @Put("/")
  @Delete("/")
  static upload<T extends TokenPayload>(
    route: IRoute,
    options?: SignUploadOptions,
    onSuccess?: (
      ctx: IRequestContext<RouterContext<string>>,
      file: TFileInput,
      metadata: T,
    ) => Promise<Response | void> | void,
    onDelete?: (
      ctx: IRequestContext<RouterContext<string>>,
      deleteObject: typeof Uploads["deleteObject"],
    ) => Promise<Response | void> | void,
  ) {
    switch (route.options.method) {
      case RequestMethod.GET:
        return UploadsController.sign(route, options);

      case RequestMethod.PUT: {
        // Define Body Schema
        const BodySchema = e
          .object(
            {
              token: e
                .string()
                .custom((ctx) =>
                  OauthController.verifyToken<TFileOutput>({
                    token: ctx.output,
                    type: UploadsController.UploadTokenType,
                    secret: `${ctx.context?.accountId}:${ctx.context?.userId}`,
                  })
                )
                .checkpoint(),
            },
            { allowUnexpectedProps: true },
          )
          .custom(async (ctx) => {
            // The permit may come from another route: this route's own limits
            // hold here too.
            const { mimeType = "", sizeInBytes = 0 } = ctx.output.token;
            const types = options?.allowedContentTypes;

            if (
              types &&
              !(types instanceof Array
                ? types.includes(mimeType)
                : types.test(mimeType))
            ) throw new Error("This file type is not allowed here!");

            if (sizeInBytes > (options?.maxContentLength ?? Infinity)) {
              throw new Error("This file is too large!");
            }

            if (!(await Uploads.objectExists(ctx.output.token.url))) {
              throw new Error(`File is not uploaded yet!`);
            }
          });

        return Versioned.add("1.0.0", {
          shape: () => ({
            body: BodySchema.toSample(),
          }),
          handler: async (ctx: IRequestContext<RouterContext<string>>) => {
            // Body Validation
            const Body = await BodySchema.validate(
              await ctx.router.request.body.json(),
              { name: `${route.scope}.body`, context: ctx.router.state.auth },
            );

            const Upload = {
              createdBy: ctx.router.state.auth?.userId,
              name: Body.token.name,
              url: Body.token.url,
              mimeType: Body.token.mimeType,
              sizeInBytes: Body.token.sizeInBytes,
              alt: Body.token.alt,
            };

            return (
              (await onSuccess?.(ctx, Upload, Body.token.metadata as T)) ??
                Response.data(Upload)
            );
          },
        });
      }

      case RequestMethod.DELETE:
        return Versioned.add("1.0.0", {
          handler: async (ctx: IRequestContext<RouterContext<string>>) => {
            if (typeof onDelete !== "function") {
              ctx.router.throw(
                Status.MethodNotAllowed,
                "This method is not available yet!",
              );
            }

            // The URL comes from the caller: only a file in this route's own
            // folder is deleted, never another record's.
            const location = await resolveLocation(ctx, options);

            return (await onDelete(
              ctx,
              (url, opts) => Uploads.deleteObject(url, { location, ...opts }),
            ) ??
              Response.true());
          },
        });

      default:
        throw new Error("Unsupported upload method!");
    }
  }
}

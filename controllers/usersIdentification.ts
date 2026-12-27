// deno-lint-ignore-file no-explicit-any ban-types
import {
  BaseController,
  Controller,
  Env,
  EnvType,
  Get,
  type IRequestContext,
  Response,
  Store,
  Versioned,
} from "@Core/common/mod.ts";
import { hash } from "ohash";
import { responseValidator } from "@Core/common/validators.ts";
import { getClientIp } from "@Core/middlewares/rateLimiter.ts";
import e from "validator";
import { type RouterContext, Status } from "oak";
import { UserModel, UsernameValidator } from "@Models/user.ts";
import OauthController from "@Controllers/oauth.ts";
import { canSendEmail, sendNotification } from "@Lib/notifications.ts";
import { I18next } from "@I18n";
import verifyHuman from "@Middlewares/verifyHuman.ts";

export enum IdentificationPurpose {
  VERIFICATION = "verification",
  RECOVERY = "recovery",
}

export enum IdentificationMethod {
  EMAIL = "email",
  PHONE = "phone",
  IN_APP = "in-app",
}

@Controller("/users/identification/", {
  group: "User",
  name: "usersIdentification",
})
export default class UsersIdentificationController extends BaseController {
  /** A 6 digit code has 900,000 values. Keep the window short. */
  static ChallengeExpiryInSeconds = parseInt(Env.getSync("IDENTIFICATION_CHALLENGE_EXPIRY_IN_SECONDS", true) ?? "") || 60 * 10;

  /** Wrong codes allowed on a single challenge before it is burnt. */
  static MaxWrongAttempts = parseInt(Env.getSync("IDENTIFICATION_MAX_WRONG_ATTEMPTS", true) ?? "") || 5;

  /** Minimum wait between two codes for the same user. */
  static ResendCooldownInMs = parseInt(Env.getSync("IDENTIFICATION_RESEND_COOLDOWN_IN_MS", true) ?? "") || 60 * 1000;

  static MaxSendsPerHour = parseInt(Env.getSync("IDENTIFICATION_MAX_SENDS_PER_HOUR", true) ?? "") || 5;

  /** Math.random can be predicted from its earlier outputs: never for codes. */
  static generateOTP() {
    return 100000 + crypto.getRandomValues(new Uint32Array(1))[0] % 900000;
  }

  /**
   * Every code costs us an SMS, so limit how often one can be asked for. The
   * hour is part of the key: Store.incr renews the expiry on every hit, so a
   * key without it would never start over.
   */
  static async limitSends(key: string, max: number) {
    const Hour = 60 * 60 * 1000;
    const Sends = await Store.incr(
      `otpSends:${key}:${Math.floor(Date.now() / Hour)}`,
      { expiresInMs: Hour },
    );

    if (Sends > max) {
      throw Response.statusCode(Status.TooManyRequests).message(
        "You have requested too many codes! Please try again later.",
      );
    }
  }

  /** One IPv6 customer owns a whole /64: count the network, not the address. */
  static callerNetwork(ip: string) {
    const Ip = ip.replace(/^::ffff:(?=\d+\.)/i, "");

    if (!Ip.includes(":")) return Ip;

    const [Head, Tail] = Ip.split("::").map((_) =>
      _.split(":").filter(Boolean)
    );

    return (Tail
      ? [
        ...Head,
        ...Array(Math.max(8 - Head.length - Tail.length, 0)).fill("0"),
        ...Tail,
      ]
      : Head).slice(0, 4).join(":");
  }

  /**
   * The server-side half of a challenge. The token alone is a stateless JWT:
   * nothing burns it after use and nothing counts wrong codes, so the code can
   * be brute forced and a used token replayed until it expires.
   */
  static challengeKey(token: string) {
    return `otpChallenge:${hash(token)}`;
  }

  /** Email has limits and a current code of its own, so it never affects SMS. */
  static userKey(
    purpose: string,
    userId: unknown,
    method?: IdentificationMethod | null,
  ) {
    return `${purpose}:${userId}` +
      (method === IdentificationMethod.EMAIL ? ":email" : "");
  }

  static async sign(
    purpose: IdentificationPurpose | (string & {}),
    method?: IdentificationMethod | null,
    payload?: Record<string, any>,
    /** Where the code goes. Kept here: anyone can read what is in a token. */
    target?: string,
  ) {
    const OTP = UsersIdentificationController.generateOTP();
    const ExpiresInMs = UsersIdentificationController
      .ChallengeExpiryInSeconds * 1000;

    const Token = (
      await OauthController.createToken({
        type: (method ?? "direct") + "_identification_" + purpose,
        payload: {
          challengeId: crypto.randomUUID(),
          method,
          ...payload,
        },
        secret: OTP.toString(),
        expiresInSeconds:
          UsersIdentificationController.ChallengeExpiryInSeconds,
      })
    ).token;

    const Key = UsersIdentificationController.challengeKey(Token);

    await Store.set(Key, target ?? 1, { expiresInMs: ExpiresInMs });

    if (typeof payload?.userId === "string") {
      const CurrentKey = `otpCurrentChallenge:${
        UsersIdentificationController.userKey(purpose, payload.userId, method)
      }`;
      const Previous = await Store.get<string>(CurrentKey);

      // Requesting a new code cancels the previous one.
      if (Previous) await Store.del(Previous);

      await Store.set(CurrentKey, Key, { expiresInMs: ExpiresInMs });
    }

    return { token: Token, otp: OTP };
  }

  static async verify<T extends object>(
    token: string,
    code: string | number,
    purpose: IdentificationPurpose,
    method?: IdentificationMethod | null,
  ) {
    const Key = UsersIdentificationController.challengeKey(token);
    const Expired =
      "This code has expired, has already been used, or was cancelled by a newer one! Please request a new code.";
    const Expiry = {
      expiresInMs: UsersIdentificationController.ChallengeExpiryInSeconds *
        1000,
    };

    const Stored = await Store.get<string | number>(Key);

    if (!Stored) throw new Error(Expired);

    // Counted before the check: guesses sent together must not all see a fresh
    // challenge. The counter is left to expire, or a late guess starts at 1.
    if (
      await Store.incr(`${Key}:attempts`, Expiry) >
        UsersIdentificationController.MaxWrongAttempts
    ) {
      await Store.del(Key);

      throw new Error(Expired);
    }

    const Payload = await OauthController.verifyToken<
      T & {
        challengeId: string;
        method?: IdentificationMethod | null;
      }
    >({
      type: (method ?? "direct") + "_identification_" + purpose,
      token,
      secret: code.toString(),
    });

    // A code is single use, also for two requests at once.
    if (await Store.incr(`${Key}:used`, Expiry) > 1) throw new Error(Expired);

    await Store.del(Key);

    return {
      ...Payload,
      target: typeof Stored === "string" ? Stored : undefined,
    };
  }

  static async request(
    purpose: IdentificationPurpose | (string & {}),
    method: IdentificationMethod,
    userFilter: Parameters<(typeof UserModel)["findOne"]>[0],
    metadata?: Record<string, any>,
    language?: string,
    ip?: string,
  ) {
    const IsEmail = method === IdentificationMethod.EMAIL;

    if (IsEmail && !(await canSendEmail())) {
      throw new Error("Email notification provider not available yet!");
    }

    const User = await UserModel.findOne(userFilter).project({
      _id: 1,
      [method]: 1,
      ...(IsEmail && { username: 1, isBlocked: 1, deletionAt: 1 }),
    });

    if (!User) throw new Error(`User not found!`);

    // Triggers reads the email from our receivers endpoint, which leaves these
    // users out (helpers/notificationReceivers.ts): the code would never arrive.
    if (
      IsEmail &&
      (!User.email || User.isBlocked || User.deletionAt ||
        User.username === "root")
    ) throw new Error("Email codes are not available for this user!");

    const UserKey = UsersIdentificationController.userKey(
      purpose,
      User._id,
      method,
    );

    // Every code costs us a message, so limit how often one can be asked for.
    const CooldownKey = `otpCooldown:${UserKey}`;
    const CooldownAt = await Store.timestamp(CooldownKey);

    if (typeof CooldownAt === "number") {
      throw Response.statusCode(Status.TooManyRequests).message(
        "Please wait before requesting another code!",
        {
          retryAfterSeconds: Math.max(
            Math.ceil(
              (CooldownAt + UsersIdentificationController.ResendCooldownInMs -
                Date.now()) / 1000,
            ),
            1,
          ),
        },
      );
    }

    const { MaxSendsPerHour } = UsersIdentificationController;

    // First the caller, then the user: a stranger must not use up the codes
    // that someone else may ask for.
    if (ip) {
      await UsersIdentificationController.limitSends(
        `${UserKey}:${UsersIdentificationController.callerNetwork(ip)}`,
        MaxSendsPerHour,
      );
    }

    await UsersIdentificationController.limitSends(
      UserKey,
      MaxSendsPerHour * 2,
    );

    await Store.set(CooldownKey, 1, {
      expiresInMs: UsersIdentificationController.ResendCooldownInMs,
    });

    const Challenge = await UsersIdentificationController.sign(
      purpose,
      method,
      { userId: User._id.toString(), ...metadata },
      User[method as "email" | "phone"],
    );

    if (!Env.is(EnvType.TEST)) {
      const t = I18next.translator(language);

      const body = t(`Please use this code to verify your account {{otp}}`, {
        otp: Challenge.otp,
      });

      // The code is the point of the request: if it cannot be sent, the
      // request fails.
      await sendNotification({
        ...(IsEmail
          ? {
            users: [User._id],
            email: { title: t("Your verification code"), body },
          }
          : { phones: [User.phone!], sms: { body } }),
        critical: true,
      });

      // await Notify.sendWithNovu({
      //   subscriberId: User._id.toString(),
      //   [method]: User[method as "email" | "phone"],
      //   template: method + "-identification-otp",
      //   payload: {
      //     otp: Challenge.otp,
      //   },
      // });
    }

    return Challenge;
  }

  @Get("/methods/me/")
  public methods() {
    return new Versioned().add("1.0.0", {
      shape: () => ({
        return: responseValidator(e.object({
          availableMethods: e.array(e.object({
            type: e.in(Object.values(IdentificationMethod)),
            value: e.string(),
            verified: e.boolean(),
          })),
        })).toSample(),
      }),
      handler: (ctx: IRequestContext<RouterContext<string>>) => {
        if (!ctx.router.state.auth) ctx.router.throw(Status.Unauthorized);

        return Response.data({
          availableMethods: [
            {
              type: IdentificationMethod.EMAIL,
              value: ctx.router.state.auth.user.email,
              verified: ctx.router.state.auth.user.isEmailVerified,
            },
            {
              type: IdentificationMethod.PHONE,
              value: ctx.router.state.auth.user.phone,
              verified: ctx.router.state.auth.user.isPhoneVerified,
            },
          ],
        });
      },
    });
  }

  @Get("/methods/:username/", {
    middlewares: () => [
      verifyHuman({ required: true, action: "identificationMethods" }),
    ],
  })
  public publicMethods() {
    // Define Params Schema
    const ParamsSchema = e.object({
      username: UsernameValidator(),
    });

    return new Versioned().add("1.0.0", {
      shape: () => ({
        params: ParamsSchema.toSample(),
        return: responseValidator(e.object({
          availableMethods: e.array(e.object({
            type: e.in(Object.values(IdentificationMethod)),
            maskedValue: e.string(),
            verified: e.boolean(),
          })),
        })).toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        // Params Validation
        const Params = await ParamsSchema.validate(ctx.router.params, {
          name: "usersRecoveries.params",
        });

        const User = await UserModel.findOne(Params).project({
          email: 1,
          isEmailVerified: 1,
          phone: 1,
          isPhoneVerified: 1,
        });

        if (User) {
          return Response.data({
            availableMethods: [
              {
                type: IdentificationMethod.EMAIL,
                // Must fit every address: replace() returns the text as it is
                // when nothing matches.
                maskedValue: User.email?.replace(/^(.{1,2}).*@/, "$1***@"),
                verified: User.isEmailVerified,
              },
              {
                type: IdentificationMethod.PHONE,
                maskedValue: User.phone?.replace(
                  /^(\+)\w+(\w{3})$/,
                  "$1*********$2",
                ),
                verified: User.isPhoneVerified,
              },
            ].filter((_) => !!_.maskedValue),
          });
        } else e.error("User not found!");
      },
    });
  }

  @Get("/:purpose/:username/:method/", {
    middlewares: () => [
      verifyHuman({
        required: true,
        // `recovery` or `verification`.
        action: (ctx) => ctx.params.purpose,
      }),
    ],
  })
  public request() {
    // Define Params Schema
    const ParamsSchema = e.object({
      purpose: e.in(Object.values(IdentificationPurpose)),
      username: UsernameValidator(),
      method: e.in(Object.values(IdentificationMethod)),
    });

    return new Versioned().add("1.0.0", {
      shape: () => ({
        params: ParamsSchema.toSample(),
        return: responseValidator(e.object({
          token: e.string(),
          otp: e.optional(e.number()),
        })).toSample(),
      }),
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        // Params Validation
        const Params = await ParamsSchema.validate(ctx.router.params, {
          name: "usersIdentifications.params",
        });

        const Challenge = await UsersIdentificationController.request(
          Params.purpose,
          Params.method,
          { username: Params.username },
          {},
          ctx.router.lang,
          getClientIp(ctx.router),
        );

        return Response.data({
          token: Challenge.token,
          otp: Env.is(EnvType.TEST) ? Challenge.otp : undefined,
        });
      },
    });
  }
}

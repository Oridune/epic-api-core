// deno-lint-ignore-file no-explicit-any
import "../index.d.ts";

import nodeAssert from "node:assert/strict";
import { ObjectId } from "mongo";
import { Env } from "@Core/common/env.ts";

// How a failed notification reaches the operation that raised it: the OTP SMS
// is critical and fails its request; the wallet transfer notice is logged and
// never does. Pinned before the modules below read it: no env file, no
// network, no database.
Env.configuration = {
  ENV_TYPE: "test",
  DISPLAY_NAME: "Test",
  ENCRYPTION_KEY: "test-encryption-key",
  STORE_TYPE: "map",
  NOTIFY_API_KEY: "qa-dummy",
  NOTIFY_HOST: "http://notify.qa.invalid",
  NOTIFY_APP_ID: "app",
};

// Models load before controllers in the app, and the oauth app model reads an
// enum back out of this controller. Keep that order here too.
await import("@Models/oauthApp.ts");

const {
  default: UsersIdentificationController,
  IdentificationPurpose,
  IdentificationMethod,
} = await import("@Controllers/usersIdentification.ts");
const { Events } = await import("@Core/common/mod.ts");
const { I18next } = await import("@I18n");
const { UserModel } = await import("@Models/user.ts");
const { EpicSDK: notify } = await import("notify");
const { default: registerActivityEvents } = await import(
  "@Jobs/activityEvents.ts"
);

const equal = (actual: unknown, expected: unknown) =>
  nodeAssert.deepStrictEqual(actual, expected);

/**
 * Runs `fn` as the API runs outside the test environment (the callers skip
 * their sends under ENV_TYPE=test), with the Notify client and the user model
 * stubbed. `refuse` makes the provider reject every send.
 */
const simulate = async (
  refuse: boolean,
  user: Record<string, unknown>,
  fn: (log: { sends: any[]; errors: string[] }) => Promise<void>,
) => {
  const log = { sends: [] as any[], errors: [] as string[] };
  const original = {
    trigger: notify.triggers.trigger,
    findOne: UserModel.findOne,
    find: UserModel.find,
    translator: I18next.translator,
    error: console.error,
  };

  (notify.triggers as any).trigger = (data: any) => {
    log.sends.push(data.body);
    return {
      raw: refuse
        ? Promise.reject(new Error("provider refused"))
        : Promise.resolve({}),
    };
  };
  (UserModel as any).findOne = () => ({ project: () => Promise.resolve(user) });
  (UserModel as any).find = () => ({ project: () => Promise.resolve([user]) });
  // The real translator needs the locales loaded by a booted app.
  (I18next as any).translator =
    () => (text: string, vars: Record<string, unknown> = {}) =>
      text.replace(/{{\s*(\w+)\s*}}/g, (_match, key) => String(vars[key]));
  console.error = (...args: unknown[]) => log.errors.push(args.join(" "));
  Deno.env.set("ENV_TYPE", "development");

  try {
    await fn(log);
  } finally {
    Deno.env.set("ENV_TYPE", "test");
    (notify.triggers as any).trigger = original.trigger;
    (UserModel as any).findOne = original.findOne;
    (UserModel as any).find = original.find;
    (I18next as any).translator = original.translator;
    console.error = original.error;
  }
};

const requestOtp = (user: { _id: ObjectId }) =>
  UsersIdentificationController.request(
    IdentificationPurpose.VERIFICATION,
    IdentificationMethod.PHONE,
    { _id: user._id },
  );

// --- critical: an OTP that is not sent fails its request ------------------------

Deno.test("OTP request: the SMS goes to the user's phone and the challenge is returned", async () => {
  const user = { _id: new ObjectId(), phone: "+218910000001" };

  await simulate(false, user, async (log) => {
    const challenge = await requestOtp(user);

    nodeAssert.equal(typeof challenge.token, "string");
    equal(log.sends.map((body) => body.recipient), [{
      contacts: [user.phone],
    }]);
    nodeAssert.match(log.sends[0].messages[0].sms.body, /\d{4,}$/);
    equal(log.errors, []);
  });
});

Deno.test("OTP request: a refused SMS fails the request", async () => {
  const user = { _id: new ObjectId(), phone: "+218910000002" };

  await simulate(true, user, async (log) => {
    await nodeAssert.rejects(requestOtp(user), /provider refused/);
    equal(log.sends.length, 1);
  });
});

const requestEmailOtp = (user: { _id: ObjectId }) =>
  UsersIdentificationController.request(
    IdentificationPurpose.VERIFICATION,
    IdentificationMethod.EMAIL,
    { _id: user._id },
  );

Deno.test("OTP request: the email goes to the user through Triggers", async () => {
  const user = { _id: new ObjectId(), email: "jane@x.ly" };
  const { ThunderSDK } = await import("triggers");
  const { send } = ThunderSDK.notifications;
  const configuration = Env.configuration;
  const sent: any[] = [];

  Env.configuration = {
    ...configuration,
    NOTIFICATIONS_PROVIDER: "triggers",
    TRIGGERS_HOST: "http://triggers.qa.invalid",
    TRIGGERS_API_KEY: "qa-dummy",
    TRIGGERS_WORKSPACE_ID: "6b1059373e5776be1f4fdcb2",
  };
  (ThunderSDK.notifications as any).send = ({ body }: any) => {
    sent.push(body);
    return Promise.resolve({ _id: "t1" });
  };

  try {
    await simulate(false, user, async (log) => {
      const { otp } = await requestEmailOtp(user);

      equal(log.sends, []);
      equal(sent.length, 1);
      // No receiverProvider: Triggers uses the primary one, as for in-app.
      equal(sent[0].receiverProvider, undefined);
      equal(sent[0].receiverFilters, { _id: { $in: [user._id.toString()] } });
      equal(Object.keys(sent[0].providers), ["email"]);
      nodeAssert.ok(sent[0].providers.email.title);
      nodeAssert.match(sent[0].providers.email.body, new RegExp(`${otp}$`));
    });

    // The receivers endpoint leaves these out: fail instead of never arriving.
    for (
      const extra of [
        { email: undefined },
        { isBlocked: true },
        { deletionAt: new Date() },
        { username: "root" },
      ]
    ) {
      const other = { ...user, _id: new ObjectId(), ...extra };

      await simulate(false, other, async () => {
        await nodeAssert.rejects(requestEmailOtp(other), /not available for/);
      });
    }
    equal(sent.length, 1);
  } finally {
    (ThunderSDK.notifications as any).send = send;
    Env.configuration = configuration;
  }
});

Deno.test("OTP request: email is refused under Notify, and SMS is unaffected", async () => {
  const user = {
    _id: new ObjectId(),
    email: "jane@x.ly",
    phone: "+218910000003",
  };

  await simulate(false, user, async (log) => {
    await nodeAssert.rejects(requestEmailOtp(user), /not available yet/);
    equal(log.sends, []);

    // The refusal costs nothing: an SMS code can be asked for straight away.
    await requestOtp(user);
    equal(log.sends.length, 1);
  });
});

// --- not critical: logged, never thrown ---------------------------------------------

registerActivityEvents();

const receiver = { _id: new ObjectId(), fcmDeviceTokens: ["token-1"] };

const transferred = () =>
  Events.dispatchRequestEvent("wallet.transfer", {
    detail: {
      ctx: {},
      res: {
        getBody: () => ({
          data: {
            transaction: {
              _id: new ObjectId(),
              reference: "TXN-1",
              type: "transfer",
              currency: "lyd",
              amount: 25,
              fromName: "Sender",
              to: new ObjectId(),
              receiver: receiver._id,
            },
          },
        }),
      },
    },
  });

Deno.test("wallet transfer: the receiver gets one in-app item and one push", async () => {
  await simulate(false, receiver, async (log) => {
    await transferred();

    equal(log.sends.length, 1);
    equal(log.sends[0].recipient, {
      sseTarget: { group: "app", reference: receiver._id.toString() },
      targets: ["token-1"],
    });
    equal(
      log.sends[0].messages.map((message: any) => message.channel),
      ["sse", "push"],
    );
    equal(log.errors, []);
  });
});

Deno.test("wallet transfer: a refused notice is logged and nothing is thrown", async () => {
  await simulate(true, receiver, async (log) => {
    equal(await transferred(), true);

    equal(log.sends.length, 1);
    equal(log.errors, ["[notifications] send failed: provider refused"]);
  });
});

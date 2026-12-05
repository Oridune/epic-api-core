// deno-lint-ignore-file no-explicit-any
import nodeAssert from "node:assert/strict";
import { Env } from "@Core/common/env.ts";

// Pinned before the modules below read it: no env file, no network, no DB.
Env.configuration = {
  ENV_TYPE: "test",
  NOTIFY_API_KEY: "qa-dummy",
  NOTIFY_HOST: "http://notify.qa.invalid",
  NOTIFY_APP_ID: "app",
};

const { sendNotification } = await import("../lib/notifications.ts");
const { buildNotifyTriggers } = await import(
  "../lib/notifications/notify.ts"
);
const { EpicSDK: notify } = await import("notify");
const { UserModel } = await import(
  "@Models/user.ts"
);

const equal = (actual: unknown, expected: unknown) =>
  nodeAssert.deepStrictEqual(actual, expected);

const A = "64b7f0c2a1b2c3d4e5f60718";
const B = "64b7f0c2a1b2c3d4e5f60719";

const inApp = { title: "Raw title", body: "b", metadata: { k: "v", n: [1] } };
const push = { title: "Translated", body: "b", metadata: { k: "v" } };
const sms = { body: "code 1234" };

// --- buildNotifyTriggers ---------------------------------------------------

Deno.test("builder: in-app only, one trigger per user", () => {
  equal(buildNotifyTriggers({ inApp }, [{ _id: A }, { _id: B }], "app"), [
    {
      recipient: { sseTarget: { group: "app", reference: A } },
      messages: [{ channel: "sse", sse: inApp }],
    },
    {
      recipient: { sseTarget: { group: "app", reference: B } },
      messages: [{ channel: "sse", sse: inApp }],
    },
  ]);
});

Deno.test("builder: in-app skipped without an app id", () => {
  equal(buildNotifyTriggers({ inApp }, [{ _id: A }]), []);
});

Deno.test("builder: push skipped for a user without tokens, bad tokens dropped", () => {
  equal(
    buildNotifyTriggers(
      { inApp, push },
      [{ _id: A, fcmDeviceTokens: [] }, {
        _id: B,
        fcmDeviceTokens: ["t1", "", 5, "t2"],
      }],
      "app",
    ),
    [
      {
        recipient: { sseTarget: { group: "app", reference: A } },
        messages: [{ channel: "sse", sse: inApp }],
      },
      {
        recipient: {
          sseTarget: { group: "app", reference: B },
          targets: ["t1", "t2"],
        },
        messages: [{ channel: "sse", sse: inApp }, {
          channel: "push",
          push,
        }],
      },
    ],
  );
  equal(buildNotifyTriggers({ push }, [{ _id: A }], "app"), []);
});

Deno.test("builder: SMS to a user's phone, skipped without one", () => {
  equal(
    buildNotifyTriggers({ users: [A, B], sms }, [
      { _id: A, phone: "+218910000001" },
      { _id: B },
    ]),
    [{
      recipient: { contacts: ["+218910000001"] },
      messages: [{ channel: "sms", sms }],
    }],
  );
});

Deno.test("builder: SMS to phones that are not users", () => {
  const phones = ["+218910000001", "+218920000002"];
  equal(buildNotifyTriggers({ phones, sms }, []), [{
    recipient: { contacts: phones },
    messages: [{ channel: "sms", sms }],
  }]);
  equal(buildNotifyTriggers({ phones, push }, []), []);
});

Deno.test("builder: all channels in one trigger, per-channel content kept", () => {
  equal(
    buildNotifyTriggers(
      { inApp, push, sms },
      [{ _id: A, phone: "+218910000001", fcmDeviceTokens: ["t"] }],
      "app",
    ),
    [{
      recipient: {
        sseTarget: { group: "app", reference: A },
        targets: ["t"],
        contacts: ["+218910000001"],
      },
      messages: [
        { channel: "sse", sse: inApp },
        { channel: "push", push },
        { channel: "sms", sms },
      ],
    }],
  );
});

Deno.test("builder: nothing when nothing applies", () => {
  equal(buildNotifyTriggers({}, [{ _id: A }], "app"), []);
  equal(buildNotifyTriggers({ push, sms }, [{ _id: A }], "app"), []);
});

// --- sendNotification, with the Notify client and the user lookup stubbed ----

const withStubs = async (
  options: {
    users?: any[];
    fail?: (body: any) => boolean;
    env?: Record<string, string>;
  },
  fn: (calls: any[], lookups: any[], errors: unknown[][]) => Promise<void>,
) => {
  const calls: any[] = [];
  const lookups: any[] = [];
  const errors: unknown[][] = [];
  const original = {
    trigger: notify.triggers.trigger,
    find: UserModel.find,
    error: console.error,
  };
  const config = Env.configuration!;
  Object.assign(config, options.env ?? {});

  (notify.triggers as any).trigger = (data: any) => {
    calls.push(data);
    return {
      raw: options.fail?.(data.body)
        ? Promise.reject(new Error("notify down"))
        : Promise.resolve({}),
    };
  };
  (UserModel as any).find = (filter: any) => ({
    project: (projection: any) => {
      lookups.push({ filter, projection });
      return Promise.resolve(options.users ?? []);
    },
  });
  console.error = (...args: unknown[]) => errors.push(args);

  try {
    await fn(calls, lookups, errors);
  } finally {
    (notify.triggers as any).trigger = original.trigger;
    (UserModel as any).find = original.find;
    console.error = original.error;
    for (const key of Object.keys(options.env ?? {})) delete config[key];
  }
};

Deno.test("send: NOTIFICATIONS_DISABLED sends nothing and reads nothing", async () => {
  await withStubs(
    { env: { NOTIFICATIONS_DISABLED: "true" } },
    async (calls, lookups) => {
      await sendNotification({ users: [A], push, critical: true });
      await sendNotification({ phones: ["+1"], sms, critical: true });
      equal(calls, []);
      equal(lookups, []);
    },
  );
});

Deno.test("send: in-app needs no user lookup", async () => {
  await withStubs({}, async (calls, lookups) => {
    await sendNotification({ users: [A, A], inApp });
    equal(lookups, []);
    equal(calls.map((call) => call.body.recipient.sseTarget.reference), [A]);
  });
});

Deno.test("send: one projected lookup, ignore list applied", async () => {
  await withStubs({
    env: { NOTIFY_IGNORE_LIST: `${A}, 000000000000000000000000` },
    users: [{ _id: B, phone: "+218910000002", fcmDeviceTokens: ["t"] }],
  }, async (calls, lookups) => {
    await sendNotification({ users: [A, B], push, sms });
    equal(lookups.length, 1);
    equal(lookups[0].projection, { _id: 1, phone: 1, fcmDeviceTokens: 1 });
    equal(lookups[0].filter._id.$in.map(String), [B]);
    equal(calls, [{
      body: {
        recipient: { targets: ["t"], contacts: ["+218910000002"] },
        messages: [{ channel: "push", push }, { channel: "sms", sms }],
      },
      axiosConfig: { timeout: 10_000 },
    }]);
  });
});

Deno.test("send: phones go out as one SMS trigger", async () => {
  await withStubs({}, async (calls, lookups) => {
    await sendNotification({ phones: ["+1", "+2"], sms });
    equal(lookups, []);
    equal(calls, [{
      body: {
        recipient: { contacts: ["+1", "+2"] },
        messages: [{ channel: "sms", sms }],
      },
      axiosConfig: { timeout: 10_000 },
    }]);
  });
});

Deno.test("send: every Notify send has a timeout, 10 s unless the caller sets one", async () => {
  await withStubs({}, async (calls) => {
    await sendNotification({ phones: ["+1"], sms, critical: true });
    await sendNotification({ users: [A], inApp });
    await sendNotification({ phones: ["+1"], sms, timeoutMs: 3000 });
    equal(calls.map((call) => call.axiosConfig), [
      { timeout: 10_000 },
      { timeout: 10_000 },
      { timeout: 3000 },
    ]);
  });
});

Deno.test("send: a failed user is logged, the next still sent, resolves", async () => {
  await withStubs({
    fail: (body) => body.recipient.sseTarget?.reference === A,
  }, async (calls, _lookups, errors) => {
    await sendNotification({ users: [A, B], inApp });
    equal(calls.length, 2);
    equal(errors.length, 1);
    equal(errors[0][1], "notify down");
  });
});

Deno.test("send: critical rejects, after trying everyone", async () => {
  await withStubs({
    fail: (body) => body.recipient.sseTarget?.reference === A,
  }, async (calls, _lookups, errors) => {
    await nodeAssert.rejects(
      sendNotification({ users: [A, B], inApp, critical: true }),
      /notify down/,
    );
    equal(calls.length, 2);
    equal(errors, []);
  });
});

Deno.test("send: a failed lookup is swallowed, or rejects when critical", async () => {
  await withStubs({}, async (calls, _lookups, errors) => {
    (UserModel as any).find = () => ({
      project: () => Promise.reject(new Error("db down")),
    });
    await sendNotification({ users: [A], push });
    equal(errors.length, 1);
    await nodeAssert.rejects(
      sendNotification({ users: [A], push, critical: true }),
      /db down/,
    );
    equal(calls, []);
  });
});

Deno.test("send: every send reads its settings through Env, and no Triggers key", async () => {
  await withStubs({}, async (calls) => {
    const original = Env.get;
    const reads: string[] = [];
    (Env as any).get = (key: string, silent?: true) => {
      reads.push(key);
      return original.call(Env, key, silent as true);
    };
    try {
      await sendNotification({ users: [A], inApp });
      await sendNotification({ users: [B], inApp });
    } finally {
      (Env as any).get = original;
    }
    equal(calls.length, 2);
    equal(reads.sort(), [
      "NOTIFICATIONS_DISABLED",
      "NOTIFICATIONS_DISABLED",
      "NOTIFICATIONS_PROVIDER",
      "NOTIFICATIONS_PROVIDER",
      "NOTIFY_APP_ID",
      "NOTIFY_APP_ID",
      "NOTIFY_IGNORE_LIST",
      "NOTIFY_IGNORE_LIST",
    ]);
  });
});

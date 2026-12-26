// deno-lint-ignore-file no-explicit-any
import nodeAssert from "node:assert/strict";
import { Env } from "@Core/common/env.ts";

// Pinned before the modules below read it: no env file, no network, no DB.
const KEY = "tr-secret-api-key-0123456789";
const BASE = {
  ENV_TYPE: "test",
  NOTIFY_API_KEY: "qa-dummy",
  NOTIFY_HOST: "http://notify.qa.invalid",
  NOTIFY_APP_ID: "app",
};
const CONNECTION = {
  TRIGGERS_HOST: "http://triggers.qa.invalid",
  TRIGGERS_API_KEY: KEY,
  TRIGGERS_WORKSPACE_ID: "6b1059373e5776be1f4fdcb2",
  TRIGGERS_CONTACTS_RECEIVER_PROVIDER_ID: "contacts-provider",
};
Env.configuration = { ...BASE };

const { sendNotification } = await import("../lib/notifications.ts");
const {
  buildTriggersSends,
  escapeTemplate,
  triggersFailure,
  triggersRetryDelay,
  triggersRuntime,
} = await import("../lib/notifications/triggers.ts");
const { EpicSDK: notify } = await import("notify");
const { ThunderSDK } = await import("triggers");
const { UserModel } = await import(
  "@Models/user.ts"
);

const equal = (actual: unknown, expected: unknown) =>
  nodeAssert.deepStrictEqual(actual, expected);

const A = "64b7f0c2a1b2c3d4e5f60718";
const B = "64b7f0c2a1b2c3d4e5f60719";
const Uuid = /^[0-9a-f-]{36}$/;

const inApp = {
  title: "In-app",
  body: "b",
  imageUrl: "https://img",
  metadata: { k: "v", n: [1] },
};
const push = {
  title: "Push",
  body: "b",
  imageUrl: "https://img",
  priority: 10,
  metadata: { k: "v" },
};
const sms = { body: "code 1234" };
const email = { title: "Your code", body: "code 1234" };

const axiosError = (
  status?: number,
  data?: unknown,
  headers: Record<string, string> = {},
) => ({
  isAxiosError: true,
  message: status ? `Request failed with status code ${status}` : "timeout",
  code: status ? "ERR_BAD_RESPONSE" : "ECONNABORTED",
  config: { headers: { "x-api-key": KEY } },
  ...(status ? { response: { status, data, headers } } : {}),
});

// --- buildTriggersSends ---------------------------------------------------------

Deno.test("build: users push + in-app, per-channel content kept, no context", () => {
  equal(buildTriggersSends({ users: [A, B], push, inApp }), [{
    receiverFilters: { _id: { $in: [A, B] } },
    providers: { push, "in-app": inApp },
  }]);
});

Deno.test("build: only the channels on the notification, SMS for users", () => {
  equal(buildTriggersSends({ users: [A], sms }), [{
    receiverFilters: { _id: { $in: [A] } },
    providers: { sms },
  }]);
});

Deno.test("build: phones with the contacts provider, nothing without it", () => {
  const phones = ["+218910000001", "+218910000001", "+218920000002"];
  equal(buildTriggersSends({ phones, sms }, "c"), [{
    receiverProvider: "c",
    receiverFilters: { phone: { $in: ["+218910000001", "+218920000002"] } },
    providers: { sms },
  }]);
  equal(buildTriggersSends({ phones, sms }), []);
  equal(buildTriggersSends({ phones, push }, "c"), []);
});

Deno.test("build: email goes to users through the primary receiver source", () => {
  equal(buildTriggersSends({ users: [A], email }), [{
    receiverFilters: { _id: { $in: [A] } },
    providers: { email },
  }]);
});

Deno.test("build: users and phones in one notification, users first", () => {
  equal(buildTriggersSends({ users: [A], phones: ["+1"], sms, push }, "c"), [{
    receiverFilters: { _id: { $in: [A] } },
    providers: { sms, push },
  }, {
    receiverProvider: "c",
    receiverFilters: { phone: { $in: ["+1"] } },
    providers: { sms },
  }]);
});

Deno.test("build: nothing to send", () => {
  equal(buildTriggersSends({ users: [A] }), []);
  equal(buildTriggersSends({ users: [], inApp }), []);
});

Deno.test("build: chunks of 50 ids and 50 phones", () => {
  const ids = Array.from(
    { length: 120 },
    (_, i) => i.toString(16).padStart(24, "0"),
  );
  const sends = buildTriggersSends({ users: ids, inApp });
  equal(
    sends.map((send) => (send.receiverFilters as any)._id.$in.length),
    [50, 50, 20],
  );
  equal(sends.flatMap((send) => (send.receiverFilters as any)._id.$in), ids);

  const phones = Array.from({ length: 51 }, (_, i) => `+2189100${i}`);
  equal(
    buildTriggersSends({ phones, sms }, "c")
      .map((send) => (send.receiverFilters as any).phone.$in.length),
    [50, 1],
  );
});

Deno.test("build: titles and bodies escaped, metadata untouched", () => {
  const [send] = buildTriggersSends({
    users: [A],
    sms: { body: "sms {{x}}" },
    push: { title: "{{a}}", body: "p", metadata: { m: "{{m}}" } },
    inApp: { title: "t", body: "{{{b}}}", metadata: { m: "{{m}}" } },
  });
  equal(send.providers, {
    sms: { body: "sms \\{{x}}" },
    push: { title: "\\{{a}}", body: "p", metadata: { m: "{{m}}" } },
    "in-app": { title: "t", body: "\\{{{b}}}", metadata: { m: "{{m}}" } },
  });
});

// --- escapeTemplate --------------------------------------------------------------

Deno.test("escape: mustaches print literally, plain strings unchanged", () => {
  equal(escapeTemplate("plain text } { }}"), "plain text } { }}");
  equal(escapeTemplate(""), "");
  equal(escapeTemplate("hi {{name}}"), "hi \\{{name}}");
  equal(escapeTemplate("{{{html}}}"), "\\{{{html}}}");
  equal(escapeTemplate("{{{{raw}}}}"), "\\{{\\{{raw}}}}");
  // Already escaped input is text too: its backslash is kept and the
  // mustache still prints literally (Handlebars: `\\{{!}}` prints `\`).
  equal(escapeTemplate("a \\{{b}}"), "a \\\\{{!}}\\{{b}}");
  equal(escapeTemplate("a \\\\{{b}}"), "a \\\\\\{{!}}\\{{b}}");
  equal(escapeTemplate("path\\to"), "path\\to");
});

// --- retry decision and failure ----------------------------------------------------

Deno.test("retry: only 429, 5xx and network errors; Retry-After seconds capped at 5 s", () => {
  equal(triggersRetryDelay(axiosError(429)), 500);
  equal(triggersRetryDelay(axiosError(429, {}, { "retry-after": "2" })), 2000);
  equal(triggersRetryDelay(axiosError(429, {}, { "retry-after": "60" })), 5000);
  equal(
    triggersRetryDelay(axiosError(429, {}, { "retry-after": "soon" })),
    500,
  );
  equal(triggersRetryDelay(axiosError(500)), 500);
  equal(triggersRetryDelay(axiosError(503)), 500);
  equal(triggersRetryDelay(axiosError()), 500);
  for (const status of [400, 401, 402, 403, 404, 409]) {
    equal(triggersRetryDelay(axiosError(status)), undefined);
  }
  equal(triggersRetryDelay(new Error("Axios not initialized!")), undefined);
});

Deno.test("failure: status, code and first message only, never the API key", () => {
  const failure = triggersFailure(
    axiosError(403, {
      code: "PLAN_LIMIT",
      messages: [{ message: "Plan limit" }, { message: "x" }],
    }),
  );
  equal(
    failure.message,
    "Triggers send failed: status 403 PLAN_LIMIT Plan limit",
  );
  equal(
    triggersFailure(axiosError()).message,
    "Triggers send failed: no response (ECONNABORTED)",
  );
  nodeAssert.ok(!JSON.stringify(failure).includes(KEY));
  equal(Object.keys(failure), []);
});

// --- sendNotification with both clients stubbed, to prove only one is called ----------

const withStubs = async (
  options: {
    env?: Record<string, string>;
    users?: any[];
    /** Per Triggers call: a value to resolve with, or an error to reject with. */
    triggers?: (body: any, attempt: number) => unknown;
  },
  fn: (log: {
    notify: any[];
    triggers: any[];
    lookups: any[];
    sleeps: number[];
    errors: string[];
    warnings: string[];
  }) => Promise<void>,
) => {
  const log = {
    notify: [] as any[],
    triggers: [] as any[],
    lookups: [] as any[],
    sleeps: [] as number[],
    errors: [] as string[],
    warnings: [] as string[],
  };
  const original = {
    trigger: notify.triggers.trigger,
    send: ThunderSDK.notifications.send,
    find: UserModel.find,
    sleep: triggersRuntime.sleep,
    error: console.error,
    warn: console.warn,
  };
  Env.configuration = { ...BASE, ...options.env };

  (notify.triggers as any).trigger = (data: any) => {
    log.notify.push(data);
    return { raw: Promise.resolve({}) };
  };
  const attempts = new Map<string, number>();
  (ThunderSDK.notifications as any).send = (data: any) => {
    log.triggers.push(data);
    const attempt = attempts.get(data.body.idempotencyKey) ?? 0;
    attempts.set(data.body.idempotencyKey, attempt + 1);
    const result = options.triggers?.(data.body, attempt) ?? { _id: "t1" };
    return (result as any)?.isAxiosError
      ? Promise.reject(result)
      : Promise.resolve(result);
  };
  (UserModel as any).find = (filter: any) => ({
    project: (projection: any) => {
      log.lookups.push({ filter, projection });
      return Promise.resolve(options.users ?? []);
    },
  });
  triggersRuntime.sleep = (ms: number) => {
    log.sleeps.push(ms);
    return Promise.resolve();
  };
  console.error = (...args: unknown[]) => log.errors.push(args.join(" "));
  console.warn = (...args: unknown[]) => log.warnings.push(args.join(" "));

  try {
    await fn(log);
  } finally {
    (notify.triggers as any).trigger = original.trigger;
    (ThunderSDK.notifications as any).send = original.send;
    (UserModel as any).find = original.find;
    triggersRuntime.sleep = original.sleep;
    console.error = original.error;
    console.warn = original.warn;
    Env.configuration = { ...BASE };
  }
};

const on = (extra: Record<string, string> = {}) => ({
  env: { ...CONNECTION, NOTIFICATIONS_PROVIDER: "triggers", ...extra },
});

Deno.test("switch: unset or notify sends the Notify bodies and never calls Triggers", async () => {
  const users = [{ _id: A, phone: "+218910000001", fcmDeviceTokens: ["t"] }];
  const n = { users: [A], phones: ["+2"], inApp, push, sms };
  for (
    const env of [
      {},
      CONNECTION,
      { ...CONNECTION, NOTIFICATIONS_PROVIDER: "" },
      { ...CONNECTION, NOTIFICATIONS_PROVIDER: "notify" },
    ]
  ) {
    await withStubs({ env, users }, async (log) => {
      await sendNotification(n);
      equal(log.triggers, []);
      equal(log.notify, [
        {
          body: {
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
          },
          axiosConfig: { timeout: 10_000 },
        },
        {
          body: {
            recipient: { contacts: ["+2"] },
            messages: [{ channel: "sms", sms }],
          },
          axiosConfig: { timeout: 10_000 },
        },
      ]);
      equal(log.errors, []);
    });
  }
});

Deno.test("switch: triggers sends every channel through Triggers and never calls Notify", async () => {
  await withStubs(on(), async (log) => {
    await sendNotification({
      users: [A],
      phones: ["+2"],
      inApp,
      push,
      sms,
      timeoutMs: 3000,
    });
    equal(log.notify, []);
    equal(log.lookups, []);
    equal(log.errors, []);
    equal(log.triggers.length, 2);

    const [{ body, axiosConfig }, phones] = log.triggers;
    nodeAssert.match(body.idempotencyKey, Uuid);
    equal(axiosConfig, { timeout: 3000 });
    equal(body, {
      receiverFilters: { _id: { $in: [A] } },
      providers: { sms, push, "in-app": inApp },
      idempotencyKey: body.idempotencyKey,
    });
    nodeAssert.ok(!("context" in body));
    equal(phones.body, {
      receiverProvider: "contacts-provider",
      receiverFilters: { phone: { $in: ["+2"] } },
      providers: { sms },
      idempotencyKey: phones.body.idempotencyKey,
    });
    nodeAssert.notEqual(phones.body.idempotencyKey, body.idempotencyKey);

    equal(ThunderSDK._axios?.defaults.baseURL, CONNECTION.TRIGGERS_HOST);
    equal(ThunderSDK._axios?.defaults.timeout, 10_000);
    equal(
      (ThunderSDK._axios?.defaults.headers as any)["X-TENANT-ID"],
      CONNECTION.TRIGGERS_WORKSPACE_ID,
    );
  });
});

Deno.test("switch: the name is trimmed and case-insensitive", async () => {
  await withStubs(
    on({ NOTIFICATIONS_PROVIDER: "  Triggers " }),
    async (log) => {
      await sendNotification({ users: [A], inApp });
      equal(log.triggers.length, 1);
      equal(log.notify, []);
      equal(log.errors, []);
    },
  );
});

Deno.test("switch: an unknown name sends through Notify and logs an error each time", async () => {
  await withStubs(on({ NOTIFICATIONS_PROVIDER: "trigers" }), async (log) => {
    await sendNotification({ users: [A], inApp });
    await sendNotification({ users: [A], inApp });
    equal(log.notify.length, 2);
    equal(log.triggers, []);
    equal(log.errors.length, 2);
    nodeAssert.match(
      log.errors[0],
      /NOTIFICATIONS_PROVIDER "trigers" is unknown/,
    );
  });
});

Deno.test("runtime: the provider follows the env collection, with no restart", async () => {
  await withStubs({}, async (log) => {
    // Stands in for the `env` collection: keys absent from the env files are
    // asked from Env.onGetFailed.
    const db: Record<string, string> = { ...CONNECTION };
    const original = Env.onGetFailed;
    (Env as any).onGetFailed = (key: string) => Promise.resolve(db[key]);

    try {
      await sendNotification({ users: [A], inApp });
      equal([log.notify.length, log.triggers.length], [1, 0]);

      db.NOTIFICATIONS_PROVIDER = "triggers";
      await sendNotification({ users: [A], inApp });
      equal([log.notify.length, log.triggers.length], [1, 1]);

      db.NOTIFICATIONS_PROVIDER = "notify";
      await sendNotification({ users: [A], inApp });
      equal([log.notify.length, log.triggers.length], [2, 1]);

      db.NOTIFICATIONS_DISABLED = "true";
      await sendNotification({ users: [A], inApp, critical: true });
      equal([log.notify.length, log.triggers.length], [2, 1]);
      equal(log.errors, []);
    } finally {
      (Env as any).onGetFailed = original;
    }
  });
});

Deno.test("client: reused for one connection, one init for concurrent sends, re-initialised on change", async () => {
  await withStubs(
    on({ TRIGGERS_HOST: "http://one.qa.invalid" }),
    async (log) => {
      const original = ThunderSDK.init;
      let inits = 0;
      (ThunderSDK as any).init = function (this: unknown, options: unknown) {
        inits++;
        return original.call(this, options as never);
      };
      const send = () =>
        sendNotification({ users: [A], inApp, critical: true });
      const header = (name: string) =>
        (ThunderSDK._axios?.defaults.headers as any)[name];

      try {
        await Promise.all([send(), send(), send()]);
        equal(inits, 1);
        // Three requests, three sends: sharing the client duplicates nothing.
        equal(log.triggers.length, 3);
        equal(
          new Set(log.triggers.map((call) => call.body.idempotencyKey)).size,
          3,
        );
        const first = ThunderSDK._axios;

        await send();
        equal(inits, 1);
        nodeAssert.equal(ThunderSDK._axios, first);

        Env.configuration!.TRIGGERS_API_KEY = "rotated-key";
        await send();
        equal(inits, 2);
        equal(header("X-API-KEY"), "rotated-key");

        Env.configuration!.TRIGGERS_HOST = "http://two.qa.invalid";
        Env.configuration!.TRIGGERS_WORKSPACE_ID = "7c2159373e5776be1f4fdcb3";
        await send();
        equal(inits, 3);
        equal(ThunderSDK._axios?.defaults.baseURL, "http://two.qa.invalid");
        equal(header("X-TENANT-ID"), "7c2159373e5776be1f4fdcb3");

        delete (ThunderSDK as any)._axios;
        await send();
        equal(inits, 4);
        nodeAssert.ok(ThunderSDK._axios);
      } finally {
        (ThunderSDK as any).init = original;
      }
    },
  );
});

Deno.test("send: a missing connection fails the send, with no fallback to Notify", async () => {
  for (
    const missing of [
      "TRIGGERS_HOST",
      "TRIGGERS_API_KEY",
      "TRIGGERS_WORKSPACE_ID",
    ]
  ) {
    await withStubs(on({ [missing]: "" }), async (log) => {
      await sendNotification({ users: [A], inApp });
      await nodeAssert.rejects(
        sendNotification({ phones: ["+1"], sms, critical: true }),
        new RegExp(`Triggers is not configured: ${missing} is not set`),
      );
      equal(log.triggers, []);
      equal(log.notify, []);
      equal(log.errors, [
        `[notifications] send failed: Triggers is not configured: ${missing} is not set`,
      ]);
    });
  }
});

Deno.test("send: a missing contacts provider fails only the SMS to phones", async () => {
  await withStubs(
    on({ TRIGGERS_CONTACTS_RECEIVER_PROVIDER_ID: "" }),
    async (log) => {
      await sendNotification({ users: [A], phones: ["+1"], sms });
      equal(log.triggers.map((call) => call.body.receiverFilters), [{
        _id: { $in: [A] },
      }]);
      equal(log.errors.length, 1);
      nodeAssert.match(log.errors[0], /TRIGGERS_CONTACTS_RECEIVER_PROVIDER_ID/);

      await nodeAssert.rejects(
        sendNotification({ phones: ["+2"], sms, critical: true }),
        /TRIGGERS_CONTACTS_RECEIVER_PROVIDER_ID is not set/,
      );
      await sendNotification({ users: [A], push });
      equal(log.triggers.length, 2);
      equal(log.errors.length, 1);
      equal(log.notify, []);
    },
  );
});

Deno.test("send: one retry with the same key, then succeeds", async () => {
  await withStubs({
    ...on(),
    triggers: (_body, attempt) =>
      attempt === 0
        ? axiosError(429, {}, { "retry-after": "1" })
        : { _id: "ok" },
  }, async (log) => {
    await sendNotification({ users: [A], push });
    equal(log.triggers.length, 2);
    equal(
      new Set(log.triggers.map((call) => call.body.idempotencyKey)).size,
      1,
    );
    equal(log.sleeps, [1000]);
    equal(log.errors, []);
  });
});

Deno.test("send: gives up after the retry and logs a clean error", async () => {
  await withStubs(
    { ...on(), triggers: () => axiosError() },
    async (log) => {
      await sendNotification({ users: [A], push });
      equal(log.triggers.length, 2);
      equal(log.sleeps, [500]);
      equal(log.triggers[0].axiosConfig, { timeout: 10_000 });
      equal(log.errors, [
        "[notifications] send failed: Triggers send failed: no response (ECONNABORTED)",
      ]);
    },
  );
});

Deno.test("send: critical fails fast (one retry) and rejects with a clean error", async () => {
  await withStubs(
    { ...on(), triggers: () => axiosError() },
    async (log) => {
      await nodeAssert.rejects(
        sendNotification({ users: [A], push, critical: true }),
        (error: Error) => {
          equal(
            error.message,
            "Triggers send failed: no response (ECONNABORTED)",
          );
          nodeAssert.ok(!JSON.stringify(error).includes(KEY));
          return true;
        },
      );
      equal(log.triggers.length, 2);
      equal(log.sleeps, [500]);
      equal(log.triggers[0].axiosConfig, { timeout: 5000 });
    },
  );
});

Deno.test("send: a 4xx is not retried, and the log never holds the API key", async () => {
  for (const status of [400, 401, 402, 403]) {
    await withStubs(
      {
        ...on(),
        triggers: () => axiosError(status, { messages: [{ message: "No" }] }),
      },
      async (log) => {
        await sendNotification({ users: [A, B], push });
        equal(log.triggers.length, 1);
        equal(log.sleeps, []);
        equal(log.errors, [
          `[notifications] send failed: Triggers send failed: status ${status} No`,
        ]);
        nodeAssert.ok(!log.errors.join("\n").includes(KEY));
      },
    );
  }
});

Deno.test("send: a failed chunk does not stop the next one", async () => {
  const ids = Array.from(
    { length: 60 },
    (_, i) => i.toString(16).padStart(24, "0"),
  );
  await withStubs({
    ...on(),
    triggers: (body) =>
      body.receiverFilters._id.$in.length === 50
        ? axiosError(400)
        : { _id: "ok" },
  }, async (log) => {
    await sendNotification({ users: ids, inApp });
    equal(
      log.triggers.map((call) => call.body.receiverFilters._id.$in.length),
      [50, 10],
    );
    equal(log.errors.length, 1);
  });
});

Deno.test("send: ignore list and NOTIFICATIONS_DISABLED apply to Triggers", async () => {
  await withStubs(
    on({ NOTIFY_IGNORE_LIST: A }),
    async (log) => {
      await sendNotification({ users: [A, B], inApp });
      await sendNotification({ users: [A], push });
      equal(log.triggers.map((call) => call.body.receiverFilters), [{
        _id: { $in: [B] },
      }]);
    },
  );
  await withStubs(
    on({ NOTIFICATIONS_DISABLED: "1" }),
    async (log) => {
      await sendNotification({ users: [A], inApp, critical: true });
      await sendNotification({ phones: ["+1"], sms, critical: true });
      equal(log.triggers, []);
      equal(log.notify, []);
    },
  );
});

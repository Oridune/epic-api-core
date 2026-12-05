// deno-lint-ignore-file no-explicit-any
import nodeAssert from "node:assert/strict";
import { ObjectId } from "mongo";
import { Env } from "@Core/common/env.ts";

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
};
Env.configuration = { ...BASE };

const { mintInboxToken } = await import(
  "../lib/notifications/triggers.ts"
);
const { ThunderSDK } = await import("triggers");

const equal = (actual: unknown, expected: unknown) =>
  nodeAssert.deepStrictEqual(actual, expected);

const A = "64b7f0c2a1b2c3d4e5f60718";

const withEnv = async (
  env: Record<string, string>,
  respond: (data: any) => unknown,
  fn: (calls: any[]) => Promise<void>,
) => {
  const calls: any[] = [];
  const original = ThunderSDK.notifications.inboxToken;
  Env.configuration = { ...BASE, ...env };
  (ThunderSDK.notifications as any).inboxToken = (data: any) => {
    calls.push(data);
    try {
      return Promise.resolve(respond(data));
    } catch (error) {
      return Promise.reject(error);
    }
  };

  try {
    await fn(calls);
  } finally {
    (ThunderSDK.notifications as any).inboxToken = original;
    Env.configuration = { ...BASE };
  }
};

const minted = () => ({ token: "tok", expiresAt: "2030-01-01T00:00:00.000Z" });

Deno.test("inbox: token minted for the user id as a string, one-hour TTL", async () => {
  await withEnv(CONNECTION, minted, async (calls) => {
    equal(await mintInboxToken(new ObjectId(A)), {
      ...minted(),
      host: "http://triggers.qa.invalid",
    });
    equal(await mintInboxToken(A), {
      ...minted(),
      host: "http://triggers.qa.invalid",
    });
    equal(calls.map((call) => call.body), [
      { receiver: A, ttlSeconds: 3600 },
      { receiver: A, ttlSeconds: 3600 },
    ]);
  });
});

Deno.test("inbox: works whichever provider is sending", async () => {
  for (const provider of ["", "notify", "triggers"]) {
    await withEnv(
      { ...CONNECTION, NOTIFICATIONS_PROVIDER: provider },
      minted,
      async (calls) => {
        equal((await mintInboxToken(A)).token, "tok");
        equal(calls.length, 1);
      },
    );
  }
});

Deno.test("inbox: host returned without trailing slash; Date expiry becomes ISO", async () => {
  await withEnv(
    { ...CONNECTION, TRIGGERS_HOST: "https://triggers.qa.invalid//" },
    () => ({ token: "t", expiresAt: new Date("2030-01-01T00:00:00Z") }),
    async () => {
      equal(await mintInboxToken(A), {
        token: "t",
        expiresAt: "2030-01-01T00:00:00.000Z",
        host: "https://triggers.qa.invalid",
      });
    },
  );
});

Deno.test("inbox: a missing host, key or workspace answers 503 and the SDK is not called", async () => {
  for (const name of Object.keys(CONNECTION)) {
    const env: Record<string, string> = { ...CONNECTION };
    delete env[name];

    await withEnv(env, minted, async (calls) => {
      await nodeAssert.rejects(
        mintInboxToken(A),
        (error: any) => error.status === 503,
        name,
      );
      equal(calls.length, 0);
    });
  }
});

Deno.test("inbox: a Triggers failure answers 502; the log is sanitised, without the API key", async () => {
  const axiosError = {
    isAxiosError: true,
    message: `Request failed with status code 500 ${KEY}`,
    code: "ERR_BAD_RESPONSE",
    config: { headers: { "x-api-key": KEY } },
    response: { status: 500, data: { code: "BOOM" }, headers: {} },
  };
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => logged.push(args.join(" "));

  try {
    await withEnv(CONNECTION, () => {
      throw axiosError;
    }, async (calls) => {
      await nodeAssert.rejects(mintInboxToken(A), (error: any) => {
        equal(error.status, 502);
        equal(
          (error.message + error.stack + JSON.stringify(error)).includes(KEY),
          false,
        );
        return true;
      });
      equal(calls.length, 1);
    });
  } finally {
    console.error = original;
  }

  equal(logged, [
    "[notifications] Triggers inbox token failed: status 500 BOOM",
  ]);
});

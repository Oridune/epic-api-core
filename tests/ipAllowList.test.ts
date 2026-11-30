import "../index.d.ts";

import { expect } from "expect";

for (
  const [Key, Value] of Object.entries({
    ENV_TYPE: "test",
    DISPLAY_NAME: "Test",
    ENCRYPTION_KEY: "test-encryption-key",
    STORE_TYPE: "map",
    DATABASE_CONNECTION_STRING:
      "mongodb://localhost:27017/epic-api-core-ip-allowlist-test",
  })
) if (!Deno.env.get(Key)) Deno.env.set(Key, Value);

await import("@Models/oauthApp.ts");

const { Env } = await import("@Core/common/mod.ts");
const { getClientIp } = await import("@Core/middlewares/rateLimiter.ts");
const { default: OauthSecretsController } = await import(
  "@Controllers/oauthSecrets.ts"
);

const setFrom = (value?: string) => {
  if (value === undefined) Deno.env.delete("IP_ALLOW_LIST_FROM");
  else Deno.env.set("IP_ALLOW_LIST_FROM", value);

  Env.configuration = undefined;
};

Deno.test({
  name: "api key ip allowlist",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const { ipAllowListRequired, isIpAllowed } = OauthSecretsController;
    const Day = Date.UTC(2027, 0, 15);

    setFrom();
    expect(await ipAllowListRequired(Day)).toBe(false);

    setFrom(String(Day));
    expect(await ipAllowListRequired(Day)).toBe(true);
    expect(await ipAllowListRequired(Day - 1)).toBe(false);

    for (const Bad of ["01-15-27", "2027-01-15", "1.5e12", "-1"]) {
      setFrom(Bad);
      await expect(ipAllowListRequired(Day)).rejects.toThrow();
    }

    setFrom();

    expect(isIpAllowed(undefined, "1.2.3.4")).toBe(true);
    expect(isIpAllowed([], undefined)).toBe(true);
    expect(isIpAllowed(["1.2.3.4"], "1.2.3.4")).toBe(true);
    expect(isIpAllowed(["1.2.3.4"], "::ffff:1.2.3.4")).toBe(true);
    expect(isIpAllowed(["1.2.3.4"], "5.6.7.8")).toBe(false);
    expect(isIpAllowed(["1.2.3.4"], undefined)).toBe(false);
    expect(isIpAllowed(["2001:db8::1"], "2001:DB8:0:0:0:0:0:1")).toBe(true);

    const { normalizeIp, OauthSecretSchema } = await import(
      "@Models/oauthSecret.ts"
    );

    expect(normalizeIp("2001:DB8:0:0:0:0:0:1")).toBe("2001:db8::1");
    expect(normalizeIp("::ffff:1.2.3.4")).toBe("1.2.3.4");
    expect(normalizeIp(" 1.2.3.4 ")).toBe("1.2.3.4");
    for (const Bad of ["1.2.3.0/24", "example.com", "fe80::1%en0", ""]) {
      expect(normalizeIp(Bad)).toBeUndefined();
    }

    // What is stored is the normalized form.
    const Doc = await OauthSecretSchema.validate({
      createdBy: "64b000000000000000000001",
      oauthApp: "64b000000000000000000002",
      name: "key",
      ipAllowList: ["2001:DB8:0:0:0:0:0:1", "::ffff:1.2.3.4"],
    });
    expect(Doc.ipAllowList).toEqual(["2001:db8::1", "1.2.3.4"]);

    const ipOf = (headers: Record<string, string>) =>
      getClientIp({
        request: { ip: "10.0.0.1", headers: new Headers(headers) },
      });

    expect(
      ipOf({ "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "6.6.6.6" }),
    )
      .toBe("1.2.3.4");
    expect(ipOf({ "x-forwarded-for": "6.6.6.6, 5.5.5.5" })).toBe("5.5.5.5");
    expect(ipOf({})).toBe("10.0.0.1");

    // A batcher sub-request carries the caller's real IP, never a claimed one.
    const { subRequestHeaders } = await import("@Controllers/batcher.ts");
    const Sub = subRequestHeaders(
      { authorization: "apikey a", "user-agent": "ua" },
      {
        Authorization: "apikey b",
        "CF-Connecting-IP": "6.6.6.6",
        "X-Forwarded-For": "6.6.6.6",
      },
      "1.2.3.4",
    );

    expect(Sub.get("authorization")).toBe("apikey b");
    expect(Sub.get("user-agent")).toBe("ua");
    expect(getClientIp({ request: { ip: "", headers: Sub } })).toBe("1.2.3.4");
    expect(
      subRequestHeaders({}, { "cf-connecting-ip": "6.6.6.6" }, "").get(
        "cf-connecting-ip",
      ),
    ).toBeNull();
  },
});

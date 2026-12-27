import nodeAssert from "node:assert/strict";
import { ObjectId } from "mongo";
import { isUnlimited, KeyLimitsFrom, keyScopes } from "@Helpers/keyScopes.ts";
import { hideOtherBalance } from "@Helpers/transactions.ts";
import { plainInApp, withoutStoreMetadata } from "@Lib/notifications.ts";
import { WebAddress } from "@Models/file.ts";
import {
  normalizeFilters,
  omitFilterFields,
} from "@Core/common/validators.ts";

// Models load before controllers in the app: keep that order here.
await import("@Models/oauthApp.ts");
const { default: UsersIdentificationController } = await import(
  "@Controllers/usersIdentification.ts"
);

const equal = (actual: unknown, expected: unknown) =>
  nodeAssert.deepStrictEqual(actual, expected);

Deno.test("api keys: a limited key is held to its scopes", () => {
  const New = new Date(KeyLimitsFrom.getTime() + 1);
  const Old = new Date(KeyLimitsFrom.getTime() - 1);

  equal(keyScopes({ a: ["x"] }, "a", "u", Old), ["x"]);
  equal(keyScopes({ u: ["x"] }, "a", "u", New), ["x"]);
  equal(keyScopes({ u: ["x"] }, "a", "u", Old), ["*"]);
  equal(keyScopes({ b: ["x"] }, "a", "u", New), []);
  equal(keyScopes({}, "a", "u", New), ["*"]);
  equal(isUnlimited(["*", "-wallet"]), false);
});

Deno.test("wallet: only the owner sees a previous balance", () => {
  const [from, to] = [new ObjectId(), new ObjectId()];
  const row = {
    from: { _id: from },
    to,
    senderPreviousBalance: 5,
    receiverPreviousBalance: 7,
  };

  equal(hideOtherBalance(row, from).receiverPreviousBalance, null);
  equal(hideOtherBalance(row, from).senderPreviousBalance, 5);
  equal(hideOtherBalance(row, to).senderPreviousBalance, null);
});

Deno.test("filters: hidden fields cannot be read through a filter", () => {
  nodeAssert.throws(() => normalizeFilters({ password: "a" } as never));
  nodeAssert.throws(() => normalizeFilters({ "user.pin": "a" } as never));
  equal(
    omitFilterFields({ a: 1, $or: [{ b: 1, c: 1 }], $expr: {} }, ["b"]),
    { a: 1, $or: [{ c: 1 }] },
  );
});

Deno.test("notifications: only plain tags, no nested metadata", () => {
  const Sent = plainInApp({
    inApp: { title: "t", body: "<b>x</b><img src=x>" },
  });
  equal(Sent.inApp?.body, "<b>x</b>&lt;img src=x>");
  equal(
    withoutStoreMetadata({
      inApp: { title: "t", metadata: { id: "1", metadata: { path: "/x" } } },
    }).inApp?.metadata,
    { id: "1" },
  );
});

Deno.test("files: only web addresses are kept", async () => {
  equal(await WebAddress().validate("javascript:alert(1)"), "");
  equal(
    await WebAddress().validate("https://a.test/x"),
    "https://a.test/x",
  );
});

Deno.test("codes: callers are counted by network", () => {
  const { callerNetwork } = UsersIdentificationController;
  equal(callerNetwork("::ffff:1.2.3.4"), "1.2.3.4");
  equal(
    callerNetwork("2001:db8:1:2::9"),
    callerNetwork("2001:db8:1:2:3:4:5:6"),
  );
});

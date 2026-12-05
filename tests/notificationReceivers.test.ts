import nodeAssert from "node:assert/strict";
import { ObjectId } from "mongo";
import {
  FilterError,
  parseContactReceiversQuery,
  parseUserReceiversQuery,
  receiverSecretMatches,
  toUserReceiver,
} from "../helpers/notificationReceivers.ts";

const equal = (actual: unknown, expected: unknown) =>
  nodeAssert.deepStrictEqual(actual, expected);

const refused = (fn: () => unknown, message?: RegExp) =>
  nodeAssert.throws(fn, (error: unknown) => {
    nodeAssert.ok(error instanceof FilterError, String(error));
    nodeAssert.equal((error as { status: number }).status, 400);
    if (message) nodeAssert.match((error as Error).message, message);
    return true;
  });

const q = (params: Record<string, string>) =>
  "?" + new URLSearchParams(params).toString();

const EXCLUSIONS = {
  isBlocked: { $ne: true },
  deletionAt: null,
  username: { $ne: "root" },
};

const HEX_A = "64b7f0c2a1b2c3d4e5f60718";
const HEX_B = "64b7f0c2a1b2c3d4e5f60719";

// --- users ---------------------------------------------------------------

Deno.test("users: no filter gives one short page, never a way to page on", () => {
  equal(parseUserReceiversQuery(""), {
    where: { $and: [EXCLUSIONS, {}] },
    limit: 10,
    offset: 0,
  });
  equal(parseUserReceiversQuery(q({ limit: "500", offset: "40" })), {
    where: { $and: [EXCLUSIONS, {}] },
    limit: 10,
    offset: 0,
  });
  equal(parseUserReceiversQuery(q({ limit: "5" })).limit, 5);
});

Deno.test("users: _id $in becomes ObjectIds, paging is read", () => {
  const { where, limit, offset } = parseUserReceiversQuery(
    new URL(
      "https://api.test/api/notification/receivers/" + q({
        "filters[_id][$in][0]": HEX_A,
        "filters[_id][$in][1]": HEX_B,
        limit: "10",
        offset: "20",
      }),
    ),
  );

  equal(limit, 10);
  equal(offset, 20);
  equal(where.$and[0], EXCLUSIONS);
  const ids = (where.$and[1] as { _id: { $in: ObjectId[] } })._id.$in;
  nodeAssert.ok(ids.every((id) => id instanceof ObjectId));
  equal(ids.map(String), [HEX_A, HEX_B]);
});

Deno.test("users: _id $eq is allowed, and can not override the exclusions", () => {
  const { where } = parseUserReceiversQuery(q({ "filters[_id][$eq]": HEX_A }));
  equal(where.$and[0], EXCLUSIONS);
  equal(String((where.$and[1] as { _id: { $eq: ObjectId } })._id.$eq), HEX_A);

  refused(() =>
    parseUserReceiversQuery(q({ "filters[isBlocked][$eq]": "true" }))
  );
  refused(() =>
    parseUserReceiversQuery(q({ "filters[deletionAt][$exists]": "true" }))
  );
});

Deno.test("users: only _id may be filtered", () => {
  for (const field of ["phone", "email", "username", "role", "tags"]) {
    refused(
      () => parseUserReceiversQuery(q({ [`filters[${field}][$eq]`]: "x" })),
      /isn't allowed/,
    );
  }
});

Deno.test("users: _id takes only $eq or $in, no $not, no groups", () => {
  for (const op of ["$ne", "$exists", "$regex", "$gt"]) {
    refused(() =>
      parseUserReceiversQuery(q({ [`filters[_id][${op}]`]: HEX_A }))
    );
  }
  refused(() => parseUserReceiversQuery(q({ "filters[_id][$nin][0]": HEX_A })));
  refused(() =>
    parseUserReceiversQuery(q({ "filters[_id][$not][$eq]": HEX_A }))
  );
  refused(() =>
    parseUserReceiversQuery(q({ "filters[$or][0][_id][$eq]": HEX_A }))
  );
  refused(() =>
    parseUserReceiversQuery(q({ "filters[$and][0][_id][$eq]": HEX_A }))
  );
});

Deno.test("users: disallowed fields are refused", () => {
  for (const field of ["password", "passwordHistory", "fcmDeviceTokens"]) {
    refused(
      () => parseUserReceiversQuery(q({ [`filters[${field}][$eq]`]: "x" })),
      /isn't allowed/,
    );
  }
});

Deno.test("users: unknown operators and bad values are refused", () => {
  refused(() => parseUserReceiversQuery(q({ "filters[_id][$where]": "1" })));
  refused(() => parseUserReceiversQuery(q({ "filters[_id][$expr]": "1" })));
  refused(() => parseUserReceiversQuery(q({ "filters[_id][$eq]": "nope" })));
});

Deno.test("users: limit must be 1..500", () => {
  refused(() => parseUserReceiversQuery(q({ limit: "501" })));
  refused(() => parseUserReceiversQuery(q({ limit: "0" })));
  refused(() => parseUserReceiversQuery(q({ offset: "-1" })));
  equal(
    parseUserReceiversQuery(q({ "filters[_id][$eq]": HEX_A, limit: "500" }))
      .limit,
    500,
  );
});

// --- receiver mapping ----------------------------------------------------

Deno.test("mapping: only the six fields, avatar flattened, tokens cleaned", () => {
  const id = new ObjectId(HEX_A);
  equal(
    toUserReceiver(
      {
        _id: id,
        fname: "Jane",
        lname: "Doe",
        email: "jane@x.ly",
        phone: "+218910000000",
        fcmDeviceTokens: ["tok1", "", "  ", 5, null, "tok2"],
        avatar: { url: "https://cdn/x.png", name: "x.png", _id: "f" },
        password: "hash",
        passwordHistory: ["h"],
        role: "user",
        username: "jane",
      } as Parameters<typeof toUserReceiver>[0],
    ),
    {
      _id: HEX_A,
      name: "Jane Doe",
      email: "jane@x.ly",
      phone: "+218910000000",
      fcmTokens: ["tok1", "tok2"],
      avatar: "https://cdn/x.png",
    },
  );
});

Deno.test("mapping: missing optional fields are omitted", () => {
  equal(toUserReceiver({ _id: HEX_A, fname: "Jane" }), {
    _id: HEX_A,
    name: "Jane",
  });
  equal(
    toUserReceiver({ _id: HEX_A, fcmDeviceTokens: [""], avatar: {} }),
    { _id: HEX_A },
  );
});

// --- contacts ------------------------------------------------------------

const P1 = "+218910000001";
const P2 = "+218920000002";
const P3 = "+218930000003";

Deno.test("contacts: $eq echoes one receiver", () => {
  equal(parseContactReceiversQuery(q({ "filters[phone][$eq]": P1 })), {
    results: [{ id: P1, contacts: [P1] }],
  });
});

Deno.test("contacts: $in de-duplicates and pages", () => {
  const query = (extra: Record<string, string>) =>
    parseContactReceiversQuery(q({
      "filters[phone][$in][0]": P1,
      "filters[phone][$in][1]": P2,
      "filters[phone][$in][2]": P1,
      "filters[phone][$in][3]": P3,
      ...extra,
    })).results.map((r) => r.id);

  equal(query({}), [P1, P2, P3]);
  equal(query({ limit: "2" }), [P1, P2]);
  equal(query({ limit: "2", offset: "2" }), [P3]);
  equal(query({ offset: "5" }), []);
});

Deno.test("contacts: no filter returns nothing", () => {
  equal(parseContactReceiversQuery(""), { results: [] });
  equal(parseContactReceiversQuery(q({ limit: "10" })), { results: [] });
});

Deno.test("contacts: other fields, operators, $not and groups are refused", () => {
  refused(() => parseContactReceiversQuery(q({ "filters[_id][$eq]": HEX_A })));
  refused(() => parseContactReceiversQuery(q({ "filters[email][$eq]": "a" })));
  refused(() => parseContactReceiversQuery(q({ "filters[phone][$ne]": P1 })));
  refused(() =>
    parseContactReceiversQuery(q({ "filters[phone][$regex]": "^\\+218" }))
  );
  refused(() =>
    parseContactReceiversQuery(q({ "filters[phone][$exists]": "true" }))
  );
  refused(() =>
    parseContactReceiversQuery(q({ "filters[phone][$not][$eq]": P1 }))
  );
  refused(() =>
    parseContactReceiversQuery(q({
      "filters[phone][$eq]": P1,
      "filters[phone][$in][0]": P2,
    }))
  );
  refused(() =>
    parseContactReceiversQuery(q({ "filters[$or][0][phone][$eq]": P1 }))
  );
});

Deno.test("contacts: invalid phones are refused", () => {
  for (
    const bad of ["abc", "+21891x000000", "12345", "+1234567890123456", ""]
  ) {
    refused(
      () => parseContactReceiversQuery(q({ "filters[phone][$in][0]": bad })),
    );
  }
  refused(() =>
    parseContactReceiversQuery(q({
      "filters[phone][$in][0]": P1,
      "filters[phone][$in][1]": "drop table",
    }))
  );
  refused(() =>
    parseContactReceiversQuery(q({
      "filters[phone][$eq][type]": "null",
      "filters[phone][$eq][value]": "x",
    }))
  );
  refused(() => parseContactReceiversQuery(q({ limit: "501" })));
});

// --- secret --------------------------------------------------------------

Deno.test("secret: unset, short, missing or wrong is refused; right is accepted", () => {
  const secret = "0123456789abcdef0123456789abcdef";
  equal(secret.length, 32);

  equal(receiverSecretMatches(undefined, "anything"), false);
  equal(receiverSecretMatches("", ""), false);
  equal(receiverSecretMatches(secret, null), false);
  equal(receiverSecretMatches(secret, ""), false);
  equal(receiverSecretMatches(secret, secret.toUpperCase()), false);
  equal(receiverSecretMatches(secret, secret.slice(0, 31)), false);
  equal(receiverSecretMatches(secret, secret), true);

  // Shorter than 32 characters counts as unset, even when it matches.
  equal(receiverSecretMatches("s3cret-value", "s3cret-value"), false);
  equal(receiverSecretMatches(secret.slice(0, 31), secret.slice(0, 31)), false);
});

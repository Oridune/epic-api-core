// Older keys were never held to their permissions, so their owners never noticed
// a missing one. Remove this date once those keys were checked.
export const KeyLimitsFrom = new Date("2026-12-24");

/** Holds everything: "*" next to a "-wallet" is a limit too. */
export const isUnlimited = (scopes: string[]) =>
  scopes.includes("*") && !scopes.some((scope) => scope.startsWith("-"));

/** What an API key may ask for on an account. */
export const keyScopes = (
  scopes: Record<string, string[]>,
  accountId: string,
  userId: string,
  createdAt: Date,
): string[] => {
  if (scopes[accountId]) return scopes[accountId];

  if (createdAt < KeyLimitsFrom) return ["*"];

  // The app saves the picked permissions under the user's id: they count on
  // every account of that user. Nothing picked means no limit.
  if (scopes[userId]) return scopes[userId].length ? scopes[userId] : ["*"];

  // Limited to other accounts only: nothing here.
  return Object.keys(scopes).length ? [] : ["*"];
};

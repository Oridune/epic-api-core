import type { ObjectId } from "mongo";
import { Status } from "oak";
import { Response } from "@Core/common/response.ts";

export const PreviousBalances = [
  "senderPreviousBalance",
  "receiverPreviousBalance",
];

/**
 * What a wallet held before a movement is its owner's business only. `null`,
 * not a missing key: the app shows its own side only when both keys are there.
 */
export const hideOtherBalance = <T extends object>(
  transaction: T,
  account: ObjectId | string,
): T => {
  // deno-lint-ignore no-explicit-any
  const row = { ...transaction } as Record<string, any>;
  // deno-lint-ignore no-explicit-any
  const isMine = (side: any) => String(side?._id ?? side) === String(account);

  if ("senderPreviousBalance" in row && !isMine(row.from)) {
    row.senderPreviousBalance = null;
  }

  if ("receiverPreviousBalance" in row && !isMine(row.to)) {
    row.receiverPreviousBalance = null;
  }

  return row as T;
};

/**
 * The text index knows no account: a word half the system uses reads the
 * payments of everybody, so a search stops after this time.
 */
export const SearchLimit = { maxTimeMS: 4000 };

/** The rows of a query with `SearchLimit`, or a message when it was stopped. */
export const searchedRows = async <T>(query: PromiseLike<T>): Promise<T> => {
  try {
    return await query;
  } catch (error) {
    // MongoDB answers a query cut off by `maxTimeMS` with code 50.
    if ((error as { code?: number } | null)?.code !== 50) throw error;

    throw Response.statusCode(Status.BadRequest).message(
      "Too many matches. Type more of the reference or a less common word.",
    );
  }
};

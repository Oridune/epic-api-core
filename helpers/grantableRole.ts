import e from "validator";
import type { ObjectId } from "mongo";
import { OauthPolicyModel } from "@Models/oauthPolicy.ts";
import { UserModel } from "@Models/user.ts";
import type { SecurityGuard } from "@Lib/securityGuard.ts";

/**
 * A role may be handed out only by someone whose own role lists it under
 * `subRoles`, the list every client offers. Every route that writes a role goes
 * through here: the permission check trusts the role it finds on the record.
 *
 * `resolvedRole` is the caller's own role. Not `accountRole`: "root" on your own
 * account means "all that my own role can do", never the platform's root role.
 *
 * `auth.role` is, for an invited person, the role of whoever invited them. It
 * has to list the role too: it limits the caller, but it would not limit the
 * people the caller invites. Alone it is never enough.
 */
export const assertGrantableRole = async (
  state: {
    auth?: { role: string; resolvedRole: string };
    guard: SecurityGuard;
  },
  role: string,
) => {
  if (state.guard.isSuperUser) return;
  if (!state.auth) throw e.error("Invalid sub-role!");

  const Roles = new Set([state.auth.resolvedRole]);
  // Root's list lacks merchant roles that the people it invites may hand out.
  if (state.auth.role !== "root") Roles.add(state.auth.role);

  const Listed = await Promise.all(
    [...Roles].map((_) =>
      OauthPolicyModel.exists({ role: _, subRoles: role })
    ),
  );

  if (!Listed.every(Boolean)) throw e.error("Invalid sub-role!");
};

/**
 * Support blocks customers. An employee is blocked, or let in again, by whoever
 * may give them their role.
 */
export const assertMayBlock = async (
  state: {
    auth?: { role: string; resolvedRole: string; userId: string };
    guard: SecurityGuard;
  },
  userId: ObjectId,
) => {
  if (state.guard.isSuperUser) return;

  const Target = await UserModel.findOne({ _id: userId })
    .project({ username: 1, role: 1, employmentStatus: 1 });

  if (!Target) throw e.error("User not found!");

  if (
    Target.username === "root" || ["root", "debugger"].includes(Target.role) ||
    Target._id.toString() === state.auth?.userId
  ) throw e.error("You cannot block this user!");

  if (!/^(user|unverified)(-|$)/.test(Target.role)) {
    await assertGrantableRole(state, Target.role);
  } else if (
    // Many employees keep the role "user": their rights come from the branch.
    (Target as { employmentStatus?: string }).employmentStatus === "active" &&
    !state.guard.isPermitted("users", "updateRole")
  ) throw e.error("You cannot block an employee!");
};

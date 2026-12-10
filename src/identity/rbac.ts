// Account permissions apply to the authenticated user’s own account. System
// permissions apply to the deployment. Organizations authorize live membership.
export type GlobalRole = "admin" | "superadmin";
export const effectiveRole = (id: string, stored: GlobalRole, additionalOwners: ReadonlySet<string>): GlobalRole =>
  additionalOwners.has(id) ? "superadmin" : stored;

export type AccountPermission = "password.self" | "billing.self";
const accountPermissions: readonly AccountPermission[] = ["password.self", "billing.self"];
export type SystemPermission =
  | "accounts.manage"
  | "organizations.create"
  | "flags.manage"
  | "inference.manage";

const grants: Record<GlobalRole, ReadonlySet<SystemPermission | AccountPermission>> = {
  admin: new Set(accountPermissions),
  superadmin: new Set([...accountPermissions, "accounts.manage", "organizations.create", "flags.manage", "inference.manage"]),
};

export const hasPermission = (role: GlobalRole, permission: SystemPermission | AccountPermission) =>
  grants[role]?.has(permission) === true;

export const systemActionPermissions = new Map<string, SystemPermission>([
  ["invite.create", "accounts.manage"],
  ["invite.revoke", "accounts.manage"],
  ["user.status", "accounts.manage"],
  ["org.create", "organizations.create"],
  ["flag.set", "flags.manage"],
  ["inference.connection", "inference.manage"],
  ["inference.models", "inference.manage"],
  ["inference.configure", "inference.manage"],
  ["inference.select", "inference.manage"],
]);

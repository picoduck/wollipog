import { PERSONAL_ORGANIZATION_ID, type IdentityContextView } from "@wollipog/protocol";

/** Global routes, including provider profiles, harness installation and rediscovery, are
 * restricted to the personal organization's owners and admins by the control plane. */
export function isPersonalOrganizationAdmin(
  context: Pick<IdentityContextView, "organizationId" | "role"> | null | undefined,
): boolean {
  return !!context && (context.role === "owner" || context.role === "admin") &&
    context.organizationId === PERSONAL_ORGANIZATION_ID;
}

export { isPersonalOrganizationAdmin as canManageProviderProfiles };

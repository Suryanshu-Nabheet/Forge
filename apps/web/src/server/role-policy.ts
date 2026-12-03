import type { OrgMemberRole } from "@forge/db";

export type OrganizationRole = OrgMemberRole | "none";

export function roleCanRead(role: OrganizationRole): boolean {
  return role !== "none";
}

export function roleCanWrite(role: OrganizationRole): boolean {
  return role === "write" || role === "admin";
}

export function roleCanAdmin(role: OrganizationRole): boolean {
  return role === "admin";
}

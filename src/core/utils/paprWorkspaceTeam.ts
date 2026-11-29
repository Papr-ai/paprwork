/**
 * Workspace team APIs shared by Electron IPC and the gateway agent tools.
 */

import { getPaprTeamPlatformUrl } from "./paprPlatformUrl.js";

export interface WorkspaceMemberUser {
  objectId: string;
  email: string;
  displayName: string;
  profileImageUrl?: string;
  role: string;
  /** Holds a paid seat on credits plans: owner/admin/moderator/expert (memory server BUILDER_ROLES). */
  isBuilder?: boolean;
}

export interface WorkspaceMember {
  objectId: string;
  user: WorkspaceMemberUser;
}

interface DashboardMemberUser {
  objectId: string;
  email?: string;
  displayName?: string;
  fullname?: string;
  profileimage?: { url?: string };
  socialProfilePicURL?: string;
  role?: { name?: string };
  allRoles?: Array<{ name?: string }>;
}

interface DashboardMembersResponse {
  members?: Array<{
    objectId: string;
    user: DashboardMemberUser;
  }>;
  error?: string;
}

/** Match dashboard PeopleSection — ignore Parse "follower" when owner/admin/member exists. */
const WORKSPACE_ROLE_PRIORITY = [
  "owner",
  "admin",
  "moderator",
  "member",
  "expert",
] as const;

/** Same set as memory server services/credits/billing.py BUILDER_ROLES. */
export const SEAT_ROLES = ["owner", "admin", "moderator", "expert"] as const;

function hasSeatRole(user: DashboardMemberUser): boolean {
  const names = new Set<string>();
  for (const role of user.allRoles ?? []) {
    const name = role.name?.trim();
    if (name) names.add(name);
  }
  const primary = user.role?.name?.trim();
  if (primary) names.add(primary);
  return SEAT_ROLES.some((role) => names.has(role));
}

/**
 * Seats for a credits-plan checkout: builders only. Members (and followers) are not seats —
 * they pay per credit. Counting every member billed TruePoint for 8 seats with 3 people.
 */
export function countSeatHolders(members: WorkspaceMember[]): number {
  return Math.max(members.filter((member) => member.user.isBuilder === true).length, 1);
}

function resolveWorkspaceRole(user: DashboardMemberUser): string {
  const roleNames =
    user.allRoles?.map((role) => role.name?.trim()).filter((name): name is string => Boolean(name)) ??
    [];

  for (const priority of WORKSPACE_ROLE_PRIORITY) {
    if (roleNames.includes(priority)) {
      return priority;
    }
  }

  const nonFollower = roleNames.filter((name) => name !== "follower");
  if (nonFollower.length > 0) {
    return nonFollower[0];
  }

  const primary = user.role?.name?.trim();
  if (primary && primary !== "follower") {
    return primary;
  }

  return "member";
}

function normalizeMember(
  raw: NonNullable<DashboardMembersResponse["members"]>[number],
): WorkspaceMember | null {
  const user = raw.user;
  if (!user?.objectId || !user.email) {
    return null;
  }

  const email = user.email.trim();
  const lower = email.toLowerCase();
  if (lower.startsWith("anon")) {
    return null;
  }

  const displayName =
    user.displayName?.trim() ||
    user.fullname?.trim() ||
    email;

  return {
    objectId: raw.objectId,
    user: {
      objectId: user.objectId,
      email,
      displayName,
      profileImageUrl: user.profileimage?.url || user.socialProfilePicURL,
      role: resolveWorkspaceRole(user),
      isBuilder: hasSeatRole(user),
    },
  };
}

export const WORKSPACE_MEMBERS_TIMEOUT_MS = 8_000;

export async function fetchWorkspaceMembers(
  sessionToken: string,
  workspaceId: string,
): Promise<WorkspaceMember[]> {
  const url = new URL(`${getPaprTeamPlatformUrl()}/api/workspace/members`);
  url.searchParams.set("workspaceId", workspaceId);

  const response = await fetch(url.toString(), {
    method: "GET",
    headers: {
      "X-Parse-Session-Token": sessionToken,
    },
    // A hung team platform must not hang everything that lists members
    // (incoming proposals waited ~5 min on a dead dev tunnel).
    signal: AbortSignal.timeout(WORKSPACE_MEMBERS_TIMEOUT_MS),
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || `Failed to load workspace members (${response.status})`);
  }

  const data = (await response.json()) as DashboardMembersResponse;
  const members = data.members ?? [];
  return members
    .map(normalizeMember)
    .filter((member): member is WorkspaceMember => member !== null);
}

const PARSE_GRAPHQL_URL =
  process.env.PARSE_GRAPHQL_URL ?? "https://server.papr.ai/graphql";
const PARSE_APP_ID =
  process.env.PARSE_APP_ID ?? "671e705a-f735-4ec0-8474-15899a475440";

interface NamespaceWorkspaceGraphQLResponse {
  data?: {
    namespace?: {
      objectId?: string;
      organization?: {
        workspace?: { objectId?: string };
      };
    };
  };
  errors?: unknown[];
}

export class WorkspaceContextResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceContextResolutionError";
  }
}

/**
 * Resolve the Papr workspace id for the active org/namespace context.
 * Namespace wins over explicit workspaceId — env/profile workspace ids are
 * not updated on every org switch, so they can be stale after workspace switch.
 */
export async function resolveWorkspaceIdForContext(
  sessionToken: string,
  options: {
    workspaceId?: string;
    namespaceId?: string;
  },
): Promise<string> {
  const namespaceId = options.namespaceId?.trim();
  if (namespaceId) {
    const fromNamespace = await resolveWorkspaceIdForNamespace(
      sessionToken,
      namespaceId,
    );
    if (fromNamespace) {
      return fromNamespace;
    }
    throw new WorkspaceContextResolutionError(
      "Could not resolve workspace for this namespace. Sign in again or contact support.",
    );
  }

  const explicitWorkspaceId = options.workspaceId?.trim();
  if (explicitWorkspaceId) {
    return explicitWorkspaceId;
  }

  throw new WorkspaceContextResolutionError(
    "No workspace context is available for this app.",
  );
}

/** Resolve Papr workspace id from a namespace id (cloud app host + team apps). */
export async function resolveWorkspaceIdForNamespace(
  sessionToken: string,
  namespaceId: string,
): Promise<string | null> {
  const trimmedNamespaceId = namespaceId.trim();
  if (!trimmedNamespaceId) {
    return null;
  }

  const response = await fetch(PARSE_GRAPHQL_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Parse-Application-Id": PARSE_APP_ID,
      "X-Parse-Session-Token": sessionToken,
    },
    body: JSON.stringify({
      query: `
        query GetNamespaceWorkspace($namespaceId: ID!) {
          namespace(id: $namespaceId) {
            objectId
            organization {
              workspace { objectId }
            }
          }
        }
      `,
      variables: { namespaceId: trimmedNamespaceId },
    }),
  });

  if (!response.ok) {
    return null;
  }

  const json = (await response.json()) as NamespaceWorkspaceGraphQLResponse;
  if (json.errors?.length) {
    return null;
  }

  const org = json.data?.namespace?.organization;
  const workspaceId = org?.workspace?.objectId?.trim();
  return workspaceId || null;
}

import type { AppConfig } from "./config.ts";
import { localScope } from "./monitor/personal.ts";
import { fixtureIdentities } from "./monitor/auth.ts";
import type { StoreScope } from "./monitor/store/types.ts";

const WORKER_USER_ID = "system:monitor-worker";

/** Resolve only the explicitly configured workspace scopes the Worker may process. */
export function resolveWorkerScopes(
  config: Pick<AppConfig, "localFixtureAuth" | "oidc" | "personal">,
): StoreScope[] {
  if(config.personal)return [{...localScope(config.personal),userId:WORKER_USER_ID}];
  if (config.localFixtureAuth) {
    const seen = new Set<string>();
    return fixtureIdentities.flatMap((identity) => {
      const key = `${identity.organizationId}:${identity.projectId}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ organizationId: identity.organizationId, projectId: identity.projectId, userId: WORKER_USER_ID }];
    });
  }

  if (!config.oidc) {
    throw new Error("Worker requires either local fixture mode or an explicitly configured OIDC workspace");
  }

  return [{
    organizationId: config.oidc.organizationId,
    projectId: config.oidc.projectId,
    userId: WORKER_USER_ID,
  }];
}

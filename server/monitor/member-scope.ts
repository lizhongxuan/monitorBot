// Roles review P0-1: the worker runs as system:monitor-worker, but settings, plugins, channels and quiet hours are kept
// per member (RLS user_id = app.user). Whatever the worker reads or sends for the owner it does in the member's own
// scope, found the way investigations.ts finds the investigator: the project's active members (personal mode: the one
// person), the one who owns the main Bot first.
import type { MonitorDatabase } from "./store/database.ts";
import type { StoreScope } from "./store/types.ts";
import { mainBotId } from "./tasks.ts";

/** Every active member of the project, as their own scope (ordered by user id). */
export async function memberScopes(database: MonitorDatabase, projectScope: StoreScope): Promise<StoreScope[]> {
  const rows = (await database.transaction(projectScope, tx => tx.query<{ userId: string }>(`SELECT user_id AS "userId" FROM project_memberships
    WHERE organization_id=$1 AND project_id=$2 AND status='ACTIVE' ORDER BY user_id`, [projectScope.organizationId, projectScope.projectId]))).rows;
  return rows.map(({ userId }) => ({ ...projectScope, userId }));
}

/**
 * The member whose settings the project-wide work follows (the patrol slot, the model's daily limit): the owner of the
 * main Bot when `origin` names one, else the first active member; undefined when the project has no member.
 */
export async function ownerScope(database: MonitorDatabase, projectScope: StoreScope, origin?: string | null): Promise<StoreScope | undefined> {
  const members = await memberScopes(database, projectScope);
  if (origin) for (const scope of members) if (await database.transaction(scope, tx => mainBotId(tx, origin))) return scope;
  return members[0];
}

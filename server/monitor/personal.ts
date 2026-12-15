import type { AppConfig } from "../config.ts";
import type { Actor } from "./domain.ts";
import type { MonitorDatabase } from "./store/database.ts";

// Only the previous local install uses its original foreign keys. No demo
// account is logged in, and no role is inherited from the previous profile.
export function localScope(profile:NonNullable<AppConfig["personal"]>) {
  return profile==="previous-demo" ? {
    organizationId:"00000000-0000-4000-8000-000000000001",
    projectId:"00000000-0000-4000-8000-000000000101",
    userId:"fixture-super-admin",
  } : {
    organizationId:"71eb44e8-ff86-44df-8875-af5027ec95ee",
    projectId:"d69ac513-ea96-45d3-af57-3b83a6333369",
    userId:"me",
  };
}

export function localActor(profile:NonNullable<AppConfig["personal"]>,csrfToken:string):Actor {
  return {...localScope(profile),authMode:"local",displayName:"我",roles:[],csrfToken};
}

export async function initializeLocal(database:MonitorDatabase,profile:NonNullable<AppConfig["personal"]>) {
  const scope=localScope(profile);
  await database.transaction(scope,async tx=>{
    const {organizationId,projectId,userId}=scope;
    if(profile==="previous-demo"){
      const prior=await tx.query("SELECT 1 FROM project_memberships WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND status='ACTIVE'",
        [organizationId,projectId,userId]);
      if(!prior.rowCount)throw new Error("Previous local profile not found in this database");
      return;
    }
    await tx.query("INSERT INTO organizations(id,name,slug) VALUES ($1,'这台电脑','monitorbot-local') ON CONFLICT (id) DO NOTHING",[organizationId]);
    await tx.query("INSERT INTO projects(id,organization_id,name) VALUES ($1,$2,'我的监控') ON CONFLICT (organization_id,id) DO NOTHING",[projectId,organizationId]);
    await tx.query("INSERT INTO project_memberships(organization_id,project_id,user_id,role,status) VALUES ($1,$2,$3,'MEMBER','ACTIVE') ON CONFLICT (organization_id,project_id,user_id) DO NOTHING",
      [organizationId,projectId,userId]);
  });
  // PA-18 (R5 line S): npm start, npm run worker and the launcher's children all
  // come through here, so old sessions, tasks and monitors are moved in on every
  // start (idempotent). Loaded lazily: it registers the worker's "legacy" start-up check.
  const {runLegacyWork}=await import("../desktop/legacy-work.ts");
  await runLegacyWork(database,scope);
}

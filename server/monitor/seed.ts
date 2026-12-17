import type { Pool } from "pg";

import { MonitorDatabase } from "./store/database.ts";
import type { Actor } from "./domain.ts";
import { allFixtureIdentities, fixtureIdentities } from "./auth.ts";

const capabilityIds = [
  "10000000-0000-4000-8000-000000000001",
  "10000000-0000-4000-8000-000000000002",
];

function membershipRole(actor: Actor): string {
  if (actor.roles.includes("super_admin")) return "ADMIN";
  if (actor.roles.includes("admin")) return "ADMIN";
  if (actor.roles.includes("operator")) return "MEMBER";
  return "VIEWER";
}

export async function seedLocalFixture(pool: Pool): Promise<void> {
  const database = new MonitorDatabase(pool);
  for (const identity of allFixtureIdentities()) {
    const actor: Actor = {
      userId: identity.id,
      displayName: identity.displayName,
      organizationId: identity.organizationId,
      projectId: identity.projectId,
      roles: identity.roles,
      authMode: "fixture",
      csrfToken: "seed-only",
    };
    const scope = {
      organizationId: actor.organizationId,
      projectId: actor.projectId,
      userId: actor.userId,
    };
    await database.transaction(scope, async (tx) => {
      const orgName = actor.organizationId.endsWith("0001") ? "合成组织 A" : "合成组织 B";
      const orgSlug = actor.organizationId.endsWith("0001") ? "fixture-org-a" : "fixture-org-b";
      const projectName = actor.projectId.endsWith("0101") ? "合成监控项目 A" : "合成监控项目 B";
      await tx.query(
        `INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, slug = EXCLUDED.slug`,
        [actor.organizationId, orgName, orgSlug],
      );
      await tx.query(
        `INSERT INTO projects (id, organization_id, name) VALUES ($1, $2, $3)
         ON CONFLICT (organization_id, id) DO UPDATE SET name = EXCLUDED.name`,
        [actor.projectId, actor.organizationId, projectName],
      );
      await tx.query(
        `INSERT INTO project_memberships (organization_id, project_id, user_id, role, status)
         VALUES ($1, $2, $3, $4, 'ACTIVE')
         ON CONFLICT (organization_id, project_id, user_id)
         DO UPDATE SET role = EXCLUDED.role, status = 'ACTIVE'`,
        [actor.organizationId, actor.projectId, actor.userId, membershipRole(actor)],
      );
    });
  }

  const admin = fixtureIdentities[0];
  if (!admin) return;
  const scope = { organizationId: admin.organizationId, projectId: admin.projectId, userId: admin.id };
  await database.transaction(scope, async (tx) => {
    await tx.query(
      `INSERT INTO capabilities
        (id, organization_id, project_id, name, business_domain, object_type, tags,
         source_type, source_ref, scope, input_contract, output_contract, refresh_seconds,
         version, status, created_by)
       VALUES
        ($1, $2, $3, '合成发版异常样本', '研发发布', 'release', ARRAY['fixture','release'],
         'DATA_SOURCE', 'fixture://release-events', '{"project":"synthetic"}'::jsonb,
         '{"type":"object","properties":{"from":{"type":"string","maxLength":80},"to":{"type":"string","maxLength":80}}}'::jsonb,
         '{"items":"array","cursor":"string|null"}'::jsonb, 60, 1, 'ACTIVE', $4),
        ($5, $2, $3, '合成风险复核指引', '研发发布', 'release', ARRAY['fixture','skill'],
         'SKILL', 'fixture://release-risk-review', '{"project":"synthetic"}'::jsonb,
         '{"event":"object","evidence":"array"}'::jsonb,
         '{"verdict":"PASS|RISK|UNKNOWN","evidence":"array"}'::jsonb, NULL, 1, 'ACTIVE', $4)
       ON CONFLICT (organization_id, project_id, id) DO UPDATE
         SET input_contract = EXCLUDED.input_contract
         WHERE capabilities.source_ref = EXCLUDED.source_ref`,
      [capabilityIds[0], admin.organizationId, admin.projectId, admin.id, capabilityIds[1]],
    );
  });
}

export const RESEARCH_NAME = "资料助手";

// The assignment is recorded on the originating, member-scoped turn. Later revisions
// can be reassigned while the initial search steps still belong to the research worker.
export const researchOriginSql = `(t.request_id LIKE 'follow:%' AND EXISTS (
  SELECT 1 FROM monitor_chat_turns src WHERE src.organization_id=t.organization_id AND src.project_id=t.project_id
    AND src.user_id=t.user_id AND src.chat_id=t.parent_chat_id AND t.request_id='follow:'||src.id::text
    AND src.routing->>'taskId'=t.id::text AND src.routing->>'action'='lookup' AND src.routing ? 'research'))`;
export const researchTaskSql = `(t.owner_kind='sub' AND t.managed_bot_id IS NULL AND t.revision=1 AND ${researchOriginSql})`;

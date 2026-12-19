-- Memory line L2 (docs/个人助理/MonitorBot记忆与学习设计方案.md §9): the routing planner's raw output is kept on its turn
-- (routing.planner) for 7 days. The cleanup reads only the member's turns that still carry one.
CREATE INDEX monitor_chat_planner_output ON monitor_chat_turns (organization_id, project_id, user_id, created_at)
  WHERE routing ? 'planner';

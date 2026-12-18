// The chat, reminders and download route all use the same successful attempt.
// Only paths checked by the server count. Never accept a path from a request or Bot report.
export const verifiedFiles = `
  SELECT ac.workspace_path, ac.checks
  FROM monitor_task_acceptance_criteria ac
  JOIN monitor_task_acceptance_results ar USING (organization_id,project_id,user_id,task_id,task_revision)
  WHERE ac.organization_id=v.organization_id AND ac.project_id=v.project_id AND ac.user_id=v.user_id
    AND ac.task_id=v.task_id AND ac.task_revision=v.revision AND ar.attempt=v.result_attempt
    AND v.result_status='DONE' AND ar.verdict='PASSED'
    AND ac.checks @? '$[*] ? (@.kind == "file_exists" || @.kind == "csv_header" || @.kind == "file_contains" || @.kind == "json_field")'`;

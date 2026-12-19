// One allowlist for the transcript, download indices and file browser. A server-installed
// row check judges the result file even when the planner added no other check of its path.
export const deliveryKinds = ["file_exists", "svg_image", "html_element", "csv_header", "file_contains", "json_field", "row_selection"];
const filePredicate = deliveryKinds.map(kind => `@.kind == "${kind}"`).join(" || ");

// The chat, reminders and download route all use the same successful attempt.
// Only paths checked by the server count. Never accept a path from a request or Bot report.
export const verifiedFiles = `
  SELECT ac.workspace_path, ac.checks
  FROM monitor_task_acceptance_criteria ac
  JOIN monitor_task_acceptance_results ar USING (organization_id,project_id,user_id,task_id,task_revision)
  WHERE ac.organization_id=v.organization_id AND ac.project_id=v.project_id AND ac.user_id=v.user_id
    AND ac.task_id=v.task_id AND ac.task_revision=v.revision AND ar.attempt=v.result_attempt
    AND v.result_status='DONE' AND ar.verdict='PASSED'
    AND ac.checks @? '$[*] ? (${filePredicate})'
    -- Flywheel P0-04 / R3 P2-3 (r20a S6): a file changed after its pass is not delivered as done; the result card asks
    -- which one to use. The snapshot is written when the result is told (local-reminders.ts deliveryOf); before that,
    -- chat.ts compares the files itself and readDelivery refuses a file changed after the result.
    AND NOT EXISTS (SELECT 1 FROM monitor_delivery_snapshots s WHERE s.organization_id=v.organization_id
      AND s.project_id=v.project_id AND s.user_id=v.user_id AND s.task_id=v.task_id AND s.revision=v.revision AND s.changed)`;

import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import type { StoreTransaction } from "./store/types.ts";
import { taskWorkspace } from "./authorization.ts";
import { safeRelative } from "./managed-bots/spec.ts";
import { verifiedFiles } from "./verified-files-sql.ts";

export type FileCheck = { kind: string; path?: string; columns?: string[] };
export function checkedPaths(checks: FileCheck[]) {
  return [...new Set(checks.flatMap(c => {
    if (!["file_exists", "svg_image", "html_element", "csv_header", "file_contains", "json_field"].includes(c.kind)) return [];
    const path = safeRelative(c.path);
    return path && !path.includes("\\") ? [path] : [];
  }))];
}

/** Flywheel P0-04 / R3 P2-3: a result whose judged file changed after the pass, after its title (also spliced into chat.ts SQL: no quotes). */
export const CHANGED_RESULT = "的产物在验收后被改过，现在这份没核对过，没按完成交给你。要用哪份，在主会话的结果卡上选。";
/** R3b N3: the same result once the owner picked (followed by RESULT_CHOICES' words, also spliced into chat.ts SQL). */
export const CHANGED_PICKED = "的产物在验收后被改过，你选了";

export function fileMessage(title: string, checks: FileCheck[], summary?: string | null) {
  const paths = checkedPaths(checks);
  if (!paths.length) return;
  const files = paths.map(p => basename(p));
  const columns = paths.length === 1 && checks.find(c => c.kind === "csv_header" && c.path === paths[0])?.columns;
  const content = columns && columns.length
    ? `CSV 文件已做好，包含 ${columns.slice(0, 8).join("、")}${columns.length > 8 ? " 等" : " 这"} ${columns.length} 列。`
    : `「${title}」已完成，${files.length > 1 ? files.length + " 个" : ""}文件已生成。` +
      (summary?.trim() ? " " + summary.trim().slice(0, 160) + (summary.trim().length > 160 ? "…" : "") : "");
  return { content, files };
}

export async function deliveryFile(tx: StoreTransaction, resultId: string, index: number, chatId?: string) {
  const { organizationId, projectId, userId } = tx.scope;
  const row = (await tx.query<{task_id: string; workspace_id:string|null; workspace_path: string; result_at: Date; checks: FileCheck[]}>(`
    SELECT v.task_id, v.workspace_id, v.result_at, f.workspace_path, f.checks FROM monitor_task_revisions v
    CROSS JOIN LATERAL (${verifiedFiles}) f
    WHERE v.organization_id=$1 AND v.project_id=$2 AND v.user_id=$3 AND v.result_id=$4
      AND ($5::uuid IS NULL OR v.result_chat_id=$5 OR (v.reply_chat_id IS NULL AND EXISTS (
        SELECT 1 FROM monitor_tasks t WHERE t.organization_id=v.organization_id AND t.project_id=v.project_id
          AND t.user_id=v.user_id AND t.id=v.task_id AND t.parent_chat_id=$5)))`,
    [organizationId, projectId, userId, resultId, chatId ?? null])).rows[0];
  const path = row && checkedPaths(row.checks)[index];
  if (row && path) return { path, taskId: row.task_id, workspace: row.workspace_path, at: row.result_at,
    ...(row.workspace_id ? {workspaceId:row.workspace_id} : {}) };
}

// Refuse links (including parent symlinks), replacements and files changed after delivery.
// Read the opened descriptor only, with the verifier's 5 MiB limit.
export async function readDelivery(root: string, file: NonNullable<Awaited<ReturnType<typeof deliveryFile>>>) {
  const workspace = taskWorkspace(await realpath(root), file.workspaceId ?? file.taskId);
  if (workspace !== file.workspace) return;
  return readResultBytes(workspace, file.path, file.at);
}

// Accepted snapshots and a user's explicit choice of the current file use the
// same bounded, link-free read. The caller checks the snapshot digest.
export async function readResultBytes(workspace:string, relative:string, deliveredAt?:Date) {
  if (safeRelative(relative)!==relative) return;
  const path = join(workspace, relative);
  if (await realpath(path) !== path) return;
  const expected = await lstat(path);
  if (!expected.isFile() || expected.nlink !== 1 || expected.size > 5 * 1024 * 1024 ||
      (deliveredAt && Math.floor(expected.ctimeMs) > deliveredAt.getTime())) return;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const sameFile = async () => {
      const s = await handle.stat();
      return s.dev === expected.dev && s.ino === expected.ino && s.ctimeMs === expected.ctimeMs &&
        s.size === expected.size && s.nlink === 1 && (await realpath(path)) === path;
    };
    if (!await sameFile()) return;
    const bytes = Buffer.alloc(expected.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return;
      offset += bytesRead;
    }
    if (await sameFile()) return { bytes, name: basename(path) };
  } finally { await handle.close(); }
}

import { key } from "./task-model.ts";
// The executor owns OAuth discovery, registration, PKCE, the loopback callback and tokens.
// Only these specific read tools may enter the owner's main session, never a wildcard.
export const providers = [
  {
    slug: "notion",
    label: "Notion",
    blurb: "查找和阅读页面与文档",
    url: "https://mcp.notion.com/mcp",
    login: "https://mcp.notion.com",
    tools: ["notion-search", "notion-fetch"],
  },
  {
    slug: "linear",
    label: "Linear",
    blurb: "查看项目、任务和进度",
    url: "https://mcp.linear.app/mcp/readonly",
    login: "https://mcp.linear.app",
    tools: ["list_issues", "get_issue", "list_projects", "get_project", "list_teams", "list_comments"],
  },
  {
    slug: "atlassian",
    label: "Atlassian",
    blurb: "搜索 Jira 事项和 Confluence 页面",
    url: "https://mcp.atlassian.com/v1/mcp/authv2",
    login: "https://auth.atlassian.com",
    tools: [
      "getAccessibleAtlassianResources",
      "getJiraIssue",
      "searchJiraIssuesUsingJql",
      "getConfluencePage",
      "searchConfluenceUsingCql",
      "search",
      "fetch",
    ],
  },
  {
    slug: "sentry",
    label: "Sentry",
    blurb: "查看项目异常和报错详情",
    url: "https://mcp.sentry.dev/mcp",
    login: "https://mcp.sentry.dev",
    tools: [
      "find_organizations",
      "find_projects",
      "get_issue_details",
      "search_issues",
      "search_events",
      "find_releases",
    ],
  },
];
export type Provider = (typeof providers)[number];
export interface AppServer {
  name: string;
  type?: string;
  url?: string;
  enabled: boolean;
  bot?: string;
  headerKeys?: string[];
  apps?: boolean;
  managedBy?: string;
  runsOn?: unknown;
  oauth?: unknown;
  auth?: string;
  offFor?: string[];
  accountId?: string;
  workspaceId?: string;
  subject?: string;
  user?: string;
  email?: string;
}
// Share exactly the same account fingerprint between connection cards and execution.
export function directAccountRef(entry:AppServer, bot:string, slug:string, status:string) {
  const identity = [entry.accountId,entry.subject,entry.user,entry.email].find(v=>typeof v==="string" && v.trim())?.trim();
  if (!identity && status === "connected") return undefined;
  return key(bot,slug,entry.name,status,identity ?? "",entry.workspaceId ?? "");
}

export type AppGrant = { slug: string; name: string };
export function ownedApp(s: AppServer, p: Provider, bot: string) {
  return (
    s.bot === bot &&
    s.type === "http" &&
    s.url === p.url &&
    s.name.startsWith("mb_" + p.slug + "_") &&
    /^[a-f0-9]{16}$/.test(s.name.slice(p.slug.length + 4)) &&
    !s.headerKeys?.length &&
    !s.apps &&
    !s.oauth &&
    !s.runsOn &&
    !s.managedBy &&
    !s.offFor?.includes(bot)
  );
}
export function grantedApps(servers: AppServer[], bot: string): AppGrant[] {
  return providers.flatMap((p) => {
    const matches = servers.filter((s) => ownedApp(s, p, bot));
    const s = matches[0];
    return matches.length === 1 && s?.enabled && s.auth === "signed-in" ? [{ slug: p.slug, name: s.name }] : [];
  });
}
export function appSelectors(grants: AppGrant[] = []) {
  return grants.flatMap((grant) => {
    const app = providers.find((p) => p.slug === grant.slug);
    if (
      !app ||
      !grant.name.startsWith("mb_" + app.slug + "_") ||
      !/^[a-f0-9]{16}$/.test(grant.name.slice(app.slug.length + 4))
    )
      return [];
    return app.tools.map((tool) => "mcp:" + grant.name + ":" + tool);
  });
}

// Match the executor's permission protocol exactly. Never infer access from a title or arguments.
export function appRead(tool: string, grants: AppGrant[] = []) {
  for (const grant of grants) {
    for (const selector of appSelectors([grant])) {
      const action = selector.split(":")[2]!;
      if (tool === "mcp__" + grant.name + "__" + action || tool === "@" + grant.name + "/" + action)
        return { ...grant, action };
    }
  }
  return undefined;
}

// Strictly single-item read tools per provider. Broad listing/search tools are never allowed here.
export const SINGLE_ITEM_TOOLS: Readonly<Record<string, readonly string[]>> = {
  linear: ["get_issue", "list_comments"],
  atlassian: ["getJiraIssue", "getConfluencePage"],
  notion: ["notion-fetch"],
  sentry: ["get_issue_details"],
};

const SINGLE_ITEM_ID_KEYS = ["id", "issueId", "issueIdOrKey", "page_id", "pageId", "issue_id"] as const;

function extractActionName(slug: string, tool: string): string {
  const mcpPrefix = new RegExp(`^mcp__mb_${slug}_[a-f0-9]{16}__`);
  if (mcpPrefix.test(tool)) return tool.replace(mcpPrefix, "");
  const atPrefix = new RegExp(`^@mb_${slug}_[a-f0-9]{16}/`);
  if (atPrefix.test(tool)) return tool.replace(atPrefix, "");
  return tool;
}

export function isSingleItemScopedTool(
  slug: string,
  tool: string,
  input: Record<string, unknown> | null | undefined,
  resourceId: string,
): { ok: true } | { ok: false; reason: string } {
  const allowed = SINGLE_ITEM_TOOLS[slug];
  if (!allowed || allowed.length === 0) {
    return { ok: false, reason: "provider_unsupported" };
  }
  if (typeof resourceId !== "string" || !resourceId.trim()) {
    return { ok: false, reason: "missing_resource_id" };
  }
  if (typeof tool !== "string" || !tool.trim()) {
    return { ok: false, reason: "missing_tool" };
  }
  const action = extractActionName(slug, tool);
  if (!allowed.includes(action)) {
    return { ok: false, reason: "tool_not_single_item" };
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, reason: "invalid_input" };
  }

  let matched = false;
  for (const field of SINGLE_ITEM_ID_KEYS) {
    const value = input[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || value !== resourceId) {
      return { ok: false, reason: "resource_id_mismatch" };
    }
    matched = true;
  }

  const idField: Record<string,readonly string[]> = {
    get_issue:["id"],list_comments:["issueId"],getJiraIssue:["issueIdOrKey"],
    getConfluencePage:["pageId"],"notion-fetch":["id","page_id"],get_issue_details:["issueId","issue_id"],
  };
  const ids = idField[action] ?? [];
  const named = ids.filter(field => input[field] === resourceId);
  if (!matched || named.length !== 1) {
    return { ok: false, reason: "resource_id_mismatch" };
  }
  for (const [field,value] of Object.entries(input)) {
    if (field === named[0]) continue;
    if (field === "cursor" && action === "list_comments" && typeof value === "string" && value.length <= 1000) continue;
    if (field === "cloudId" && slug === "atlassian" && typeof value === "string" && value.length > 0) continue;
    return {ok:false,reason:"unexpected_parameter"};
  }
  return { ok: true };
}

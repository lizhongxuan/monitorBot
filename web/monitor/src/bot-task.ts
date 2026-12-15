export interface BotTask {
  id: string;
  title: string;
  bot: string;
  kind: "运行" | "线程" | "长目标" | "计划";
  state: string;
  summary: string;
  createdAt: number;
  updatedAt: number;
  nextRunAt?: number;
}
export interface BotTaskPage {
  items: BotTask[];
  warning?: string;
}
export interface TaskActivity {
  id: string;
  at: number;
  label: string;
  tool?: string;
  result?: string;
  summary?: string;
  target?: string;
  input?: string;
  output?: string;
  clipped?: boolean;
}
export interface TaskNode {
  id: string;
  parent?: string;
  bot: string;
  title: string;
  state: string;
  result: string;
  awaited?: boolean;
  scheduledFor?: number;
  startedAt?: number;
  finishedAt?: number;
  hasSteps: boolean;
}
export interface ChatAnchor { chatId: string; turnId: string }
export interface BotTaskLog {
  task: BotTask;
  nodes: TaskNode[];
  entries: TaskActivity[];
  origin?: ChatAnchor;
  warning?: string;
  before?: string;
}

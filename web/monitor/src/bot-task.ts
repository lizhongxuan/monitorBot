export interface BotTask {
  id: string;
  title: string;
  bot: string;
  state: string;
  createdAt: number;
  updatedAt: number;
}
export interface BotTaskPage {
  items: BotTask[];
  warning?: string;
}
export interface TaskActivity {
  at: number;
  label: string;
  tool?: string;
  result?: string;
}
export interface BotTaskLog {
  task: BotTask;
  entries: TaskActivity[];
  before?: string;
}

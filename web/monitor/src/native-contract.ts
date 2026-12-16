export interface BotProfile {
  id: string;
  name: string;
  instanceId: string;
  model: string;
  intensity: string;
}
export interface BotDirectory {
  items: BotProfile[];
  candidates: BotProfile[];
  settings?: string;
  /** note: why the list is short (Kiro's list is still being read, or could not be read). */
  /** pending: the list is still being read; read the directory again shortly. */
  engines: {id:string; name:string; models:{id:string; label:string; levels:string[]}[]; note?:string; pending?:boolean}[];
}
/** POST /api/monitor/chats/bots/main/model: the main Bot's model, effective from its next turn. */
export interface MainModelBody { instanceId: string; model: string; intensity: string }

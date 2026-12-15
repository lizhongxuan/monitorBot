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
  engines: {id:string; name:string; models:{id:string; label:string; levels:string[]}[]}[];
}

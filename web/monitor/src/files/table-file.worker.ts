// From OpenMausBot 0.1.198 (Apache-2.0). See design/third_party/OpenMausBot/{LICENSE,NOTICE}.
import { parseTableFile } from "./table-data";

self.onmessage = (event: MessageEvent<{ text: string; delimiter: "," | "\t" }>) => {
  try { self.postMessage({ table: parseTableFile(event.data.text, event.data.delimiter) }); }
  catch (error) { self.postMessage({ error: error instanceof Error ? error.message : "format" }); }
};

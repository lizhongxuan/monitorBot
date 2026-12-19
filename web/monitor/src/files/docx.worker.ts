// Adapted for plain text only from OpenMausBot 0.1.198 (Apache-2.0). See design/third_party/OpenMausBot/{LICENSE,NOTICE}.
import mammoth from "mammoth";
import { assertOfficeZipInflates } from "./office-limits";

const TEXT_MAX_CHARS = 30 * 1024 * 1024;

self.onmessage = async (event: MessageEvent<{ bytes: ArrayBuffer }>) => {
  try {
    await assertOfficeZipInflates(new Uint8Array(event.data.bytes));
    const result = await mammoth.extractRawText({ arrayBuffer: event.data.bytes });
    if (result.value.length > TEXT_MAX_CHARS) throw new Error("size");
    self.postMessage({ text: result.value });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "format" });
  }
};

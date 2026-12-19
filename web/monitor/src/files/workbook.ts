// Adapted to accept XLSX only from OpenMausBot 0.1.198 (Apache-2.0). See design/third_party/OpenMausBot/{LICENSE,NOTICE}.
import { read } from "xlsx";
import { assertOfficeZipInflates, WORKBOOK_EXPANDED_MAX_BYTES } from "./office-limits";
import { readSheets, type SheetData } from "./xlsx-sheets";

const FIRST_ROWS = 200;
const SHEET_MAX_ROWS = 20_000;

/** Posts the first rows of every sheet, then up to SHEET_MAX_ROWS of each. */
export async function readWorkbook(bytes: Uint8Array, post: (message: { sheets: SheetData[]; partial: boolean }) => void): Promise<void> {
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error("format");
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) await assertOfficeZipInflates(bytes, WORKBOOK_EXPANDED_MAX_BYTES);
  post({ sheets: readSheets(read(bytes, { type: "array", dense: true, sheetRows: FIRST_ROWS + 1 }), FIRST_ROWS), partial: true });
  post({ sheets: readSheets(read(bytes, { type: "array", dense: true, sheetRows: SHEET_MAX_ROWS + 1 }), SHEET_MAX_ROWS), partial: false });
}

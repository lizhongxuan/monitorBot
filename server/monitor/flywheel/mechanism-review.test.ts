import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import type { MonitorDatabase } from "../store/database.ts";
import { publishReview, refreshReview, renderReview, reviewFile } from "./mechanism-review.ts";

const row = {
  task: "sensitive-id",
  revision: 1,
  attempt: 1,
  day: "2026-12-01",
  retried: true,
  passed: true,
  items: ["v1:row_selection.keep", "v1:row_selection.ignore"],
};

it("counts each symptom once per attempt, separates revisions and only prints reviewed text", () => {
  const text = renderReview([
    row,
    row,
    { ...row, attempt: 2, day: "2026-12-03", retried: false },
    { ...row, revision: 2, retried: false, passed: false },
    { ...row, task: "other-member-detail", day: "2026-12-31\nsecret", items: ["private-name.json", "query"] },
  ]);
  expect(text).toContain("共 4 次");
  expect(text).toContain("| 表格选行未通过 | 1 | 3 | 1 | 1 | 2 | 2026-12-03 |");
  expect(text).toContain("| 其他验收问题 | 1 | 1 | 0 | 1 | 1 | 未知 |");
  expect(text.indexOf("表格选行未通过")).toBeLessThan(text.indexOf("记录查询被拒绝"));
  expect(text).not.toMatch(/private-name|sensitive-id|other-member-detail|secret|row_selection/);
});

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "monitor-review-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const root = join(home, "growth", "local");
  return { home, root, file: join(root, reviewFile) };
}

it("publishes a single owner-only report and only replaces it if the content or permissions change", async () => {
  const { root, file } = await fixture();
  const body = renderReview([row]);
  await publishReview(root, body);
  const first = await lstat(file);
  expect(first.mode & 0o777).toBe(0o600);
  await publishReview(root, body);
  expect((await lstat(file)).ino).toBe(first.ino);
  await chmod(file, 0o644);
  await publishReview(root, body);
  expect((await lstat(file)).mode & 0o777).toBe(0o600);
  await publishReview(root, renderReview([]));
  expect(await readFile(file, "utf8")).toContain("共 0 次");
  expect(await readdir(root)).toEqual([reviewFile]);
});

it("never overwrites a user's notes or follows links out of the local profile", async () => {
  const { home, root, file } = await fixture();
  const notes = join(home, "notes");
  await mkdir(notes);
  await symlink(notes, join(home, "growth"));
  await expect(publishReview(root, renderReview([]))).rejects.toThrow("directory");
  expect(await readdir(notes)).toEqual([]);
  await rm(join(home, "growth"));
  await mkdir(root, { recursive: true });
  await symlink(join(notes, "missing"), file);
  await expect(publishReview(root, renderReview([]))).rejects.toThrow("Invalid review");
  await rm(file);
  const mine = "# MonitorBot 机制复盘\n手写记录";
  await writeFile(file, mine);
  await expect(publishReview(root, renderReview([]))).rejects.toThrow("Unknown review");
  expect(await readFile(file, "utf8")).toBe(mine);
});

it("does not read the database outside personal mode or with learning disabled", async () => {
  const unused = {} as MonitorDatabase;
  await refreshReview(unused, { learning: true });
  await refreshReview(unused, { personal: "local", learning: false });
});

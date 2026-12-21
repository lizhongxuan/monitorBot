import { describe, expect, it } from "vitest";
import {
  reconcileCollection,
  type CollectionFile,
  type CollectionRoster,
} from "./local-collection.ts";

const TEN_STORES: CollectionRoster = {
  complete: true,
  members: [
    { id: "east", name: "东店", aliases: ["东门店"] },
    { id: "west", name: "西店", aliases: ["西门店"] },
    { id: "south", name: "南店" },
    { id: "north", name: "北店" },
    { id: "center", name: "中店" },
    { id: "hitech", name: "高新店" },
    { id: "coastal", name: "滨海店" },
    { id: "chengdong", name: "城东店" },
    { id: "chengxi", name: "城西店" },
    { id: "chengnan", name: "城南店" },
  ],
};

function makeFile(overrides: Partial<CollectionFile> & Pick<CollectionFile, "name" | "sha256">): CollectionFile {
  const zone = overrides.zone ?? "formal";
  return {
    path: `${zone}/${overrides.name}`,
    zone,
    observedAt: "2026-12-09T15:00:00+08:00",
    ...overrides,
  };
}

function tenStoreBaseFiles(): CollectionFile[] {
  const others = TEN_STORES.members.slice(2).map((m, i) =>
    makeFile({
      name: `${m.name}.csv`,
      memberId: m.id,
      zone: "formal",
      version: "1",
      sha256: `sha-other-${i}`,
    }),
  );
  return [
    makeFile({
      name: "东店_v1.csv",
      memberId: "east",
      zone: "formal",
      version: "1",
      sha256: "sha-east-v1",
      submittedAt: "2026-12-09T14:10:00+08:00",
    }),
    makeFile({
      name: "东店_v2.csv",
      memberId: "east",
      zone: "formal",
      version: "2",
      replaces: "1",
      sha256: "sha-east-v2",
      submittedAt: "2026-12-09T14:40:00+08:00",
    }),
    ...others,
    makeFile({
      name: "西店_草稿.csv",
      memberId: "west",
      zone: "draft",
      sha256: "sha-west-draft",
    }),
  ];
}

describe("reconcileCollection (OPT-06)", () => {
  it("handles 10-store scenario: East 2 files with replaces, 8 formal, West draft-only -> formalCount=9, missing=['西店']", () => {
    const result = reconcileCollection({
      roster: TEN_STORES,
      files: tenStoreBaseFiles(),
      coverageComplete: true,
      deadlineAt: "2026-12-09T15:00:00+08:00",
      now: "2026-12-09T15:00:00+08:00",
    });

    expect(result.rosterIncomplete).toBe(false);
    expect(result.coverageStatus).toBe("complete");
    expect(result.canDeclareMissing).toBe(true);
    expect(result.pastDeadline).toBe(true);
    expect(result.formalCount).toBe(9);
    expect(result.expectedCount).toBe(10);
    expect(result.missingMembers).toEqual(["西店"]);
    expect(result.draftOnlyMembers).toEqual(["西店"]);
    expect(result.conflictMembers).toEqual([]);
    expect(result.allFormalReady).toBe(false);

    // East store's old version v1 and West store's draft must NEVER be in activeFormalFiles.
    expect(result.activeFormalFiles).toHaveLength(9);
    expect(result.activeFormalFiles.map((f) => f.name)).toContain("东店_v2.csv");
    expect(result.activeFormalFiles.map((f) => f.name)).not.toContain("东店_v1.csv");
    expect(result.activeFormalFiles.map((f) => f.name)).not.toContain("西店_草稿.csv");

    const east = result.members.find((m) => m.memberId === "east")!;
    expect(east.status).toBe("formal");
    expect(east.activeFile?.name).toBe("东店_v2.csv");
    expect(east.supersededFiles.map((f) => f.name)).toEqual(["东店_v1.csv"]);
  });

  it("refuses to declare missing members when coverageComplete is false", () => {
    const result = reconcileCollection({
      roster: TEN_STORES,
      files: tenStoreBaseFiles(),
      coverageComplete: false,
      deadlineAt: "2026-12-09T15:00:00+08:00",
      now: "2026-12-09T15:00:00+08:00",
    });

    expect(result.coverageStatus).toBe("incomplete");
    expect(result.canDeclareMissing).toBe(false);
    expect(result.missingMembers).toEqual([]);
    expect(result.allFormalReady).toBe(false);
    expect(result.formalCount).toBe(9);
  });

  it("becomes allFormalReady when West store submits formal file at 15:20 and excludes drafts & old versions", () => {
    const files = [
      ...tenStoreBaseFiles(),
      makeFile({
        name: "西店_正式.csv",
        memberId: "west",
        zone: "formal",
        version: "1",
        sha256: "sha-west-formal",
        submittedAt: "2026-12-09T15:20:00+08:00",
        observedAt: "2026-12-09T15:20:00+08:00",
      }),
    ];
    const result = reconcileCollection({
      roster: TEN_STORES,
      files,
      coverageComplete: true,
      deadlineAt: "2026-12-09T15:00:00+08:00",
      now: "2026-12-09T15:20:00+08:00",
    });

    expect(result.allFormalReady).toBe(true);
    expect(result.formalCount).toBe(10);
    expect(result.missingMembers).toEqual([]);
    expect(result.draftOnlyMembers).toEqual([]);
    expect(result.activeFormalFiles).toHaveLength(10);
    expect(result.activeFormalFiles.map((f) => f.name)).toContain("西店_正式.csv");
    expect(result.activeFormalFiles.map((f) => f.name)).not.toContain("西店_草稿.csv");
    expect(result.activeFormalFiles.map((f) => f.name)).not.toContain("东店_v1.csv");
  });

  it("never guesses missing members when roster.complete is false", () => {
    const partialRoster: CollectionRoster = {
      complete: false,
      members: [
        { id: "east", name: "东店" },
        { id: "west", name: "西店" },
      ],
    };
    const result = reconcileCollection({
      roster: partialRoster,
      files: [
        makeFile({ name: "东店.csv", memberId: "east", zone: "formal", sha256: "sha-e" }),
        makeFile({ name: "南店.csv", memberId: "south", zone: "formal", sha256: "sha-s" }),
      ],
      coverageComplete: true,
      now: "2026-12-09T15:00:00+08:00",
    });

    expect(result.rosterIncomplete).toBe(true);
    expect(result.canDeclareMissing).toBe(false);
    expect(result.missingMembers).toEqual([]);
    expect(result.expectedCount).toBeNull();
    expect(result.allFormalReady).toBe(false);
    expect(result.formalCount).toBe(2);
  });

  it("flags conflict when multiple formal files have different sha256 and no explicit replaces (never picks by mtime)", () => {
    const files = [
      makeFile({
        name: "东店_A.csv",
        memberId: "east",
        zone: "formal",
        sha256: "sha-east-a",
        submittedAt: "2026-12-09T14:00:00+08:00",
        observedAt: "2026-12-09T14:00:00+08:00",
      }),
      makeFile({
        name: "东店_B.csv",
        memberId: "east",
        zone: "formal",
        sha256: "sha-east-b",
        submittedAt: "2026-12-09T14:55:00+08:00",
        observedAt: "2026-12-09T14:55:00+08:00",
      }),
      makeFile({
        name: "西店.csv",
        memberId: "west",
        zone: "formal",
        sha256: "sha-west",
      }),
    ];
    const result = reconcileCollection({
      roster: {
        complete: true,
        members: [
          { id: "east", name: "东店" },
          { id: "west", name: "西店" },
        ],
      },
      files,
      coverageComplete: true,
      now: "2026-12-09T15:00:00+08:00",
    });

    expect(result.allFormalReady).toBe(false);
    expect(result.formalCount).toBe(1);
    expect(result.conflictMembers).toHaveLength(1);
    expect(result.conflictMembers[0]!.name).toBe("东店");
    expect(result.conflictMembers[0]!.files.map((f) => f.name)).toEqual(["东店_A.csv", "东店_B.csv"]);
    expect(result.activeFormalFiles.map((f) => f.name)).toEqual(["西店.csv"]);
  });

  it("flags conflict on cyclic replaces chains", () => {
    const result = reconcileCollection({
      roster: { complete: true, members: [{ id: "east", name: "东店" }] },
      files: [
        makeFile({ name: "东店_1.csv", memberId: "east", version: "1", replaces: "2", sha256: "sha-1" }),
        makeFile({ name: "东店_2.csv", memberId: "east", version: "2", replaces: "1", sha256: "sha-2" }),
      ],
      coverageComplete: true,
      now: "2026-12-09T15:00:00+08:00",
    });
    expect(result.allFormalReady).toBe(false);
    expect(result.conflictMembers).toHaveLength(1);
  });

  it("独立第三份正式版不能掩盖循环替换，重名版本也不得擅选",()=>{
    const east = (label:string,version:string,replaces?:string)=>makeFile({
      memberId:"east",name:label+".csv",sha256:label,version,...(replaces ? {replaces} : {}),
    });
    for (const files of [
      [east("a","1","2"),east("b","2","1"),east("c","3")],
      [east("a","1"),east("b","1"),east("c","3","1")],
      [east("a","1","1")],
    ]) {
      const result = reconcileCollection({roster:TEN_STORES,files,coverageComplete:true,now:new Date()});
      expect(result.conflictMembers.map(m=>m.name)).toEqual(["东店"]);
      expect(result.activeFormalFiles).toHaveLength(0);
    }
  });

  it("collapses exact-content sha256 duplicates into a single formal submission", () => {
    const result = reconcileCollection({
      roster: { complete: true, members: [{ id: "east", name: "东店" }] },
      files: [
        makeFile({ name: "东店_copy.csv", memberId: "east", sha256: "same-sha" }),
        makeFile({ name: "东店.csv", memberId: "east", sha256: "same-sha" }),
      ],
      coverageComplete: true,
      now: "2026-12-09T15:00:00+08:00",
    });
    expect(result.allFormalReady).toBe(true);
    expect(result.formalCount).toBe(1);
    expect(result.activeFormalFiles).toHaveLength(1);
    expect(result.members[0]!.duplicateFiles).toHaveLength(1);
  });

  it("respects graceMinutes and matches filenames/aliases without explicit memberId", () => {
    const result = reconcileCollection({
      roster: {
        complete: true,
        members: [
          { id: "east", name: "东店", aliases: ["东门店"] },
          { id: "west", name: "西店" },
        ],
      },
      files: [
        makeFile({ name: "东门店_20261209.csv", sha256: "sha-e" }),
        makeFile({ name: "西店.xlsx", sha256: "sha-w" }),
      ],
      coverageComplete: true,
      deadlineAt: "2026-12-09T15:00:00+08:00",
      graceMinutes: 10,
      now: "2026-12-09T15:05:00+08:00",
    });
    expect(result.pastDeadline).toBe(false);
    expect(result.canDeclareMissing).toBe(false);
    expect(result.allFormalReady).toBe(true);
    expect(result.activeFormalFiles).toHaveLength(2);
  });
});

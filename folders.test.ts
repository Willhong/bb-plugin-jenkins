import { describe, expect, it } from "vitest";
import type { JenkinsJob } from "./server";
import { folderContents, folderTrail, parentFolder } from "./folders";

function job(fullName: string, overrides: Partial<JenkinsJob> = {}): JenkinsJob {
  return {
    fullName,
    displayName: fullName,
    url: "",
    buildable: true,
    status: "Success",
    building: false,
    description: "",
    lastBuildNumber: 1,
    lastBuildResult: "SUCCESS",
    lastBuildTimestamp: 0,
    lastBuildDurationMs: 0,
    ...overrides,
  };
}

const JOBS = [
  job("apps/cdp/dev/backend/api", { status: "Failure" }),
  job("apps/cdp/dev/backend/portal"),
  job("apps/cdp/dev/frontend/main", { building: true }),
  job("apps/ckb/axleon-deploy"),
  job("standalone"),
];

describe("folder contents", () => {
  it("splits the root into folders and loose jobs", () => {
    const { folders, jobs } = folderContents(JOBS, "");

    expect(folders.map((folder) => folder.path)).toEqual(["apps"]);
    expect(jobs.map((entry) => entry.fullName)).toEqual(["standalone"]);
  });

  it("counts every job beneath a folder, not just its direct children", () => {
    // "apps" holds nothing directly; a collapsed branch still has to report
    // what is inside it or the row reads as empty.
    const { folders } = folderContents(JOBS, "");

    expect(folders[0]).toEqual({
      name: "apps",
      path: "apps",
      jobCount: 4,
      failing: 1,
      building: 1,
    });
  });

  it("descends one level at a time", () => {
    expect(folderContents(JOBS, "apps").folders.map((f) => f.path)).toEqual([
      "apps/cdp",
      "apps/ckb",
    ]);
    expect(folderContents(JOBS, "apps/cdp/dev/backend").jobs.map((j) => j.fullName)).toEqual([
      "apps/cdp/dev/backend/api",
      "apps/cdp/dev/backend/portal",
    ]);
    expect(folderContents(JOBS, "apps/cdp/dev/backend").folders).toEqual([]);
  });

  it("does not treat a sibling with a shared name prefix as a child", () => {
    // "apps-legacy" starts with "apps" but is not inside it; matching on the
    // raw prefix without the separator would swallow it.
    const jobs = [job("apps/one"), job("apps-legacy/two")];

    expect(folderContents(jobs, "apps").jobs.map((entry) => entry.fullName)).toEqual([
      "apps/one",
    ]);
  });

  it("returns nothing for a folder that does not exist", () => {
    expect(folderContents(JOBS, "nope")).toEqual({ folders: [], jobs: [] });
  });
});

describe("breadcrumbs", () => {
  it("builds a clickable trail, root excluded", () => {
    expect(folderTrail("apps/cdp/dev")).toEqual([
      { name: "apps", path: "apps" },
      { name: "cdp", path: "apps/cdp" },
      { name: "dev", path: "apps/cdp/dev" },
    ]);
    expect(folderTrail("")).toEqual([]);
  });

  it("finds the folder a job sits in", () => {
    expect(parentFolder("apps/cdp/dev/backend/api")).toBe("apps/cdp/dev/backend");
    expect(parentFolder("standalone")).toBe("");
  });
});

// Folder grouping for the job list, kept out of app.tsx so it is testable
// without a DOM.
//
// Jenkins already encodes the hierarchy in each job's full name
// (`apps/cdp/dev/backend/api`), and the listing walks folders all the way
// down, so the tree can be rebuilt here from the flat list the server sends.
// This install has ~400 jobs six levels deep; a flat table is unreadable at
// that size, and a drill-down keeps each screen to one level.
import type { JenkinsJob } from "./server.js";

export interface FolderEntry {
  /** The segment itself, e.g. "backend". */
  name: string;
  /** The full folder path, e.g. "apps/cdp/dev/backend". */
  path: string;
  /** Jobs anywhere beneath this folder, not just its direct children. */
  jobCount: number;
  /** How many of those are currently failing, for an at-a-glance badge. */
  failing: number;
  /** How many are mid-build. */
  building: number;
}

export interface FolderContents {
  folders: FolderEntry[];
  jobs: JenkinsJob[];
}

/** "Failure" is the normalized red ball; see normalizeColor in server.ts. */
function isFailing(job: JenkinsJob): boolean {
  return job.status === "Failure";
}

/**
 * Splits the jobs that live under `folder` into its immediate subfolders and
 * its direct jobs. `folder` is "" for the root.
 *
 * Subfolder counts are recursive: a folder shows every job beneath it, not
 * just the ones directly inside, so a collapsed branch still reports what it
 * holds.
 */
export function folderContents(
  jobs: readonly JenkinsJob[],
  folder: string,
): FolderContents {
  const prefix = folder.length === 0 ? "" : `${folder}/`;
  const direct: JenkinsJob[] = [];
  const byChild = new Map<string, FolderEntry>();

  for (const job of jobs) {
    if (!job.fullName.startsWith(prefix)) continue;
    const rest = job.fullName.slice(prefix.length);
    if (rest.length === 0) continue;
    const separator = rest.indexOf("/");
    if (separator === -1) {
      direct.push(job);
      continue;
    }
    const name = rest.slice(0, separator);
    const path = `${prefix}${name}`;
    const entry = byChild.get(name) ?? {
      name,
      path,
      jobCount: 0,
      failing: 0,
      building: 0,
    };
    entry.jobCount += 1;
    if (isFailing(job)) entry.failing += 1;
    if (job.building) entry.building += 1;
    byChild.set(name, entry);
  }

  return {
    folders: [...byChild.values()].sort((left, right) =>
      left.name.localeCompare(right.name),
    ),
    jobs: direct.sort((left, right) => left.fullName.localeCompare(right.fullName)),
  };
}

/**
 * The clickable trail for `folder`, root first. The root itself is not
 * included — callers render it as their own "All jobs" crumb.
 */
export function folderTrail(folder: string): Array<{ name: string; path: string }> {
  if (folder.length === 0) return [];
  const segments = folder.split("/").filter((segment) => segment.length > 0);
  return segments.map((name, index) => ({
    name,
    path: segments.slice(0, index + 1).join("/"),
  }));
}

/** The folder a job sits in, "" when it is at the root. */
export function parentFolder(fullName: string): string {
  const separator = fullName.lastIndexOf("/");
  return separator === -1 ? "" : fullName.slice(0, separator);
}

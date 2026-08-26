// bb-plugin-jenkins — the backend.
//
// A Jenkins browser that can also start work. Reads (jobs, builds, console
// logs) go straight through; writes (trigger, stop) are gated:
//
//   - the panel asks with a confirm dialog before calling the write rpc,
//   - the agent tool blocks on `bb.ui.requestInput` so a human approves the
//     exact job and parameters before anything reaches Jenkins,
//   - `bb jenkins build|stop` refuses without an explicit `--yes`.
//
// That gate is the whole reason this plugin may write at all, unlike the Argo
// CD plugin next door which is read-only. Do not add a write path that skips
// it.
//
// Transport is the Jenkins REST API over HTTP Basic (user + API token). There
// is no CLI mode: `jenkins-cli.jar` is a per-server download rather than
// something a host reliably already has.
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const SYNC_INTERVAL_MS = 60_000;
const API_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
/** Console logs are unbounded; only the tail is ever useful for diagnosis. */
const CONSOLE_TAIL_BYTES = 64 * 1024;
const DETAIL_CACHE_MS = 10_000;
const RECENT_BUILDS = 20;
/**
 * How many folder levels one listing request reaches. This is a batching
 * factor, not a ceiling: folders that come back truncated are re-queried as
 * fresh roots (see `collectJobs`), so nesting is effectively unbounded.
 */
const FOLDER_DEPTH = 4;
/** Safety bounds on that re-querying, so a cycle or a huge tree cannot spin. */
const MAX_FOLDER_ROUNDS = 6;
const MAX_FOLDER_REQUESTS = 300;
const CONFIRM_RENDERER_ID = "jenkins-confirm-write";

const CONFIG_HINT =
  "Set the server URL, your Jenkins user name, and an API token (Jenkins → your user → Configure → API Token) in the Jenkins plugin settings, then reload the plugin.";

// ---------------------------------------------------------------------------
// Normalized domain types. Every field is required: the Jenkins boundary is
// parsed leniently below, then defaults are filled in exactly once so nothing
// downstream has to re-handle a missing field.
// ---------------------------------------------------------------------------

const jobSchema = z
  .object({
    fullName: z.string(),
    displayName: z.string(),
    url: z.string(),
    buildable: z.boolean(),
    /** Normalized from Jenkins' ball colors — see `normalizeColor`. */
    status: z.string(),
    building: z.boolean(),
    description: z.string(),
    lastBuildNumber: z.number(),
    lastBuildResult: z.string(),
    lastBuildTimestamp: z.number(),
    lastBuildDurationMs: z.number(),
  })
  .strict();

const buildSchema = z
  .object({
    number: z.number(),
    result: z.string(),
    building: z.boolean(),
    timestamp: z.number(),
    durationMs: z.number(),
    url: z.string(),
    displayName: z.string(),
    cause: z.string(),
  })
  .strict();

const parameterSchema = z
  .object({
    name: z.string(),
    type: z.string(),
    defaultValue: z.string(),
    description: z.string(),
    choices: z.array(z.string()),
  })
  .strict();

const threadLinkSchema = z
  .object({
    job: z.string(),
    buildNumber: z.number(),
    threadId: z.string(),
    createdAt: z.string(),
  })
  .strict();

// The row types are exported so app.tsx can name them in its table props
// without redeclaring the shape; the import is type-only and erased, so
// nothing from this module reaches the frontend bundle.
export type JenkinsJob = z.infer<typeof jobSchema>;
export type JenkinsBuild = z.infer<typeof buildSchema>;
export type JenkinsParameter = z.infer<typeof parameterSchema>;
type ThreadLink = z.infer<typeof threadLinkSchema>;

interface BbProjectSummary {
  id: string;
}

interface SpawnedThreadSummary {
  id: string;
}

// ---------------------------------------------------------------------------
// The Jenkins wire boundary. Jenkins' `/api/json` shape varies by plugin set
// and job type, so every leaf is optional here and normalized immediately
// afterwards.
// ---------------------------------------------------------------------------

const rawBuildSchema = z.object({
  number: z.number().optional(),
  result: z.string().nullable().optional(),
  building: z.boolean().optional(),
  timestamp: z.number().optional(),
  duration: z.number().optional(),
  url: z.string().optional(),
  displayName: z.string().optional(),
  actions: z
    .array(
      z
        .object({
          causes: z
            .array(z.object({ shortDescription: z.string().optional() }))
            .optional(),
        })
        .loose(),
    )
    .optional(),
});

const rawJobSchema = z.object({
  fullName: z.string().optional(),
  name: z.string().optional(),
  displayName: z.string().optional(),
  url: z.string().optional(),
  buildable: z.boolean().optional(),
  color: z.string().optional(),
  description: z.string().nullable().optional(),
  lastBuild: rawBuildSchema.nullable().optional(),
});

/**
 * A node in the job tree. Folders, multibranch projects, and organization
 * folders are all "jobs" to Jenkins that happen to carry a nested `jobs`
 * array; only buildable items carry `color`. See `flattenJobs`.
 */
interface RawJobNode extends z.infer<typeof rawJobSchema> {
  jobs?: RawJobNode[] | null;
}

const rawJobNodeSchema: z.ZodType<RawJobNode> = z.lazy(() =>
  rawJobSchema.extend({
    jobs: z.array(rawJobNodeSchema).nullable().optional(),
  }),
);

const rawJobListSchema = z.object({
  jobs: z.array(rawJobNodeSchema).nullable().optional(),
});

const rawParameterDefinitionSchema = z.object({
  name: z.string().optional(),
  type: z.string().optional(),
  description: z.string().nullable().optional(),
  choices: z.array(z.string()).optional(),
  defaultParameterValue: z
    .object({ value: z.unknown().optional() })
    .nullable()
    .optional(),
});

const rawJobDetailSchema = rawJobSchema.extend({
  builds: z.array(rawBuildSchema).nullable().optional(),
  property: z
    .array(
      z
        .object({
          parameterDefinitions: z
            .array(rawParameterDefinitionSchema)
            .optional(),
        })
        .loose(),
    )
    .optional(),
});

const rawCrumbSchema = z.object({
  crumb: z.string(),
  crumbRequestField: z.string(),
});

const rawWhoAmISchema = z.object({
  id: z.string().nullable().optional(),
  fullName: z.string().nullable().optional(),
});

// ---------------------------------------------------------------------------
// rpc contract
// ---------------------------------------------------------------------------

const filterInputSchema = z
  .object({
    search: z.string().default(""),
    status: z.string().default(""),
  })
  .strict();

const statusResultSchema = z
  .object({
    serverUrl: z.string(),
    username: z.string(),
    ready: z.boolean(),
    error: z.string().nullable(),
    lastSyncedAt: z.string().nullable(),
    jobCount: z.number(),
  })
  .strict();

const listResultSchema = z
  .object({
    jobs: z.array(jobSchema),
    statuses: z.array(z.string()),
    lastSyncedAt: z.string().nullable(),
    error: z.string().nullable(),
  })
  .strict();

const jobResultSchema = z
  .object({
    job: jobSchema,
    builds: z.array(buildSchema),
    parameters: z.array(parameterSchema),
    links: z.array(threadLinkSchema),
  })
  .strict();

const buildResultSchema = z
  .object({
    build: buildSchema,
    job: z.string(),
    /** Tail of the console log, oldest-truncated. */
    console: z.string(),
    truncated: z.boolean(),
  })
  .strict();

export type JenkinsStatus = z.infer<typeof statusResultSchema>;
export type JenkinsJobList = z.infer<typeof listResultSchema>;
export type JenkinsJobDetail = z.infer<typeof jobResultSchema>;
export type JenkinsBuildDetail = z.infer<typeof buildResultSchema>;

/** A trigger's parameters, as the confirmation dialog and Jenkins both see them. */
const buildParameterInputSchema = z
  .object({ name: z.string().min(1), value: z.string() })
  .strict();

export const jenkinsRpcContract = defineRpcContract({
  status: {
    input: z.null(),
    output: statusResultSchema,
  },
  listJobs: {
    input: filterInputSchema,
    output: listResultSchema,
  },
  getJob: {
    input: z.object({ job: z.string().min(1) }).strict(),
    output: jobResultSchema,
  },
  getBuild: {
    input: z
      .object({ job: z.string().min(1), number: z.number().int().positive() })
      .strict(),
    output: buildResultSchema,
  },
  /** Refreshes BB's cache from Jenkins. Does not build anything. */
  refreshCache: {
    input: z.null(),
    output: z.object({ jobs: z.number() }).strict(),
  },
  /**
   * Starts a build. The panel confirms before calling this; the agent path
   * goes through `jenkins_trigger_build`, which confirms via
   * `bb.ui.requestInput` instead.
   */
  triggerBuild: {
    input: z
      .object({
        job: z.string().min(1),
        parameters: z.array(buildParameterInputSchema).default([]),
      })
      .strict(),
    output: z.object({ queued: z.boolean() }).strict(),
  },
  stopBuild: {
    input: z
      .object({ job: z.string().min(1), number: z.number().int().positive() })
      .strict(),
    output: z.object({ stopped: z.boolean() }).strict(),
  },
  spawnThread: {
    input: z
      .object({ job: z.string().min(1), number: z.number().int().positive() })
      .strict(),
    output: z.object({ threadId: z.string() }).strict(),
  },
});

const USAGE = [
  "Usage:",
  "  bb jenkins status                   Show the connection and cache state",
  "  bb jenkins jobs [--search Q] [--status S]",
  "  bb jenkins job <name>               Show one job with its recent builds",
  "  bb jenkins builds <name>            List a job's recent builds",
  "  bb jenkins log <name> [number]      Print a build's console log tail",
  "  bb jenkins build <name> [--param K=V]... --yes   Start a build",
  "  bb jenkins stop <name> <number> --yes            Abort a running build",
  "  bb jenkins refresh                  Refresh BB's cache from Jenkins",
  "",
  "`build` and `stop` change Jenkins and require an explicit --yes.",
].join("\n");

// ---------------------------------------------------------------------------
// Pure helpers — exported so they are unit-testable without a plugin host.
// ---------------------------------------------------------------------------

export function needsConfiguration(message: string): Error {
  return Object.assign(new Error(message), {
    name: "NeedsConfigurationError",
  });
}

/** Trims a user-typed server URL into an origin, defaulting to https. */
export function normalizeServerUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (trimmed.length === 0) return null;
  const scheme = trimmed.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1]?.toLowerCase();
  // Reject a foreign scheme outright rather than prefixing it: "ftp://host"
  // would otherwise become "https://ftp//host", which parses to the host "ftp".
  if (scheme !== undefined && scheme !== "http" && scheme !== "https") return null;
  const withScheme = scheme === undefined ? `https://${trimmed}` : trimmed;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    // Jenkins is often reverse-proxied under a path prefix (/jenkins), so the
    // pathname is kept rather than trimmed to the origin.
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

/** Splits a comma/whitespace separated settings list into distinct entries. */
export function parseNameList(raw: string): string[] {
  const seen = new Set<string>();
  for (const entry of raw.split(/[\s,]+/)) {
    const name = entry.trim();
    if (name.length > 0) seen.add(name);
  }
  return [...seen];
}

/**
 * A Jenkins job full name is `folder/child/job` for jobs nested in folders.
 *
 * Only traversal is rejected. Everything else is safe because `jobPath`
 * percent-encodes each segment, so a space, parenthesis, "?" or "#"
 * addresses a job literally named that -- and Jenkins allows all of them, so
 * an allowlist here would hide real jobs behind a false "invalid job name"
 * (this install has `(unused)portal-board-api`). Control characters are
 * refused as meaningless rather than as unsafe.
 */
export function isJobName(value: string): boolean {
  if (value.length === 0 || value.length > 512) return false;
  return value
    .split("/")
    .every(
      (segment) =>
        segment.length > 0 &&
        segment !== "." &&
        segment !== ".." &&
        !/[\u0000-\u001f\u007f]/.test(segment),
    );
}

/**
 * Builds the URL path for a job. Jenkins addresses nested jobs by repeating
 * `/job/<segment>`, so `folder/build` becomes `/job/folder/job/build`.
 */
export function jobPath(fullName: string): string {
  return fullName
    .split("/")
    .map((segment) => `/job/${encodeURIComponent(segment)}`)
    .join("");
}

/**
 * Jenkins encodes job state in a "ball color": `blue` is a pass, `red` a
 * failure, `yellow` unstable, `grey`/`notbuilt` never built, `aborted` and
 * `disabled` themselves, and an `_anime` suffix means a build is in flight.
 */
export function normalizeColor(color: string): {
  status: string;
  building: boolean;
} {
  const building = color.endsWith("_anime");
  const base = building ? color.slice(0, -"_anime".length) : color;
  switch (base) {
    case "blue":
      return { status: "Success", building };
    case "red":
      return { status: "Failure", building };
    case "yellow":
      return { status: "Unstable", building };
    case "aborted":
      return { status: "Aborted", building };
    case "disabled":
      return { status: "Disabled", building };
    case "grey":
    case "notbuilt":
      return { status: "Not built", building };
    default:
      return { status: base.length > 0 ? base : "Unknown", building };
  }
}

function firstCause(raw: z.infer<typeof rawBuildSchema>): string {
  for (const action of raw.actions ?? []) {
    for (const cause of action.causes ?? []) {
      if (cause.shortDescription !== undefined) return cause.shortDescription;
    }
  }
  return "";
}

export function normalizeBuild(raw: z.infer<typeof rawBuildSchema>): JenkinsBuild {
  const building = raw.building ?? false;
  return {
    number: raw.number ?? 0,
    // A running build reports `result: null`; saying "Building" beats "".
    result: raw.result ?? (building ? "Building" : ""),
    building,
    timestamp: raw.timestamp ?? 0,
    durationMs: raw.duration ?? 0,
    url: raw.url ?? "",
    displayName: raw.displayName ?? "",
    cause: firstCause(raw),
  };
}

export function normalizeJob(raw: z.infer<typeof rawJobSchema>): JenkinsJob {
  const { status, building } = normalizeColor(raw.color ?? "");
  const last = raw.lastBuild ?? null;
  const fullName = raw.fullName ?? raw.name ?? "";
  return {
    fullName,
    displayName: raw.displayName ?? raw.name ?? fullName,
    url: raw.url ?? "",
    buildable: raw.buildable ?? false,
    status,
    building,
    description: raw.description ?? "",
    lastBuildNumber: last?.number ?? 0,
    lastBuildResult: last === null ? "" : normalizeBuild(last).result,
    lastBuildTimestamp: last?.timestamp ?? 0,
    lastBuildDurationMs: last?.duration ?? 0,
  };
}

const JOB_FIELDS =
  "fullName,name,displayName,url,buildable,color,description,lastBuild[number,result,building,timestamp,duration,url,displayName]";

/**
 * Jenkins' `tree` parameter has no recursion operator, so folder nesting has
 * to be spelled out to a fixed depth. `FOLDER_DEPTH` levels is deeper than
 * real installs nest; anything below is reported by `flattenJobs` rather than
 * dropped silently.
 */
export function jobTreeSpec(depth: number): string {
  let inner = JOB_FIELDS;
  for (let level = 0; level < depth; level += 1) {
    inner = `${JOB_FIELDS},jobs[${inner}]`;
  }
  return `jobs[${inner}]`;
}

/**
 * Flattens the nested job tree into the buildable jobs inside it.
 *
 * Jenkins models a folder as a job that carries a nested `jobs` array and no
 * `color`, so listing the top level alone returns *folders* dressed as jobs —
 * an "apps" row with an Unknown status instead of the jobs inside "apps".
 * Only items carrying a `color` are buildable jobs; anything with children is
 * descended into. Multibranch projects satisfy both and are handled by doing
 * each check independently rather than as an either/or.
 *
 * A node with neither a color nor a children array is a container whose
 * contents sat below the requested depth: it comes back in `truncated` so an
 * incomplete listing is visible instead of looking merely empty.
 */
export function flattenJobs(nodes: RawJobNode[]): {
  jobs: JenkinsJob[];
  truncated: string[];
} {
  const jobs: JenkinsJob[] = [];
  const truncated: string[] = [];
  const walk = (node: RawJobNode) => {
    const children = node.jobs ?? undefined;
    if (node.color !== undefined) {
      const job = normalizeJob(node);
      if (job.fullName.length > 0) jobs.push(job);
    }
    if (children !== undefined) {
      for (const child of children) walk(child);
      return;
    }
    if (node.color === undefined) {
      truncated.push(node.fullName ?? node.name ?? "(unnamed)");
    }
  };
  for (const node of nodes) walk(node);
  return { jobs, truncated };
}

export function normalizeParameters(
  raw: z.infer<typeof rawJobDetailSchema>,
): JenkinsParameter[] {
  const definitions = (raw.property ?? []).flatMap(
    (property) => property.parameterDefinitions ?? [],
  );
  return definitions.map((definition) => {
    const value = definition.defaultParameterValue?.value;
    return {
      name: definition.name ?? "",
      type: definition.type ?? "",
      // Booleans and numbers both show up here; the trigger form and the
      // Jenkins build endpoint are string-valued either way.
      defaultValue:
        value === undefined || value === null ? "" : String(value),
      description: definition.description ?? "",
      choices: definition.choices ?? [],
    };
  });
}

/** Keeps the tail of a console log, which is where a failure's cause is. */
export function tailConsole(
  text: string,
  maxBytes: number,
): { console: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { console: text, truncated: false };
  }
  const buffer = Buffer.from(text, "utf8");
  const tail = buffer.subarray(buffer.length - maxBytes).toString("utf8");
  // The byte cut can land mid-line (and mid-codepoint); drop the partial head.
  const newline = tail.indexOf("\n");
  return {
    console: newline === -1 ? tail : tail.slice(newline + 1),
    truncated: true,
  };
}

/** `KEY=VALUE`, where the value may itself contain `=`. */
export function parseParameterFlag(
  raw: string,
): { name: string; value: string } | null {
  const separator = raw.indexOf("=");
  if (separator <= 0) return null;
  return { name: raw.slice(0, separator), value: raw.slice(separator + 1) };
}

export function validateJenkinsCliArgs(argv: string[]): string | null {
  const [sub, ...rest] = argv;
  if (sub === undefined || sub === "help" || sub === "--help") {
    return rest.length === 0 ? null : `Unexpected argument "${rest[0]}".`;
  }
  if (sub === "status" || sub === "refresh") {
    return rest.length === 0
      ? null
      : `Subcommand "${sub}" does not accept arguments.`;
  }
  if (sub === "jobs") {
    const flags = new Set(["--search", "--status"]);
    for (let index = 0; index < rest.length; index += 2) {
      const flag = rest[index];
      if (flag === undefined || !flags.has(flag)) {
        return `Unknown flag "${flag ?? ""}" for "jobs".`;
      }
      if (rest[index + 1] === undefined) return `Flag "${flag}" requires a value.`;
    }
    return null;
  }
  if (sub === "job" || sub === "builds") {
    const [name, ...extra] = rest;
    if (name === undefined) return `Subcommand "${sub}" requires a job name.`;
    if (extra.length > 0) return `Unexpected argument "${extra[0]}".`;
    return isJobName(name) ? null : `Invalid job name "${name}".`;
  }
  if (sub === "log") {
    const [name, number, ...extra] = rest;
    if (name === undefined) return `Subcommand "log" requires a job name.`;
    if (extra.length > 0) return `Unexpected argument "${extra[0]}".`;
    if (!isJobName(name)) return `Invalid job name "${name}".`;
    if (number !== undefined && !/^[1-9][0-9]*$/.test(number)) {
      return `Invalid build number "${number}".`;
    }
    return null;
  }
  if (sub === "stop") {
    const [name, number, ...extra] = rest;
    if (name === undefined || number === undefined) {
      return `Subcommand "stop" requires a job name and a build number.`;
    }
    if (!isJobName(name)) return `Invalid job name "${name}".`;
    if (!/^[1-9][0-9]*$/.test(number)) return `Invalid build number "${number}".`;
    for (const flag of extra) {
      if (flag !== "--yes") return `Unexpected argument "${flag}".`;
    }
    return extra.includes("--yes")
      ? null
      : "`bb jenkins stop` aborts a running build. Re-run with --yes to confirm.";
  }
  if (sub === "build") {
    const [name, ...flags] = rest;
    if (name === undefined) return `Subcommand "build" requires a job name.`;
    if (!isJobName(name)) return `Invalid job name "${name}".`;
    let confirmed = false;
    for (let index = 0; index < flags.length; index += 1) {
      const flag = flags[index];
      if (flag === "--yes") {
        confirmed = true;
        continue;
      }
      if (flag === "--param") {
        const value = flags[index + 1];
        if (value === undefined) return `Flag "--param" requires a value.`;
        if (parseParameterFlag(value) === null) {
          return `Parameter "${value}" must be KEY=VALUE.`;
        }
        index += 1;
        continue;
      }
      return `Unknown flag "${flag ?? ""}" for "build".`;
    }
    return confirmed
      ? null
      : "`bb jenkins build` starts a real build. Re-run with --yes to confirm.";
  }
  return `Unknown subcommand "${sub}".`;
}

export function parseJobsFlags(rest: string[]): {
  search: string;
  status: string;
} {
  const values = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (flag !== undefined && value !== undefined) values.set(flag, value);
  }
  return {
    search: values.get("--search") ?? "",
    status: values.get("--status") ?? "",
  };
}

export function parseBuildFlags(rest: string[]): Array<{
  name: string;
  value: string;
}> {
  const parameters: Array<{ name: string; value: string }> = [];
  for (let index = 0; index < rest.length; index += 1) {
    if (rest[index] !== "--param") continue;
    const raw = rest[index + 1];
    if (raw === undefined) continue;
    const parsed = parseParameterFlag(raw);
    if (parsed !== null) parameters.push(parsed);
    index += 1;
  }
  return parameters;
}

/** One-line summary of what a write will do, shown in every confirmation. */
export function describeWrite(action: {
  kind: "build" | "stop";
  job: string;
  number: number;
  parameters: Array<{ name: string; value: string }>;
}): string {
  if (action.kind === "stop") {
    return `Abort ${action.job} build #${action.number}.`;
  }
  const parameters =
    action.parameters.length === 0
      ? "no parameters"
      : action.parameters
          .map((parameter) => `${parameter.name}=${parameter.value}`)
          .join(", ");
  return `Start a build of ${action.job} with ${parameters}.`;
}

// ---------------------------------------------------------------------------

interface JenkinsResponse {
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}

/**
 * One Jenkins HTTP call. Uses node:http(s) rather than fetch so
 * `rejectUnauthorized` can be turned off for the self-signed certificates an
 * internally hosted Jenkins commonly serves.
 */
function requestJenkins(args: {
  url: string;
  method: "GET" | "POST";
  auth: string;
  rejectUnauthorized: boolean;
  timeoutMs: number;
  headers?: Record<string, string>;
  body?: string;
  /** Aborts an in-flight request so the poll service can stop promptly. */
  signal?: AbortSignal;
}): Promise<JenkinsResponse> {
  return new Promise((resolve, reject) => {
    let target: URL;
    try {
      target = new URL(args.url);
    } catch {
      reject(new Error(`Invalid Jenkins URL: ${args.url}`));
      return;
    }
    const isHttps = target.protocol === "https:";
    const send = isHttps ? httpsRequest : httpRequest;
    const request = send(
      target,
      {
        method: args.method,
        signal: args.signal,
        headers: {
          authorization: `Basic ${args.auth}`,
          accept: "application/json, text/plain",
          ...(args.body !== undefined
            ? {
                "content-type": "application/x-www-form-urlencoded",
                "content-length": String(Buffer.byteLength(args.body, "utf8")),
              }
            : {}),
          ...args.headers,
        },
        timeout: args.timeoutMs,
        ...(isHttps ? { rejectUnauthorized: args.rejectUnauthorized } : {}),
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            request.destroy(new Error("Jenkins response exceeded 32MB"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: response.headers,
          });
        });
      },
    );
    request.on("timeout", () => {
      request.destroy(new Error(`Jenkins request timed out after ${args.timeoutMs}ms`));
    });
    request.on("error", (error: NodeJS.ErrnoException) => {
      reject(
        error.code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
          error.code === "SELF_SIGNED_CERT_IN_CHAIN" ||
          error.code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
          ? needsConfiguration(
              `Jenkins is using a certificate this machine does not trust (${error.code}). Enable "Allow insecure TLS" in the plugin settings if that is expected.`,
            )
          : error,
      );
    });
    request.end(args.body);
  });
}

// ---------------------------------------------------------------------------

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    serverUrl: {
      type: "string",
      label: "Jenkins URL",
      description:
        "e.g. https://jenkins.example.com. A reverse-proxy path prefix such as /jenkins is kept.",
      default: "",
    },
    username: {
      type: "string",
      label: "User name",
      description: "The Jenkins user the API token belongs to.",
      default: "",
    },
    apiToken: {
      type: "string",
      label: "API token",
      description:
        "Jenkins API token (your user → Configure → API Token). A user with read access is enough until you trigger builds.",
      secret: true,
    },
    allowInsecureTls: {
      type: "boolean",
      label: "Allow insecure TLS",
      description:
        "Skip certificate verification. Needed for an internally hosted Jenkins with a self-signed certificate.",
      default: false,
    },
    jobs: {
      type: "string",
      label: "Jobs",
      description:
        "Comma-separated job full names to track (folder/job for nested jobs). Blank tracks every job the account can see.",
      default: "",
    },
    defaultProject: {
      type: "project",
      label: "Default BB project",
      description: "Where agent threads spawn from the Jenkins panel.",
    },
  });

  interface Access {
    baseUrl: string;
    auth: string;
    rejectUnauthorized: boolean;
  }

  async function resolveAccess(): Promise<Access> {
    const { serverUrl, username, apiToken, allowInsecureTls } =
      await settings.get();
    const baseUrl = normalizeServerUrl(serverUrl);
    const user = username.trim();
    const token = apiToken?.trim() ?? "";
    if (baseUrl === null) {
      throw needsConfiguration(`No Jenkins URL is set. ${CONFIG_HINT}`);
    }
    if (user.length === 0 || token.length === 0) {
      throw needsConfiguration(
        `No Jenkins user name or API token is set. ${CONFIG_HINT}`,
      );
    }
    return {
      baseUrl,
      auth: Buffer.from(`${user}:${token}`).toString("base64"),
      rejectUnauthorized: !allowInsecureTls,
    };
  }

  /** GET returning parsed JSON, with Jenkins' auth failures named plainly. */
  async function getJson(
    access: Access,
    path: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const response = await requestJenkins({
      url: `${access.baseUrl}${path}`,
      method: "GET",
      auth: access.auth,
      rejectUnauthorized: access.rejectUnauthorized,
      timeoutMs: API_TIMEOUT_MS,
      signal,
    });
    if (response.status === 401 || response.status === 403) {
      throw needsConfiguration(
        `Jenkins rejected the credentials (HTTP ${response.status}). ${CONFIG_HINT}`,
      );
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        `Jenkins responded ${response.status}: ${response.body.slice(0, 300)}`,
      );
    }
    try {
      return JSON.parse(response.body);
    } catch {
      throw new Error("Jenkins returned a non-JSON response");
    }
  }

  async function getText(access: Access, path: string): Promise<string> {
    const response = await requestJenkins({
      url: `${access.baseUrl}${path}`,
      method: "GET",
      auth: access.auth,
      rejectUnauthorized: access.rejectUnauthorized,
      timeoutMs: API_TIMEOUT_MS,
    });
    if (response.status === 401 || response.status === 403) {
      throw needsConfiguration(
        `Jenkins rejected the credentials (HTTP ${response.status}). ${CONFIG_HINT}`,
      );
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        `Jenkins responded ${response.status}: ${response.body.slice(0, 300)}`,
      );
    }
    return response.body;
  }

  /**
   * Jenkins rejects POSTs without a CSRF crumb unless crumb issuance is
   * disabled, in which case the issuer 404s and no header is needed.
   */
  async function crumbHeader(access: Access): Promise<Record<string, string>> {
    const response = await requestJenkins({
      url: `${access.baseUrl}/crumbIssuer/api/json`,
      method: "GET",
      auth: access.auth,
      rejectUnauthorized: access.rejectUnauthorized,
      timeoutMs: API_TIMEOUT_MS,
    });
    if (response.status === 404) return {};
    if (response.status < 200 || response.status >= 300) return {};
    try {
      const crumb = rawCrumbSchema.parse(JSON.parse(response.body));
      return { [crumb.crumbRequestField]: crumb.crumb };
    } catch {
      return {};
    }
  }

  async function post(
    access: Access,
    path: string,
    body?: string,
  ): Promise<JenkinsResponse> {
    const response = await requestJenkins({
      url: `${access.baseUrl}${path}`,
      method: "POST",
      auth: access.auth,
      rejectUnauthorized: access.rejectUnauthorized,
      timeoutMs: API_TIMEOUT_MS,
      headers: await crumbHeader(access),
      body,
    });
    if (response.status === 401 || response.status === 403) {
      throw needsConfiguration(
        `Jenkins rejected the write (HTTP ${response.status}). The API token's user needs Build permission on this job. ${CONFIG_HINT}`,
      );
    }
    if (response.status < 200 || response.status >= 400) {
      throw new Error(
        `Jenkins responded ${response.status}: ${response.body.slice(0, 300)}`,
      );
    }
    return response;
  }

  // ------------------------------------------------------------------
  // Reads.
  // ------------------------------------------------------------------

  /**
   * Lists every buildable job under `roots` (null = the whole server).
   *
   * Jenkins' `tree` parameter cannot recurse, so a single request only reaches
   * FOLDER_DEPTH levels. Rather than making that a ceiling, folders that come
   * back truncated become roots for the next round and are queried again —
   * real installs nest well past any constant worth hard-coding (this one runs
   * six deep under apps/cwp/dev/be/*). Rounds are bounded so a pathological
   * tree cannot spin forever, and hitting a bound is reported, never silent.
   */
  async function collectJobs(
    access: Access,
    roots: readonly string[] | null,
    signal?: AbortSignal,
  ): Promise<JenkinsJob[]> {
    const spec = jobTreeSpec(FOLDER_DEPTH);
    const byName = new Map<string, JenkinsJob>();
    const queued = new Set<string>();
    // `null` addresses the server root; every other entry is a folder path.
    let frontier: Array<string | null> =
      roots === null ? [null] : roots.filter(isJobName);
    let requests = 0;
    let exhaustedRequests = false;

    for (
      let round = 0;
      round < MAX_FOLDER_ROUNDS && frontier.length > 0 && !exhaustedRequests;
      round += 1
    ) {
      const deeper: Array<string | null> = [];
      for (const target of frontier) {
        if (requests >= MAX_FOLDER_REQUESTS) {
          exhaustedRequests = true;
          break;
        }
        requests += 1;
        const raw = await getJson(
          access,
          target === null
            ? `/api/json?tree=${spec}`
            : `${jobPath(target)}/api/json?tree=${JOB_FIELDS},${spec}`,
          signal,
        );
        let nodes: RawJobNode[];
        if (target === null) {
          nodes = rawJobListSchema.parse(raw).jobs ?? [];
        } else {
          const node = rawJobNodeSchema.parse(raw);
          // A directly queried job may omit fullName; fall back to the path it
          // was reached by so it stays addressable.
          nodes = [node.fullName === undefined ? { ...node, fullName: target } : node];
        }
        const { jobs, truncated } = flattenJobs(nodes);
        for (const job of jobs) byName.set(job.fullName, job);
        for (const folder of truncated) {
          if (queued.has(folder)) continue;
          queued.add(folder);
          deeper.push(folder);
        }
      }
      frontier = deeper;
    }

    if (frontier.length > 0 || exhaustedRequests) {
      const pending = frontier.filter((entry): entry is string => entry !== null);
      bb.log.warn(
        `Jenkins job listing stopped before the tree was exhausted after ${requests} request(s); these folders were not listed: ${
          pending.slice(0, 20).join(", ") || "(request budget spent)"
        }. Name them in the plugin's "Jobs" setting to track them directly.`,
      );
    }
    return [...byName.values()].sort((left, right) =>
      left.fullName.localeCompare(right.fullName),
    );
  }

  async function fetchJobs(signal?: AbortSignal): Promise<JenkinsJob[]> {
    const access = await resolveAccess();
    const tracked = parseNameList((await settings.get()).jobs);
    // A tracked entry may name either a job or a folder; both are handled by
    // seeding the same walk with it as a root.
    return collectJobs(access, tracked.length > 0 ? tracked : null, signal);
  }

  async function fetchJobDetail(name: string): Promise<{
    job: JenkinsJob;
    builds: JenkinsBuild[];
    parameters: JenkinsParameter[];
  }> {
    if (!isJobName(name)) throw new Error(`Invalid job name "${name}".`);
    const access = await resolveAccess();
    const raw = await getJson(
      access,
      `${jobPath(name)}/api/json?tree=fullName,name,displayName,url,buildable,color,description,lastBuild[number,result,building,timestamp,duration,url,displayName],builds[number,result,building,timestamp,duration,url,displayName,actions[causes[shortDescription]]]{0,${RECENT_BUILDS}},property[parameterDefinitions[name,type,description,choices,defaultParameterValue[value]]]`,
    );
    const parsed = rawJobDetailSchema.parse(raw);
    const job = normalizeJob(parsed);
    return {
      job: job.fullName.length > 0 ? job : { ...job, fullName: name },
      builds: (parsed.builds ?? []).map(normalizeBuild),
      parameters: normalizeParameters(parsed),
    };
  }

  async function fetchBuild(
    name: string,
    number: number,
  ): Promise<JenkinsBuildDetail> {
    if (!isJobName(name)) throw new Error(`Invalid job name "${name}".`);
    const access = await resolveAccess();
    const raw = await getJson(
      access,
      `${jobPath(name)}/${number}/api/json?tree=number,result,building,timestamp,duration,url,displayName,actions[causes[shortDescription]]`,
    );
    const text = await getText(access, `${jobPath(name)}/${number}/consoleText`);
    const tail = tailConsole(text, CONSOLE_TAIL_BYTES);
    return {
      build: normalizeBuild(rawBuildSchema.parse(raw)),
      job: name,
      console: tail.console,
      truncated: tail.truncated,
    };
  }

  async function checkAccess(): Promise<string> {
    const access = await resolveAccess();
    const raw = await getJson(access, "/me/api/json?tree=id,fullName");
    const me = rawWhoAmISchema.parse(raw);
    return me.fullName ?? me.id ?? "";
  }

  // ------------------------------------------------------------------
  // SQLite cache of the job list. Build detail and console logs are fetched
  // live (with a short memo) because they change while a build runs.
  // ------------------------------------------------------------------
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    `CREATE TABLE IF NOT EXISTS jobs (
       full_name TEXT PRIMARY KEY,
       display_name TEXT NOT NULL,
       url TEXT NOT NULL,
       buildable INTEGER NOT NULL,
       status TEXT NOT NULL,
       building INTEGER NOT NULL,
       description TEXT NOT NULL,
       last_build_number INTEGER NOT NULL,
       last_build_result TEXT NOT NULL,
       last_build_timestamp INTEGER NOT NULL,
       last_build_duration_ms INTEGER NOT NULL
     )`,
  ]);

  function rowToJob(row: Record<string, unknown>): JenkinsJob {
    return {
      fullName: String(row.full_name),
      displayName: String(row.display_name),
      url: String(row.url),
      buildable: Number(row.buildable) === 1,
      status: String(row.status),
      building: Number(row.building) === 1,
      description: String(row.description),
      lastBuildNumber: Number(row.last_build_number),
      lastBuildResult: String(row.last_build_result),
      lastBuildTimestamp: Number(row.last_build_timestamp),
      lastBuildDurationMs: Number(row.last_build_duration_ms),
    };
  }

  function listCachedJobs(filter: { search: string; status: string }): JenkinsJob[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.status.length > 0) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const search = filter.search.trim();
    if (search.length > 0) {
      clauses.push("(full_name LIKE ? OR display_name LIKE ? OR description LIKE ?)");
      const like = `%${search}%`;
      params.push(like, like, like);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db
      .prepare(`SELECT * FROM jobs ${where} ORDER BY full_name`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(rowToJob);
  }

  function distinctStatuses(): string[] {
    const rows = db
      .prepare(
        "SELECT DISTINCT status AS value FROM jobs WHERE status != '' ORDER BY value",
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => String(row.value));
  }

  function getCachedJob(name: string): JenkinsJob | null {
    const row = db
      .prepare("SELECT * FROM jobs WHERE full_name = ?")
      .get(name) as Record<string, unknown> | undefined;
    return row === undefined ? null : rowToJob(row);
  }

  // ------------------------------------------------------------------
  // Cache refresh. `lastError` is surfaced in the panel rather than thrown at
  // it, so a temporarily unreachable Jenkins leaves the last known state
  // readable instead of blanking the UI.
  // ------------------------------------------------------------------
  let lastError: string | null = null;

  function snapshot(): string {
    return JSON.stringify(
      db
        .prepare(
          "SELECT full_name, status, building, last_build_number, last_build_result FROM jobs ORDER BY full_name",
        )
        .all(),
    );
  }

  async function refreshCache(signal?: AbortSignal): Promise<number> {
    const jobs = await fetchJobs(signal);
    const before = snapshot();
    const replaceAll = db.transaction((rows: JenkinsJob[]) => {
      db.prepare("DELETE FROM jobs").run();
      const insert = db.prepare(
        `INSERT INTO jobs (
           full_name, display_name, url, buildable, status, building,
           description, last_build_number, last_build_result,
           last_build_timestamp, last_build_duration_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const job of rows) {
        insert.run(
          job.fullName,
          job.displayName,
          job.url,
          job.buildable ? 1 : 0,
          job.status,
          job.building ? 1 : 0,
          job.description,
          job.lastBuildNumber,
          job.lastBuildResult,
          job.lastBuildTimestamp,
          job.lastBuildDurationMs,
        );
      }
    });
    replaceAll(jobs);
    await bb.storage.kv.set("cache-cursor", {
      lastSyncedAt: new Date().toISOString(),
      jobs: jobs.length,
    });
    lastError = null;
    if (before !== snapshot()) {
      bb.realtime.publish("data-changed", { jobs: jobs.length });
    }
    return jobs.length;
  }

  async function readCursor(): Promise<{
    lastSyncedAt: string | null;
    jobs: number;
  }> {
    const cursor = await bb.storage.kv.get<{
      lastSyncedAt: string;
      jobs: number;
    }>("cache-cursor");
    return {
      lastSyncedAt: cursor?.lastSyncedAt ?? null,
      jobs: cursor?.jobs ?? 0,
    };
  }

  bb.background.service("poll", {
    async start(signal) {
      while (!signal.aborted) {
        try {
          await refreshCache(signal);
        } catch (error) {
          // A stop request cancels the in-flight request; that is not a
          // refresh failure and must not be reported as one.
          if (signal.aborted) break;
          // A NeedsConfigurationError propagates so the host flips the plugin
          // to needs-configuration instead of restart-looping this service.
          if (error instanceof Error && error.name === "NeedsConfigurationError") throw error;
          lastError = error instanceof Error ? error.message : String(error);
          bb.log.warn(`Jenkins refresh failed: ${lastError}`);
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, SYNC_INTERVAL_MS);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      }
    },
  });

  // Report an unconfigured install immediately rather than waiting for the
  // poll service's first failure.
  let identity = "";
  try {
    identity = await checkAccess();
  } catch (error) {
    bb.status.needsConfiguration(
      error instanceof Error ? error.message : String(error),
    );
  }

  // ------------------------------------------------------------------
  // Live detail reads, memoized briefly so a panel render and its agent
  // button don't each hit Jenkins.
  // ------------------------------------------------------------------
  const detailCache = new Map<
    string,
    {
      detail: {
        job: JenkinsJob;
        builds: JenkinsBuild[];
        parameters: JenkinsParameter[];
      };
      fetchedAt: number;
    }
  >();

  async function getJobDetail(name: string) {
    const cached = detailCache.get(name);
    if (cached !== undefined && Date.now() - cached.fetchedAt < DETAIL_CACHE_MS) {
      return cached.detail;
    }
    const detail = await fetchJobDetail(name);
    detailCache.set(name, { detail, fetchedAt: Date.now() });
    return detail;
  }

  // ------------------------------------------------------------------
  // Job ↔ thread links (the pills in the UI).
  // kv: "link:<job>" → ThreadLink[]
  // ------------------------------------------------------------------
  async function listLinks(job: string): Promise<ThreadLink[]> {
    return (await bb.storage.kv.get<ThreadLink[]>(`link:${job}`)) ?? [];
  }

  async function addLink(link: ThreadLink): Promise<void> {
    const key = `link:${link.job}`;
    await bb.storage.kv.set(key, [...(await listLinks(link.job)), link]);
    bb.realtime.publish("links-changed", { job: link.job });
  }

  // ------------------------------------------------------------------
  // The write gate. Every path that changes Jenkins funnels through one of
  // these two functions, and each one confirms before acting.
  // ------------------------------------------------------------------

  async function triggerBuild(
    job: string,
    parameters: Array<{ name: string; value: string }>,
  ): Promise<void> {
    if (!isJobName(job)) throw new Error(`Invalid job name "${job}".`);
    const access = await resolveAccess();
    if (parameters.length === 0) {
      await post(access, `${jobPath(job)}/build`);
    } else {
      const form = new URLSearchParams();
      for (const parameter of parameters) form.append(parameter.name, parameter.value);
      await post(access, `${jobPath(job)}/buildWithParameters`, form.toString());
    }
    detailCache.delete(job);
    bb.log.info(`triggered Jenkins build of ${job}`);
  }

  async function stopBuild(job: string, number: number): Promise<void> {
    if (!isJobName(job)) throw new Error(`Invalid job name "${job}".`);
    const access = await resolveAccess();
    await post(access, `${jobPath(job)}/${number}/stop`);
    detailCache.delete(job);
    bb.log.info(`stopped Jenkins build ${job} #${number}`);
  }

  /**
   * Blocks on a human approving one write, rendered by the plugin's
   * `pendingInteraction` slot. Returns the refusal message when the user says
   * no, so callers can hand that straight back to the model.
   */
  async function confirmWrite(args: {
    threadId: string;
    signal: AbortSignal | undefined;
    kind: "build" | "stop";
    job: string;
    number: number;
    parameters: Array<{ name: string; value: string }>;
  }): Promise<string | null> {
    const summary = describeWrite(args);
    let result;
    try {
      result = await bb.ui.requestInput(
        {
          threadId: args.threadId,
          rendererId: CONFIRM_RENDERER_ID,
          title: args.kind === "build" ? "Start a Jenkins build?" : "Abort a Jenkins build?",
          payload: {
            kind: args.kind,
            job: args.job,
            number: args.number,
            summary,
            parameters: args.parameters,
          },
        },
        args.signal === undefined ? undefined : { signal: args.signal },
      );
    } catch (error) {
      return `The confirmation could not be shown (${
        error instanceof Error ? error.message : String(error)
      }). Nothing was sent to Jenkins. Only one prompt can await the user at a time — retry after the current one resolves.`;
    }
    if (result.outcome === "cancelled") {
      return result.reason === "timeout"
        ? "The confirmation timed out, so nothing was sent to Jenkins."
        : "The user declined, so nothing was sent to Jenkins.";
    }
    return result.value === true
      ? null
      : "The user declined, so nothing was sent to Jenkins.";
  }

  // ------------------------------------------------------------------

  function describeJob(detail: {
    job: JenkinsJob;
    builds: JenkinsBuild[];
    parameters: JenkinsParameter[];
  }): string {
    const { job } = detail;
    return [
      `Job: ${job.fullName}`,
      `Status: ${job.status}${job.building ? " (building)" : ""}`,
      `Buildable: ${job.buildable ? "yes" : "no"}`,
      job.description.length > 0 ? `Description: ${job.description}` : "",
      job.lastBuildNumber > 0
        ? `Last build: #${job.lastBuildNumber} ${job.lastBuildResult}${
            job.lastBuildTimestamp > 0
              ? ` at ${new Date(job.lastBuildTimestamp).toISOString()}`
              : ""
          }`
        : "Last build: none",
      "",
      ...(detail.parameters.length > 0
        ? [
            "Parameters:",
            ...detail.parameters.map(
              (parameter) =>
                `  ${parameter.name} (${parameter.type})${
                  parameter.defaultValue.length > 0
                    ? ` default=${parameter.defaultValue}`
                    : ""
                }${parameter.choices.length > 0 ? ` choices=${parameter.choices.join("|")}` : ""}`,
            ),
            "",
          ]
        : []),
      "Recent builds:",
      ...(detail.builds.length === 0
        ? ["  none"]
        : detail.builds.map(
            (build) =>
              `  #${build.number}\t${build.result}\t${
                build.timestamp > 0
                  ? new Date(build.timestamp).toISOString()
                  : "unknown"
              }\t${Math.round(build.durationMs / 1000)}s${
                build.cause.length > 0 ? `\t${build.cause}` : ""
              }`,
          )),
    ]
      .filter((line) => line !== "")
      .join("\n");
  }

  function formatJobRows(jobs: JenkinsJob[]): string {
    return jobs
      .map(
        (job) =>
          `${job.fullName}\t${job.status}${job.building ? " (building)" : ""}\t${
            job.lastBuildNumber > 0 ? `#${job.lastBuildNumber}` : "-"
          }\t${job.lastBuildResult}`,
      )
      .join("\n");
  }

  async function spawnThreadForBuild(job: string, number: number): Promise<string> {
    const detail = await fetchBuild(job, number);
    const { defaultProject } = await settings.get();
    let projectId = defaultProject ?? "";
    if (projectId.length === 0) {
      const projects = (await bb.sdk.projects.list()) as unknown as BbProjectSummary[];
      const first = projects[0];
      if (first === undefined) {
        throw new Error(
          "No BB project is available. Set a default BB project in the Jenkins plugin settings.",
        );
      }
      projectId = first.id;
    }
    const prompt = [
      `Investigate Jenkins build ${job} #${number} (${detail.build.result}).`,
      "",
      `Started: ${
        detail.build.timestamp > 0
          ? new Date(detail.build.timestamp).toISOString()
          : "unknown"
      }`,
      `Duration: ${Math.round(detail.build.durationMs / 1000)}s`,
      detail.build.cause.length > 0 ? `Cause: ${detail.build.cause}` : "",
      "",
      detail.truncated
        ? "Console log (tail — earlier output was truncated):"
        : "Console log:",
      "```",
      detail.console,
      "```",
      "",
      "Find the cause in this checkout: map the failing step above onto the code " +
        "or CI configuration here, and summarize what changed and what you would " +
        "fix. Do not trigger, retry, or cancel any Jenkins build.",
    ]
      .filter((line) => line !== "")
      .join("\n");
    const thread = (await bb.sdk.threads.spawn({
      projectId,
      environment: { type: "project-default" },
      title: `Jenkins: ${job} #${number}`.slice(0, 120),
      prompt,
    })) as unknown as SpawnedThreadSummary;
    await addLink({
      job,
      buildNumber: number,
      threadId: thread.id,
      createdAt: new Date().toISOString(),
    });
    bb.log.info(`spawned thread ${thread.id} for Jenkins build ${job} #${number}`);
    return thread.id;
  }

  // ------------------------------------------------------------------
  // rpc — the frontend data plane. The two write methods are reachable only
  // from the panel, which confirms before calling them.
  // ------------------------------------------------------------------
  bb.rpc.register(jenkinsRpcContract, {
    async status() {
      const cursor = await readCursor();
      const { serverUrl } = await settings.get();
      try {
        identity = await checkAccess();
        return {
          serverUrl: normalizeServerUrl(serverUrl) ?? "",
          username: identity,
          ready: true,
          error: lastError,
          lastSyncedAt: cursor.lastSyncedAt,
          jobCount: cursor.jobs,
        };
      } catch (error) {
        return {
          serverUrl: normalizeServerUrl(serverUrl) ?? "",
          username: identity,
          ready: false,
          error: error instanceof Error ? error.message : String(error),
          lastSyncedAt: cursor.lastSyncedAt,
          jobCount: cursor.jobs,
        };
      }
    },

    async listJobs(filter) {
      const cursor = await readCursor();
      return {
        jobs: listCachedJobs(filter),
        statuses: distinctStatuses(),
        lastSyncedAt: cursor.lastSyncedAt,
        error: lastError,
      };
    },

    async getJob({ job }) {
      const detail = await getJobDetail(job);
      return { ...detail, links: await listLinks(job) };
    },

    async getBuild({ job, number }) {
      return fetchBuild(job, number);
    },

    async refreshCache() {
      return { jobs: await refreshCache() };
    },

    async triggerBuild({ job, parameters }) {
      await triggerBuild(job, parameters);
      return { queued: true };
    },

    async stopBuild({ job, number }) {
      await stopBuild(job, number);
      return { stopped: true };
    },

    async spawnThread({ job, number }) {
      return { threadId: await spawnThreadForBuild(job, number) };
    },
  });

  // ------------------------------------------------------------------
  // Agent surfaces.
  // ------------------------------------------------------------------
  bb.agents.registerTool({
    name: "jenkins_list_jobs",
    description:
      "List Jenkins jobs with their last build status. Read-only; it never starts or stops a build.",
    instructions:
      "Use jenkins_list_jobs to see which CI jobs are failing before guessing from the repo, and jenkins_get_build to read the console log of a specific failure.",
    presentation: {
      label: {
        pending: "Listing Jenkins jobs",
        completed: "Listed Jenkins jobs",
      },
    },
    parameters: z.object({
      status: z
        .string()
        .default("")
        .describe("Filter by status, e.g. Success, Failure, Unstable, or Aborted."),
      search: z
        .string()
        .default("")
        .describe("Substring match on job name or description."),
    }),
    async execute(filter) {
      const jobs = listCachedJobs(filter);
      if (jobs.length === 0) {
        const cursor = await readCursor();
        return cursor.lastSyncedAt === null
          ? "No Jenkins data has been cached yet. The plugin may still be starting or unconfigured."
          : "No Jenkins jobs matched that filter.";
      }
      return ["NAME\tSTATUS\tLAST\tRESULT", formatJobRows(jobs)].join("\n");
    },
  });

  bb.agents.registerTool({
    name: "jenkins_get_build",
    description:
      "Read one Jenkins build in detail, including the tail of its console log. Omit the build number for the most recent build. Read-only.",
    presentation: {
      label: {
        pending: "Reading Jenkins build",
        completed: "Read Jenkins build",
      },
    },
    parameters: z.object({
      job: z
        .string()
        .min(1)
        .describe("The job's full name, using folder/job for a nested job."),
      number: z
        .number()
        .int()
        .default(0)
        .describe("Build number; 0 or omitted reads the job's last build."),
    }),
    async execute({ job, number }) {
      try {
        const target =
          number > 0 ? number : (await getJobDetail(job)).job.lastBuildNumber;
        if (target <= 0) return `${job} has no builds yet.`;
        const detail = await fetchBuild(job, target);
        return [
          `Build: ${job} #${detail.build.number}`,
          `Result: ${detail.build.result}`,
          `Duration: ${Math.round(detail.build.durationMs / 1000)}s`,
          detail.build.cause.length > 0 ? `Cause: ${detail.build.cause}` : "",
          "",
          detail.truncated
            ? "Console log (tail — earlier output was truncated):"
            : "Console log:",
          detail.console,
        ]
          .filter((line) => line !== "")
          .join("\n");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Jenkins being briefly unreachable should still answer with the last
        // known summary rather than nothing — flagged as stale so the agent
        // does not treat it as live state.
        const cached = getCachedJob(job);
        if (cached === null) {
          return { content: [{ type: "text" as const, text: message }], isError: true };
        }
        return [
          `Jenkins is currently unreachable (${message}).`,
          `Reporting the cached summary from ${(await readCursor()).lastSyncedAt ?? "an earlier refresh"}:`,
          "",
          `Job: ${cached.fullName}`,
          `Status: ${cached.status}${cached.building ? " (building)" : ""}`,
          cached.lastBuildNumber > 0
            ? `Last build: #${cached.lastBuildNumber} ${cached.lastBuildResult}`
            : "Last build: none",
        ].join("\n");
      }
    },
  });

  bb.agents.registerTool({
    name: "jenkins_trigger_build",
    description:
      "Start a Jenkins build. This changes CI: the user is shown a confirmation with the exact job and parameters and must approve before anything is sent.",
    instructions:
      "jenkins_trigger_build always asks the user to approve first, so call it only when starting a build is genuinely the next step — never to poll or to 'see what happens'.",
    presentation: {
      label: {
        pending: "Awaiting approval to start a Jenkins build",
        completed: "Started a Jenkins build",
      },
    },
    parameters: z.object({
      job: z
        .string()
        .min(1)
        .describe("The job's full name, using folder/job for a nested job."),
      parameters: z
        .array(
          z.object({
            name: z.string().min(1),
            value: z.string(),
          }),
        )
        .default([])
        .describe("Build parameters. Omit for a job that takes none."),
    }),
    async execute({ job, parameters }, ctx) {
      if (!isJobName(job)) {
        return {
          content: [{ type: "text" as const, text: `Invalid job name "${job}".` }],
          isError: true,
        };
      }
      const refusal = await confirmWrite({
        threadId: ctx.threadId,
        signal: ctx.signal,
        kind: "build",
        job,
        number: 0,
        parameters,
      });
      if (refusal !== null) {
        return { content: [{ type: "text" as const, text: refusal }], isError: true };
      }
      try {
        await triggerBuild(job, parameters);
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: error instanceof Error ? error.message : String(error),
            },
          ],
          isError: true,
        };
      }
      return `Queued a build of ${job}. Jenkins assigns the build number when it leaves the queue; use jenkins_get_build to read the result once it starts.`;
    },
  });

  bb.ui.registerMentionProvider({
    id: "jenkins-job",
    label: "Jenkins jobs",
    search({ query }) {
      return listCachedJobs({ search: query, status: "" })
        .slice(0, 20)
        .map((job) => ({
          id: job.fullName,
          title: job.fullName,
          subtitle: `${job.status}${job.building ? " · building" : ""}${
            job.lastBuildNumber > 0 ? ` · #${job.lastBuildNumber}` : ""
          }`,
        }));
    },
    async resolve(itemId) {
      return { context: describeJob(await getJobDetail(itemId)) };
    },
  });

  // ------------------------------------------------------------------
  // CLI. `build` and `stop` change Jenkins, so they refuse without --yes;
  // that flag is the CLI's stand-in for the panel's dialog.
  // ------------------------------------------------------------------
  bb.cli.register({
    name: "jenkins",
    summary: "Browse Jenkins jobs, builds, and console logs; trigger builds with --yes",
    commands: [
      { name: "status", summary: "Show the connection and cache state", usage: "bb jenkins status" },
      {
        name: "jobs",
        summary: "List cached jobs",
        usage: "bb jenkins jobs [--search Q] [--status S]",
      },
      {
        name: "job",
        summary: "Show one job with its parameters and recent builds",
        usage: "bb jenkins job <name>",
      },
      { name: "builds", summary: "List a job's recent builds", usage: "bb jenkins builds <name>" },
      {
        name: "log",
        summary: "Print a build's console log tail",
        usage: "bb jenkins log <name> [number]",
      },
      {
        name: "build",
        summary: "Start a build (requires --yes)",
        usage: "bb jenkins build <name> [--param K=V]... --yes",
      },
      {
        name: "stop",
        summary: "Abort a running build (requires --yes)",
        usage: "bb jenkins stop <name> <number> --yes",
      },
      {
        name: "refresh",
        summary: "Refresh BB's cache from Jenkins",
        usage: "bb jenkins refresh",
      },
    ],
    async run(argv) {
      const [sub, ...rest] = argv;
      try {
        const validationError = validateJenkinsCliArgs(argv);
        if (validationError !== null) {
          return { exitCode: 1, stderr: `${validationError}\n${USAGE}` };
        }
        if (sub === undefined || sub === "help" || sub === "--help") {
          return { exitCode: 0, stdout: USAGE };
        }
        if (sub === "status") {
          const cursor = await readCursor();
          const who = await checkAccess();
          const { serverUrl } = await settings.get();
          return {
            exitCode: 0,
            stdout: [
              `server: ${normalizeServerUrl(serverUrl) ?? "(unset)"}`,
              `account: ${who.length > 0 ? who : "(unknown)"}`,
              `cached jobs: ${cursor.jobs}`,
              `last refreshed: ${cursor.lastSyncedAt ?? "never"}`,
              `last error: ${lastError ?? "none"}`,
            ].join("\n"),
          };
        }
        if (sub === "jobs") {
          const jobs = listCachedJobs(parseJobsFlags(rest));
          if (jobs.length === 0) {
            return {
              exitCode: 0,
              stdout: "No jobs matched. Run `bb jenkins refresh` first.",
            };
          }
          return { exitCode: 0, stdout: formatJobRows(jobs) };
        }
        const name = rest[0];
        if (sub === "job" && name !== undefined) {
          return { exitCode: 0, stdout: describeJob(await getJobDetail(name)) };
        }
        if (sub === "builds" && name !== undefined) {
          const { builds } = await getJobDetail(name);
          if (builds.length === 0) {
            return { exitCode: 0, stdout: `${name} has no builds.` };
          }
          return {
            exitCode: 0,
            stdout: builds
              .map(
                (build) =>
                  `#${build.number}\t${build.result}\t${
                    build.timestamp > 0
                      ? new Date(build.timestamp).toISOString()
                      : "unknown"
                  }\t${Math.round(build.durationMs / 1000)}s`,
              )
              .join("\n"),
          };
        }
        if (sub === "log" && name !== undefined) {
          const requested = rest[1];
          const target =
            requested !== undefined
              ? Number(requested)
              : (await getJobDetail(name)).job.lastBuildNumber;
          if (target <= 0) return { exitCode: 1, stderr: `${name} has no builds yet.` };
          const detail = await fetchBuild(name, target);
          return {
            exitCode: 0,
            stdout: detail.truncated
              ? `(tail of the console log for #${detail.build.number})\n${detail.console}`
              : detail.console,
          };
        }
        if (sub === "build" && name !== undefined) {
          const parameters = parseBuildFlags(rest.slice(1));
          await triggerBuild(name, parameters);
          return {
            exitCode: 0,
            stdout: `${describeWrite({ kind: "build", job: name, number: 0, parameters })} Queued.`,
          };
        }
        if (sub === "stop" && name !== undefined) {
          const number = Number(rest[1]);
          await stopBuild(name, number);
          return { exitCode: 0, stdout: `Aborted ${name} #${number}.` };
        }
        if (sub === "refresh") {
          const jobs = await refreshCache();
          return { exitCode: 0, stdout: `Cached ${jobs} job(s) from Jenkins.` };
        }
        return { exitCode: 1, stderr: `Unknown subcommand "${sub}".\n${USAGE}` };
      } catch (error) {
        return {
          exitCode: 1,
          stderr: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  // Settings edits do not reload a healthy plugin, so drop cached state that a
  // new URL, user, or token would invalidate.
  settings.onChange(() => {
    detailCache.clear();
  });

  bb.onDispose(() => {
    detailCache.clear();
  });
}

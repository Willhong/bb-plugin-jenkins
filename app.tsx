// bb-plugin-jenkins — the frontend bundle.
//
// A Jenkins panel: a filterable job table backed by the server's SQLite cache,
// a job view with parameters and recent builds, and a build view with the tail
// of the console log plus "Send agent".
//
// This plugin can start builds, so two confirmation surfaces live here and
// both matter:
//   - TriggerDialog gates the panel's own Build button,
//   - ConfirmWriteInteraction is the `pendingInteraction` renderer the server
//     opens via bb.ui.requestInput when an *agent* asks to build.
// Neither is decorative: the server has no unconfirmed write path, and adding
// one here would be the way to accidentally create it.
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import {
  definePluginApp,
  UrlLink,
  useBbNavigate,
  useRealtime,
  useRpc,
  type PluginNavPanelProps,
  type PluginPendingInteractionProps,
} from "@get-bb/plugin-sdk/app";
import type {
  JenkinsBuild,
  JenkinsBuildDetail,
  JenkinsJob,
  JenkinsJobDetail,
  JenkinsJobList,
  JenkinsParameter,
  JenkinsStatus,
  jenkinsRpcContract,
} from "./server.js";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { EmptyState } from "@/components/empty-state";
import { PageBody } from "@/components/page-body";
import { parseSubPath, routeToSubPath, type Route } from "./routes.js";
import {
  folderContents,
  folderTrail,
  parentFolder,
  type FolderEntry,
} from "./folders.js";

const PANEL_PATH = "jenkins";
const SEARCH_DEBOUNCE_MS = 200;

// A Select cannot hold "" as a value, so "any" stands in for "no filter" and is
// translated back at the contract boundary.
const ANY = "any";

interface Filter {
  search: string;
  status: string;
}

const NO_FILTER: Filter = { search: "", status: "" };

// ---------------------------------------------------------------------------
// Favorites.
//
// A personal view preference, not shared state, so they live in this browser
// rather than on the BB server — the same place the GitHub plugin keeps its
// filter. The consequence is deliberate: favorites do not follow you to
// another machine and `bb jenkins` cannot see them.
//
// Module-level rather than component state so the nav panel and the thread
// side panel stay in sync while both are mounted. The set is replaced, never
// mutated, so useSyncExternalStore can compare snapshots by identity.
// ---------------------------------------------------------------------------

const FAVORITES_KEY = "bb-plugin-jenkins:favorites";

function readFavorites(): ReadonlySet<string> {
  try {
    const raw = window.localStorage.getItem(FAVORITES_KEY);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((entry): entry is string => typeof entry === "string")
        : [],
    );
  } catch {
    // private mode / disabled storage / corrupt value — start empty
    return new Set();
  }
}

let favoriteJobs: ReadonlySet<string> = readFavorites();
const favoriteListeners = new Set<() => void>();

function toggleFavorite(job: string): void {
  const next = new Set(favoriteJobs);
  if (!next.delete(job)) next.add(job);
  favoriteJobs = next;
  try {
    window.localStorage.setItem(FAVORITES_KEY, JSON.stringify([...next]));
  } catch {
    // storage unavailable — the toggle still applies for this session
  }
  for (const listener of favoriteListeners) listener();
}

function useFavorites(): ReadonlySet<string> {
  return useSyncExternalStore(
    useCallback((listener: () => void) => {
      favoriteListeners.add(listener);
      return () => {
        favoriteListeners.delete(listener);
      };
    }, []),
    () => favoriteJobs,
  );
}

function FavoriteToggle({ job }: { job: string }) {
  const favorites = useFavorites();
  const isFavorite = favorites.has(job);
  return (
    <button
      type="button"
      aria-label={isFavorite ? `Unfavorite ${job}` : `Favorite ${job}`}
      aria-pressed={isFavorite}
      className={cn(
        "rounded px-1 text-base leading-none transition-colors",
        isFavorite
          ? "text-warning-text"
          : "text-muted-foreground/40 hover:text-muted-foreground",
      )}
      onClick={(event) => {
        // The row itself opens the job; starring must not also navigate.
        event.stopPropagation();
        toggleFavorite(job);
      }}
    >
      {isFavorite ? "★" : "☆"}
    </button>
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function JenkinsJobLink({ job, compact = false }: { job: JenkinsJob; compact?: boolean }) {
  if (!/^https?:\/\//i.test(job.url)) return null;

  return (
    <Button asChild size="sm" variant={compact ? "ghost" : "outline"}>
      <UrlLink
        href={job.url}
        aria-label={`Open ${job.fullName} in Jenkins`}
        title="Open in Jenkins"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <Icon name="ExternalLink" />
        {compact ? null : "Open in Jenkins"}
      </UrlLink>
    </Button>
  );
}

function relativeTime(epochMs: number): string {
  if (epochMs <= 0) return "never";
  const seconds = Math.max(0, (Date.now() - epochMs) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}

function duration(ms: number): string {
  if (ms <= 0) return "—";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60
    ? `${minutes}m ${seconds % 60}s`
    : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

// ---------------------------------------------------------------------------
// Status chips. Jenkins' vocabulary is open-ended once plugins add their own
// ball colors, so unknown values fall through to a neutral chip.
// ---------------------------------------------------------------------------

type Tone = "good" | "bad" | "warn" | "busy" | "neutral";

const TONE_CLASS: Record<Tone, string> = {
  good: "bg-success/10 text-success",
  bad: "bg-destructive/10 text-destructive",
  warn: "bg-warning/10 text-warning-text",
  busy: "bg-warning/10 text-warning-text",
  neutral: "bg-muted text-muted-foreground",
};

function resultTone(result: string): Tone {
  if (result === "SUCCESS" || result === "Success") return "good";
  if (result === "FAILURE" || result === "Failure") return "bad";
  if (result === "UNSTABLE" || result === "Unstable") return "warn";
  if (result === "Building") return "busy";
  return "neutral";
}

function StatusChip({
  tone,
  label,
  title,
}: {
  tone: Tone;
  label: string;
  title?: string;
}) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium",
        TONE_CLASS[tone],
      )}
    >
      {label}
    </span>
  );
}

function useRoute(subPath: string): [Route, (route: Route) => void] {
  const bbNavigate = useBbNavigate();
  const route = useMemo(() => parseSubPath(subPath), [subPath]);
  const navigate = useCallback(
    (next: Route) => {
      bbNavigate.toPluginPanel(PANEL_PATH, { subPath: routeToSubPath(next) });
    },
    [bbNavigate],
  );
  return [route, navigate];
}

// ---------------------------------------------------------------------------
// Data hooks.
// ---------------------------------------------------------------------------

function useStatus(): JenkinsStatus | null {
  const rpc = useRpc<typeof jenkinsRpcContract>();
  const [status, setStatus] = useState<JenkinsStatus | null>(null);
  const refetch = useCallback(() => {
    rpc.call("status", null).then(setStatus, () => {});
  }, [rpc]);
  useEffect(() => {
    refetch();
  }, [refetch]);
  useRealtime("data-changed", refetch);
  return status;
}

function useJobs(filter: Filter): {
  list: JenkinsJobList | null;
  error: string | null;
} {
  const rpc = useRpc<typeof jenkinsRpcContract>();
  const [state, setState] = useState<{
    list: JenkinsJobList | null;
    error: string | null;
  }>({ list: null, error: null });
  const { search, status } = filter;
  const refetch = useCallback(() => {
    rpc.call("listJobs", { search, status }).then(
      (list) => setState({ list, error: null }),
      (error: unknown) => setState({ list: null, error: errorText(error) }),
    );
  }, [rpc, search, status]);
  useEffect(() => {
    refetch();
  }, [refetch]);
  useRealtime("data-changed", refetch);
  return state;
}

function useJobDetail(job: string): {
  detail: JenkinsJobDetail | null;
  error: string | null;
  refetch: () => void;
} {
  const rpc = useRpc<typeof jenkinsRpcContract>();
  const [state, setState] = useState<{
    detail: JenkinsJobDetail | null;
    error: string | null;
  }>({ detail: null, error: null });
  const refetch = useCallback(() => {
    rpc.call("getJob", { job }).then(
      (detail) => setState({ detail, error: null }),
      (error: unknown) => setState({ detail: null, error: errorText(error) }),
    );
  }, [rpc, job]);
  useEffect(() => {
    refetch();
  }, [refetch]);
  useRealtime("data-changed", refetch);
  useRealtime("links-changed", refetch);
  return { ...state, refetch };
}

function useBuildDetail(
  job: string,
  number: number,
): { detail: JenkinsBuildDetail | null; error: string | null } {
  const rpc = useRpc<typeof jenkinsRpcContract>();
  const [state, setState] = useState<{
    detail: JenkinsBuildDetail | null;
    error: string | null;
  }>({ detail: null, error: null });
  const refetch = useCallback(() => {
    rpc.call("getBuild", { job, number }).then(
      (detail) => setState({ detail, error: null }),
      (error: unknown) => setState({ detail: null, error: errorText(error) }),
    );
  }, [rpc, job, number]);
  useEffect(() => {
    refetch();
  }, [refetch]);
  useRealtime("data-changed", refetch);
  return state;
}

/**
 * One-click build using the job's declared defaults.
 *
 * The defaults have to come from somewhere, so this reads them through the
 * existing getJob call and hands them straight to triggerBuild — keeping the
 * whole feature in the frontend. A job with no parameters resolves to an empty
 * list, which posts a plain build.
 *
 * There is no confirmation step here on purpose: clicking a labelled build
 * button is the intent, and this matches what Jenkins' own UI does with its
 * per-row build icon. The agent path is unchanged and still blocks on an
 * in-thread approval — that gate is what stops an *agent* building unasked,
 * and it must stay.
 */
function useQuickBuild(): { run: (job: string) => void; pending: string | null } {
  const rpc = useRpc<typeof jenkinsRpcContract>();
  const [pending, setPending] = useState<string | null>(null);
  const run = useCallback(
    (job: string) => {
      setPending(job);
      rpc
        .call("getJob", { job })
        .then((detail) =>
          rpc
            .call("triggerBuild", {
              job,
              parameters: detail.parameters.map((parameter) => ({
                name: parameter.name,
                value: parameter.defaultValue,
              })),
            })
            .then(() => detail.parameters.length),
        )
        .then((count) =>
          toast.success(
            count === 0
              ? `Queued a build of ${job}.`
              : `Queued a build of ${job} with its ${count} default parameter${count === 1 ? "" : "s"}.`,
          ),
        )
        .catch((error: unknown) => toast.error(errorText(error)))
        .finally(() => setPending(null));
    },
    [rpc],
  );
  return { run, pending };
}

// ---------------------------------------------------------------------------
// Header.
// ---------------------------------------------------------------------------

function PanelHeader() {
  const rpc = useRpc<typeof jenkinsRpcContract>();
  const status = useStatus();
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useCallback(() => {
    setRefreshing(true);
    rpc
      .call("refreshCache", null)
      .then(({ jobs }) => toast.success(`Cached ${jobs} job(s) from Jenkins.`))
      .catch((error: unknown) => toast.error(errorText(error)))
      .finally(() => setRefreshing(false));
  }, [rpc]);

  return (
    <>
      <span className="text-xs text-muted-foreground">
        {status === null
          ? "Loading…"
          : !status.ready
            ? "Not connected"
            : `${status.jobCount} job${status.jobCount === 1 ? "" : "s"} · refreshed ${
                status.lastSyncedAt !== null
                  ? relativeTime(Date.parse(status.lastSyncedAt))
                  : "never"
              }`}
      </span>
      <Button
        size="sm"
        variant="outline"
        disabled={refreshing}
        aria-label="Refresh BB's cached job list. This does not start a build."
        onClick={refresh}
      >
        {refreshing ? "Refreshing…" : "Refresh"}
      </Button>
    </>
  );
}

function ConnectionError({ message }: { message: string }) {
  return (
    <div
      role="alert"
      className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm"
    >
      <p className="font-medium text-destructive">Jenkins is not reachable</p>
      <p className="mt-1 text-muted-foreground">{message}</p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Job list.
// ---------------------------------------------------------------------------

function FilterBar({
  filter,
  setFilter,
  list,
  favoritesOnly,
  setFavoritesOnly,
}: {
  filter: Filter;
  setFilter: (filter: Filter) => void;
  list: JenkinsJobList | null;
  favoritesOnly: boolean;
  setFavoritesOnly: (favoritesOnly: boolean) => void;
}) {
  // The search box is local so typing stays responsive; the committed value is
  // debounced into the filter, which is what round-trips to the server.
  const [search, setSearch] = useState(filter.search);
  useEffect(() => {
    if (search === filter.search) return;
    const timer = setTimeout(
      () => setFilter({ ...filter, search }),
      SEARCH_DEBOUNCE_MS,
    );
    return () => clearTimeout(timer);
  }, [search, filter, setFilter]);

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Input
        aria-label="Search jobs"
        placeholder="Search job name or description"
        className="h-9 max-w-xs flex-1"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <Select
        value={filter.status.length > 0 ? filter.status : ANY}
        onValueChange={(value) =>
          setFilter({ ...filter, status: value === ANY ? "" : value })
        }
      >
        <SelectTrigger className="h-9 w-40" aria-label="Any status">
          <SelectValue placeholder="Any status" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ANY}>Any status</SelectItem>
          {(list?.statuses ?? []).map((status) => (
            <SelectItem key={status} value={status}>
              {status}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Button
        size="sm"
        variant={favoritesOnly ? "secondary" : "outline"}
        aria-pressed={favoritesOnly}
        onClick={() => setFavoritesOnly(!favoritesOnly)}
      >
        ★ Favorites
      </Button>
      {filter.search.length > 0 || filter.status.length > 0 || favoritesOnly ? (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setSearch("");
            setFilter(NO_FILTER);
            setFavoritesOnly(false);
          }}
        >
          Clear
        </Button>
      ) : null}
    </div>
  );
}

function JobsTable({
  jobs,
  folders,
  onOpenFolder,
  onOpen,
  showFullName,
}: {
  jobs: JenkinsJob[];
  folders: FolderEntry[];
  onOpenFolder: (folder: string) => void;
  onOpen: (job: string) => void;
  /** Flat results need the whole path; inside a folder the leaf name suffices. */
  showFullName: boolean;
}) {
  const { run, pending } = useQuickBuild();
  return (
    // A list, not a table: this renders in the thread side panel as well as
    // full width, and a fixed six-column table cannot survive ~320px — the
    // name column collapses to nothing and the rest overlaps. Rows are flex
    // instead, and @container drops the optional columns by the width this
    // list actually gets rather than by the viewport.
    <div className="@container overflow-hidden rounded-md border border-border">
      <ul className="divide-y divide-border text-sm">
        {folders.map((entry) => (
          <li key={entry.path}>
            <div
              tabIndex={0}
              role="button"
              className="flex cursor-pointer items-center gap-2 px-3 py-2 hover:bg-muted/30 focus:bg-muted/30 focus:outline-none"
              onClick={() => onOpenFolder(entry.path)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onOpenFolder(entry.path);
                }
              }}
            >
              <span aria-hidden className="shrink-0 text-muted-foreground">
                📁
              </span>
              <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                {entry.name}
              </span>
              {entry.failing > 0 ? (
                <StatusChip tone="bad" label={`${entry.failing} failing`} />
              ) : entry.building > 0 ? (
                <StatusChip tone="busy" label={`${entry.building} building`} />
              ) : null}
              <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">
                {entry.jobCount}
              </span>
            </div>
          </li>
        ))}
        {jobs.map((job) => (
          <li key={job.fullName}>
            <div
              tabIndex={0}
              role="button"
              className="flex cursor-pointer items-center gap-2 py-2 pl-1 pr-2 hover:bg-muted/30 focus:bg-muted/30 focus:outline-none"
              onClick={() => onOpen(job.fullName)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onOpen(job.fullName);
                }
              }}
            >
              <span className="shrink-0">
                <FavoriteToggle job={job.fullName} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-foreground">
                  {showFullName
                    ? job.fullName
                    : job.fullName.slice(job.fullName.lastIndexOf("/") + 1)}
                </span>
                {job.description.length > 0 ? (
                  <span className="block truncate text-xs text-muted-foreground">
                    {job.description}
                  </span>
                ) : null}
              </span>
              <span className="shrink-0">
                <StatusChip
                  tone={job.building ? "busy" : resultTone(job.status)}
                  label={job.building ? `${job.status} · building` : job.status}
                />
              </span>
              <span className="hidden shrink-0 whitespace-nowrap text-xs text-muted-foreground @sm:inline">
                {job.lastBuildNumber > 0 ? `#${job.lastBuildNumber}` : "—"}
              </span>
              <span className="hidden shrink-0 whitespace-nowrap text-xs text-muted-foreground @md:inline">
                {relativeTime(job.lastBuildTimestamp)}
              </span>
              <span className="flex shrink-0 items-center gap-1">
                {job.buildable ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={pending === job.fullName}
                    aria-label={`Build ${job.fullName} with its default parameters`}
                    onClick={(event) => {
                      // The row opens the job; building must not also navigate.
                      event.stopPropagation();
                      run(job.fullName);
                    }}
                  >
                    {pending === job.fullName ? "…" : "▶"}
                  </Button>
                ) : null}
                <JenkinsJobLink job={job} compact />
              </span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Breadcrumbs({
  folder,
  onNavigate,
}: {
  folder: string;
  onNavigate: (folder: string) => void;
}) {
  const trail = folderTrail(folder);
  return (
    <nav aria-label="Folder path" className="flex flex-wrap items-center gap-1 text-sm">
      <button
        type="button"
        className="rounded px-1 text-muted-foreground hover:text-foreground"
        onClick={() => onNavigate("")}
      >
        All jobs
      </button>
      {trail.map((crumb, index) => (
        <span key={crumb.path} className="flex items-center gap-1">
          <span className="text-muted-foreground/50">/</span>
          {index === trail.length - 1 ? (
            <span className="font-medium text-foreground">{crumb.name}</span>
          ) : (
            <button
              type="button"
              className="rounded px-1 text-muted-foreground hover:text-foreground"
              onClick={() => onNavigate(crumb.path)}
            >
              {crumb.name}
            </button>
          )}
        </span>
      ))}
    </nav>
  );
}

function JobsView({
  filter,
  setFilter,
  folder,
  onOpenFolder,
  onOpen,
}: {
  filter: Filter;
  setFilter: (filter: Filter) => void;
  folder: string;
  onOpenFolder: (folder: string) => void;
  onOpen: (job: string) => void;
}) {
  const { list, error } = useJobs(filter);
  const favorites = useFavorites();
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  // Searching or starring is a "find it anywhere" gesture, so those results
  // are flat across the whole server; browsing without them stays per-folder.
  const flat =
    filter.search.length > 0 || filter.status.length > 0 || favoritesOnly;

  // Favorites live in this browser, so the server cannot filter or order by
  // them — both happen here, over the already-fetched list.
  const matching = useMemo(() => {
    const rows = list?.jobs ?? [];
    return favoritesOnly
      ? rows.filter((job) => favorites.has(job.fullName))
      : rows;
  }, [list, favorites, favoritesOnly]);

  const flatJobs = useMemo(
    () =>
      [...matching].sort((left, right) => {
        const leftStarred = favorites.has(left.fullName) ? 0 : 1;
        const rightStarred = favorites.has(right.fullName) ? 0 : 1;
        return leftStarred !== rightStarred
          ? leftStarred - rightStarred
          : left.fullName.localeCompare(right.fullName);
      }),
    [matching, favorites],
  );

  const contents = useMemo(
    () => folderContents(matching, folder),
    [matching, folder],
  );

  const empty = flat
    ? flatJobs.length === 0
    : contents.folders.length === 0 && contents.jobs.length === 0;

  return (
    <div className="space-y-3">
      <FilterBar
        filter={filter}
        setFilter={setFilter}
        list={list}
        favoritesOnly={favoritesOnly}
        setFavoritesOnly={setFavoritesOnly}
      />
      {flat ? null : <Breadcrumbs folder={folder} onNavigate={onOpenFolder} />}
      {error !== null ? <ConnectionError message={error} /> : null}
      {list !== null && list.error !== null ? (
        <ConnectionError message={list.error} />
      ) : null}
      {list === null && error === null ? (
        <div className="space-y-2">
          {[0, 1, 2, 3].map((row) => (
            <Skeleton key={row} className="h-12 w-full" />
          ))}
        </div>
      ) : list === null ? null : empty ? (
        <EmptyState
          message={
            favoritesOnly && favorites.size === 0
              ? "No favorites yet. Star a job with ☆ to pin it here."
              : flat
                ? "No jobs matched these filters."
                : folder.length > 0
                  ? "This folder is empty."
                  : "No jobs cached yet. Check the plugin settings, then hit Refresh."
          }
        />
      ) : (
        <JobsTable
          jobs={flat ? flatJobs : contents.jobs}
          folders={flat ? [] : contents.folders}
          onOpenFolder={onOpenFolder}
          onOpen={onOpen}
          showFullName={flat}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Trigger dialog — the panel's own write confirmation.
// ---------------------------------------------------------------------------

function TriggerDialog({
  job,
  parameters,
  onCancel,
  onTriggered,
}: {
  job: string;
  parameters: JenkinsParameter[];
  onCancel: () => void;
  onTriggered: () => void;
}) {
  const rpc = useRpc<typeof jenkinsRpcContract>();
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      parameters.map((parameter) => [parameter.name, parameter.defaultValue]),
    ),
  );
  const [submitting, setSubmitting] = useState(false);

  return (
    <div className="space-y-3 rounded-md border border-border bg-muted/20 p-3">
      <p className="text-sm font-medium text-foreground">
        Start a build of {job}?
      </p>
      <p className="text-xs text-muted-foreground">
        This runs a real build on the Jenkins server.
      </p>
      {parameters.map((parameter) => (
        <label
          key={parameter.name}
          className="block space-y-1 text-xs text-muted-foreground"
        >
          {parameter.name}
          {parameter.description.length > 0 ? ` — ${parameter.description}` : ""}
          {parameter.choices.length > 0 ? (
            <Select
              value={values[parameter.name] ?? parameter.defaultValue}
              onValueChange={(value) =>
                setValues((current) => ({ ...current, [parameter.name]: value }))
              }
            >
              <SelectTrigger className="h-9" aria-label={parameter.name}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {parameter.choices.map((choice) => (
                  <SelectItem key={choice} value={choice}>
                    {choice}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <Input
              aria-label={parameter.name}
              className="h-9"
              value={values[parameter.name] ?? ""}
              onChange={(event) =>
                setValues((current) => ({
                  ...current,
                  [parameter.name]: event.target.value,
                }))
              }
            />
          )}
        </label>
      ))}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" disabled={submitting} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          size="sm"
          disabled={submitting}
          onClick={() => {
            setSubmitting(true);
            rpc
              .call("triggerBuild", {
                job,
                parameters: parameters.map((parameter) => ({
                  name: parameter.name,
                  value: values[parameter.name] ?? parameter.defaultValue,
                })),
              })
              .then(() => {
                toast.success(`Queued a build of ${job}.`);
                onTriggered();
              })
              .catch((error: unknown) => toast.error(errorText(error)))
              .finally(() => setSubmitting(false));
          }}
        >
          {submitting ? "Starting…" : "Start build"}
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Job detail.
// ---------------------------------------------------------------------------

function JobView({
  job,
  onBack,
  onOpenBuild,
}: {
  job: string;
  onBack: () => void;
  onOpenBuild: (job: string, number: number) => void;
}) {
  const { detail, error, refetch } = useJobDetail(job);
  const [confirming, setConfirming] = useState(false);
  const { run: quickBuild, pending: quickPending } = useQuickBuild();

  if (error !== null) {
    return (
      <div className="space-y-3">
        <Button size="sm" variant="ghost" onClick={onBack}>
          ← Jobs
        </Button>
        <ConnectionError message={error} />
      </div>
    );
  }
  if (detail === null) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" onClick={onBack}>
          ← Jobs
        </Button>
        <div className="flex-1" />
        {detail.job.buildable ? null : (
          <span className="text-xs text-muted-foreground">
            Jenkins reports this job as not buildable
          </span>
        )}
        {/* One click runs the defaults; "Build…" opens the form to change them. */}
        <Button
          size="sm"
          variant="outline"
          disabled={!detail.job.buildable || quickPending === job}
          onClick={() => quickBuild(job)}
        >
          {quickPending === job ? "Starting…" : "▶ Build defaults"}
        </Button>
        <Button
          size="sm"
          disabled={!detail.job.buildable || confirming}
          onClick={() => setConfirming(true)}
        >
          Build…
        </Button>
        <JenkinsJobLink job={detail.job} />
      </div>

      <div className="space-y-2 rounded-md border border-border p-3">
        <div className="flex flex-wrap items-center gap-2">
          <FavoriteToggle job={detail.job.fullName} />
          <h2 className="text-base font-medium text-foreground">
            {detail.job.fullName}
          </h2>
          <StatusChip
            tone={detail.job.building ? "busy" : resultTone(detail.job.status)}
            label={
              detail.job.building
                ? `${detail.job.status} · building`
                : detail.job.status
            }
          />
          {detail.job.buildable ? null : <Badge variant="outline">not buildable</Badge>}
        </div>
        {detail.job.description.length > 0 ? (
          <p className="text-sm text-muted-foreground">{detail.job.description}</p>
        ) : null}
      </div>

      {confirming ? (
        <TriggerDialog
          job={detail.job.fullName}
          parameters={detail.parameters}
          onCancel={() => setConfirming(false)}
          onTriggered={() => {
            setConfirming(false);
            refetch();
          }}
        />
      ) : null}

      {detail.links.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground">Agent threads</span>
          {detail.links.map((link) => (
            <ThreadPill key={link.threadId} threadId={link.threadId} label={`#${link.buildNumber}`} />
          ))}
        </div>
      ) : null}

      <div className="space-y-2">
        <h3 className="text-sm font-medium text-foreground">
          Recent builds ({detail.builds.length})
        </h3>
        {detail.builds.length === 0 ? (
          <EmptyState message="This job has no builds yet." />
        ) : (
          <BuildsTable
            builds={detail.builds}
            onOpen={(number) => onOpenBuild(detail.job.fullName, number)}
          />
        )}
      </div>
    </div>
  );
}

function ThreadPill({ threadId, label }: { threadId: string; label: string }) {
  const navigate = useBbNavigate();
  return (
    <Button size="sm" variant="outline" onClick={() => navigate.toThread(threadId)}>
      ⚡ {label}
    </Button>
  );
}

function BuildsTable({
  builds,
  onOpen,
}: {
  builds: JenkinsBuild[];
  onOpen: (number: number) => void;
}) {
  return (
    // Same reason as the job list: flex rows survive the narrow side panel,
    // where a fixed-column table overlaps.
    <div className="@container overflow-hidden rounded-md border border-border">
      <ul className="divide-y divide-border text-sm">
        {builds.map((build) => (
          <li key={build.number}>
            <div
              tabIndex={0}
              role="button"
              className="flex cursor-pointer items-center gap-2 px-3 py-2 hover:bg-muted/30 focus:bg-muted/30 focus:outline-none"
              onClick={() => onOpen(build.number)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onOpen(build.number);
                }
              }}
            >
              <span className="shrink-0 font-medium text-foreground">
                #{build.number}
              </span>
              <span className="shrink-0">
                <StatusChip tone={resultTone(build.result)} label={build.result} />
              </span>
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                {build.cause.length > 0 ? build.cause : relativeTime(build.timestamp)}
              </span>
              <span className="hidden shrink-0 whitespace-nowrap text-xs text-muted-foreground @sm:inline">
                {duration(build.durationMs)}
              </span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Build detail.
// ---------------------------------------------------------------------------

function BuildView({
  job,
  number,
  onBack,
}: {
  job: string;
  number: number;
  onBack: () => void;
}) {
  const rpc = useRpc<typeof jenkinsRpcContract>();
  const navigate = useBbNavigate();
  const { detail, error } = useBuildDetail(job, number);
  const [spawning, setSpawning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [confirmingStop, setConfirmingStop] = useState(false);

  if (error !== null) {
    return (
      <div className="space-y-3">
        <Button size="sm" variant="ghost" onClick={onBack}>
          ← {job}
        </Button>
        <ConnectionError message={error} />
      </div>
    );
  }
  if (detail === null) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" onClick={onBack}>
          ← {job}
        </Button>
        <div className="flex-1" />
        {detail.build.building ? (
          <Button
            size="sm"
            variant="outline"
            disabled={stopping}
            onClick={() => setConfirmingStop(true)}
          >
            Abort…
          </Button>
        ) : null}
        <Button
          size="sm"
          disabled={spawning}
          onClick={() => {
            setSpawning(true);
            rpc
              .call("spawnThread", { job, number })
              .then(({ threadId }) => navigate.toThread(threadId))
              .catch((spawnError: unknown) => toast.error(errorText(spawnError)))
              .finally(() => setSpawning(false));
          }}
        >
          {spawning ? "Starting…" : "Send agent"}
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-3 rounded-md border border-border p-3">
        <h2 className="text-base font-medium text-foreground">
          {job} #{detail.build.number}
        </h2>
        <StatusChip tone={resultTone(detail.build.result)} label={detail.build.result} />
        <span className="text-sm text-muted-foreground">
          {duration(detail.build.durationMs)} · {relativeTime(detail.build.timestamp)}
        </span>
        {detail.build.cause.length > 0 ? (
          <span className="text-sm text-muted-foreground">{detail.build.cause}</span>
        ) : null}
      </div>

      {confirmingStop ? (
        <div className="space-y-3 rounded-md border border-border bg-muted/20 p-3">
          <p className="text-sm font-medium text-foreground">
            Abort {job} #{number}?
          </p>
          <p className="text-xs text-muted-foreground">
            This stops the build that is currently running on Jenkins.
          </p>
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={stopping}
              onClick={() => setConfirmingStop(false)}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={stopping}
              onClick={() => {
                setStopping(true);
                rpc
                  .call("stopBuild", { job, number })
                  .then(() => {
                    toast.success(`Aborted ${job} #${number}.`);
                    setConfirmingStop(false);
                  })
                  .catch((stopError: unknown) => toast.error(errorText(stopError)))
                  .finally(() => setStopping(false));
              }}
            >
              {stopping ? "Aborting…" : "Abort build"}
            </Button>
          </div>
        </div>
      ) : null}

      <div className="space-y-2">
        <h3 className="text-sm font-medium text-foreground">
          Console log{detail.truncated ? " (tail)" : ""}
        </h3>
        {detail.truncated ? (
          <p className="text-xs text-muted-foreground">
            Earlier output was truncated; this is the end of the log, where the
            failure usually is.
          </p>
        ) : null}
        <pre className="max-h-[32rem] overflow-auto rounded-md border border-border bg-muted/20 p-3 text-xs leading-relaxed">
          {detail.console.length > 0 ? detail.console : "(empty)"}
        </pre>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The agent-initiated write confirmation. The server blocks inside
// bb.ui.requestInput until this submits true (approve) or cancels.
// ---------------------------------------------------------------------------

interface ConfirmPayload {
  kind: "build" | "stop";
  job: string;
  number: number;
  summary: string;
  parameters: Array<{ name: string; value: string }>;
}

function readConfirmPayload(payload: unknown): ConfirmPayload | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  const parameters = Array.isArray(record.parameters) ? record.parameters : [];
  if (
    (record.kind !== "build" && record.kind !== "stop") ||
    typeof record.job !== "string" ||
    typeof record.number !== "number" ||
    typeof record.summary !== "string"
  ) {
    return null;
  }
  return {
    kind: record.kind,
    job: record.job,
    number: record.number,
    summary: record.summary,
    parameters: parameters.flatMap((entry) => {
      if (typeof entry !== "object" || entry === null) return [];
      const parameter = entry as Record<string, unknown>;
      return typeof parameter.name === "string" && typeof parameter.value === "string"
        ? [{ name: parameter.name, value: parameter.value }]
        : [];
    }),
  };
}

function ConfirmWriteInteraction({
  interaction,
  submit,
  cancel,
}: PluginPendingInteractionProps) {
  const [busy, setBusy] = useState(false);
  const payload = readConfirmPayload(interaction.payload);

  if (payload === null) {
    // Fail closed: an unreadable payload must not render an approve button.
    return (
      <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
        <p className="text-destructive">
          This Jenkins confirmation could not be read, so it cannot be approved.
        </p>
        <Button
          size="sm"
          variant="outline"
          className="mt-2"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void cancel().finally(() => setBusy(false));
          }}
        >
          Dismiss
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-3 rounded-md border border-border p-3">
      <p className="text-sm font-medium text-foreground">{interaction.title}</p>
      <p className="text-sm text-muted-foreground">{payload.summary}</p>
      {payload.parameters.length > 0 ? (
        <ul className="divide-y divide-border overflow-hidden rounded-md border border-border text-sm">
          {payload.parameters.map((parameter) => (
            <li
              key={parameter.name}
              className="flex flex-wrap gap-x-3 px-3 py-1.5"
            >
              <span className="shrink-0 text-muted-foreground">
                {parameter.name}
              </span>
              <span className="min-w-0 flex-1 break-all text-foreground">
                {parameter.value}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void cancel().finally(() => setBusy(false));
          }}
        >
          Decline
        </Button>
        <Button
          size="sm"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void submit(true).finally(() => setBusy(false));
          }}
        >
          {payload.kind === "build" ? "Start build" : "Abort build"}
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------

function JenkinsPanel({ subPath }: PluginNavPanelProps) {
  const [route, navigate] = useRoute(subPath);
  const status = useStatus();
  const [filter, setFilter] = useState<Filter>(NO_FILTER);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-5">
      <PageBody>
        {status !== null && !status.ready && status.error !== null ? (
          <ConnectionError message={status.error} />
        ) : null}
        {route.view === "build" ? (
          <BuildView
            job={route.job}
            number={route.number}
            onBack={() => navigate({ view: "job", job: route.job })}
          />
        ) : route.view === "job" ? (
          <JobView
            job={route.job}
            // Back lands in the folder the job lives in, not at the root.
            onBack={() =>
              navigate({ view: "jobs", folder: parentFolder(route.job) })
            }
            onOpenBuild={(job, number) => navigate({ view: "build", job, number })}
          />
        ) : (
          <JobsView
            filter={filter}
            setFilter={setFilter}
            folder={route.folder}
            onOpenFolder={(folder) => navigate({ view: "jobs", folder })}
            onOpen={(job) => navigate({ view: "job", job })}
          />
        )}
      </PageBody>
    </div>
  );
}

/**
 * The same browser, in a thread's right-hand panel.
 *
 * Deliberately independent of whichever BB project the thread belongs to: the
 * plugin is configured once per BB server, so this shows every job the Jenkins
 * account can see. Do not filter it by the thread's project — watching all of
 * CI from any thread is the point.
 *
 * A panel tab has no route of its own (there is no `subPath` here), so the
 * jobs/job/build navigation lives in component state instead of the URL.
 */
function JenkinsSidePanel(_props: { threadId: string }) {
  const status = useStatus();
  const [filter, setFilter] = useState<Filter>(NO_FILTER);
  const [folder, setFolder] = useState("");
  const [selectedJob, setSelectedJob] = useState<string | null>(null);
  const [selectedBuild, setSelectedBuild] = useState<number | null>(null);

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <PanelHeader />
      </div>
      {status !== null && !status.ready && status.error !== null ? (
        <ConnectionError message={status.error} />
      ) : null}
      {selectedJob !== null && selectedBuild !== null ? (
        <BuildView
          job={selectedJob}
          number={selectedBuild}
          onBack={() => setSelectedBuild(null)}
        />
      ) : selectedJob !== null ? (
        <JobView
          job={selectedJob}
          // Back returns to the folder the job lives in, matching the nav panel.
          onBack={() => {
            setFolder(parentFolder(selectedJob));
            setSelectedJob(null);
          }}
          onOpenBuild={(_job, number) => setSelectedBuild(number)}
        />
      ) : (
        <JobsView
          filter={filter}
          setFilter={setFilter}
          folder={folder}
          onOpenFolder={setFolder}
          onOpen={setSelectedJob}
        />
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "jenkins",
    title: "Jenkins",
    icon: "Toolbox",
    path: PANEL_PATH,
    component: JenkinsPanel,
    headerContent: PanelHeader,
  });
  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "action",
    id: "jobs",
    title: "Jenkins",
    icon: "Toolbox",
    component: JenkinsSidePanel,
  });
  app.slots.pendingInteraction({
    id: "jenkins-confirm-write",
    component: ConfirmWriteInteraction,
  });
});

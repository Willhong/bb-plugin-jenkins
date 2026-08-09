// Panel routing, kept out of app.tsx so it is testable without a DOM.
//
// The nav panel owns /plugins/jenkins/jenkins/*:
//   ""                        the job list
//   "job/<fullName>"          one job
//   "build/<number>/<fullName>"  one build
//
// A Jenkins job's full name is `folder/job` for a nested job, so it carries
// slashes of its own. The build route therefore puts the number *before* the
// name: with the name last, "job/folder/build/42" could not be split back into
// a job and a number, since a numeric path segment is also a legal job name.

export type Route =
  /** The job browser, showing one folder; "" is the root. */
  | { view: "jobs"; folder: string }
  | { view: "job"; job: string }
  | { view: "build"; job: string; number: number };

export function parseSubPath(subPath: string): Route {
  const parts = subPath.split("/").filter((part) => part.length > 0);
  if (parts[0] === "job" && parts.length > 1) {
    return { view: "job", job: parts.slice(1).join("/") };
  }
  if (parts[0] === "build" && parts.length > 2) {
    const number = Number(parts[1]);
    if (Number.isInteger(number) && number > 0) {
      return { view: "build", job: parts.slice(2).join("/"), number };
    }
  }
  if (parts[0] === "folder" && parts.length > 1) {
    return { view: "jobs", folder: parts.slice(1).join("/") };
  }
  return { view: "jobs", folder: "" };
}

export function routeToSubPath(route: Route): string {
  switch (route.view) {
    case "jobs":
      return route.folder.length === 0 ? "" : `folder/${route.folder}`;
    case "job":
      return `job/${route.job}`;
    case "build":
      return `build/${route.number}/${route.job}`;
  }
}

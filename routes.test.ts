import { describe, expect, it } from "vitest";
import { parseSubPath, routeToSubPath, type Route } from "./routes";

describe("panel sub-path routing", () => {
  it("round-trips a folder-nested job name", () => {
    const route: Route = { view: "job", job: "platform/api-build" };
    expect(routeToSubPath(route)).toBe("job/platform/api-build");
    expect(parseSubPath("job/platform/api-build")).toEqual(route);
  });

  it("keeps the build number separable from a job name that contains slashes", () => {
    // The number leads precisely so this stays unambiguous: a trailing number
    // could not be told apart from a final job-name segment, since "42" is a
    // legal Jenkins job name.
    const route: Route = { view: "build", job: "platform/42", number: 7 };
    expect(routeToSubPath(route)).toBe("build/7/platform/42");
    expect(parseSubPath("build/7/platform/42")).toEqual(route);
  });

  it("round-trips the list root", () => {
    expect(routeToSubPath({ view: "jobs", folder: "" })).toBe("");
    expect(parseSubPath("")).toEqual({ view: "jobs", folder: "" });
  });

  it("round-trips a folder so the browser is deep-linkable", () => {
    const route: Route = { view: "jobs", folder: "apps/cdp/dev" };
    expect(routeToSubPath(route)).toBe("folder/apps/cdp/dev");
    expect(parseSubPath("folder/apps/cdp/dev")).toEqual(route);
  });

  it("falls back to the root for anything it does not recognize", () => {
    expect(parseSubPath("job")).toEqual({ view: "jobs", folder: "" });
    expect(parseSubPath("build/7")).toEqual({ view: "jobs", folder: "" });
    // A non-numeric or non-positive build number is not a build route.
    expect(parseSubPath("build/abc/api")).toEqual({ view: "jobs", folder: "" });
    expect(parseSubPath("build/0/api")).toEqual({ view: "jobs", folder: "" });
    expect(parseSubPath("folder")).toEqual({ view: "jobs", folder: "" });
    expect(parseSubPath("/settings/")).toEqual({ view: "jobs", folder: "" });
  });
});

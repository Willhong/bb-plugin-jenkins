# bb-plugin-jenkins

Jenkins jobs, builds, and console logs inside BB — with build triggering behind
a confirmation, and one-click agent dispatch on a failure.

Install it directly from this repository:

```sh
bb plugin install git:https://github.com/Willhong/bb-plugin-jenkins.git@main
```

For development, install the checkout in place instead:

```sh
bb plugin install ./bb-plugin-jenkins
```

BB reserves the plugin ID `jenkins` for its bundled plugin, so this external
package installs as `jenkins-external`. Use that ID with plugin management
commands.

## What it does

- **Sidebar panel**: every tracked job as a filterable table (search, status),
  backed by a local cache that refreshes every 60s.
- **Job view**: status, description, build parameters, and the last 20 builds.
- **Build view**: result, duration, cause, and the tail of the console log —
  the part that actually explains a failure.
- **Send agent**: spawns a BB thread primed with the failing build's console
  log, pointed at this checkout rather than at Jenkins. The job then shows a
  pill linking to the thread.
- **Agent tools**: `jenkins_list_jobs` and `jenkins_get_build` (read-only), plus
  `jenkins_trigger_build` (see below).
- **Mentions**: `@` in any composer completes Jenkins jobs; the selected job's
  current state is attached as agent context at send time.
- **`bb jenkins` CLI**: `status`, `jobs`, `job`, `builds`, `log`, `build`,
  `stop`, `refresh` — also discoverable by agents through the plugin-commands
  skill.

## Writes are gated

This plugin can start and abort builds, so every write path asks first. There
is no unconfirmed write:

| Path | Gate |
| --- | --- |
| Panel Build button | A dialog naming the job and every parameter |
| Panel Abort button | A dialog naming the job and build number |
| `jenkins_trigger_build` agent tool | Blocks on `bb.ui.requestInput` until you approve in the thread |
| `bb jenkins build` / `bb jenkins stop` | Refuses without an explicit `--yes` |

Declining, dismissing, or letting the prompt time out sends nothing to Jenkins.
Reads never trigger anything: `bb jenkins refresh` and the panel's Refresh
button refresh **BB's cache**, not your CI.

## Connecting

Set the Jenkins URL, your user name, and an API token (Jenkins → your user →
Configure → API Token). A read-only account is enough until you want to trigger
builds, which additionally needs Build permission on the job.

A reverse-proxy path prefix is supported: `https://ci.example.com/jenkins`
works. CSRF crumbs are fetched automatically, and a Jenkins with crumb issuance
disabled works too. Turn on **Allow insecure TLS** for an internally hosted
Jenkins with a self-signed certificate.

## Settings

| Setting            | What it does                                                            |
| ------------------ | ----------------------------------------------------------------------- |
| `serverUrl`        | e.g. `https://jenkins.example.com`, path prefix kept.                   |
| `username`         | The Jenkins user the API token belongs to.                              |
| `apiToken`         | Jenkins API token (stored as a secret).                                 |
| `allowInsecureTls` | Skip certificate verification.                                          |
| `jobs`             | Comma-separated job full names to track. Blank tracks every visible job. |
| `defaultProject`   | The BB project agent threads spawn into.                                |

```
bb plugin config jenkins-external set serverUrl "https://jenkins.example.com"
bb plugin config jenkins-external set jobs "platform/api-build, release"
bb plugin reload jenkins-external
```

Nested jobs use their full name, `folder/job`. Folders are walked all the way
down, so leaving `jobs` blank finds jobs at any depth — Jenkins' `tree`
parameter cannot recurse, so the listing queries a few levels at a time and
re-queries whatever came back truncated until the tree is exhausted. If a tree
is large enough to hit the request budget, the folders that were skipped are
named in the plugin log; set `jobs` to track those directly.

Job names may contain spaces, parentheses, and other punctuation — only path
traversal is rejected — so a job like `(unused)portal-board-api` addresses
fine.

## Development

```sh
npm install
npm run typecheck
npm test
bb plugin build .
bb plugin install .
bb plugin dev .
```

The repository vendors the matching BB plugin SDK package under `vendor/` for
portable typechecking and tests until `@bb/plugin-sdk` is published to npm.
Runtime loading still uses the SDK provided by BB; the vendored package is a
development dependency only.

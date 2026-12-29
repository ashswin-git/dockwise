# dockwise

dockwise is a Dockerfile linter written in TypeScript for Node.js. Dockerfiles can build successfully while still producing large, hard-to-reproduce or insecure images. dockwise finds these problems before you build, either locally or in CI. It has no runtime dependencies and does not require Docker.

## Features

- Parses line continuations, comments, multi-stage builds and parser directives (`syntax`, `escape` and `check`).
- Supports BuildKit heredocs for `RUN`, `COPY` and `ADD`.
- Resolves default build arguments and environment variables, and tracks inherited users and health checks across stages.
- Reports errors, warnings and informational findings with line numbers, without printing detected secret values.
- Checks multiple files or standard input and outputs text, JSON or SARIF.
- Provides configurable CI exit codes.

## Rules

| ID | Severity | Description |
| --- | --- | --- |
| DW000 | error | Detect unknown instructions, malformed directives, unterminated input and invalid stage structure. |
| DW001 | warning | Use an explicit image tag other than latest, or a digest. |
| DW002 | warning | Use apt-get install --no-install-recommends to keep images smaller. |
| DW003 | warning | Remove /var/lib/apt/lists/* in the same RUN that updates or installs packages. |
| DW004 | warning | Avoid apt-get upgrade, dist-upgrade and full-upgrade; update the pinned base image instead. |
| DW005 | warning | Set a non-root USER in the final stage or inherit one from a parent stage. |
| DW006 | warning | Use COPY unless ADD is needed to extract a local archive or fetch a verified remote file. |
| DW007 | error | Secrets in ENV and ARG can persist in image layers or build metadata; use BuildKit secret mounts. |
| DW008 | error | Downloading a script and executing it directly runs unverified remote code. |
| DW009 | info | Adjacent shell-form RUN instructions can be combined with &&. |
| DW010 | warning | Use an absolute path for WORKDIR so its location does not depend on previous instructions. |
| DW011 | info | Add a HEALTHCHECK to the final image so the runtime can detect unhealthy containers. |
| DW012 | warning | Copy dependency manifests and install dependencies before copying the entire build context. |
| DW013 | error | EXPOSE ports must be between 1 and 65535, with an optional tcp, udp or sctp protocol. |
| DW014 | warning | Use JSON exec form so the application receives signals directly. |
| DW015 | warning | Change USER instead of using sudo in Docker builds. |

`DW007` reports hardcoded secret-like values as errors and secret arguments without defaults, or forwarded variables, as warnings.

## Install

Requires Node.js 20 or later.

```bash
git clone https://github.com/ashswin-git/dockwise.git
cd dockwise
npm install
npm run build
npm link
```

`npm install` also builds the project through the `prepare` script. Without linking, run the CLI directly with `node dist/cli.js`.

## Usage

```bash
# Lint ./Dockerfile
dockwise

# Lint one or more files
dockwise Dockerfile Dockerfile.prod

# Lint standard input
dockwise - < Dockerfile
cat Dockerfile | dockwise --format json -

# Show only errors and fail CI on warnings as well
dockwise Dockerfile --min-severity error --fail-on warning

# Ignore specific rules
dockwise Dockerfile --ignore DW009,DW011

# Write a SARIF report
dockwise Dockerfile --format sarif > dockwise.sarif

dockwise --list-rules
dockwise --help
dockwise --version
```

| Option | Description |
| --- | --- |
| `-f, --format <format>` | `text` (default), `json`, `sarif` or `sarif-lite`. `sarif` and `sarif-lite` produce a compact SARIF 2.1.0 document without source snippets. |
| `-i, --ignore <rules>` | Comma-separated rule IDs to disable. Can be repeated. |
| `-m, --min-severity <level>` | Display only `error`, `warning` or `info` findings at or above this level. Default: `info`. |
| `--fail-on <level>` | Fail on `error`, `warning` or `info`, or use `never`. Default: `error`. |
| `-l, --list-rules` | List all rules. Combine with `--format json` for JSON output. |
| `-h, --help` | Show help. |
| `-v, --version` | Show version. |

Exit codes:

- `0`: no findings reached the failure threshold.
- `1`: one or more findings reached the failure threshold.
- `2`: invalid command-line usage or an unreadable file.

Ignored rules do not affect the exit code. `--min-severity` only hides output; a hidden finding can still fail the build according to `--fail-on`.

## Examples

The actual output below was produced by running the built CLI.

```bash
node dist/cli.js examples/bad.Dockerfile
```

```text
examples/bad.Dockerfile:1: warning [DW001] Base image 'node:latest' uses the mutable 'latest' tag; pin a specific version or digest.
examples/bad.Dockerfile:2: warning [DW010] WORKDIR 'app' is relative; use an absolute path.
examples/bad.Dockerfile:3: error [DW007] ENV API_TOKEN contains a hardcoded secret-like value; use BuildKit secret mounts or runtime secrets.
examples/bad.Dockerfile:4: error [DW007] ARG DB_PASSWORD contains a hardcoded secret-like value; use BuildKit secret mounts or runtime secrets.
examples/bad.Dockerfile:6: warning [DW002] APT install does not use --no-install-recommends.
examples/bad.Dockerfile:6: warning [DW003] APT package lists remain in this layer; append 'rm -rf /var/lib/apt/lists/*' to the same RUN.
examples/bad.Dockerfile:7: warning [DW004] apt-get upgrade makes builds less reproducible; use a newer base image.
examples/bad.Dockerfile:7: info [DW009] 4 consecutive RUN instructions (lines 6, 7, 8, 9) could be merged with &&.
examples/bad.Dockerfile:8: error [DW008] Remote download is executed directly by an interpreter; download, verify, then execute it separately.
examples/bad.Dockerfile:9: warning [DW015] Avoid sudo; configure the user with USER instead.
examples/bad.Dockerfile:11: warning [DW012] Copying the entire build context before 'npm install' (line 12) invalidates the dependency cache; copy dependency manifests first.
examples/bad.Dockerfile:13: warning [DW006] Use COPY instead of ADD for local files: config.json.
examples/bad.Dockerfile:15: warning [DW001] Base image 'node' has no tag and defaults to latest; pin a specific version or digest.
examples/bad.Dockerfile:15: warning [DW005] Final stage does not set USER; the container may run as root.
examples/bad.Dockerfile:15: info [DW011] Final stage has no HEALTHCHECK.
examples/bad.Dockerfile:17: error [DW013] Invalid EXPOSE port '70000'; expected a port or range within 1-65535, optionally followed by /tcp, /udp or /sctp.
examples/bad.Dockerfile:17: error [DW013] Invalid EXPOSE port '53/http'; expected a port or range within 1-65535, optionally followed by /tcp, /udp or /sctp.
examples/bad.Dockerfile:18: warning [DW014] CMD uses shell form; use the JSON exec form, for example ["executable", "arg"].

1 file checked: 5 errors, 11 warnings, 2 info.
```

This command exits with code 1.

```bash
node dist/cli.js examples/good.Dockerfile
```

```text
1 file checked: 0 errors, 0 warnings, 0 info.
```

This command exits with code 0.

Filtered output:

```bash
node dist/cli.js examples/bad.Dockerfile --ignore DW001,DW005,DW011 --min-severity warning
```

```text
examples/bad.Dockerfile:2: warning [DW010] WORKDIR 'app' is relative; use an absolute path.
examples/bad.Dockerfile:3: error [DW007] ENV API_TOKEN contains a hardcoded secret-like value; use BuildKit secret mounts or runtime secrets.
examples/bad.Dockerfile:4: error [DW007] ARG DB_PASSWORD contains a hardcoded secret-like value; use BuildKit secret mounts or runtime secrets.
examples/bad.Dockerfile:6: warning [DW002] APT install does not use --no-install-recommends.
examples/bad.Dockerfile:6: warning [DW003] APT package lists remain in this layer; append 'rm -rf /var/lib/apt/lists/*' to the same RUN.
examples/bad.Dockerfile:7: warning [DW004] apt-get upgrade makes builds less reproducible; use a newer base image.
examples/bad.Dockerfile:8: error [DW008] Remote download is executed directly by an interpreter; download, verify, then execute it separately.
examples/bad.Dockerfile:9: warning [DW015] Avoid sudo; configure the user with USER instead.
examples/bad.Dockerfile:11: warning [DW012] Copying the entire build context before 'npm install' (line 12) invalidates the dependency cache; copy dependency manifests first.
examples/bad.Dockerfile:13: warning [DW006] Use COPY instead of ADD for local files: config.json.
examples/bad.Dockerfile:17: error [DW013] Invalid EXPOSE port '70000'; expected a port or range within 1-65535, optionally followed by /tcp, /udp or /sctp.
examples/bad.Dockerfile:17: error [DW013] Invalid EXPOSE port '53/http'; expected a port or range within 1-65535, optionally followed by /tcp, /udp or /sctp.
examples/bad.Dockerfile:18: warning [DW014] CMD uses shell form; use the JSON exec form, for example ["executable", "arg"].

1 file checked: 5 errors, 8 warnings, 0 info.
```

## CI

After installing dockwise, use `--fail-on warning` to reject both errors and warnings in a GitHub Actions job:

```yaml
- name: Lint Dockerfile
  run: dockwise Dockerfile --fail-on warning
```

## Library

```js
import { lint, parseDockerfile } from "dockwise";

const result = lint("FROM node\nEXPOSE 70000\n", "Dockerfile");
console.log(result.diagnostics);
```

## Limitations

dockwise performs static analysis without downloading images. It cannot know whether an external base image already defines a non-root user or a health check; set these explicitly or ignore the corresponding rule. Unresolved variables in image names, ports and working directories are skipped when their values cannot be determined.

## Development and tests

```bash
npm test
npm run build
```

`npm test` builds the project and runs the parser, rule and CLI tests with Node's built-in test runner. Result of the verified test run:

```text
ℹ tests 57
ℹ suites 0
ℹ pass 57
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1754.580643
```

```text
src/
  parser.ts       Dockerfile parser and stage model
  shell.ts        Shell command analysis
  rules/          Lint rules
  index.ts        Linter entry point
  reporter.ts     Text, JSON and SARIF output
  cli.ts          Command-line interface
tests/            Automated tests
examples/         Good and bad Dockerfiles
```

## License

MIT © 2026 Ashwini

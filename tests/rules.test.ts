import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { lint, rules } from "../src/index.js";
import { parseImageReference } from "../src/rules/config.js";
import { splitShell } from "../src/shell.js";

function check(id: string, ...body: string[]) {
  return lint(["FROM alpine:3.21", ...body].join("\n")).diagnostics.filter((d) => d.ruleId === id);
}
function whole(id: string, ...body: string[]) {
  return lint(body.join("\n")).diagnostics.filter((d) => d.ruleId === id);
}

test("rules have unique, consecutive identifiers", () => {
  assert.deepEqual(rules.map((r) => r.id), Array.from({ length: 16 }, (_, i) => "DW" + String(i).padStart(3, "0")));
});

test("DW000 reports parse errors", () => {
  const d = check("DW000", "UNKNOWN value");
  assert.equal(d.length, 1);
  assert.equal(d[0]!.severity, "error");
  assert.equal(d[0]!.line, 2);
});

test("DW001 flags untagged and latest base images", () => {
  for (const image of ["ubuntu", "ubuntu:latest", "ubuntu:LATEST", "localhost:5000/app", "ghcr.io/org/app"]) {
    assert.equal(whole("DW001", "FROM " + image).length, 1, image);
  }
});

test("DW001 accepts pinned images, digests, scratch and inherited stages", () => {
  for (const image of [
    "ubuntu:24.04", "localhost:5000/app:1.0", "scratch",
    "ubuntu@sha256:" + "a".repeat(64), "ubuntu:latest@sha256:" + "b".repeat(64),
  ]) {
    assert.equal(whole("DW001", "FROM " + image).length, 0, image);
  }
  assert.equal(whole("DW001", "FROM alpine:3.21 AS base", "FROM BASE").length, 0);
  assert.deepEqual(parseImageReference("localhost:5000/app:2"), {
    repository: "localhost:5000/app", tag: "2", digest: null,
  });
});

test("DW001 resolves build argument defaults", () => {
  assert.equal(whole("DW001", "ARG TAG=latest", "FROM node:" + "$TAG").length, 1);
  assert.equal(whole("DW001", "ARG TAG=22", "FROM node:$TAG").length, 0);
  assert.equal(whole("DW001", "ARG IMAGE", "FROM $IMAGE").length, 0);
  assert.equal(whole("DW001", "ARG IMAGE", "FROM ${IMAGE:-alpine}").length, 1);
  assert.equal(whole("DW001", "ARG IMAGE", "FROM node:${IMAGE}:latest").length, 1);
});

test("DW002 detects APT installs without --no-install-recommends", () => {
  assert.equal(check("DW002", "RUN apt-get update && apt-get install -y curl").length, 1);
  assert.equal(check("DW002", "RUN DEBIAN_FRONTEND=noninteractive /usr/bin/apt-get -o Acquire::Retries=3 install curl").length, 1);
  assert.equal(check("DW002", 'RUN ["apt-get", "install", "curl"]').length, 1);
  assert.equal(check("DW002", "ONBUILD RUN apt-get install curl").length, 1);
  assert.equal(check("DW002", "RUN apt-get install -y --no-install-recommends curl").length, 0);
  assert.equal(check("DW002", "RUN apt-get -o APT::Install-Recommends=false install curl").length, 0);
  assert.equal(check("DW002", 'RUN echo "apt-get install curl"').length, 0);
});

test("DW002 analyzes heredoc and nested shell scripts", () => {
  assert.equal(check("DW002", "RUN <<EOF", "apt-get update", "apt-get install -y curl", "EOF").length, 1);
  assert.equal(check("DW002", 'RUN ["sh", "-c", "apt-get install -y curl"]').length, 1);
});

test("DW003 requires APT cleanup after installation in the same layer", () => {
  assert.equal(check("DW003", "RUN apt-get install --no-install-recommends -y curl").length, 1);
  assert.equal(check("DW003", "RUN apt-get update").length, 1);
  assert.equal(check("DW003", "RUN apt-get update", "RUN rm -rf /var/lib/apt/lists/*").length, 1);
  assert.equal(check("DW003", "RUN rm -rf /var/lib/apt/lists/* && apt-get update").length, 1);
  assert.equal(check("DW003", "RUN apt-get update && apt-get install -y curl && rm -rf /var/lib/apt/lists/*").length, 0);
  assert.equal(check("DW003", "RUN apt-get update; rm -fr /var/lib/apt/lists/").length, 0);
  assert.equal(check("DW003", "RUN apt-get update && find /var/lib/apt/lists -type f -delete").length, 0);
});

test("DW003 accepts BuildKit cache mounts for APT lists", () => {
  assert.equal(check("DW003",
    "RUN --mount=type=cache,target=/var/cache/apt --mount=type=cache,target=/var/lib/apt/lists,sharing=locked apt-get update").length, 0);
  assert.equal(check("DW003", "RUN --mount=type=cache,target=/tmp/cache apt-get update").length, 1);
});

test("DW004 flags APT upgrade commands", () => {
  for (const action of ["upgrade", "dist-upgrade", "full-upgrade"]) {
    assert.equal(check("DW004", "RUN apt-get " + action + " -y").length, 1);
  }
  assert.equal(check("DW004", "RUN apt upgrade").length, 1);
  assert.equal(check("DW004", "RUN apt-get install --no-install-recommends upgrade-helper").length, 0);
  assert.equal(check("DW004", 'RUN echo apt-get upgrade').length, 0);
});

test("DW005 checks the final user of the final stage", () => {
  assert.equal(check("DW005").length, 1);
  assert.equal(check("DW005", "USER root").length, 1);
  assert.equal(check("DW005", "USER 0:0").length, 1);
  assert.equal(check("DW005", "USER app", "USER root").length, 1);
  assert.equal(check("DW005", "USER root", "USER app:app").length, 0);
  assert.equal(check("DW005", "USER 1000").length, 0);
  assert.equal(check("DW005", "ENV U=root", "USER $U").length, 1);
});

test("DW005 follows stage inheritance", () => {
  assert.equal(whole("DW005", "FROM alpine:3.21 AS base", "USER app", "FROM base").length, 0);
  assert.equal(whole("DW005", "FROM alpine:3.21 AS base", "USER app", "FROM alpine:3.21").length, 1);
  assert.equal(whole("DW005", "FROM alpine:3.21 AS base", "USER root", "FROM base").length, 1);
  assert.equal(whole("DW005", "FROM alpine:3.21 AS base", "USER app", "FROM --reset=user base").length, 1);
});

test("DW006 recommends COPY for local files", () => {
  assert.equal(check("DW006", "ADD app.js /app/").length, 1);
  assert.equal(check("DW006", 'ADD --chown=app ["a file", "/app/"]').length, 1);
  assert.equal(check("DW006", "ADD rootfs.tar.gz readme.txt /").length, 1);
  assert.equal(check("DW006", "ONBUILD ADD app.js /app/").length, 1);
  assert.equal(check("DW006", "ADD https://example.com/tool /tool").length, 1);
});

test("DW006 allows archive extraction, verified downloads and COPY", () => {
  assert.equal(check("DW006", "ADD rootfs.tar.gz /").length, 0);
  assert.equal(check("DW006", "ADD archive.tar.xz /").length, 0);
  assert.equal(check("DW006", "ADD --checksum=sha256:abc https://example.com/tool /tool").length, 0);
  assert.equal(check("DW006", "ADD https://example.com/repo /repo").length, 1);
  assert.equal(check("DW006", "ADD git@github.com:org/repo.git /repo").length, 0);
  assert.equal(check("DW006", "COPY app.js /app/").length, 0);
});

test("DW007 detects hardcoded secrets without revealing their values", () => {
  const d = check("DW007", "ENV NODE_ENV=production API_KEY=super-private-value", "ARG DB_PASSWORD=another-private-value", "ENV AUTH_TOKEN legacy-private-value");
  assert.equal(d.length, 3);
  assert.ok(d.every((x) => x.severity === "error"));
  assert.ok(d.every((x) => !x.message.includes("private-value")));
  assert.equal(check("DW007", "ENV apiToken=abc").length, 1);
});

test("DW007 warns about forwarded secrets and ignores non-secret settings", () => {
  assert.equal(check("DW007", "ARG API_TOKEN")[0]!.severity, "warning");
  assert.equal(check("DW007", "ENV API_TOKEN=$OTHER")[0]!.severity, "warning");
  assert.equal(check("DW007", "ENV API_TOKEN=${OTHER}")[0]!.severity, "warning");
  assert.equal(check("DW007",
    "ENV MONKEY=banana KEYWORD=hello PUBLIC_KEY=abc GPG_KEY=def PASSWORD_FILE=/run/secrets/pw API_KEY=",
    "RUN --mount=type=secret,id=token cat /run/secrets/token").length, 0);
});

test("DW008 detects downloads piped to interpreters", () => {
  for (const command of [
    "curl -fsSL https://example.com/i.sh | sh",
    "wget -qO- https://example.com/i.sh | sudo bash",
    "curl https://example.com/i | tee /tmp/i | /bin/bash -s",
    "curl https://example.com/i.py | python3",
    "(curl -fsSL https://example.com/i.sh) | sh",
    'bash -c "curl -fsSL https://example.com/i.sh | sh"',
    "bash <(curl -fsSL https://example.com/i.sh)",
  ]) {
    assert.equal(check("DW008", "RUN " + command).length, 1, command);
  }
  assert.equal(check("DW008", 'CMD ["sh", "-c", "curl https://example.com | sh"]')[0]!.severity, "error");
});

test("DW008 does not flag downloaded files saved for later or literal text", () => {
  for (const command of [
    "curl -fsSLo /tmp/i.sh https://example.com/i.sh && sh /tmp/i.sh",
    "curl https://example.com | jq .",
    'echo "curl https://example.com | sh"',
    "curl https://example.com || sh fallback.sh",
    "curl https://example.com > /tmp/a; cat /tmp/a | sh",
  ]) {
    assert.equal(check("DW008", "RUN " + command).length, 0, command);
  }
});

test("DW009 groups consecutive shell-form RUN instructions", () => {
  const d = check("DW009", "RUN echo a", "# comment", "RUN echo b", "RUN echo c", "WORKDIR /app", "RUN echo d");
  assert.equal(d.length, 1);
  assert.equal(d[0]!.severity, "info");
  assert.equal(d[0]!.line, 4);
  assert.match(d[0]!.message, /3 consecutive/);
});

test("DW009 respects stages, separators and incompatible RUN forms", () => {
  assert.equal(check("DW009", "RUN echo a", "FROM alpine:3.21", "RUN echo b").length, 0);
  assert.equal(check("DW009", "RUN echo a", "WORKDIR /app", "RUN echo b").length, 0);
  assert.equal(check("DW009", 'RUN echo a', 'RUN ["echo", "b"]').length, 0);
  assert.equal(check("DW009", "RUN --network=none echo a", "RUN echo b").length, 0);
  assert.equal(check("DW009", "RUN <<EOF", "echo a", "EOF", "RUN echo b").length, 0);
});

test("DW010 flags relative working directories", () => {
  assert.equal(check("DW010", "WORKDIR app").length, 1);
  assert.equal(check("DW010", "WORKDIR /app", "WORKDIR src").length, 1);
  assert.equal(check("DW010", "ENV DIR=relative", "WORKDIR $DIR").length, 1);
  assert.equal(check("DW010", "WORKDIR /app", "WORKDIR C:\\app", "WORKDIR D:/app").length, 0);
  assert.equal(check("DW010", "ENV DIR=/app", "WORKDIR $DIR/src", "WORKDIR $UNKNOWN").length, 0);
});

test("DW011 reports missing or disabled health checks as info", () => {
  assert.equal(check("DW011")[0]!.severity, "info");
  assert.equal(check("DW011", 'HEALTHCHECK --interval=5s CMD ["true"]').length, 0);
  assert.equal(check("DW011", 'HEALTHCHECK CMD ["true"]', "HEALTHCHECK NONE").length, 1);
  assert.equal(whole("DW011", "FROM alpine:3.21 AS base", 'HEALTHCHECK CMD ["true"]', "FROM base").length, 0);
  assert.equal(whole("DW011", "FROM alpine:3.21 AS base", 'HEALTHCHECK CMD ["true"]', "FROM scratch").length, 1);
});

test("DW012 detects whole-context copies before dependency installation", () => {
  const cases = [
    ["COPY . .", "RUN npm ci"],
    ["COPY ./ /app", "RUN yarn install"],
    ['COPY [".", "/app"]', "RUN pnpm install"],
    ["ADD * /app", "RUN pip install -r requirements.txt"],
    ["COPY . .", "RUN python -m pip install -r requirements.txt"],
    ["COPY . .", "RUN go mod download"],
    ["COPY . .", "RUN composer install"],
    ["COPY . .", "RUN npm install -g pnpm && pnpm install"],
  ];
  for (const [copy, run] of cases) {
    const d = check("DW012", copy!, run!);
    assert.equal(d.length, 1, copy + " / " + run);
  }
});

test("DW012 accepts dependency manifests copied first and independent stages", () => {
  assert.equal(check("DW012", "COPY package*.json ./", "RUN npm ci", "COPY . .", "RUN npm run build").length, 0);
  assert.equal(check("DW012", "COPY --from=build . .", "RUN npm ci").length, 0);
  assert.equal(check("DW012", "COPY . .", "FROM alpine:3.21", "RUN npm ci").length, 0);
  assert.equal(check("DW012", "COPY . .", "RUN pip install flake8").length, 0);
});

test("DW013 validates exposed ports, ranges and protocols", () => {
  assert.equal(check("DW013", "EXPOSE 1 80 443/tcp 53/udp 9999/sctp 8000-8100 65535").length, 0);
  const d = check("DW013", "EXPOSE 0 65536 90-80 abc 80/http -1 80/ 3000");
  assert.equal(d.length, 7);
  assert.ok(d.every((x) => x.severity === "error"));
  assert.equal(check("DW013", "ARG PORT=70000", "EXPOSE $PORT").length, 1);
  assert.equal(check("DW013", "EXPOSE $UNKNOWN").length, 0);
});

test("DW014 warns about shell-form CMD and ENTRYPOINT", () => {
  assert.equal(check("DW014", "CMD node app.js", "ENTRYPOINT /app/start").length, 2);
  assert.equal(check("DW014", "CMD ['node']").length, 1);
  assert.equal(check("DW014", "ONBUILD CMD echo hi").length, 1);
  assert.equal(check("DW014", 'ENTRYPOINT ["/app/start"]', 'CMD ["serve"]', "RUN echo hi").length, 0);
});

test("DW015 detects sudo invocations but not mentions of sudo", () => {
  assert.equal(check("DW015", "RUN sudo apt-get update").length, 1);
  assert.equal(check("DW015", "RUN echo hi && /usr/bin/sudo -u app ./run").length, 1);
  assert.equal(check("DW015", 'CMD ["sudo", "app"]').length, 1);
  assert.equal(check("DW015", 'RUN sh -c "sudo true"').length, 1);
  assert.equal(check("DW015", "RUN apt-get install sudo", 'RUN echo "sudo test"', "RUN echo hi # sudo test").length, 0);
});

test("shell splitter preserves redirects and quoted separators", () => {
  const commands = splitShell('echo "a && b" 2>&1 && echo c | cat');
  assert.deepEqual(commands.map((c) => c.argv), [["echo", "a && b", "2>&1"], ["echo", "c"], ["cat"]]);
  assert.equal(commands[1]!.after, "|");
});

test("good example is clean and bad example triggers every best-practice rule", () => {
  const good = readFileSync(new URL("../../examples/good.Dockerfile", import.meta.url), "utf8");
  const bad = readFileSync(new URL("../../examples/bad.Dockerfile", import.meta.url), "utf8");
  assert.deepEqual(lint(good).diagnostics, []);
  const ids = new Set(lint(bad).diagnostics.map((d) => d.ruleId));
  for (const rule of rules.filter((r) => r.id !== "DW000")) assert.ok(ids.has(rule.id), rule.id);
});

test("library filtering ignores rules and filters severity", () => {
  const source = "FROM alpine\nEXPOSE 0";
  const d = lint(source, "custom", { ignore: ["dw001"], minSeverity: "warning" }).diagnostics;
  assert.deepEqual(d.map((x) => x.ruleId), ["DW005", "DW013"]);
});

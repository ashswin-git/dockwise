import test from "node:test";
import assert from "node:assert/strict";
import {
  effectiveArgs, expandVariables, parseAssignments, parseDockerfile, splitWords,
} from "../src/parser.js";

const tick = String.fromCharCode(96);

test("parses case-insensitive instructions, comments and inline hashes", () => {
  const d = parseDockerfile(["from alpine:3.21", "# comment", "run echo 'hello # world'", "  LABEL key=value"].join("\n"));
  assert.deepEqual(d.instructions.map((i) => i.name), ["FROM", "RUN", "LABEL"]);
  assert.equal(d.instructions[1]!.args, "echo 'hello # world'");
  assert.deepEqual(d.comments, [{ line: 2, text: "comment" }]);
  assert.deepEqual(d.instructions.map((i) => i.line), [1, 3, 4]);
  assert.equal(d.issues.length, 0);
});

test("joins continuations and skips embedded comments and blank lines", () => {
  const d = parseDockerfile([
    "FROM alpine:3.21",
    "RUN echo one \\",
    "# ignored continuation comment",
    "",
    "    && echo two \\",
    "# trailing comment \\",
    "    && echo three",
    "USER app",
  ].join("\n"));
  assert.equal(d.instructions[1]!.args, "echo one     && echo two     && echo three");
  assert.equal(d.instructions[1]!.line, 2);
  assert.equal(d.instructions[1]!.endLine, 7);
  assert.equal(d.comments.length, 2);
  assert.equal(d.instructions[2]!.name, "USER");
});

test("supports CRLF input and a UTF-8 BOM", () => {
  const d = parseDockerfile("\uFEFF# syntax=docker/dockerfile:1\r\nFROM alpine:3.21\r\nRUN echo a \\\r\n b\r\n");
  assert.equal(d.directives.syntax, "docker/dockerfile:1");
  assert.equal(d.instructions[1]!.args, "echo a  b");
  assert.equal(d.issues.length, 0);
});

test("supports the alternate escape directive", () => {
  const d = parseDockerfile([
    "# ESCAPE = " + tick,
    "# syntax=docker/dockerfile:1",
    "# check=skip=JSONArgsRecommended",
    "",
    "FROM mcr.microsoft.com/windows/nanoserver:ltsc2022",
    "COPY app.exe C:\\app\\",
    "RUN dir " + tick,
    " C:\\",
  ].join("\n"));
  assert.equal(d.escapeChar, tick);
  assert.equal(d.directives.check, "skip=JSONArgsRecommended");
  assert.equal(d.instructions[1]!.args, "app.exe C:\\app\\");
  assert.equal(d.instructions[2]!.args, "dir  C:\\");
  assert.deepEqual(splitWords(d.instructions[1]!.args, tick), ["app.exe", "C:\\app\\"]);
});

test("treats directives after ordinary comments, blank lines or instructions as comments", () => {
  for (const prefix of ["# hello", "", "FROM alpine:3.21"]) {
    const d = parseDockerfile([prefix, "# escape=" + tick, "FROM alpine:3.21"].join("\n"));
    assert.equal(d.escapeChar, "\\");
    assert.deepEqual(Object.keys(d.directives), []);
  }
  const unknown = parseDockerfile("# unknown=value\n# escape=" + tick + "\nFROM alpine:3.21");
  assert.equal(unknown.escapeChar, "\\");
});

test("reports invalid and duplicate parser directives", () => {
  const d = parseDockerfile("# escape=x\n# escape=\\\n# syntax=\nFROM alpine:3.21");
  const messages = d.issues.map((i) => i.message).join("\n");
  assert.match(messages, /Invalid escape/);
  assert.match(messages, /Duplicate parser directive/);
  assert.match(messages, /syntax.*no value/);
});

test("builds multi-stage relationships and parses platforms", () => {
  const d = parseDockerfile([
    "FROM --platform=linux/amd64 node:22 AS Builder",
    "RUN npm run build",
    "FROM builder AS second",
    "USER node",
    "FROM alpine:3.21 as final",
    "COPY --from=Builder /app /app",
  ].join("\n"));
  assert.equal(d.stages.length, 3);
  assert.equal(d.stages[0]!.name, "Builder");
  assert.equal(d.stages[0]!.platform, "linux/amd64");
  assert.equal(d.stages[1]!.parent, 0);
  assert.equal(d.stages[2]!.parent, null);
  assert.deepEqual(d.instructions.map((i) => i.stage), [0, 0, 1, 1, 2, 2]);
  assert.equal(d.instructions[5]!.flags.from, "Builder");
});

test("resolves global arguments and inherited environment variables", () => {
  const d = parseDockerfile([
    "ARG VERSION=3.21",
    "FROM alpine:${VERSION} AS base",
    "ARG VERSION",
    "ENV APP_HOME=/srv/app PORT=8000",
    "FROM base",
    "WORKDIR $APP_HOME",
    "EXPOSE ${PORT}",
    "FROM alpine:3.20",
    "WORKDIR $APP_HOME",
  ].join("\n"));
  assert.equal(d.stages[0]!.resolvedImage, "alpine:3.21");
  assert.equal(effectiveArgs(d, d.instructions[5]!), "/srv/app");
  assert.equal(effectiveArgs(d, d.instructions[6]!), "8000");
  assert.equal(effectiveArgs(d, d.instructions[8]!), "$APP_HOME");
});

test("expands default and alternative variable expressions", () => {
  const vars = new Map<string, string | undefined>([["A", "yes"], ["EMPTY", ""], ["UNSET", undefined]]);
  assert.equal(expandVariables("${A:-no}", vars), "yes");
  assert.equal(expandVariables("${EMPTY:-fallback}", vars), "fallback");
  assert.equal(expandVariables("${EMPTY-fallback}", vars), "");
  assert.equal(expandVariables("${A:+present}", vars), "present");
  assert.equal(expandVariables("${UNSET:-fallback}", vars), "fallback");
  assert.equal(expandVariables("$MISSING", vars), "$MISSING");
  assert.equal(expandVariables("\\$A", vars), "$A");
});

test("parses modern and legacy assignments with quoted values", () => {
  assert.deepEqual(parseAssignments("ENV", 'A="hello world" B=two C='), [
    { name: "A", value: "hello world" }, { name: "B", value: "two" }, { name: "C", value: "" },
  ]);
  assert.deepEqual(parseAssignments("ENV", "GREETING hello world"), [{ name: "GREETING", value: "hello world" }]);
  assert.deepEqual(parseAssignments("ARG", "A B=2"), [{ name: "A", value: undefined }, { name: "B", value: "2" }]);
  assert.deepEqual(parseAssignments("ENV", "--unset A B"), []);
});

test("parses RUN, COPY and multiple heredocs without treating content as instructions", () => {
  const d = parseDockerfile([
    "FROM alpine:3.21",
    "RUN <<EOF",
    "# shell comment",
    "FROM ignored",
    "echo done",
    "EOF",
    'COPY <<"ONE" <<-\'TWO\' /tmp/',
    "first",
    "ONE",
    "\tsecond",
    "\tTWO",
    "USER app",
  ].join("\n"));
  assert.deepEqual(d.instructions.map((i) => i.name), ["FROM", "RUN", "COPY", "USER"]);
  assert.equal(d.instructions[1]!.heredocs[0]!.content, "# shell comment\nFROM ignored\necho done");
  assert.deepEqual(d.instructions[1]!.heredocs.map((h) => h.delimiter), ["EOF"]);
  assert.deepEqual(d.instructions[2]!.heredocs, [
    { delimiter: "ONE", content: "first" },
    { delimiter: "TWO", content: "second" },
  ]);
  assert.equal(d.instructions[2]!.endLine, 11);
  assert.equal(d.issues.length, 0);
});

test("does not treat quoted text or here-strings as heredocs", () => {
  const d = parseDockerfile([
    "FROM alpine:3.21",
    'RUN echo " <<EOF"',
    "RUN cat <<< hello",
    "USER app",
  ].join("\n"));
  assert.equal(d.instructions[1]!.heredocs.length, 0);
  assert.equal(d.instructions[2]!.heredocs.length, 0);
  assert.equal(d.instructions.length, 4);
});

test("distinguishes exec form from shell form", () => {
  const d = parseDockerfile([
    "FROM alpine:3.21",
    'CMD ["node", "app.js"]',
    "CMD ['node', 'app.js']",
    'RUN --network=none ["echo", "hello"]',
  ].join("\n"));
  assert.deepEqual(d.instructions[1]!.exec, ["node", "app.js"]);
  assert.equal(d.instructions[2]!.exec, null);
  assert.deepEqual(d.instructions[3]!.exec, ["echo", "hello"]);
});

test("reports structural errors", () => {
  const messages = (s: string) => parseDockerfile(s).issues.map((i) => i.message).join("\n");
  assert.match(messages(""), /No FROM/);
  assert.match(messages("RUN echo hi\nFROM alpine:3.21"), /before the first FROM/);
  assert.match(messages("FROM alpine:3.21\nRUNN echo hi"), /Unknown instruction/);
  assert.match(messages("FROM alpine:3.21\nWORKDIR"), /requires arguments/);
  assert.match(messages("FROM alpine:3.21 build x"), /Malformed FROM/);
  assert.match(messages("FROM alpine:3.21 AS a\nFROM alpine:3.21 AS A"), /Duplicate stage/);
  assert.match(messages("FROM alpine:3.21\nRUN echo \\"), /continuation at end/);
  assert.match(messages("FROM alpine:3.21\nRUN <<EOF\necho hi"), /Unterminated heredoc/);
  assert.match(messages("FROM alpine:3.21\nSHELL bash"), /SHELL requires/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, symlinkSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(root, "dist", "cli.js");
const good = join(root, "examples", "good.Dockerfile");
const bad = join(root, "examples", "bad.Dockerfile");

function run(args: string[], input = "", cwd = root) {
  const result = spawnSync(process.execPath, [cli, ...args], { input, cwd, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const warningOnly = 'FROM alpine\nUSER app\nHEALTHCHECK CMD ["true"]\n';

test("CLI prints help and version", () => {
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: dockwise/);
  assert.equal(run(["-h"]).status, 0);
  assert.deepEqual(run(["--version"]), { status: 0, stdout: "1.0.0\n", stderr: "" });
});

test("CLI lists rules in text and JSON", () => {
  const text = run(["--list-rules"]);
  assert.equal(text.status, 0);
  assert.match(text.stdout, /DW001/);
  assert.match(text.stdout, /DW015/);
  const json = run(["--list-rules", "--format", "json"]);
  assert.equal(JSON.parse(json.stdout).length, 16);
});

test("CLI exits 0 for a clean file and 1 for errors", () => {
  const ok = run([good]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /1 file checked: 0 errors, 0 warnings, 0 info/);
  const fail = run([bad]);
  assert.equal(fail.status, 1);
  assert.match(fail.stdout, /error \[DW007\]/);
});

test("CLI reads ./Dockerfile by default", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dockwise-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(good, join(dir, "Dockerfile"));
  const r = run([], "", dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /1 file checked/);
  writeFileSync(join(dir, "Dockerfile"), "FROM alpine\n");
  assert.equal(JSON.parse(run(["--format=json"], "", dir).stdout).files[0].file, "./Dockerfile");
});

test("CLI reads standard input", () => {
  const r = run(["-", "--format", "json"], "FROM alpine:3.21\nEXPOSE invalid\n");
  assert.equal(r.status, 1);
  const data = JSON.parse(r.stdout);
  assert.equal(data.files[0].file, "<stdin>");
  assert.ok(data.files[0].diagnostics.some((d: { ruleId: string }) => d.ruleId === "DW013"));
});

test("CLI accepts multiple files", () => {
  assert.equal(run([good, bad]).status, 1);
  const out = run([good, "-", "--format=json"], "FROM scratch\n");
  assert.equal(JSON.parse(out.stdout).files.length, 2);
});

test("CLI supports --fail-on thresholds", () => {
  assert.equal(run(["-"], warningOnly).status, 0);
  assert.equal(run(["-", "--fail-on", "error"], warningOnly).status, 0);
  assert.equal(run(["-", "--fail-on", "warning"], warningOnly).status, 1);
  assert.equal(run(["-", "--fail-on=info"], "FROM alpine:3.21\nUSER app\n").status, 1);
  assert.equal(run([bad, "--fail-on", "never"]).status, 0);
});

test("CLI ignores rules using comma-separated and repeated options", () => {
  const r = run([bad, "--ignore", "DW007,dw008", "--ignore=DW013", "--format=json"]);
  assert.equal(r.status, 0);
  const ids = JSON.parse(r.stdout).files[0].diagnostics.map((d: { ruleId: string }) => d.ruleId);
  for (const id of ["DW007", "DW008", "DW013"]) assert.ok(!ids.includes(id));
  assert.ok(ids.includes("DW001"));
});

test("CLI filters displayed severity without changing the failure threshold", () => {
  const filtered = run([bad, "--min-severity", "error", "--format", "json"]);
  const data = JSON.parse(filtered.stdout);
  assert.ok(data.files[0].diagnostics.length > 0);
  assert.ok(data.files[0].diagnostics.every((d: { severity: string }) => d.severity === "error"));

  const hidden = run(["-", "--min-severity=error", "--fail-on=warning", "--format=json"], warningOnly);
  assert.equal(hidden.status, 1);
  assert.equal(JSON.parse(hidden.stdout).summary.total, 0);
});

test("CLI emits SARIF and accepts the sarif-lite alias", () => {
  const sarif = run([bad, "--format", "sarif"]);
  const lite = run([bad, "--format", "sarif-lite"]);
  assert.equal(sarif.status, 1);
  assert.deepEqual(JSON.parse(lite.stdout), JSON.parse(sarif.stdout));
  const data = JSON.parse(sarif.stdout);
  assert.equal(data.version, "2.1.0");
  const result = data.runs[0].results[0];
  assert.equal(data.runs[0].tool.driver.rules[result.ruleIndex].id, result.ruleId);
  assert.equal(result.locations[0].physicalLocation.region.startLine, 1);
  assert.ok(data.runs[0].results.some((r: { level: string }) => r.level === "note"));
});

test("CLI rejects invalid usage with exit code 2", () => {
  for (const args of [
    ["--unknown"], ["--format"], ["--format=xml"], ["--ignore", "DW999"],
    ["--ignore", "DW001,"], ["--min-severity", "fatal"], ["--fail-on", "all"],
    ["--help=yes"], ["-", "-"],
  ]) {
    const r = run(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, /dockwise:/);
    assert.equal(r.stdout, "");
  }
});

test("CLI reports unreadable files while still checking other files", () => {
  const r = run([join(root, "does-not-exist"), good, join(root, "examples")]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /file not found/);
  assert.match(r.stderr, /is a directory/);
  assert.match(r.stdout, /1 file checked/);
});

test("CLI supports filenames after -- and invocation through a symlink", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dockwise-link-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(good, join(dir, "-Dockerfile"));
  assert.equal(run(["--", "-Dockerfile"], "", dir).status, 0);

  const link = join(dir, "dockwise");
  symlinkSync(cli, link);
  const r = spawnSync(process.execPath, [link, "--version"], { encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "1.0.0\n");
});

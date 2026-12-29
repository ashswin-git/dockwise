#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { lint, VERSION, type LintResult } from "./index.js";
import { listRules, report, type Format } from "./reporter.js";
import { rules, SEVERITY_ORDER, type Severity } from "./rules/index.js";

export const HELP = [
  "dockwise " + VERSION + " - lint Dockerfiles for best practices",
  "",
  "Usage: dockwise [options] [file ... | -]",
  "",
  "Files default to ./Dockerfile. Use - to read a Dockerfile from standard input.",
  "",
  "Options:",
  "  -f, --format <format>       Output format: text, json, sarif or sarif-lite (default: text)",
  "  -i, --ignore <rules>        Ignore comma-separated rule IDs; may be repeated",
  "  -m, --min-severity <level>  Show only diagnostics at or above: error, warning, info (default: info)",
  "      --fail-on <level>       Exit with 1 at or above: error, warning, info, or never (default: error)",
  "  -l, --list-rules            List available rules",
  "  -h, --help                  Show this help",
  "  -v, --version               Show version",
  "",
  "Exit codes: 0 = passed, 1 = lint threshold reached, 2 = invalid usage or unreadable input.",
  "The failure threshold applies to all non-ignored diagnostics, even those hidden by --min-severity.",
].join("\n") + "\n";

class UsageError extends Error {}

interface Options {
  files: string[];
  format: Format;
  ignore: Set<string>;
  minSeverity: Severity;
  failOn: Severity | "never";
  listRules: boolean;
  help: boolean;
  version: boolean;
}

function severity(value: string, option: string): Severity {
  const v = value.toLowerCase();
  if (v === "error" || v === "warning" || v === "info") return v;
  throw new UsageError("Invalid value for " + option + ": '" + value + "'. Expected error, warning or info.");
}

function parseCli(args: string[]): Options {
  const options: Options = {
    files: [], format: "text", ignore: new Set(), minSeverity: "info",
    failOn: "error", listRules: false, help: false, version: false,
  };
  const aliases: Record<string, string> = {
    "-f": "--format", "-i": "--ignore", "-m": "--min-severity",
    "-l": "--list-rules", "-h": "--help", "-v": "--version",
  };
  const known = new Set(rules.map((r) => r.id));
  let positionalOnly = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (positionalOnly) {
      options.files.push(arg);
      continue;
    }
    if (arg === "--") {
      positionalOnly = true;
      continue;
    }
    if (arg === "-" || !arg.startsWith("-")) {
      options.files.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const rawName = eq >= 0 ? arg.slice(0, eq) : arg;
    const name = aliases[rawName] ?? rawName;

    if (["--format", "--ignore", "--min-severity", "--fail-on"].includes(name)) {
      const value = eq >= 0 ? arg.slice(eq + 1) : args[++i];
      if (value === undefined || value === "" || (eq < 0 && value.startsWith("--"))) {
        throw new UsageError("Option " + rawName + " requires a value.");
      }
      if (name === "--format") {
        if (value === "text" || value === "json") options.format = value;
        else if (value === "sarif" || value === "sarif-lite") options.format = "sarif";
        else throw new UsageError("Invalid format '" + value + "'. Expected text, json, sarif or sarif-lite.");
      } else if (name === "--ignore") {
        for (const part of value.split(",")) {
          const id = part.trim().toUpperCase();
          if (!known.has(id)) throw new UsageError("Unknown rule ID '" + part.trim() + "'. Use --list-rules to see available rules.");
          options.ignore.add(id);
        }
      } else if (name === "--min-severity") {
        options.minSeverity = severity(value, name);
      } else {
        options.failOn = value.toLowerCase() === "never" ? "never" : severity(value, name);
      }
      continue;
    }

    if (["--list-rules", "--help", "--version"].includes(name)) {
      if (eq >= 0) throw new UsageError("Option " + rawName + " does not take a value.");
      if (name === "--help") options.help = true;
      if (name === "--version") options.version = true;
      if (name === "--list-rules") options.listRules = true;
      continue;
    }
    throw new UsageError("Unknown option '" + arg + "'.");
  }
  return options;
}

export interface CliIO {
  stdout(text: string): void;
  stderr(text: string): void;
  readFile(path: string): string;
  readStdin(): string;
}

const defaultIO: CliIO = {
  stdout: (text) => { process.stdout.write(text); },
  stderr: (text) => { process.stderr.write(text); },
  readFile: (path) => readFileSync(path, "utf8"),
  readStdin: () => readFileSync(0, "utf8"),
};

export function runCli(args: string[], io: CliIO = defaultIO): number {
  let options: Options;
  try {
    options = parseCli(args);
    if (options.files.filter((f) => f === "-").length > 1) {
      throw new UsageError("Standard input can only be read once.");
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr("dockwise: " + error.message + "\nRun 'dockwise --help' for usage.\n");
      return 2;
    }
    throw error;
  }

  if (options.help) {
    io.stdout(HELP);
    return 0;
  }
  if (options.version) {
    io.stdout(VERSION + "\n");
    return 0;
  }
  if (options.listRules) {
    io.stdout(listRules(options.format));
    return 0;
  }

  const files = options.files.length ? options.files : ["./Dockerfile"];
  const displayed: LintResult[] = [];
  let failed = false;
  let inputError = false;

  for (const file of files) {
    let source: string;
    try {
      source = file === "-" ? io.readStdin() : io.readFile(file);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const message = code === "ENOENT" ? "file not found" :
        code === "EISDIR" ? "is a directory" : error instanceof Error ? error.message : String(error);
      io.stderr("dockwise: cannot read " + (file === "-" ? "<stdin>" : file) + ": " + message + "\n");
      inputError = true;
      continue;
    }
    const result = lint(source, file === "-" ? "<stdin>" : file, { ignore: options.ignore });
    const threshold = options.failOn;
    if (threshold !== "never" && result.diagnostics.some((d) => SEVERITY_ORDER[d.severity] >= SEVERITY_ORDER[threshold])) {
      failed = true;
    }
    result.diagnostics = result.diagnostics.filter((d) =>
      SEVERITY_ORDER[d.severity] >= SEVERITY_ORDER[options.minSeverity]);
    displayed.push(result);
  }

  if (displayed.length) io.stdout(report(displayed, options.format, VERSION));
  if (inputError) return 2;
  return failed ? 1 : 0;
}

function isMain(): boolean {
  try {
    return process.argv[1] !== undefined &&
      realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = runCli(process.argv.slice(2));

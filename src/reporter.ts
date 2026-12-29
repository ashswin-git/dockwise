import type { LintResult } from "./index.js";
import { rules, type Severity } from "./rules/index.js";

export type Format = "text" | "json" | "sarif";

const HOMEPAGE = "https://github.com/ashswin-git/dockwise";

export function summarize(results: LintResult[]): Record<Severity | "total", number> {
  const summary = { error: 0, warning: 0, info: 0, total: 0 };
  for (const result of results) {
    for (const d of result.diagnostics) {
      summary[d.severity]++;
      summary.total++;
    }
  }
  return summary;
}

function plural(n: number, word: string): string {
  return n + " " + (n === 1 ? word : word + "s");
}

function sarifUri(file: string): string {
  if (file === "<stdin>") return "stdin";
  const normalized = file.replace(/\\/g, "/");
  return normalized.split("/").map(encodeURIComponent).join("/");
}

export function report(results: LintResult[], format: Format, version: string): string {
  if (format === "json") {
    return JSON.stringify({
      version,
      files: results.map((r) => ({ file: r.file, stages: r.stages, diagnostics: r.diagnostics })),
      summary: summarize(results),
    }, null, 2) + "\n";
  }

  if (format === "sarif") {
    const level = { error: "error", warning: "warning", info: "note" } as const;
    return JSON.stringify({
      $schema: "https://json.schemastore.org/sarif-2.1.0.json",
      version: "2.1.0",
      runs: [{
        tool: {
          driver: {
            name: "dockwise",
            version,
            informationUri: HOMEPAGE,
            rules: rules.map((r) => ({
              id: r.id,
              shortDescription: { text: r.title },
              fullDescription: { text: r.description },
              defaultConfiguration: { level: level[r.severity] },
            })),
          },
        },
        results: results.flatMap((r) => r.diagnostics.map((d) => ({
          ruleId: d.ruleId,
          ruleIndex: rules.findIndex((rule) => rule.id === d.ruleId),
          level: level[d.severity],
          message: { text: d.message },
          locations: [{
            physicalLocation: {
              artifactLocation: { uri: sarifUri(d.file) },
              region: { startLine: d.line, endLine: Math.max(d.line, d.endLine) },
            },
          }],
        }))),
      }],
    }, null, 2) + "\n";
  }

  const lines: string[] = [];
  for (const result of results) {
    for (const d of result.diagnostics) {
      lines.push(d.file + ":" + d.line + ": " + d.severity + " [" + d.ruleId + "] " + d.message);
    }
  }
  const s = summarize(results);
  if (lines.length) lines.push("");
  lines.push(plural(results.length, "file") + " checked: " + plural(s.error, "error") + ", " +
    plural(s.warning, "warning") + ", " + s.info + " info.");
  return lines.join("\n") + "\n";
}

export function listRules(format: Format): string {
  if (format !== "text") {
    return JSON.stringify(rules.map(({ id, severity, title, description }) => ({
      id, severity, title, description,
    })), null, 2) + "\n";
  }
  return rules.map((r) => r.id + "  " + r.severity.padEnd(7) + "  " + r.title).join("\n") + "\n";
}

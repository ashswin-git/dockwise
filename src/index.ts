import { parseDockerfile, type ParsedDockerfile } from "./parser.js";
import { rules, SEVERITY_ORDER, type Diagnostic, type Severity } from "./rules/index.js";

export { parseDockerfile } from "./parser.js";
export * from "./rules/index.js";

export const VERSION = "1.0.0";

export interface LintOptions {
  ignore?: Iterable<string>;
  minSeverity?: Severity;
}

export interface LintResult {
  file: string;
  stages: number;
  diagnostics: Diagnostic[];
  dockerfile: ParsedDockerfile;
}

export function lint(source: string, file = "./Dockerfile", options: LintOptions = {}): LintResult {
  const dockerfile = parseDockerfile(source);
  const ignored = new Set([...options.ignore ?? []].map((id) => id.toUpperCase()));
  const diagnostics: Diagnostic[] = [];
  for (const rule of rules) {
    if (ignored.has(rule.id)) continue;
    rule.check(dockerfile, (ins, message, severity) => {
      const actual = severity ?? rule.severity;
      if (options.minSeverity && SEVERITY_ORDER[actual] < SEVERITY_ORDER[options.minSeverity]) return;
      const stage = ins.stage ?? dockerfile.stages.filter((s) => s.from.line <= ins.line).at(-1)?.index ?? -1;
      diagnostics.push({
        ruleId: rule.id,
        severity: actual,
        message,
        line: ins.line,
        endLine: ins.endLine ?? ins.line,
        file,
        stage,
      });
    });
  }
  diagnostics.sort((a, b) => a.line - b.line || a.ruleId.localeCompare(b.ruleId));
  return { file, stages: dockerfile.stages.length, diagnostics, dockerfile };
}

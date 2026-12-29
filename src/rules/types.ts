import type { Instruction, ParsedDockerfile } from "../parser.js";

export type Severity = "error" | "warning" | "info";

export const SEVERITY_ORDER: Record<Severity, number> = { info: 0, warning: 1, error: 2 };

export interface Diagnostic {
  ruleId: string;
  severity: Severity;
  message: string;
  line: number;
  endLine: number;
  file: string;
  stage: number;
}

export type Report = (ins: Instruction | { line: number; endLine?: number; stage?: number }, message: string, severity?: Severity) => void;

export interface Rule {
  id: string;
  severity: Severity;
  title: string;
  description: string;
  check(doc: ParsedDockerfile, report: Report): void;
}

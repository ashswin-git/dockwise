import type { Rule } from "./types.js";
import { configRules } from "./config.js";
import { packageRules } from "./packages.js";
import { securityRules } from "./security.js";

export * from "./types.js";

const syntaxRule: Rule = {
  id: "DW000",
  severity: "error",
  title: "Valid Dockerfile structure",
  description: "Detect unknown instructions, malformed directives, unterminated input and invalid stage structure.",
  check(doc, report) {
    for (const issue of doc.issues) report({ line: issue.line }, issue.message);
  },
};

export const rules: Rule[] = [syntaxRule, ...configRules, ...packageRules, ...securityRules]
  .sort((a, b) => a.id.localeCompare(b.id));

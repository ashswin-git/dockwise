import { effectiveArgs, findEffective, parseAssignments } from "../parser.js";
import { baseName, getCommands, invokesSudo } from "../shell.js";
import type { Rule } from "./types.js";

const SECRET_WORDS = new Set([
  "PASSWORD", "PASSWORDS", "PASSWD", "PASSPHRASE", "TOKEN", "TOKENS", "SECRET", "SECRETS",
  "KEY", "KEYS", "APIKEY", "PRIVATEKEY", "SECRETKEY", "ACCESSKEY", "ACCESSTOKEN",
  "CREDENTIAL", "CREDENTIALS", "AUTHTOKEN",
]);

export function isSecretName(name: string): boolean {
  const upper = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
  const words = upper.split(/[^A-Z0-9]+/).filter(Boolean);
  if (!words.some((w) => SECRET_WORDS.has(w))) return false;

  // Public identifiers and references to files are not secret values.
  const joined = words.join("_");
  if (/(?:^|_)(?:PUBLIC_KEY|PUBLIC_KEYS|GPG_KEY|GPG_KEYS|PGP_KEY)(?:_|$)/.test(joined)) return false;
  const last = words[words.length - 1]!;
  if (["FILE", "PATH", "DIR", "URL", "ID", "NAME", "LENGTH", "SIZE", "TYPE", "ENABLED", "DISABLED"].includes(last)) {
    return false;
  }
  return true;
}

export const securityRules: Rule[] = [
  {
    id: "DW005",
    severity: "warning",
    title: "Run the final stage as a non-root user",
    description: "Set a non-root USER in the final stage or inherit one from a parent stage.",
    check(doc, report) {
      const final = doc.stages[doc.stages.length - 1];
      if (!final) return;
      const user = findEffective(doc, final.index, "USER");
      if (!user) {
        report(final.from, "Final stage does not set USER; the container may run as root.");
        return;
      }
      const value = effectiveArgs(doc, user).trim();
      const username = value.split(":")[0]!.trim();
      if (username === "root" || /^0+$/.test(username)) {
        const location = user.stage === final.index ? user : final.from;
        report(location, "Final stage runs as root (USER " + value + "); switch to a non-root user.");
      }
    },
  },
  {
    id: "DW007",
    severity: "error",
    title: "Do not store secrets in ENV or ARG",
    description: "Secrets in ENV and ARG can persist in image layers or build metadata; use BuildKit secret mounts.",
    check(doc, report) {
      for (const ins of doc.instructions) {
        if (ins.name !== "ENV" && ins.name !== "ARG") continue;
        for (const a of parseAssignments(ins.name, ins.args, doc.escapeChar)) {
          if (!isSecretName(a.name) || a.value === "") continue;
          if (ins.name === "ARG" && a.value === undefined) {
            report(ins, "ARG " + a.name + " may expose a build secret; prefer RUN --mount=type=secret.", "warning");
          } else if (a.value !== undefined && /^(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\})$/.test(a.value)) {
            report(ins, ins.name + " " + a.name + " forwards a variable that may contain a secret; prefer RUN --mount=type=secret.", "warning");
          } else if (a.value !== undefined) {
            report(ins, ins.name + " " + a.name + " contains a hardcoded secret-like value; use BuildKit secret mounts or runtime secrets.");
          }
        }
      }
    },
  },
  {
    id: "DW015",
    severity: "warning",
    title: "Avoid sudo",
    description: "Change USER instead of using sudo in Docker builds.",
    check(doc, report) {
      for (const ins of doc.instructions) {
        const used = getCommands(doc, ins).some((cmd) =>
          invokesSudo(cmd.argv) || baseName(cmd.normal[0] ?? "") === "sudo");
        if (used) report(ins, "Avoid sudo; configure the user with USER instead.");
      }
    },
  },
];

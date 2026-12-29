import type { Rule } from "./types.js";
import { baseName, getCommands, isDownloader, isInterpreter, unwrapOnbuild } from "../shell.js";

export interface AptCommand {
  action: string;
  options: string[];
}

const APT_VALUE_OPTIONS = new Set([
  "-o", "-c", "-t", "--option", "--config-file", "--target-release",
  "--default-release", "--host-architecture",
]);

export function aptCommand(normal: string[]): AptCommand | null {
  if (!normal.length || !["apt-get", "apt"].includes(baseName(normal[0]!))) return null;
  for (let i = 1; i < normal.length; i++) {
    const arg = normal[i]!;
    if (APT_VALUE_OPTIONS.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return { action: arg, options: normal.slice(1) };
  }
  return null;
}

function cleansAptLists(normal: string[]): boolean {
  const cmd = baseName(normal[0] ?? "");
  if (cmd === "rm") {
    return normal.slice(1).some((p) =>
      /^\/var\/lib\/apt\/lists(?:\/(?:\*)?)?$/.test(p) ||
      /^\/var\/lib\/apt(?:\/\*)?$/.test(p));
  }
  if (cmd === "find") {
    const target = normal.slice(1).some((p) => /^\/var\/lib\/apt\/lists\/?$/.test(p));
    return target && normal.some((p) => ["-delete", "-exec", "-execdir"].includes(p));
  }
  return false;
}

function usesAptCache(args: string): boolean {
  let rest = args;
  while (rest.startsWith("--")) {
    const m = rest.match(/^(--\S+)\s*/);
    if (!m) break;
    const flag = m[1]!;
    if (flag.startsWith("--mount=")) {
      const parts = flag.slice("--mount=".length).replace(/^["']|["']$/g, "").split(",");
      const cache = parts.includes("type=cache");
      const target = parts.some((p) => /^(?:target|dst|destination)=\/var\/lib\/apt\/lists\/?$/.test(p));
      if (cache && target) return true;
    }
    rest = rest.slice(m[0].length);
  }
  return false;
}

export const packageRules: Rule[] = [
  {
    id: "DW002",
    severity: "warning",
    title: "Install APT packages without recommended packages",
    description: "Use apt-get install --no-install-recommends to keep images smaller.",
    check(doc, report) {
      for (const ins of doc.instructions) {
        if (unwrapOnbuild(ins).name !== "RUN") continue;
        for (const cmd of getCommands(doc, ins)) {
          const apt = aptCommand(cmd.normal);
          if (apt?.action === "install" && !apt.options.includes("--no-install-recommends")) {
            const disabled = apt.options.some((o) => /^APT::Install-Recommends=(false|0|no)$/i.test(o));
            if (!disabled) report(ins, "APT install does not use --no-install-recommends.");
          }
        }
      }
    },
  },
  {
    id: "DW003",
    severity: "warning",
    title: "Clean APT package lists",
    description: "Remove /var/lib/apt/lists/* in the same RUN that updates or installs packages.",
    check(doc, report) {
      for (const ins of doc.instructions) {
        const u = unwrapOnbuild(ins);
        if (u.name !== "RUN") continue;
        let dirty = false;
        for (const cmd of getCommands(doc, ins)) {
          const apt = aptCommand(cmd.normal);
          if (apt && (apt.action === "update" || apt.action === "install")) dirty = true;
          if (cleansAptLists(cmd.normal)) dirty = false;
        }
        if (dirty && !usesAptCache(u.args)) {
          report(ins, "APT package lists remain in this layer; append 'rm -rf /var/lib/apt/lists/*' to the same RUN.");
        }
      }
    },
  },
  {
    id: "DW004",
    severity: "warning",
    title: "Avoid APT upgrades",
    description: "Avoid apt-get upgrade, dist-upgrade and full-upgrade; update the pinned base image instead.",
    check(doc, report) {
      for (const ins of doc.instructions) {
        if (unwrapOnbuild(ins).name !== "RUN") continue;
        for (const cmd of getCommands(doc, ins)) {
          const apt = aptCommand(cmd.normal);
          if (apt && ["upgrade", "dist-upgrade", "full-upgrade", "safe-upgrade"].includes(apt.action)) {
            report(ins, baseName(cmd.normal[0]!) + " " + apt.action + " makes builds less reproducible; use a newer base image.");
          }
        }
      }
    },
  },
  {
    id: "DW008",
    severity: "error",
    title: "Do not pipe downloads into an interpreter",
    description: "Downloading a script and executing it directly runs unverified remote code.",
    check(doc, report) {
      for (const ins of doc.instructions) {
        const commands = getCommands(doc, ins);
        let found = false;
        for (let i = 0; i < commands.length && !found; i++) {
          if (!isDownloader(commands[i]!.normal[0])) continue;
          let j = i;
          while (commands[j]!.after === "|") {
            const current = commands[j]!;
            let k = j + 1;
            while (k < commands.length && commands[k]!.group !== current.group) k++;
            if (k >= commands.length) break;
            j = k;
            if (isInterpreter(commands[j]!.normal[0])) {
              found = true;
              break;
            }
          }
        }

        const u = unwrapOnbuild(ins);
        if (!found && ["RUN", "CMD", "ENTRYPOINT", "HEALTHCHECK"].includes(u.name)) {
          // bash <(curl ...), sh -c "$(curl ...)" and backtick substitutions.
          const raw = [u.exec ? u.exec.join(" ") : u.rest, ...u.heredocs.map((h) => h.content)].join("\n");
          const interpreter = "(?:^|[\\s/;&|(])(?:sh|bash|dash|ash|zsh|ksh|python|python3|perl|ruby|node)";
          const substitution = "(?:<\\(|\\$\\(|`)\\s*(?:\\S*/)?(?:curl|wget)\\b";
          const re = new RegExp(interpreter + "\\s+(?:-c\\s+)?[\\\"']?" + substitution);
          const shellCommands = commands.map((c) => baseName(c.normal[0] ?? ""));
          if (re.test(raw) && shellCommands.some((c) => isInterpreter(c))) found = true;
          if (!found) {
            const evalRe = new RegExp("(?:^|[\\s;&|(])eval\\s+[\\\"']?" + substitution);
            if (evalRe.test(raw) && shellCommands.includes("eval")) found = true;
          }
        }
        if (found) {
          report(ins, "Remote download is executed directly by an interpreter; download, verify, then execute it separately.");
        }
      }
    },
  },
];

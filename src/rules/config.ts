import { effectiveArgs, findEffective, parseExec, splitWords, type Instruction, type ParsedDockerfile } from "../parser.js";
import { baseName, getCommands, unwrapOnbuild } from "../shell.js";
import type { Rule } from "./types.js";

export interface ImageReference {
  repository: string;
  tag: string | null;
  digest: string | null;
}

export function parseImageReference(image: string): ImageReference {
  const at = image.indexOf("@");
  const digest = at >= 0 ? image.slice(at + 1) : null;
  const withoutDigest = at >= 0 ? image.slice(0, at) : image;

  // Ignore colons inside unresolved variable expressions.
  const masked = withoutDigest.replace(/$\{[^}]*\}/g, (m) => "_".repeat(m.length));
  const slash = masked.lastIndexOf("/");
  const colon = masked.lastIndexOf(":");
  if (colon > slash) {
    return {
      repository: withoutDigest.slice(0, colon),
      tag: withoutDigest.slice(colon + 1),
      digest,
    };
  }
  return { repository: withoutDigest, tag: null, digest };
}

function copySources(doc: ParsedDockerfile, original: Instruction): string[] {
  const ins = unwrapOnbuild(original);
  if (ins.exec) return ins.exec.slice(0, -1);
  const args = original.name === "ONBUILD" ? ins.rest : effectiveArgs(doc, ins);
  const json = parseExec(args);
  if (json) return json.slice(0, -1);
  const words = splitWords(args, doc.escapeChar);
  return words.length >= 2 ? words.slice(0, -1) : [];
}

const ARCHIVE = /\.(?:tar|tar\.gz|tgz|tar\.bz2|tbz2?|tar\.xz|txz|tar\.zst|tzst|tar\.lz4|tar\.Z)$/i;

function isRequirementInstall(args: string[]): boolean {
  return args.some((a, i) =>
    a === "-r" || a === "--requirement" || a.startsWith("--requirement=") ||
    /^-r.+/.test(a) ||
    a === "." || a === ".." || /^requirements.*\.txt$/.test(a) ||
    ((a === "-e" || a === "--editable") && args[i + 1] === "."));
}

function isDependencyInstall(normal: string[]): boolean {
  const cmd = baseName(normal[0] ?? "");
  const args = normal.slice(1);
  const positional = args.filter((a) => !a.startsWith("-"));
  const first = positional[0] ?? "";

  if (cmd === "npm") return !args.includes("-g") && !args.includes("--global") && ["ci", "install", "i", "add"].includes(first);
  if (cmd === "pnpm" || cmd === "bun") return ["install", "i", "add"].includes(first);
  if (cmd === "yarn") return positional.length === 0 || ["install", "add"].includes(first);
  if (/^(?:pip|pip3|pip3\.\d+)$/.test(cmd)) return first === "install" && isRequirementInstall(args);
  if (/^python(?:3(?:\.\d+)?)?$/.test(cmd)) {
    const m = args.indexOf("pip");
    return m > 0 && args[m - 1] === "-m" && args[m + 1] === "install" && isRequirementInstall(args.slice(m + 2));
  }
  if (cmd === "uv") return first === "sync" || (first === "pip" && positional[1] === "install" && isRequirementInstall(args));
  if (cmd === "poetry" || cmd === "pipenv" || cmd === "pdm") return ["install", "sync"].includes(first);
  if (cmd === "bundle" || cmd === "bundler") return first === "install" || positional.length === 0;
  if (cmd === "composer") return first === "install";
  if (cmd === "go") return first === "mod" && ["download", "vendor"].includes(positional[1] ?? "");
  if (cmd === "cargo") return first === "fetch";
  if (cmd === "mvn" || cmd === "mvnw") return positional.includes("dependency:go-offline") || positional.includes("dependency:resolve");
  if (cmd === "mix") return first === "deps.get";
  return false;
}

export function validatePort(spec: string): boolean {
  const m = spec.match(/^(\d+)(?:-(\d+))?(?:\/(tcp|udp|sctp))?$/);
  if (!m) return false;
  const start = Number(m[1]);
  const end = m[2] !== undefined ? Number(m[2]) : start;
  return start >= 1 && start <= 65535 && end >= 1 && end <= 65535 && start <= end;
}

export const configRules: Rule[] = [
  {
    id: "DW001",
    severity: "warning",
    title: "Pin base images",
    description: "Use an explicit image tag other than latest, or a digest.",
    check(doc, report) {
      for (const stage of doc.stages) {
        const image = stage.resolvedImage;
        if (!image || image === "scratch" || stage.parent !== null) continue;
        const ref = parseImageReference(image);
        if (ref.digest) continue;
        if (ref.tag === null) {
          if (image.includes("$")) continue;
          report(stage.from, "Base image '" + image + "' has no tag and defaults to latest; pin a specific version or digest.");
        } else if (ref.tag.toLowerCase() === "latest") {
          report(stage.from, "Base image '" + image + "' uses the mutable 'latest' tag; pin a specific version or digest.");
        }
      }
    },
  },
  {
    id: "DW006",
    severity: "warning",
    title: "Prefer COPY over ADD",
    description: "Use COPY unless ADD is needed to extract a local archive or fetch a verified remote file.",
    check(doc, report) {
      for (const original of doc.instructions) {
        const ins = unwrapOnbuild(original);
        if (ins.name !== "ADD") continue;
        const local: string[] = [];
        const remote: string[] = [];
        for (const src of copySources(doc, original)) {
          if (/^https?:\/\//i.test(src)) {
            if (!("checksum" in ins.flags)) remote.push(src);
          } else if (!/^(?:git@|git:\/\/|ssh:\/\/)/i.test(src) && !ARCHIVE.test(src)) {
            local.push(src);
          }
        }
        if (local.length) report(original, "Use COPY instead of ADD for local files: " + local.join(", ") + ".");
        if (remote.length) report(original, "ADD downloads a remote file without --checksum; verify the download or specify a checksum.");
      }
    },
  },
  {
    id: "DW009",
    severity: "info",
    title: "Combine consecutive RUN instructions",
    description: "Adjacent shell-form RUN instructions can be combined with &&.",
    check(doc, report) {
      for (const stage of doc.stages) {
        let group: Instruction[] = [];
        const flush = () => {
          if (group.length > 1) {
            const lines = group.map((g) => g.line).join(", ");
            report(group[1]!, String(group.length) + " consecutive RUN instructions (lines " + lines + ") could be merged with &&.");
          }
          group = [];
        };
        for (const ins of stage.instructions) {
          if (ins.name !== "RUN" || ins.exec || ins.heredocs.length > 0) {
            flush();
            continue;
          }
          const previous = group[group.length - 1];
          if (previous && JSON.stringify(previous.flags) !== JSON.stringify(ins.flags)) flush();
          group.push(ins);
        }
        flush();
      }
    },
  },
  {
    id: "DW010",
    severity: "warning",
    title: "Use absolute WORKDIR paths",
    description: "Use an absolute path for WORKDIR so its location does not depend on previous instructions.",
    check(doc, report) {
      for (const ins of doc.instructions) {
        if (ins.name !== "WORKDIR") continue;
        const path = splitWords(effectiveArgs(doc, ins).trim(), doc.escapeChar).join(" ");
        if (!path) continue;
        if (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\")) continue;
        // An unresolved variable could expand to an absolute path at build time.
        if (path.startsWith("$")) continue;
        report(ins, "WORKDIR '" + path + "' is relative; use an absolute path.");
      }
    },
  },
  {
    id: "DW011",
    severity: "info",
    title: "Define a health check",
    description: "Add a HEALTHCHECK to the final image so the runtime can detect unhealthy containers.",
    check(doc, report) {
      const final = doc.stages[doc.stages.length - 1];
      if (!final) return;
      const hc = findEffective(doc, final.index, "HEALTHCHECK");
      if (!hc) report(final.from, "Final stage has no HEALTHCHECK.");
      else if (/^NONE$/i.test(hc.rest.trim())) {
        report(hc.stage === final.index ? hc : final.from, "Final stage disables its HEALTHCHECK.");
      }
    },
  },
  {
    id: "DW012",
    severity: "warning",
    title: "Install dependencies before copying source",
    description: "Copy dependency manifests and install dependencies before copying the entire build context.",
    check(doc, report) {
      for (const stage of doc.stages) {
        let wholeCopy: Instruction | null = null;
        let installed = false;
        for (const ins of stage.instructions) {
          if ((ins.name === "COPY" || ins.name === "ADD") && !("from" in ins.flags) && !installed && !wholeCopy) {
            if (copySources(doc, ins).some((s) => [".", "./", "*", "./*"].includes(s))) wholeCopy = ins;
          }
          if (ins.name === "RUN") {
            for (const cmd of getCommands(doc, ins)) {
              if (!isDependencyInstall(cmd.normal)) continue;
              if (wholeCopy && !installed) {
                report(wholeCopy, "Copying the entire build context before '" + cmd.normal.slice(0, 2).join(" ") +
                  "' (line " + ins.line + ") invalidates the dependency cache; copy dependency manifests first.");
              }
              installed = true;
            }
          }
        }
      }
    },
  },
  {
    id: "DW013",
    severity: "error",
    title: "Expose valid ports",
    description: "EXPOSE ports must be between 1 and 65535, with an optional tcp, udp or sctp protocol.",
    check(doc, report) {
      for (const ins of doc.instructions) {
        if (ins.name !== "EXPOSE") continue;
        for (const port of splitWords(effectiveArgs(doc, ins), doc.escapeChar)) {
          if (port.includes("$")) continue;
          if (!validatePort(port)) {
            report(ins, "Invalid EXPOSE port '" + port + "'; expected a port or range within 1-65535, optionally followed by /tcp, /udp or /sctp.");
          }
        }
      }
    },
  },
  {
    id: "DW014",
    severity: "warning",
    title: "Use exec form for CMD and ENTRYPOINT",
    description: "Use JSON exec form so the application receives signals directly.",
    check(doc, report) {
      for (const original of doc.instructions) {
        const ins = unwrapOnbuild(original);
        if ((ins.name === "CMD" || ins.name === "ENTRYPOINT") && ins.args && !ins.exec) {
          report(original, ins.name + " uses shell form; use the JSON exec form, for example [\"executable\", \"arg\"].");
        }
      }
    },
  },
];

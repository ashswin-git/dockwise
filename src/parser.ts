export interface Heredoc {
  delimiter: string;
  content: string;
}

export interface Instruction {
  /** Uppercase instruction name. */
  name: string;
  args: string;
  /** 1-based first physical line. */
  line: number;
  endLine: number;
  /** Stage index, or -1 before the first FROM. */
  stage: number;
  flags: Record<string, string>;
  /** Arguments without Docker-level leading flags. */
  rest: string;
  exec: string[] | null;
  heredocs: Heredoc[];
}

export interface Stage {
  index: number;
  name: string | null;
  image: string;
  resolvedImage: string;
  platform: string | null;
  parent: number | null;
  from: Instruction;
  instructions: Instruction[];
}

export interface ParseIssue {
  line: number;
  message: string;
}

export interface Comment {
  line: number;
  text: string;
}

export interface ParsedDockerfile {
  directives: Record<string, string>;
  escapeChar: string;
  instructions: Instruction[];
  comments: Comment[];
  stages: Stage[];
  issues: ParseIssue[];
  /** Arguments after substituting variables known within this Dockerfile. */
  expanded: Map<Instruction, string>;
}

export const KNOWN_INSTRUCTIONS = new Set([
  "ADD", "ARG", "CMD", "COPY", "ENTRYPOINT", "ENV", "EXPOSE", "FROM",
  "HEALTHCHECK", "LABEL", "MAINTAINER", "ONBUILD", "RUN", "SHELL",
  "STOPSIGNAL", "USER", "VOLUME", "WORKDIR",
]);

const FLAGGED = new Set(["ADD", "COPY", "FROM", "RUN", "HEALTHCHECK"]);
const HEREDOC_INSTRUCTIONS = new Set(["RUN", "COPY", "ADD"]);
const SUBSTITUTED = new Set([
  "ADD", "COPY", "ENV", "EXPOSE", "FROM", "LABEL", "USER", "VOLUME",
  "WORKDIR", "STOPSIGNAL", "ARG",
]);

/** Return a JSON string array when the instruction uses exec form. */
export function parseExec(text: string): string[] | null {
  const t = text.trim();
  if (!t.startsWith("[")) return null;
  try {
    const value: unknown = JSON.parse(t);
    if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value as string[];
  } catch {
    // Not JSON: Docker falls back to shell form.
  }
  return null;
}

/** Split a word list on unquoted whitespace and remove surrounding quotes. */
export function splitWords(input: string, escapeChar = "\\"): string[] {
  const words: string[] = [];
  let current = "";
  let quote: string | null = null;
  let active = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && escapeChar === "\\" && quote === '"' &&
               i + 1 < input.length && /["\\$]/.test(input[i + 1]!)) current += input[++i];
      else current += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      active = true;
    } else if (c === escapeChar && escapeChar === "\\" && i + 1 < input.length &&
               /[\s"'$\\]/.test(input[i + 1]!)) {
      current += input[++i];
      active = true;
    } else if (/\s/.test(c)) {
      if (active) {
        words.push(current);
        current = "";
        active = false;
      }
    } else {
      current += c;
      active = true;
    }
  }
  if (active) words.push(current);
  return words;
}

export interface Assignment {
  name: string;
  value: string | undefined;
}

/** Parse ENV, ARG and LABEL assignments, including legacy ENV key value syntax. */
export function parseAssignments(instruction: string, args: string, escapeChar = "\\"): Assignment[] {
  const text = args.trim();
  if (!text || /^--unset(?:\s|$)/.test(text)) return [];

  if (instruction === "ENV" || instruction === "LABEL") {
    const first = text.match(/^\S+/)?.[0] ?? "";
    if (!first.includes("=")) {
      const legacy = text.match(/^(\S+)\s+([\s\S]+)$/);
      if (legacy) {
        const words = splitWords(legacy[2]!, escapeChar);
        // Legacy values are a single value; join remaining words with single spaces.
        return [{ name: legacy[1]!, value: words.join(" ") }];
      }
      return [{ name: text, value: undefined }];
    }
  }

  const raw: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      current += c;
      if (c === escapeChar && quote === '"' && i + 1 < text.length) current += text[++i];
      else if (c === quote) quote = null;
    } else if (c === "'" || c === '"') {
      quote = c;
      current += c;
    } else if (c === escapeChar && i + 1 < text.length) {
      current += c + text[++i];
    } else if (/\s/.test(c)) {
      if (current) raw.push(current);
      current = "";
    } else {
      current += c;
    }
  }
  if (current) raw.push(current);

  return raw.map((word) => {
    const eq = word.indexOf("=");
    if (eq === -1) return { name: word, value: undefined };
    const value = word.slice(eq + 1);
    const words = splitWords(value, escapeChar);
    return { name: word.slice(0, eq), value: words.length ? words.join(" ") : "" };
  });
}

type Vars = Map<string, string | undefined>;

/** Substitute known variables. Unknown variables remain in the output. */
export function expandVariables(input: string, vars: ReadonlyMap<string, string | undefined>): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (c === "\\" && input[i + 1] === "$") {
      out += "$";
      i++;
      continue;
    }
    if (c !== "$") {
      out += c;
      continue;
    }
    const rest = input.slice(i);
    const braced = rest.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-+])([^}]*))?\}/);
    if (braced) {
      const name = braced[1]!;
      const op = braced[2];
      const word = braced[3] ?? "";
      const value = vars.get(name);
      if (!op) {
        out += value !== undefined ? value : braced[0];
      } else if (op.startsWith(":") || op === "-" || op === "+") {
        const present = value !== undefined && !(op.startsWith(":") && value === "");
        if (!vars.has(name) && op.endsWith("+")) {
          out += braced[0];
        } else if (op.endsWith("-")) {
          out += present ? value! : expandVariables(word, vars);
        } else {
          out += present ? expandVariables(word, vars) : "";
        }
      }
      i += braced[0].length - 1;
      continue;
    }
    const simple = rest.match(/^\$([A-Za-z_][A-Za-z0-9_]*)/);
    if (simple) {
      const value = vars.get(simple[1]!);
      out += value !== undefined ? value : simple[0];
      i += simple[0].length - 1;
      continue;
    }
    out += c;
  }
  return out;
}

interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
}

function detectHeredocs(instruction: string, text: string): PendingHeredoc[] {
  let name = instruction;
  let body = text;
  if (name === "ONBUILD") {
    const m = body.match(/^(\S+)\s+([\s\S]*)$/);
    if (!m) return [];
    name = m[1]!.toUpperCase();
    body = m[2]!;
  }
  if (!HEREDOC_INSTRUCTIONS.has(name) || parseExec(body)) return [];

  const found: PendingHeredoc[] = [];
  let quote: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (i === 0 || /\s|[;&|(]/.test(body[i - 1]!)) {
      const remaining = body.slice(i);
      const m = remaining.match(/^\d*<<(-?)(?!<)(?:"([^"\s]+)"|'([^'\s]+)'|([A-Za-z_][A-Za-z0-9_]*))/);
      if (m) {
        found.push({ delimiter: (m[2] ?? m[3] ?? m[4])!, stripTabs: m[1] === "-" });
        i += m[0].length - 1;
      } else if (remaining.startsWith("<<<")) {
        while (body[i + 1] === "<") i++;
      }
    }
  }
  return found;
}

function extractFlags(name: string, args: string): { flags: Record<string, string>; rest: string } {
  const flags: Record<string, string> = Object.create(null) as Record<string, string>;
  let rest = args.trim();
  if (!FLAGGED.has(name)) return { flags, rest };
  while (rest.startsWith("--")) {
    const m = rest.match(/^--([^\s=]+)(?:=(?:"([^"]*)"|'([^']*)'|(\S*)))?(?:\s+|$)/);
    if (!m) break;
    flags[m[1]!] = m[2] ?? m[3] ?? m[4] ?? "";
    rest = rest.slice(m[0].length).trimStart();
  }
  return { flags, rest };
}

interface StageVars {
  env: Vars;
  args: Vars;
}

export function parseDockerfile(source: string): ParsedDockerfile {
  const lines = source.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  const directives: Record<string, string> = Object.create(null) as Record<string, string>;
  const instructions: Instruction[] = [];
  const comments: Comment[] = [];
  const issues: ParseIssue[] = [];
  let escapeChar = "\\";
  let readingDirectives = true;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (readingDirectives) {
      const d = line.match(/^#\s*([A-Za-z]+)\s*=\s*(.*?)\s*$/);
      const key = d?.[1]?.toLowerCase();
      if (d && key && ["syntax", "escape", "check"].includes(key)) {
        const value = d[2]!;
        if (Object.hasOwn(directives, key)) {
          issues.push({ line: i + 1, message: "Duplicate parser directive '" + key + "'." });
        } else if (!value) {
          issues.push({ line: i + 1, message: "Parser directive '" + key + "' has no value." });
        } else if (key === "escape" && value !== "\\" && value !== String.fromCharCode(96)) {
          issues.push({ line: i + 1, message: "Invalid escape directive; use a backslash or a backtick." });
          directives[key] = value;
        } else {
          directives[key] = value;
          if (key === "escape") escapeChar = value;
        }
        continue;
      }
      readingDirectives = false;
    }

    if (!trimmed) continue;
    if (trimmed.startsWith("#")) {
      comments.push({ line: i + 1, text: trimmed.slice(1).trim() });
      continue;
    }

    const start = i;
    let logical = "";
    let continued = false;
    for (; i < lines.length; i++) {
      const physical = lines[i]!;
      const part = physical.trim();
      if (i > start) {
        if (!part) continue;
        if (part.startsWith("#")) {
          comments.push({ line: i + 1, text: part.slice(1).trim() });
          continue;
        }
      }
      const current = i === start ? physical.trimStart() : physical;
      const withoutTrailing = current.replace(/[ \t]+$/, "");
      if (withoutTrailing.endsWith(escapeChar)) {
        logical += withoutTrailing.slice(0, -1);
        continued = true;
        continue;
      }
      logical += current;
      continued = false;
      break;
    }

    if (continued && i >= lines.length) {
      issues.push({ line: start + 1, message: "Line continuation at end of file." });
    }
    let end = Math.min(i, lines.length - 1);

    const m = logical.trim().match(/^(\S+)(?:\s+([\s\S]*))?$/);
    if (!m) continue;
    const name = m[1]!.toUpperCase();
    const args = (m[2] ?? "").trim();
    const heredocs: Heredoc[] = [];

    for (const pending of detectHeredocs(name, args)) {
      const content: string[] = [];
      let closed = false;
      while (i + 1 < lines.length) {
        i++;
        const bodyLine = lines[i]!;
        const comparable = pending.stripTabs ? bodyLine.replace(/^\t+/, "") : bodyLine;
        if (comparable === pending.delimiter) {
          closed = true;
          break;
        }
        content.push(comparable);
      }
      end = i;
      if (!closed) {
        issues.push({ line: start + 1, message: "Unterminated heredoc '" + pending.delimiter + "'." });
      }
      heredocs.push({ delimiter: pending.delimiter, content: content.join("\n") });
    }

    if (!KNOWN_INSTRUCTIONS.has(name)) {
      issues.push({ line: start + 1, message: "Unknown instruction '" + m[1] + "'." });
    } else if (!args) {
      issues.push({ line: start + 1, message: name + " requires arguments." });
    }

    const { flags, rest } = extractFlags(name, args);
    const executable = ["RUN", "CMD", "ENTRYPOINT", "COPY", "ADD", "SHELL", "VOLUME"].includes(name);
    const exec = executable ? parseExec(rest) : null;
    if (name === "SHELL" && !exec) {
      issues.push({ line: start + 1, message: "SHELL requires a JSON string array." });
    }

    const ins: Instruction = {
      name, args, line: start + 1, endLine: end + 1, stage: -1,
      flags, rest, exec, heredocs,
    };
    instructions.push(ins);
  }

  const stages = buildStages(instructions, issues);
  const expanded = resolveVariables(instructions, stages, escapeChar);
  if (stages.length === 0) {
    issues.push({ line: instructions[0]?.line ?? 1, message: "No FROM instruction found." });
  }
  return { directives, escapeChar, instructions, comments, stages, issues, expanded };
}

function buildStages(instructions: Instruction[], issues: ParseIssue[]): Stage[] {
  const stages: Stage[] = [];
  for (const ins of instructions) {
    if (ins.name === "FROM") {
      const words = splitWords(ins.rest);
      const image = words[0] ?? "";
      let name: string | null = null;
      if (words.length === 3 && words[1]!.toUpperCase() === "AS") {
        name = words[2]!;
      } else if (words.length !== 1) {
        issues.push({ line: ins.line, message: "Malformed FROM instruction; expected FROM <image> [AS <name>]." });
      }
      if (name) {
        const lower = name.toLowerCase();
        if (stages.some((s) => s.name?.toLowerCase() === lower)) {
          issues.push({ line: ins.line, message: "Duplicate stage name '" + name + "'." });
        }
      }
      ins.stage = stages.length;
      stages.push({
        index: stages.length, name, image, resolvedImage: image,
        platform: ins.flags.platform ?? null, parent: null, from: ins, instructions: [ins],
      });
      continue;
    }
    if (stages.length === 0) {
      if (ins.name !== "ARG") {
        issues.push({ line: ins.line, message: ins.name + " appears before the first FROM instruction." });
      }
      continue;
    }
    const stage = stages[stages.length - 1]!;
    ins.stage = stage.index;
    stage.instructions.push(ins);
  }
  return stages;
}

function resolveVariables(instructions: Instruction[], stages: Stage[], escapeChar: string): Map<Instruction, string> {
  const globals: Vars = new Map();
  const states: StageVars[] = [];
  const expanded = new Map<Instruction, string>();

  for (const ins of instructions) {
    if (ins.name === "FROM") {
      const stage = stages[ins.stage]!;
      const lookup = new Map(globals);
      const resolved = expandVariables(ins.rest, lookup);
      expanded.set(ins, resolved);
      stage.resolvedImage = splitWords(resolved, escapeChar)[0] ?? stage.image;
      if (stage.platform) stage.platform = expandVariables(stage.platform, lookup);

      const parent = [...stages].slice(0, stage.index).reverse()
        .find((s) => s.name !== null && s.name.toLowerCase() === stage.resolvedImage.toLowerCase());
      if (parent) stage.parent = parent.index;
      const state: StageVars = parent
        ? { env: new Map(states[parent.index]!.env), args: new Map() }
        : { env: new Map(), args: new Map() };

      const resets = (ins.flags.reset ?? "").split(",");
      for (const reset of resets) {
        if (reset === "env" || reset === "all") state.env.clear();
      }
      states.push(state);
      continue;
    }

    const state = ins.stage >= 0 ? states[ins.stage]! : undefined;
    const lookup: Vars = state ? new Map([...state.args, ...state.env]) : new Map(globals);
    if (SUBSTITUTED.has(ins.name)) {
      expanded.set(ins, expandVariables(ins.rest, lookup));
    }

    if (ins.name === "ARG") {
      for (const a of parseAssignments("ARG", ins.args, escapeChar)) {
        let value: string | undefined;
        if (a.value !== undefined) value = expandVariables(a.value, lookup);
        else if (state && globals.has(a.name)) value = globals.get(a.name);
        else if ((state ? state.args : globals).has(a.name)) value = (state ? state.args : globals).get(a.name);
        if (state) state.args.set(a.name, value);
        else globals.set(a.name, value);
      }
    } else if (ins.name === "ENV" && state) {
      if (/^--unset(?:\s|$)/.test(ins.args)) {
        for (const key of splitWords(ins.args).slice(1)) state.env.delete(key);
        continue;
      }
      for (const a of parseAssignments("ENV", expanded.get(ins) ?? ins.args, escapeChar)) {
        if (a.value !== undefined) state.env.set(a.name, a.value);
      }
    }
  }
  return expanded;
}

export function effectiveArgs(doc: ParsedDockerfile, ins: Instruction): string {
  return doc.expanded.get(ins) ?? ins.rest;
}

/** Return the last value-setting instruction, following parent stages. */
export function findEffective(doc: ParsedDockerfile, stageIndex: number, name: string): Instruction | null {
  const stage = doc.stages[stageIndex];
  if (!stage) return null;
  for (let i = stage.instructions.length - 1; i >= 0; i--) {
    const ins = stage.instructions[i]!;
    if (ins.name === name) return ins;
  }
  const resets = (stage.from.flags.reset ?? "").split(",").map((s) => s.trim().toLowerCase());
  if (resets.includes("all") || resets.includes(name.toLowerCase())) return null;
  return stage.parent !== null ? findEffective(doc, stage.parent, name) : null;
}

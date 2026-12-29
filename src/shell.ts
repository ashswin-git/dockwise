import type { Instruction, ParsedDockerfile } from "./parser.js";

export interface ShellCommand {
  argv: string[];
  /** Operator preceding this command. */
  before: string | null;
  /** Operator following this command. */
  after: string | null;
}

/** Tokenize a shell script into simple commands, preserving pipeline relationships. */
export function splitShell(script: string): ShellCommand[] {
  const commands: ShellCommand[] = [];
  let argv: string[] = [];
  let word = "";
  let active = false;
  let quote: string | null = null;
  let before: string | null = null;

  const endWord = () => {
    if (active) argv.push(word);
    word = "";
    active = false;
  };
  const endCommand = (op: string | null) => {
    endWord();
    if (argv.length) {
      commands.push({ argv, before, after: op });
      before = op;
    }
    argv = [];
  };

  for (let i = 0; i < script.length; i++) {
    const c = script[i]!;
    const next = script[i + 1];

    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && next !== undefined && /["\\$\n]/.test(next)) {
        if (next !== "\n") word += next;
        i++;
      } else word += c;
      continue;
    }

    if (c === "\\") {
      if (next === "\n") {
        i++;
      } else if (next !== undefined) {
        word += next;
        i++;
        active = true;
      } else {
        word += c;
        active = true;
      }
    } else if (c === "'" || c === '"') {
      quote = c;
      active = true;
    } else if (c === "#" && !active) {
      while (i + 1 < script.length && script[i + 1] !== "\n") i++;
    } else if (c === "\n" || c === ";") {
      endCommand(c);
    } else if (c === "&") {
      if (next === "&") {
        endCommand("&&");
        i++;
      } else if (next === ">" || script[i - 1] === ">" || script[i - 1] === "<") {
        word += c;
        active = true;
      } else {
        endCommand("&");
      }
    } else if (c === "|") {
      if (next !== "|" && !active && argv.length === 0 && /\)\s*$/.test(script.slice(0, i)) && commands.length) {
        commands[commands.length - 1]!.after = "|";
        before = "|";
        if (next === "&") i++;
        continue;
      }
      if (next === "|") {
        endCommand("||");
        i++;
      } else if (next === "&") {
        endCommand("|");
        i++;
      } else {
        endCommand("|");
      }
    } else if (c === "(" || c === ")") {
      // Keep command substitutions separated so commands inside them are analyzed.
      if (c === "(" && word.endsWith("$")) {
        word = word.slice(0, -1);
        active = word.length > 0;
      }
      endCommand(";");
    } else if (c === String.fromCharCode(96)) {
      endCommand(";");
    } else if (/\s/.test(c)) {
      endWord();
    } else {
      word += c;
      active = true;
    }
  }
  endCommand(null);
  return commands;
}

export function baseName(command: string): string {
  const parts = command.split("/");
  return parts[parts.length - 1] ?? command;
}

const SHELLS = new Set(["sh", "bash", "dash", "ash", "zsh", "ksh", "fish", "csh", "tcsh"]);
const INTERPRETERS = new Set([...SHELLS, "python", "python2", "python3", "perl", "ruby", "node", "nodejs", "php"]);

/** Remove assignments and common command wrappers, returning the executed command. */
export function normalizeCommand(argv: string[]): string[] {
  let i = 0;
  while (i < argv.length) {
    const a = argv[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
      i++;
      continue;
    }
    if (["then", "do", "else", "elif", "if", "while", "until", "!", "time", "exec", "command"].includes(a)) {
      i++;
      continue;
    }
    const b = baseName(a);
    if (b === "sudo" || b === "env" || b === "nohup") {
      i++;
      while (i < argv.length) {
        const opt = argv[i]!;
        if (b === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(opt)) {
          i++;
        } else if (["-u", "-g", "-h", "-p", "-C", "-T", "-U", "-r", "-t", "-S", "--user", "--group", "--chdir", "--unset"].includes(opt) &&
                   (b === "sudo" || b === "env")) {
          i += 2;
        } else if (opt === "--") {
          i++;
          break;
        } else if (opt.startsWith("-")) {
          i++;
        } else {
          break;
        }
      }
      continue;
    }
    break;
  }
  return argv.slice(i);
}

/** Whether sudo itself is invoked in command position, including after wrappers. */
export function invokesSudo(argv: string[]): boolean {
  let i = 0;
  while (i < argv.length) {
    const a = argv[i]!;
    const b = baseName(a);
    if (b === "sudo") return true;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a) ||
        ["then", "do", "else", "elif", "if", "while", "until", "!", "time", "exec", "command", "env", "nohup"].includes(a)) {
      i++;
      continue;
    }
    break;
  }
  return false;
}

export interface AnalyzedCommand extends ShellCommand {
  normal: string[];
  /** Identifies a single script, so separate heredocs/commands aren't treated as one pipeline. */
  group: number;
}

/** Unwrap an effective instruction, including ONBUILD and the inner script form. */
export function unwrapOnbuild(ins: Instruction): Instruction {
  if (ins.name !== "ONBUILD") return ins;
  const m = ins.args.match(/^(\S+)\s+([\s\S]+)$/);
  if (!m) return ins;
  const name = m[1]!.toUpperCase();
  const args = m[2]!.trim();
  let rest = args;
  const flags: Record<string, string> = {};
  if (["RUN", "COPY", "ADD"].includes(name)) {
    while (rest.startsWith("--")) {
      const f = rest.match(/^--([^\s=]+)(?:=(\S*))?(?:\s+|$)/);
      if (!f) break;
      flags[f[1]!] = f[2] ?? "";
      rest = rest.slice(f[0].length).trimStart();
    }
  }
  let exec: string[] | null = null;
  if (rest.startsWith("[")) {
    try {
      const v: unknown = JSON.parse(rest);
      if (Array.isArray(v) && v.every((x) => typeof x === "string")) exec = v as string[];
    } catch {
      exec = null;
    }
  }
  return { ...ins, name, args, rest, flags, exec };
}

/** Extract commands executed by RUN, CMD, ENTRYPOINT, HEALTHCHECK or ONBUILD. */
export function getCommands(doc: ParsedDockerfile, original: Instruction): AnalyzedCommand[] {
  const ins = unwrapOnbuild(original);
  let exec = ins.exec;
  let rest = ins.rest;
  if (ins.name === "HEALTHCHECK") {
    const m = rest.match(/^CMD\s+([\s\S]+)$/i);
    if (!m) return [];
    rest = m[1]!;
    try {
      const v: unknown = JSON.parse(rest);
      exec = Array.isArray(v) && v.every((x) => typeof x === "string") ? v as string[] : null;
    } catch {
      exec = null;
    }
  } else if (!["RUN", "CMD", "ENTRYPOINT"].includes(ins.name)) {
    return [];
  }

  const result: AnalyzedCommand[] = [];
  let group = 0;

  const addScript = (script: string, depth: number) => {
    const parsed = splitShell(script);
    process(parsed, depth);
  };

  const process = (parsed: ShellCommand[], depth: number) => {
    const g = group++;
    for (const cmd of parsed) {
      const normal = normalizeCommand(cmd.argv);
      result.push({ ...cmd, normal, group: g });
      if (depth >= 3 || normal.length === 0) continue;
      const b = baseName(normal[0]!);
      if (SHELLS.has(b)) {
        for (let j = 1; j < normal.length; j++) {
          const arg = normal[j]!;
          if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg) && normal[j + 1] !== undefined) {
            addScript(normal[j + 1]!, depth + 1);
            break;
          }
          if (!arg.startsWith("-")) break;
        }
      } else if (b === "eval" && normal.length > 1) {
        addScript(normal.slice(1).join(" "), depth + 1);
      }
    }
  };

  if (exec) {
    process(exec.length ? [{ argv: exec, before: null, after: null }] : [], 0);
  } else if (ins.name === "RUN" && ins.heredocs.length) {
    for (const h of ins.heredocs) {
      addScript(joinContinuations(h.content, doc.escapeChar), 0);
    }
    // Analyze the header too, in case a script is piped into a shell on that line.
    addScript(rest, 0);
  } else {
    addScript(rest, 0);
  }
  return result;
}

function joinContinuations(text: string, escapeChar: string): string {
  const lines = text.split("\n");
  let out = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (i < lines.length - 1 && line.endsWith(escapeChar)) out += line.slice(0, -1);
    else out += line + (i < lines.length - 1 ? "\n" : "");
  }
  return out;
}

export function isInterpreter(command: string | undefined): boolean {
  return command !== undefined && INTERPRETERS.has(baseName(command));
}

export function isDownloader(command: string | undefined): boolean {
  return command !== undefined && ["curl", "wget"].includes(baseName(command));
}

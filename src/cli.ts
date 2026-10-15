import { DEFAULT_BINARY } from "./constants.js";
import { SERVER_VERSION } from "./version.js";

const INVOCATION = "winedbg-mcp [OPTION]";
const PROGRAM = "winedbg-mcp";

/** The one-line invocation form, reprinted on a usage error. */
export const USAGE_LINE = `Usage: ${INVOCATION}`;

const USAGE = `${USAGE_LINE}

MCP server for the Wine debugger. An MCP client launches it and speaks JSON-RPC
over stdin/stdout; stdout carries protocol traffic only, and every diagnostic
goes to stderr.

Options:
  -h, --help       Print this help and exit
  -V, --version    Print the version and exit
      schema [command]
                   Print the clispec 0.3 document and exit. No winedbg binary
                   and no environment are required.
  -o, --output=<format>
                   auto, text, or json. json applies to a usage error only:
                   one envelope line on stderr, stdout empty. Help and version
                   stay text. Ignored while serving.

With no option the server starts and waits for a client on stdin. The word
serve is not an argument. help and version are also accepted as words.

-o auto and -o text print a usage error as text. schema is always JSON.

Environment:
  WINEDBG_MCP_BINARY             winedbg command or path. Default: ${DEFAULT_BINARY}
  WINEDBG_MCP_READY_TIMEOUT_MS  Milliseconds to wait for the first winedbg
                                prompt, 1 to 600000. Default: 10000
  WINEDBG_MCP_COMMAND_TIMEOUT_MS
                                Milliseconds winedbg_execute waits for a reply
                                when the call names no timeout of its own,
                                1 to 600000. Default: 30000
  WINEDBG_MCP_LOG_LEVEL          debug, info, warn or error. Default: info
  WINEDBG_MCP_PASSTHROUGH_ENV   Comma-separated extra variable names to
                                forward to winedbg. Default: none

winedbg is started with an allowlisted environment, not the one it was
launched from, so credentials in this environment do not reach the program
under debug. Name any variable it does need here. No secrets are accepted
on the command line.

Example MCP client configuration:
  {
    "mcpServers": {
      "winedbg": {
        "command": "winedbg-mcp",
        "env": { "WINEDBG_MCP_READY_TIMEOUT_MS": "60000" }
      }
    }
  }

Exit codes:
  0  Clean shutdown on SIGINT, SIGTERM, or end of stdin. winedbg and the
     debuggee it started are waited for, up to 6s, so neither is left running.
     schema, help, and version also exit 0.
  1  A configuration value the server cannot use, or a failed start
  2  An unknown or invalid command-line argument
`;

const OUTPUT_VALUES = ["auto", "text", "json"] as const;
type OutputMode = (typeof OUTPUT_VALUES)[number];
type InfoCommand = "help" | "version" | "schema";

/** An argument the user can fix by changing the command line. Exit code 2. */
export class UsageError extends Error {
  /** True when the caller asked for a JSON usage envelope. Help and version ignore this. */
  readonly json: boolean;

  constructor(message: string, json = false) {
    super(message);
    this.name = "UsageError";
    this.json = json;
  }
}

export type CliAction =
  | { kind: "serve" }
  | { kind: "help"; usage: string }
  | { kind: "version"; version: string }
  | { kind: "schema"; body: string };

function isOutputValue(value: string): value is OutputMode {
  return (OUTPUT_VALUES as readonly string[]).includes(value);
}

/** Last explicit -o / --output. A bad value is a usage error and keeps the last good mode. */
function readOutputMode(argv: readonly string[]): { mode: OutputMode; error?: string } {
  let mode: OutputMode = "auto";
  let optionsEnded = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (optionsEnded) continue;
    if (arg === "--") {
      optionsEnded = true;
      continue;
    }
    let flag = "";
    let value: string | undefined;
    if (arg === "-o" || arg === "--output") {
      flag = arg;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        return { mode, error: `${arg} needs a value (auto, text, or json)` };
      }
      value = next;
      i++;
    } else if (arg.startsWith("--output=")) {
      flag = "--output";
      value = arg.slice("--output=".length);
    } else if (arg.startsWith("-o=")) {
      flag = "-o";
      value = arg.slice("-o=".length);
    } else {
      continue;
    }
    if (!isOutputValue(value)) {
      return { mode, error: `${flag} must be auto, text, or json, got '${value}'` };
    }
    mode = value;
  }
  return { mode };
}

function formatJson(value: unknown, stdoutIsTTY: boolean): string {
  const body = stdoutIsTTY ? JSON.stringify(value, null, 2) : JSON.stringify(value);
  return `${body}\n`;
}

interface SchemaCommand {
  name: string;
  description: string;
  effects: "read_only" | "non_idempotent";
  output_kind?: "opaque";
  media_type?: string;
  cardinality?: "single";
  output_fields?: ReadonlyArray<{
    name: string;
    type: string;
    description?: string;
    items?: { type: string };
  }>;
  args?: ReadonlyArray<Record<string, unknown>>;
  errors?: readonly string[];
  example?: { args: readonly string[] };
}

interface SchemaDocument {
  clispec: "0.3";
  name: string;
  version: string;
  description: string;
  output: { tty: "text"; piped: "text" };
  global_args: ReadonlyArray<Record<string, unknown>>;
  commands: SchemaCommand[];
  errors: ReadonlyArray<Record<string, unknown>>;
}

function schemaDocument(): SchemaDocument {
  const stringField = (name: string, description: string) => ({ name, type: "string", description });
  return {
    clispec: "0.3",
    name: PROGRAM,
    version: SERVER_VERSION,
    description: "MCP server for the Wine debugger.",
    output: { tty: "text", piped: "text" },
    global_args: [
      {
        name: "--output",
        short: "-o",
        type: "string",
        enum: ["auto", "text", "json"],
        default: "auto",
        description:
          "json writes a usage error as one stderr envelope and leaves stdout empty. Help and version stay text. The serving process ignores this flag. No secrets are accepted on the command line.",
      },
    ],
    commands: [
      {
        name: "schema",
        description:
          "Print this clispec 0.3 document and exit. Does not start winedbg and does not read the environment. An optional command path keeps that command and commands under it.",
        effects: "read_only",
        cardinality: "single",
        output_fields: [
          stringField("clispec", "Spec version. Always 0.3."),
          stringField("name", "Program name."),
          stringField("version", "Package version."),
          { name: "description", type: "string" },
          { name: "output", type: "object" },
          { name: "global_args", type: "array", items: { type: "object" } },
          { name: "commands", type: "array", items: { type: "object" } },
          { name: "errors", type: "array", items: { type: "object" } },
        ],
        args: [
          {
            name: "path",
            type: "string",
            required: false,
            description: "Command path to keep. A path that matches nothing leaves commands empty.",
          },
        ],
        errors: ["usage"],
        example: { args: [] },
      },
      {
        name: "help",
        description:
          "Print usage and the environment variables. Invoked as --help, -h, or help. Stays text even when -o json is set.",
        effects: "read_only",
        output_kind: "opaque",
        media_type: "text/plain",
        errors: ["usage"],
        example: { args: [] },
      },
      {
        name: "version",
        description:
          "Print the package version. Invoked as --version, -V, or version. Stays text even when -o json is set.",
        effects: "read_only",
        output_kind: "opaque",
        media_type: "text/plain",
        errors: ["usage"],
        example: { args: [] },
      },
      {
        name: "serve",
        description:
          "Serve MCP on stdin and stdout. Invoked with no arguments. Starting the server again is another process, not a replay, and debugger commands can change the debuggee, so a retry cannot be made safe.",
        effects: "non_idempotent",
        output_kind: "opaque",
        media_type: "application/x-ndjson",
        errors: ["usage", "failure"],
        example: { args: [] },
      },
    ],
    errors: [
      {
        kind: "usage",
        exit_code: 2,
        retryable: false,
        description: "The command line was rejected. Nothing was started.",
      },
      {
        kind: "failure",
        exit_code: 1,
        retryable: false,
        description:
          "A configuration value could not be used, or the server failed to start. Reported as text on stderr.",
      },
    ],
  };
}

function filterSchema(document: SchemaDocument, commandPath: string | null): SchemaDocument {
  if (commandPath === null) return document;
  return {
    ...document,
    commands: document.commands.filter(
      (command) => command.name === commandPath || command.name.startsWith(`${commandPath} `),
    ),
  };
}

/**
 * Resolve argv to the one action to take. Anything unrecognized is a usage
 * error rather than something to ignore: a typo in a flag the server has no use
 * for is a mistake worth reporting, and a server that starts anyway hides it.
 *
 * `-o json` changes only the usage-error bytes. schema is always JSON. Help,
 * version, and a successful serve do not take a format from this flag.
 */
export function parseCliArgs(argv: readonly string[], stdoutIsTTY = true): CliAction {
  const picked = readOutputMode(argv);
  const jsonErrors = picked.mode === "json";
  if (picked.error !== undefined) throw new UsageError(picked.error, jsonErrors);

  let command: InfoCommand | null = null;
  let schemaPath: string | null = null;
  let sawSchemaPath = false;
  let optionsEnded = false;

  const fail = (message: string): never => {
    throw new UsageError(message, jsonErrors);
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (optionsEnded) fail(`Unknown argument: ${arg}`);
    if (arg === "--") {
      optionsEnded = true;
      continue;
    }
    if (arg === "-o" || arg === "--output") {
      i++;
      continue;
    }
    if (arg.startsWith("--output=") || arg.startsWith("-o=")) continue;

    if (arg === "-h" || arg === "--help") {
      if (command !== null && command !== "help") fail(`Unknown argument: ${arg}`);
      command = "help";
      continue;
    }
    if (arg === "-V" || arg === "--version") {
      if (command !== null && command !== "version") fail(`Unknown argument: ${arg}`);
      command = "version";
      continue;
    }
    if (arg.startsWith("-")) fail(`Unknown argument: ${arg}`);

    // The token after `schema` is a filter, including the word serve.
    if (command === "schema" && !sawSchemaPath) {
      schemaPath = arg;
      sawSchemaPath = true;
      continue;
    }
    if (arg === "schema" || arg === "help" || arg === "version") {
      if (command !== null) fail(`Unknown argument: ${arg}`);
      command = arg;
      continue;
    }
    fail(`Unknown argument: ${arg}`);
  }

  if (command === "help") return { kind: "help", usage: USAGE };
  if (command === "version") return { kind: "version", version: SERVER_VERSION };
  if (command === "schema") {
    return { kind: "schema", body: formatJson(filterSchema(schemaDocument(), schemaPath), stdoutIsTTY) };
  }
  return { kind: "serve" };
}

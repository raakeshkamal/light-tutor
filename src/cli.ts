#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db/database.js";
import { buildKb, kbList, kbStatus } from "./kb/build.js";
import { kbSearch, clearVectorCache } from "./kb/search.js";
import { getKbToc, listKbDocuments, readPageImage, readSource } from "./kb/read.js";
import { validatePath } from "./domain/paths.js";

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string[]>;
  booleans: Set<string>;
}

const BOOLEAN_FLAGS = new Set(["json", "help", "skip-rerank"]);

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        const value = arg.slice(eq + 1);
        flags.set(key, [...(flags.get(key) ?? []), value]);
        continue;
      }
      const key = arg.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        booleans.add(key);
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        booleans.add(key);
      } else {
        flags.set(key, [...(flags.get(key) ?? []), next]);
        i++;
      }
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, flags, booleans };
}

function firstFlag(args: ParsedArgs, name: string): string | undefined {
  return args.flags.get(name)?.at(-1);
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printHelp(): void {
  process.stdout.write(
    `light-tutor CLI

Usage:
  bun src/cli.ts [--config <path>] <command> [args]

Commands:
  serve [--host H] [--port P]          Start the MCP server (Phase 3)
  client [--path <path_id>]            Start the thin MCP chat client
  kb build <kb> --files a.pdf,b.md     Build a new knowledge base
  kb add <kb> --files a.pdf            Add documents to an existing KB
  kb rebuild <kb> --files ...          Rebuild an existing KB from files
  kb search <kb> "<query>" [--top-k N] Search a KB (hybrid vector + BM25 + rerank)
  kb status <kb>                       Show KB status and documents
  kb list                              List knowledge bases
  kb documents <kb>                    List KB documents
  kb toc <kb> [--doc <doc_id>]         Show PDF outline / sampled headings
  kb read <kb> [--doc D] [--page N] [--chunk C] [--offset O] [--limit L]
  kb page-image <kb> --doc D --page N  Render + cache a PDF page PNG
  path validate <draft.json>           Validate a path draft
`
  );
}

function parseFileList(args: ParsedArgs): string[] {
  const raw = args.flags.get("files") ?? [];
  const out: string[] = [];
  for (const entry of raw) {
    for (const part of entry.split(",")) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

export async function runKbCommand(args: ParsedArgs, configPath?: string): Promise<number> {
  const sub = args.positionals[1];
  const cfg = loadConfig(configPath);
  const db = await openDatabase(cfg.resolved.paths.dbPath, { synchronous: cfg.system.synchronous });
  try {
    switch (sub) {
      case "build":
      case "add":
      case "rebuild": {
        const kbName = args.positionals[2];
        if (!kbName) {
          process.stderr.write(`Usage: kb ${sub} <kb_name> --files <files>\n`);
          return 2;
        }
        const result = await buildKb(db, cfg, {
          kbName,
          files: parseFileList(args),
          mode: sub === "add" ? "add" : sub === "rebuild" ? "rebuild" : "build",
        }, { log: (line) => process.stderr.write(`${line}\n`) });
        printJson(result);
        return result.ok ? 0 : 1;
      }
      case "search": {
        const kbName = args.positionals[2];
        const query = args.positionals.slice(3).join(" ");
        if (!kbName || !query) {
          process.stderr.write(`Usage: kb search <kb_name> "query"\n`);
          return 2;
        }
        const topK = firstFlag(args, "top-k") ? Number.parseInt(firstFlag(args, "top-k")!, 10) : undefined;
        const mode = firstFlag(args, "mode") as "hybrid" | "vector" | "bm25" | undefined;
        const budget = firstFlag(args, "budget") ? Number.parseInt(firstFlag(args, "budget")!, 10) : undefined;
        const result = await kbSearch(db, cfg, kbName, query, {
          ...(topK !== undefined && Number.isFinite(topK) ? { top_k: topK } : {}),
          ...(mode ? { mode } : {}),
          ...(budget !== undefined && Number.isFinite(budget) ? { token_budget: budget } : {}),
          skipRerank: args.booleans.has("skip-rerank"),
        });
        if (args.booleans.has("json")) {
          printJson(result);
        } else {
          if (result.error) process.stderr.write(`Error: ${result.error}\n`);
          for (const hit of result.results) {
            const loc = hit.page_index !== null ? `${hit.file_name} p.${hit.page_label ?? hit.page_index + 1} (idx ${hit.page_index})` : `${hit.file_name}`;
            process.stdout.write(`\n[${hit.score.toFixed(4)}] ${loc} — chunk ${hit.chunk_id}\n${hit.text.slice(0, 500)}\n`);
          }
          process.stdout.write(`\n(${result.results.length} results, ~${result.token_count_estimate} tokens)\n`);
        }
        return result.error ? 1 : 0;
      }
      case "status": {
        const kbName = args.positionals[2];
        if (!kbName) return 2;
        const status = await kbStatus(db, kbName);
        if (!status) {
          process.stderr.write(`KB "${kbName}" not found\n`);
          return 1;
        }
        printJson(status);
        return 0;
      }
      case "list": {
        printJson(await kbList(db));
        return 0;
      }
      case "documents": {
        const kbName = args.positionals[2];
        if (!kbName) return 2;
        const res = await listKbDocuments(db, kbName);
        printJson(res);
        return res.error ? 1 : 0;
      }
      case "toc": {
        const kbName = args.positionals[2];
        if (!kbName) return 2;
        const docId = firstFlag(args, "doc");
        const res = await getKbToc(db, cfg, { kbName, ...(docId ? { docId } : {}) });
        printJson(res);
        return res.error ? 1 : 0;
      }
      case "read": {
        const kbName = args.positionals[2];
        if (!kbName) return 2;
        const res = await readSource(db, cfg, {
          kbName,
          ...(firstFlag(args, "doc") ? { docId: firstFlag(args, "doc") } : {}),
          ...(firstFlag(args, "page") !== undefined ? { pageIndex: Number(firstFlag(args, "page")) } : {}),
          ...(firstFlag(args, "chunk") !== undefined ? { chunkId: Number(firstFlag(args, "chunk")) } : {}),
          ...(firstFlag(args, "offset") !== undefined ? { offset: Number(firstFlag(args, "offset")) } : {}),
          ...(firstFlag(args, "limit") !== undefined ? { limitChars: Number(firstFlag(args, "limit")) } : {}),
        });
        printJson(res);
        return res.error ? 1 : 0;
      }
      case "page-image": {
        const kbName = args.positionals[2];
        const docId = firstFlag(args, "doc");
        const page = firstFlag(args, "page");
        if (!kbName || !docId || page === undefined) {
          process.stderr.write("Usage: kb page-image <kb> --doc <doc_id> --page <n>\n");
          return 2;
        }
        const res = await readPageImage(db, cfg, { kbName, docId, pageIndex: Number(page) });
        // Avoid dumping a huge base64 blob unless --json was asked for.
        if (args.booleans.has("json")) printJson(res);
        else printJson({ ...res, image_base64: res.image_base64 ? `<${res.image_base64.length} base64 chars>` : undefined });
        return res.error ? 1 : 0;
      }
      default:
        printHelp();
        return sub ? 2 : 0;
    }
  } finally {
    clearVectorCache();
    await db.close();
  }
}

async function runPathCommand(args: ParsedArgs): Promise<number> {
  const sub = args.positionals[1];
  if (sub === "validate") {
    const file = args.positionals[2];
    if (!file) {
      process.stderr.write("Usage: path validate <draft.json>\n");
      return 2;
    }
    const draft = JSON.parse(await readFile(file, "utf8"));
    const res = validatePath(draft);
    printJson(res);
    return res.ok ? 0 : 1;
  }
  printHelp();
  return 2;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const args = parseArgs(argv);
  const configPath = firstFlag(args, "config");
  const command = args.positionals[0];

  if (!command || args.booleans.has("help") || command === "help") {
    printHelp();
    return 0;
  }
  if (command === "kb") return runKbCommand(args, configPath);
  if (command === "path") return runPathCommand(args);

  if (command === "serve") {
    const { runServer } = await import("./mcp/server.js");
    return runServer({ configPath, host: firstFlag(args, "host"), port: firstFlag(args, "port") ? Number(firstFlag(args, "port")) : undefined });
  }
  if (command === "client") {
    const { runClient } = await import("./client/cli.js");
    return runClient({ configPath, argv: args.positionals.slice(1), flags: args.flags, booleans: args.booleans });
  }
  if (command === "migrate") {
    process.stderr.write("Use tools/migrate/cli.ts directly: bun tools/migrate/cli.ts extract|import|verify ...\n");
    return 2;
  }
  printHelp();
  return 2;
}

const isEntrypoint = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isEntrypoint) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}

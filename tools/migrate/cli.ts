#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { rename, rm, stat } from "node:fs/promises";
import { runExtract } from "./extract.js";
import { runImport } from "./import_all.js";
import { runVerify } from "./verify_migration.js";
import { runImportLegacyChat } from "./import_legacy_chat.js";

interface Args {
  positionals: string[];
  flags: Map<string, string>;
  bools: Set<string>;
}

function parseArgs(argv: string[]): Args {
  const positionals: string[] = [];
  const flags = new Map<string, string>();
  const bools = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--finalize" || a === "--json" || a === "--help") {
      bools.add(a.slice(2));
    } else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) flags.set(a.slice(2, eq), a.slice(eq + 1));
      else {
        flags.set(a.slice(2), argv[i + 1] ?? "");
        i++;
      }
    } else positionals.push(a);
  }
  return { positionals, flags, bools };
}

const DEFAULT_LEGACY_DATA = process.env["LIGHT_TUTOR_LEGACY_DATA"] ?? path.join(os.homedir(), "deeptutor", "data");
const DEFAULT_BUNDLE = process.env["LIGHT_TUTOR_BUNDLE"] ?? path.join(os.tmpdir(), "lt-migration-bundle");

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function finalize(targetDataDir: string): Promise<string> {
  const building = path.join(targetDataDir, "deeptutor.sqlite.building");
  const final = path.join(targetDataDir, "deeptutor.sqlite");
  if (await exists(final)) {
    const backup = `${final}.prev-${Date.now()}`;
    await rename(final, backup);
    process.stderr.write(`moved previous ${final} aside to ${backup}\n`);
  }
  await rename(building, final);
  for (const suffix of ["-wal", "-shm"]) {
    const b = building + suffix;
    if (await exists(b)) await rename(b, final + suffix).catch(() => {});
  }
  return final;
}

function usage(): void {
  process.stdout.write(
    `LightTutor migration tooling (one-time; never imported by runtime)

Commands:
  extract [--legacy-data ${DEFAULT_LEGACY_DATA}] [--bundle ${DEFAULT_BUNDLE}]
      Online SQLite snapshot + extract all active KB versions into a bundle
      (chunks.jsonl + vectors.f32 + raw files + manifest.json). Zero network.

  import --bundle <dir> --target-data <new data dir> [--chars-per-token 4]
      (also imports legacy chat history when <legacy-data>/user/chat_history.db exists)
      Import the bundle into <target-data>/deeptutor.sqlite.building
      (pi_ + domain tables in one file; raw files copied into the new data dir).

  verify --bundle <dir> [--snapshot <bundle>/mastery_snapshot.sqlite] [--target <target-data>/deeptutor.sqlite.building]
      Assert target parity against the source snapshot + bundle (100% pass required).
      Add --finalize to atomically rename building → deeptutor.sqlite after a pass.

  legacy-chat [--snapshot <dir>/mastery_snapshot.sqlite] [--chat-db <legacy>/user/chat_history.db] --target <db>
      Import legacy chat messages + compressed summaries into legacy_messages (idempotent).

  all [--legacy-data ...] [--bundle ...] --target-data <dir> [--finalize]
      extract → import (+ legacy chat) → verify.
`,
  );
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args.positionals[0];
  if (!cmd || args.bools.has("help")) {
    usage();
    return 0;
  }
  const legacyData = path.resolve(args.flags.get("legacy-data") ?? DEFAULT_LEGACY_DATA);
  const bundleDir = path.resolve(args.flags.get("bundle") ?? DEFAULT_BUNDLE);
  const targetData = args.flags.get("target-data") ? path.resolve(args.flags.get("target-data")!) : undefined;
  const log = (line: string) => process.stderr.write(`${line}\n`);

  try {
    if (cmd === "extract" || cmd === "all") {
      const manifest = await runExtract({ legacyDataDir: legacyData, bundleDir, log });
      log(`bundle ${bundleDir}: ${manifest.totals.kbs} KBs / ${manifest.totals.chunks} chunks`);
    }
    if (cmd === "import" || cmd === "all") {
      if (!targetData) {
        process.stderr.write("--target-data is required\n");
        return 2;
      }
      const cpt = args.flags.get("chars-per-token") ? Number(args.flags.get("chars-per-token")) : 4;
      const report = await runImport({ bundleDir, targetDataDir: targetData, charsPerToken: cpt, log });
      const chatDbPath = path.join(legacyData, "user", "chat_history.db");
      if (await exists(chatDbPath)) {
        await runImportLegacyChat({
          snapshotPath: path.join(bundleDir, "mastery_snapshot.sqlite"),
          chatDbPath,
          targetDbPath: report.target_file,
          log,
        });
      }
      if (args.bools.has("json")) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    }
    if (cmd === "legacy-chat") {
      const snapshotPath = path.resolve(args.flags.get("snapshot") ?? path.join(bundleDir, "mastery_snapshot.sqlite"));
      const chatDbPath = path.resolve(args.flags.get("chat-db") ?? path.join(legacyData, "user", "chat_history.db"));
      const targetDbPath = path.resolve(args.flags.get("target") ?? (targetData ? path.join(targetData, "deeptutor.sqlite") : ""));
      if (!targetDbPath || !(await exists(targetDbPath))) {
        process.stderr.write("--target <existing deeptutor.sqlite> (or --target-data) is required\n");
        return 2;
      }
      const report = await runImportLegacyChat({ snapshotPath, chatDbPath, targetDbPath, log });
      if (args.bools.has("json")) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    }
    if (cmd === "verify" || cmd === "all") {
      if (!targetData && cmd === "all") {
        process.stderr.write("--target-data is required\n");
        return 2;
      }
      const snapshotPath = path.resolve(args.flags.get("snapshot") ?? path.join(bundleDir, "mastery_snapshot.sqlite"));
      const targetDbPath = path.resolve(args.flags.get("target") ?? path.join(targetData ?? ".", "deeptutor.sqlite.building"));
      const report = await runVerify({ snapshotPath, bundleDir, targetDbPath, log });
      if (args.bools.has("json") || report.failed > 0) process.stdout.write(JSON.stringify(report.summary, null, 2) + "\n");
      if (!report.ok) {
        process.stderr.write(`verify FAILED: ${report.failed} checks failed\n`);
        for (const c of report.checks.filter((x) => !x.ok)) process.stderr.write(`  - ${c.name}: ${c.detail ?? ""}\n`);
        return 1;
      }
      process.stderr.write(`verify PASSED: ${report.passed}/${report.checks.length} checks\n`);
      if (args.bools.has("finalize")) {
        const finalPath = await finalize(path.dirname(targetDbPath));
        log(`finalized: ${finalPath}`);
      }
    }
    return 0;
  } catch (error) {
    process.stderr.write(`ERROR: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    return 1;
  }
}

main().then((code) => {
  process.exitCode = code;
});

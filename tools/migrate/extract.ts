import { createHash } from "node:crypto";
import { copyFile, link, mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Database } from "bun:sqlite";
import { openStagedCopy } from "./common.js";
import {
  deepDecode,
  detectFormatFromName,
  deterministicDocId,
  IMPORTER_VERSION,
  sha256Hex,
  type BundleDocument,
  type BundleKb,
  type BundleManifest,
  type ExtractedChunkLine,
} from "./common.js";

export interface ExtractOptions {
  legacyDataDir: string;
  bundleDir: string;
  log?: (line: string) => void;
}

interface KbConfigEntry {
  embedding_model?: string;
  embedding_dim?: number;
  embedding_signature?: string;
  index_versions?: {
    version: string;
    signature?: string;
    ready?: boolean;
    model?: string;
    dimension?: number;
  }[];
}

interface IndexStore {
  nodes_dict?: Record<string, string>;
  [key: string]: unknown;
}

function decodeVectorStore(indexStoreJson: unknown): IndexStore {
  const root = indexStoreJson as Record<string, unknown>;
  const data = root["index_store/data"] ?? root["index_store"] ?? root;
  if (data && typeof data === "object") {
    for (const value of Object.values(data as Record<string, unknown>)) {
      let decoded = deepDecode(value) as Record<string, unknown> | undefined;
      if (decoded && typeof decoded === "object" && decoded["__type__"] === "vector_store") {
        decoded = deepDecode(decoded["__data__"]) as Record<string, unknown>;
      }
      if (decoded && typeof decoded === "object" && decoded["nodes_dict"] && typeof decoded["nodes_dict"] === "object") {
        return decoded as IndexStore;
      }
    }
  }
  throw new Error("index_store.json does not contain a vector_store with nodes_dict");
}

async function linkOrCopy(src: string, dest: string): Promise<void> {
  await rm(dest, { force: true });
  try {
    await link(src, dest);
  } catch {
    await copyFile(src, dest);
  }
}

export async function runExtract(opts: ExtractOptions): Promise<BundleManifest> {
  const log = opts.log ?? (() => {});
  const legacyDataDir = path.resolve(opts.legacyDataDir);
  const kbRoot = path.join(legacyDataDir, "knowledge_bases");
  const masteryPath = path.join(legacyDataDir, "user/workspace/learning/mastery/mastery.sqlite3");
  const kbConfigPath = path.join(kbRoot, "kb_config.json");
  const bundleDir = path.resolve(opts.bundleDir);

  await rm(bundleDir, { recursive: true, force: true });
  await mkdir(path.join(bundleDir, "kb"), { recursive: true });

  // ---- 1) Consistent snapshot from a staged temp copy (legacy files are never opened in place) ----
  const snapshotPath = path.join(bundleDir, "mastery_snapshot.sqlite");
  const staged = await openStagedCopy(masteryPath);
  try {
    staged.db.exec(`VACUUM INTO '${snapshotPath.replace(/'/g, "''")}'`);
  } finally {
    await staged.cleanup();
  }
  const checkDb = new Database(snapshotPath);
  const pathCount = Number((checkDb.prepare("SELECT COUNT(*) AS n FROM mastery_paths").get() as { n: number }).n);
  checkDb.close();
  if (pathCount !== 17) throw new Error(`Expected 17 mastery_paths in snapshot, found ${pathCount}`);
  log(`snapshot: ${snapshotPath} (${pathCount} paths)`);

  await copyFile(kbConfigPath, path.join(bundleDir, "kb_config.json"));
  const kbConfig = JSON.parse(await readFile(kbConfigPath, "utf8")) as {
    knowledge_bases: Record<string, KbConfigEntry>;
  };

  const kbs: BundleKb[] = [];
  const kbNames = Object.keys(kbConfig.knowledge_bases).sort();

  for (const kbName of kbNames) {
    const info = kbConfig.knowledge_bases[kbName]!;
    const embeddingModel = info.embedding_model ?? "cohere/embed-5-fast";
    const embeddingDim = Number(info.embedding_dim ?? 2048);
    const embeddingSignature = info.embedding_signature ?? "";
    if (!embeddingSignature) throw new Error(`KB ${kbName} has no embedding_signature`);

    const readyVersions = (info.index_versions ?? [])
      .filter((v) => v.ready && v.signature === embeddingSignature)
      .sort((a, b) => parseInt(b.version.split("-")[1] ?? "0", 10) - parseInt(a.version.split("-")[1] ?? "0", 10));
    const active = readyVersions[0];
    if (!active) throw new Error(`KB ${kbName} has no ready version matching signature ${embeddingSignature}`);
    const versionDir = path.join(kbRoot, kbName, active.version);
    const vstat = await stat(versionDir).catch(() => null);
    if (!vstat?.isDirectory()) throw new Error(`KB ${kbName} active version dir missing: ${versionDir}`);

    // ---- index_store → nodes_dict ----
    const indexStoreJson = JSON.parse(await readFile(path.join(versionDir, "index_store.json"), "utf8"));
    const store = decodeVectorStore(indexStoreJson);
    const nodesDict = store.nodes_dict!;
    const rowCount = Object.keys(nodesDict).length;

    // ---- FAISS IndexFlatIP binary: header + N*d float32 LE unit vectors ----
    const faissPath = path.join(versionDir, "default__vector_store.json");
    const faissBuf = await readFile(faissPath);
    const magic = faissBuf.subarray(0, 4).toString("ascii");
    if (magic !== "IxFI" && magic !== "IxFl") {
      throw new Error(`KB ${kbName}: unexpected vector store format (magic ${JSON.stringify(magic)}), expected FAISS IxFI`);
    }
    const d = faissBuf.readInt32LE(4);
    const ntotal = Number(faissBuf.readBigInt64LE(8));
    if (d !== embeddingDim) throw new Error(`KB ${kbName}: FAISS d=${d} != embedding_dim ${embeddingDim}`);
    if (ntotal !== rowCount) throw new Error(`KB ${kbName}: FAISS ntotal=${ntotal} != nodes_dict ${rowCount}`);
    const payloadBytes = ntotal * d * 4;
    const headerSize = faissBuf.length - payloadBytes;
    if (headerSize <= 0 || headerSize > 4096) throw new Error(`KB ${kbName}: unexpected FAISS header size ${headerSize}`);
    for (const key of ["0", String(Math.floor(ntotal / 2)), String(ntotal - 1)]) {
      if (!(key in nodesDict)) throw new Error(`KB ${kbName}: nodes_dict missing row ${key}`);
      const off = headerSize + Number(key) * d * 4;
      let sum = 0;
      for (let j = 0; j < d; j++) {
        const v = faissBuf.readFloatLE(off + j * 4);
        sum += v * v;
      }
      const norm = Math.sqrt(sum);
      if (!(Math.abs(norm - 1) <= 1e-3)) throw new Error(`KB ${kbName}: row ${key} L2 norm ${norm} is not ~1`);
    }
    const kbBundleDir = path.join(bundleDir, "kb", kbName);
    await mkdir(kbBundleDir, { recursive: true });
    const vectorsBuf = faissBuf.subarray(headerSize);
    await writeFile(path.join(kbBundleDir, "vectors.f32"), vectorsBuf);
    const vectorsSha = sha256Hex(vectorsBuf);

    // ---- docstore (data + ref_doc_info + metadata) ----
    const docstoreJson = JSON.parse(await readFile(path.join(versionDir, "docstore.json"), "utf8")) as Record<string, unknown>;
    const dataMap = (docstoreJson["docstore/data"] ?? docstoreJson["docstore"]) as Record<string, unknown> | undefined;
    if (!dataMap || typeof dataMap !== "object") throw new Error(`KB ${kbName}: docstore/data missing`);
    const docstoreCount = Object.keys(dataMap).length;
    if (docstoreCount !== rowCount) throw new Error(`KB ${kbName}: docstore data ${docstoreCount} != FAISS ${rowCount}`);
    const refInfo = (docstoreJson["docstore/ref_doc_info"] ?? {}) as Record<string, { node_ids?: string[]; metadata?: Record<string, unknown> }>;
    const docMeta = (docstoreJson["docstore/metadata"] ?? {}) as Record<string, { ref_doc_id?: string }>;

    const nodeToRef = new Map<string, { refDocId: string; index: number | null }>();
    for (const [refId, info] of Object.entries(refInfo)) {
      const ids = info.node_ids ?? [];
      ids.forEach((nid, index) => nodeToRef.set(nid, { refDocId: refId, index }));
    }
    for (const [nid, meta] of Object.entries(docMeta)) {
      if (!nodeToRef.has(nid) && meta.ref_doc_id) nodeToRef.set(nid, { refDocId: meta.ref_doc_id, index: null });
    }

    // ---- raw files into bundle (hardlink preferred) ----
    const rawSrcDir = path.join(kbRoot, kbName, "raw");
    const rawDestDir = path.join(kbBundleDir, "raw");
    await mkdir(rawDestDir, { recursive: true });
    const rawEntries = await readdir(rawSrcDir, { withFileTypes: true });
    const rawFiles: string[] = [];
    for (const entry of rawEntries) {
      if (!entry.isFile()) continue;
      const srcFile = path.join(rawSrcDir, entry.name);
      const st = await stat(srcFile);
      if (st.size === 0) throw new Error(`KB ${kbName}: raw file ${entry.name} is empty`);
      await linkOrCopy(srcFile, path.join(rawDestDir, entry.name));
      rawFiles.push(entry.name);
    }
    rawFiles.sort();
    const rawSet = new Set(rawFiles);

    // ---- stream chunks.jsonl in FAISS row order ----
    const chunksPath = path.join(kbBundleDir, "chunks.jsonl");
    const fh = await open(chunksPath, "w");
    const docs = new Map<string, BundleDocument & { needsOcrPagesSet: Set<string> }>();
    const fallbackChunkIndex = new Map<string, number>();
    let searchable = 0;
    let needsOcr = 0;
    let flushList: string[] = [];

    try {
      for (let i = 0; i < rowCount; i++) {
        const nodeKey = String(i);
        const nodeId = nodesDict[nodeKey];
        if (!nodeId) throw new Error(`KB ${kbName}: nodes_dict has no entry for row ${nodeKey}`);
        const rawEntry = dataMap[nodeId] as { __data__?: unknown } | unknown;
        let entry = rawEntry && typeof rawEntry === "object" && "__data__" in (rawEntry as object) ? (rawEntry as { __data__?: unknown }).__data__ : rawEntry;
        entry = deepDecode(entry) as Record<string, unknown> | undefined;
        if (!entry || typeof entry !== "object") throw new Error(`KB ${kbName}: docstore missing node ${nodeId}`);
        const node = entry as { text?: string; metadata?: Record<string, unknown> };
        const metadata = node.metadata ?? {};
        const fileName = String(metadata["file_name"] ?? (metadata["file_path"] ? path.basename(String(metadata["file_path"])) : "") ?? "");
        if (!fileName) throw new Error(`KB ${kbName}: node ${nodeId} has no file_name metadata`);
        if (!rawSet.has(fileName)) throw new Error(`KB ${kbName}: raw file missing for document ${fileName}`);

        const ref = nodeToRef.get(nodeId);
        let chunkIndex: number;
        if (ref && ref.index !== null) chunkIndex = ref.index;
        else {
          chunkIndex = fallbackChunkIndex.get(fileName) ?? 0;
          fallbackChunkIndex.set(fileName, chunkIndex + 1);
        }

        const pageIndexRaw = metadata["page_index"];
        const page_index = pageIndexRaw === null || pageIndexRaw === undefined ? null : Number(pageIndexRaw);
        const pageLabelRaw = metadata["page_label"];
        const page_label = pageLabelRaw === null || pageLabelRaw === undefined ? null : String(pageLabelRaw);
        const page_status: "searchable" | "needs_ocr" = metadata["page_status"] === "needs_ocr" ? "needs_ocr" : "searchable";
        if (page_status === "searchable") searchable++;
        else needsOcr++;
        const text = String(node.text ?? "");
        const source_digest = metadata["source_digest"] ? String(metadata["source_digest"]) : null;
        const parser_signature = metadata["parser_signature"] ? String(metadata["parser_signature"]) : null;
        const pageCount = metadata["page_count"] !== undefined && metadata["page_count"] !== null ? Number(metadata["page_count"]) : null;

        const line: ExtractedChunkLine = {
          legacy_node_id: nodeId,
          doc_id: deterministicDocId(kbName, fileName),
          file_name: fileName,
          chunk_index: chunkIndex,
          text,
          page_index,
          page_label,
          page_status,
          source_digest,
          parser_signature,
        };
        flushList.push(JSON.stringify(line).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029"));
        if (flushList.length >= 200) {
          await fh.write(flushList.join("\n") + "\n");
          flushList = [];
        }

        let doc = docs.get(fileName);
        if (!doc) {
          doc = {
            doc_id: deterministicDocId(kbName, fileName),
            file_name: fileName,
            format: detectFormatFromName(fileName),
            page_count: pageCount,
            needs_ocr_pages: 0,
            chunk_count: 0,
            source_digest,
            parser_signature,
            sha256: null,
            raw_bytes: 0,
            needsOcrPagesSet: new Set<string>(),
          };
          docs.set(fileName, doc);
        }
        doc.chunk_count++;
        if (pageCount !== null && (doc.page_count === null || pageCount > doc.page_count)) doc.page_count = pageCount;
        if (!doc.source_digest && source_digest) doc.source_digest = source_digest;
        if (!doc.parser_signature && parser_signature) doc.parser_signature = parser_signature;
        if (page_status === "needs_ocr") doc.needsOcrPagesSet.add(page_index !== null ? `p:${page_index}` : `c:${chunkIndex}`);
      }
      if (flushList.length > 0) await fh.write(flushList.join("\n") + "\n");
    } finally {
      await fh.close();
    }

    // Finalize document summaries (hash raw files)
    const documents: BundleDocument[] = [];
    for (const fileName of [...docs.keys()].sort()) {
      const doc = docs.get(fileName)!;
      const rawBytes = await readFile(path.join(rawDestDir, fileName));
      doc.sha256 = sha256Hex(rawBytes);
      doc.raw_bytes = rawBytes.length;
      doc.needs_ocr_pages = doc.needsOcrPagesSet.size;
      const { needsOcrPagesSet: _set, ...rest } = doc;
      documents.push(rest);
    }

    const kbSummary: BundleKb = {
      kb_name: kbName,
      active_version: active.version,
      embedding_model: embeddingModel,
      embedding_dim: embeddingDim,
      embedding_signature: embeddingSignature,
      chunk_count: rowCount,
      searchable_chunks: searchable,
      needs_ocr_chunks: needsOcr,
      documents,
      raw_files: rawFiles,
      vectors_sha256: vectorsSha,
    };
    kbs.push(kbSummary);
    log(`kb ${kbName}: ${active.version}  chunks=${rowCount} (searchable ${searchable}, needs_ocr ${needsOcr}) docs=${documents.length} raw=${rawFiles.length}`);
  }

  const totals = { kbs: kbs.length, chunks: kbs.reduce((sum, k) => sum + k.chunk_count, 0) };
  const baseManifest: BundleManifest = {
    created_at: new Date().toISOString(),
    importer_version: IMPORTER_VERSION,
    source_snapshot: "mastery_snapshot.sqlite",
    knowledge_bases: kbs,
    totals,
  };
  const bundleHash = sha256Hex(JSON.stringify({ knowledge_bases: kbs, totals }));
  const manifest: BundleManifest = { ...baseManifest, bundle_hash: bundleHash };
  await writeFile(path.join(bundleDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  log(`extract complete: ${totals.kbs} KBs, ${totals.chunks} chunks, bundle_hash=${bundleHash.slice(0, 16)}…`);
  return manifest;
}

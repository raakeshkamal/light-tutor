# LightTutor

TypeScript mastery tutor — pi-durable harness, one SQLite file, strict `config.yaml`, MCP.

## Quick start

```bash
bun install
cp config.example.yaml ~/light-tutor/config.yaml && chmod 600 ~/light-tutor/config.yaml
bun src/cli.ts serve --config ~/light-tutor/config.yaml    # MCP on http://127.0.0.1:8765/mcp
bun src/client/cli.ts --config ~/light-tutor/config.yaml   # terminal client
```

- **Config:** copy `config.example.yaml` → `~/light-tutor/config.yaml`, set `system.home` /
  `system.data_dir` and the OpenRouter key. `--config <path>` or `DEEPTUTOR_CONFIG` overrides
  the default `~/light-tutor/config.yaml`.
- **Build a KB:** `bun src/cli.ts --config ~/light-tutor/config.yaml kb build <kb> --files <files…>`
- **Migrate from DeepTutor (optional):** runbook + one-shot command in [`GUIDE.md`](GUIDE.md)
  (`tools/migrate/cli.ts all …` → extract → import → verify → finalize).
- **Tests / typecheck:** `bun test` · `bun x tsc --noEmit` (Bun 1.3.14 only — runtime and tools use `bun:sqlite`).

## Docs

- [`GUIDE.md`](GUIDE.md) — fresh-machine setup, DeepTutor migration, deploy/rollback, troubleshooting
- [`config.example.yaml`](config.example.yaml) — the single config template

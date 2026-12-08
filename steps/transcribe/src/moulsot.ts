import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runBin } from "../../../core/src/index.ts";
import type { PickedProvider, Word } from "../../../core/src/index.ts";
import { buildSegments } from "./whisper-cpp.ts";
import type { Segment } from "./whisper-cpp.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "..", "scripts", "moulsot_cli.py");
const round3 = (n: number): number => Math.round(n * 1000) / 1000;

type MoulsotJson = {
  language?: string;
  text?: string;
  words?: { w?: string; start?: number; end?: number }[];
};

export function resolveMoulsotPython(env: Record<string, string | undefined>): string {
  if (env.MOULSOT_PYTHON) return env.MOULSOT_PYTHON;
  const home = env.HOME || homedir();
  const def = join(home, ".local", "share", "moulsot-venv", "bin", "python");
  if (existsSync(def)) return def;
  throw new Error(
    "moulsot needs MOULSOT_PYTHON (or ~/.local/share/moulsot-venv/bin/python with qwen-asr installed)",
  );
}

export function parseMoulsotJson(json: unknown): { language: string; words: Word[]; segments: Segment[] } {
  const data = json as MoulsotJson;
  if (!data || !Array.isArray(data.words)) throw new Error("moulsot JSON has no words array");
  const words: Word[] = [];
  for (const item of data.words) {
    const w = String(item?.w ?? "").trim();
    if (!w || typeof item.start !== "number" || typeof item.end !== "number") continue;
    words.push({ w, start: round3(item.start), end: round3(Math.max(item.start, item.end)) });
  }
  return {
    language: data.language || "ar",
    words,
    segments: buildSegments(words),
  };
}

export async function transcribeMoulsot(
  p: PickedProvider,
  wavPath: string,
  opts: {
    language?: string;
    prompt?: string;
    env: Record<string, string | undefined>;
    workDir: string;
    timeoutMs?: number;
  },
): Promise<{ language: string; words: Word[]; segments: Segment[] }> {
  const py = resolveMoulsotPython(opts.env);
  const outPath = join(opts.workDir, `moulsot-${process.pid}-${Date.now()}.json`);
  const args = [
    SCRIPT,
    "--audio", wavPath,
    "--out", outPath,
    "--model", opts.env.MOULSOT_MODEL || p.model || "atlasia/moulsot.v0.3",
    "--language", opts.language ?? "Arabic",
  ];
  if (opts.env.MOULSOT_ALIGNER) args.push("--aligner", opts.env.MOULSOT_ALIGNER);
  if (opts.prompt) args.push("--context", opts.prompt);
  try {
    await runBin(py, args, opts.timeoutMs ?? 1_800_000);
    const json = JSON.parse(await readFile(outPath, "utf8")) as MoulsotJson;
    return parseMoulsotJson(json);
  } finally {
    await rm(outPath, { force: true });
  }
}

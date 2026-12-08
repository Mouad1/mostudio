import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { parseMoulsotJson, resolveMoulsotPython, transcribeMoulsot } from "../src/moulsot.ts";
import type { PickedProvider } from "../../../core/src/index.ts";

let tmp: string;
before(async () => {
  tmp = await mkdtemp(join(tmpdir(), "mostudio-moulsot-"));
});
after(async () => {
  await rm(tmp, { recursive: true, force: true });
});

test("parseMoulsotJson parses words and builds segments", () => {
  const out = parseMoulsotJson({
    language: "Arabic",
    words: [
      { w: "إلا", start: 0.2, end: 0.5 },
      { w: "la", start: 0.55, end: 0.7 },
      { w: "boîte", start: 0.72, end: 1.05 },
      { w: "Gmail", start: 2.1, end: 2.6 },
    ],
  });
  assert.equal(out.language, "Arabic");
  assert.equal(out.words.length, 4);
  assert.equal(out.segments.length, 2);
  assert.equal(out.segments[0]?.text, "إلا la boîte");
  assert.equal(out.segments[1]?.text, "Gmail");
});

test("resolveMoulsotPython errors clearly when missing", () => {
  assert.throws(
    () => resolveMoulsotPython({ HOME: join(tmp, "empty-home") }),
    /MOULSOT_PYTHON/,
  );
});

test("transcribeMoulsot invokes configured python with audio, model, and context", async () => {
  const fakePy = join(tmp, "fake-moulsot-py");
  const argsFile = join(tmp, "seen-args.txt");
  await writeFile(
    fakePy,
    `#!/usr/bin/env bash
printf '%s\\n' "$@" > "${argsFile}"
out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--out" ]; then out="$2"; shift 2; else shift; fi
done
printf '{"language":"Arabic","words":[{"w":"سلام","start":0.1,"end":0.6}]}' > "$out"
`,
    "utf8",
  );
  await chmod(fakePy, 0o755);
  const work = join(tmp, "work");
  await mkdir(work, { recursive: true });
  const provider: PickedProvider = {
    id: "moulsot",
    kind: "local",
    model: "atlasia/moulsot.v0.3",
  };
  const res = await transcribeMoulsot(provider, join(tmp, "clip.wav"), {
    language: "ar",
    prompt: "Gmail Inbox Zero",
    env: { MOULSOT_PYTHON: fakePy },
    workDir: work,
  });
  assert.equal(res.words.length, 1);
  assert.equal(res.words[0]?.w, "سلام");
});

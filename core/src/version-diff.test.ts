import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertNoSecrets,
  findSecretPatterns,
  mapTimeBackward,
  mapTimeForward,
  parseChangeSpec,
  projectChanges,
  stepTimeBackward,
  stepTimeForward,
  type VersionSnapshot,
} from "./version-diff.ts";

describe("parseChangeSpec", () => {
  it("parses typed spans, moments, qualifiers, cuts, and whole-video changes", () => {
    assert.deepEqual(parseChangeSpec("0:04-0:09 video assets/broll.mp4: new city b-roll"), {
      form: "span",
      from: 4,
      to: 9,
      kind: "video",
      src: "assets/broll.mp4",
      text: "new city b-roll",
    });

    assert.deepEqual(parseChangeSpec("0:12-0:15 added graphics src/Logo.tsx: end card"), {
      form: "span",
      from: 12,
      to: 15,
      qualifier: "added",
      kind: "graphics",
      src: "src/Logo.tsx",
      text: "end card",
    });

    assert.deepEqual(parseChangeSpec("1:05.5 retimed captions: tightened pacing"), {
      form: "span",
      from: 65.5,
      to: 65.5,
      qualifier: "retimed",
      kind: "captions",
      text: "tightened pacing",
    });

    assert.deepEqual(parseChangeSpec("cut 0:03.4 3.4s removed long breath"), {
      form: "cut",
      at: 3.4,
      removed: 3.4,
      text: "removed long breath",
    });

    assert.deepEqual(parseChangeSpec("music assets/bed.mp3: lowered by 20%"), {
      form: "whole",
      kind: "music",
      src: "assets/bed.mp3",
      text: "lowered by 20%",
    });
  });

  it("rejects empty specs, backward spans, and invalid cuts", () => {
    assert.throws(() => parseChangeSpec("   "), /empty/);
    assert.throws(() => parseChangeSpec("0:10-0:04 text: reversed"), /backward/);
    assert.throws(() => parseChangeSpec("cut 0:05 0s zero cut"), /> 0/);
    assert.throws(() => parseChangeSpec("cut 0:05 bad text"), /malformed/);
  });
});

describe("cut-aware timeline mapping", () => {
  const v1: VersionSnapshot = {
    id: "v1",
    title: "Initial rough cut",
    prompts: ["cut silences"],
    savedAt: "2026-12-07T10:00:00Z",
    changes: [],
  };
  const v2: VersionSnapshot = {
    id: "v2",
    title: "Cut 4s intro stumble, add title at 6s",
    prompts: ["cut the stumble at 2s and add a title"],
    savedAt: "2026-12-07T10:05:00Z",
    changes: [
      parseChangeSpec("cut 0:02 4s removed intro stumble"),
      parseChangeSpec("0:06-0:10 text src/Title.tsx: Inbox Zero"),
    ],
  };
  const v3: VersionSnapshot = {
    id: "v3",
    title: "Cut 2s at 8s",
    prompts: ["trim pause at 8s"],
    savedAt: "2026-12-07T10:10:00Z",
    changes: [
      parseChangeSpec("cut 0:08 2s removed mid pause"),
      parseChangeSpec("music assets/bg.mp3: quieter under speech"),
    ],
  };
  const versions = [v1, v2, v3];

  it("maps single-step backward and forward accurately", () => {
    assert.equal(stepTimeBackward(v2, 1.5), 1.5);
    assert.equal(stepTimeBackward(v2, 2.0), 6.0);
    assert.equal(stepTimeBackward(v2, 10.0), 14.0);

    assert.equal(stepTimeForward(v2, 1.5), 1.5);
    assert.equal(stepTimeForward(v2, 3.0), null); // inside the [2, 6) cut
    assert.equal(stepTimeForward(v2, 6.0), 2.0);
    assert.equal(stepTimeForward(v2, 14.0), 10.0);
  });

  it("maps timestamps across multiple versions with cumulative cuts", () => {
    // 10s in v3 -> +2s (v3 cut at 8s) = 12s in v2 -> +4s (v2 cut at 2s) = 16s in v1
    assert.equal(mapTimeBackward(versions, "v3", "v1", 10), 16);
    assert.equal(mapTimeForward(versions, "v1", "v3", 16), 10);
    // Moment 13s in v1 -> 9s in v2 -> cut by v3 (which removed [8, 10) of v2)
    assert.equal(mapTimeForward(versions, "v1", "v3", 13), null);
  });

  it("projects changes from base to head and flags later-removed moments", () => {
    const projected = projectChanges(versions, "v1", "v3");
    assert.equal(projected.length, 4);
    // v2's cut at 2s survives at 2s in v3
    assert.equal(projected[0]!.form, "cut");
    assert.equal(projected[0]!.from, 2);
    assert.equal(projected[0]!.gone, false);
    // v2's 6-10s title: 6s stays 6s, 10s becomes 8s (since [8, 10) was cut in v3)
    assert.equal(projected[1]!.form, "span");
    assert.equal(projected[1]!.from, 6);
    assert.equal(projected[1]!.to, 8);
    assert.equal(projected[1]!.gone, false);
    // v3's whole-video music change
    assert.equal(projected[3]!.form, "whole");
    assert.equal(projected[3]!.kind, "music");

    // If a v4 cuts [5, 9) in v3, v2's 6-8s title becomes gone
    const v4: VersionSnapshot = {
      id: "v4",
      title: "Cut title section",
      prompts: ["drop the title beat"],
      savedAt: "2026-12-07T10:15:00Z",
      changes: [parseChangeSpec("cut 0:05 4s removed title beat")],
    };
    const afterCut = projectChanges([...versions, v4], "v1", "v4");
    const titleChange = afterCut.find((c) => c.text === "Inbox Zero");
    assert.equal(titleChange?.gone, true);
  });
});

describe("secret guard for saved prompts and change notes", () => {
  it("allows normal prompts and refuses credential-like strings", () => {
    assert.deepEqual(findSecretPatterns("Make the intro 2s tighter and lower music"), []);
    assert.doesNotThrow(() => assertNoSecrets(["Tighten intro", "0:04-0:09 text: Inbox Zero"]));

    assert.throws(
      () => assertNoSecrets(["use sk-ant-api03-1234567890abcdef1234567890 to call Claude"]),
      /potential credentials/,
    );
    assert.throws(
      () => assertNoSecrets(["api_key=supersecretvalue123456"]),
      /potential credentials/,
    );
  });
});

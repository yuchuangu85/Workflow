import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runProcess } from "../src/io.mjs";
import { registerFiles, validateAnalysis } from "../src/evidence.mjs";
import { sampleVideo } from "../src/video.mjs";

test("real ffmpeg generates local sample frames bound to the input movie", { skip: process.env.JIRA_AGENT_REAL_FFMPEG !== "1" }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jira-real-video-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const movie = path.join(root, "fixture.mp4");
  await runProcess("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64:d=2", "-c:v", "mpeg4", movie], { timeoutMs: 15_000 });
  const limits = { maxFileBytes: 1024 * 1024, maxTotalBytes: 4 * 1024 * 1024, timeoutMs: 15_000 };
  const artifacts = await registerFiles(root, [{ path: movie, kind: "video" }], limits);
  const frames = await sampleVideo({ limits, videoPreprocessing: { ffmpeg: "ffmpeg", intervalSeconds: 0.5, maxFrames: 3 } }, artifacts, root);
  assert.equal(frames.length, 3);
  assert.equal(frames[0].sourceVideo, movie);
  assert.equal(frames[1].seconds, 0.5);
  assert.ok(frames.every(frame => frame.sha256.length === 64 && frame.bytes > 0));
  const result = { summary: "Fixture red frame", hypotheses: [], videoEvidence: [{ videoPath: movie, framePath: frames[0].path, seconds: 0, observation: "Synthetic red image" }], limitations: ["Not a real bug recording"] };
  await validateAnalysis(result, [...artifacts, ...frames], root, limits, { video: true });
  result.videoEvidence[0].seconds = 100;
  await assert.rejects(validateAnalysis(result, [...artifacts, ...frames], root, limits, { video: true }), /时间戳/);
});

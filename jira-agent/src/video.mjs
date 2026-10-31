import fs from "node:fs";
import path from "node:path";
import { directory, requireValue, runProcess } from "./io.mjs";
import { registerFiles } from "./evidence.mjs";

/** Optional explicit local dependency; never install ffmpeg or pretend Read decodes a movie. */
export async function sampleVideo(config, artifacts, runDir, signal) {
  const videos = artifacts.filter(file => file.kind === "video");
  if (!videos.length || !config.videoPreprocessing) return [];
  const { ffmpeg = "ffmpeg", intervalSeconds = 5, maxFrames = 24 } = config.videoPreprocessing;
  requireValue(Number.isFinite(intervalSeconds) && intervalSeconds > 0 && Number.isSafeInteger(maxFrames) && maxFrames >= 1 && maxFrames <= 120, "视频采样参数无效");
  const frames = [];
  for (const [index, video] of videos.entries()) {
    const output = directory(path.join(runDir, "frames", String(index)), { create: true });
    await runProcess(ffmpeg, ["-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-i", video.path, "-vf", `fps=1/${intervalSeconds},scale=1280:-2`, "-frames:v", String(maxFrames), "-f", "image2", path.join(output, "frame-%03d.png")], { cwd: runDir, signal, timeoutMs: config.limits.timeoutMs });
    const filenames = fs.readdirSync(output).filter(file => /^frame-\d{3}\.png$/.test(file)).sort();
    requireValue(filenames.length > 0 && filenames.length <= maxFrames, "视频没有解出实际帧");
    const registered = await registerFiles(runDir, filenames.map(file => ({ path: path.join(output, file) })), config.limits, "frame");
    frames.push(...registered.map((frame, frameIndex) => ({ ...frame, sourceVideo: video.path, seconds: frameIndex * intervalSeconds, timing: "approximate_fps_sample" })));
  }
  return frames;
}

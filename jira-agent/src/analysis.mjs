import { artifactRefs, validateAnalysis, validateInspection, verifyFiles } from "./evidence.mjs";
import { requireValue } from "./evidence-io.mjs";
import { crashContext } from "./crash.mjs";

// Starts only after the caller registered evidence. This layer has no business state, downloads or writes.
export async function analyzeRegisteredEvidence(state, { call, prepareBuilds, resolveSource, assertRole, limits }) {
  const inspection = await call("inspect", {});
  await verifyFiles(state.artifacts);
  await validateInspection(inspection, state.artifacts);
  state.inspection = inspection;
  await prepareBuilds(inspection);
  const sourceContext = await resolveSource();
  for (const role of [...new Set(inspection.categories), ...(inspection.videoPaths.length ? ["video"] : [])]) {
    assertRole(role);
    const context = role === "crash" ? await crashContext(state.artifacts) : undefined;
    const result = await call(role, { inspection, previousAnalyses: state.analyses, sourceRoot: sourceContext?.root, source: sourceContext, crashContext: context });
    state.artifacts.push(...await validateAnalysis(result, state.artifacts, state.runDir, limits, { video: role === "video" }));
    await verifyFiles(state.artifacts);
    state.analyses.push({ role, result });
  }
  requireValue(state.analyses.some(item => item.result.hypotheses.length > 0 || item.result.videoEvidence.length > 0), "没有得到任何有依据的问题分析");
  state.reconstruction = await call("reconstruct", { analyses: state.analyses, inspection });
  const refs = artifactRefs(state.analyses);
  requireValue(state.reconstruction.scenario.timeline.length > 0, "场景没有证据时间线");
  for (const event of state.reconstruction.scenario.timeline) requireValue(event.evidenceRefs.length > 0 && event.evidenceRefs.every(ref => refs.has(ref)), "场景时间线引用未核验的证据");
  // An observed video scene is not a reproduced bug on a controlled device.
  if (state.reconstruction.reproduction.status === "observed") {
    state.reconstruction.reproduction.status = "hypothesis";
    state.reconstruction.reproduction.limitations.push("场景可能已在证据中观测，但本运行未证明真实设备复现，复现模型仍为待验证假设");
  }
  state.analysisSource = sourceContext;
  await verifyFiles(state.artifacts);
}

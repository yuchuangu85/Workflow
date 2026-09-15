import type { EvaluationReport } from "./types";

export function renderHtmlReport(report: EvaluationReport): string {
  const title = `${report.suite} evaluation - ${report.dataset.name ?? report.dataset.layer}`;
  const metricRows = Object.entries(report.metrics)
    .map(([name, value]) => `<tr><th>${escapeHtml(name)}</th><td>${formatMetric(value)}</td></tr>`)
    .join("");
  const failureRows = report.failures.length
    ? report.failures
        .map(
          (failure) =>
            `<tr><td>${escapeHtml(failure.sampleId)}</td><td>${escapeHtml(failure.reason)}</td><td><pre>${escapeHtml(JSON.stringify(failure.details ?? {}, null, 2))}</pre></td></tr>`,
        )
        .join("")
    : '<tr><td colspan="3">None</td></tr>';
  const matrix = report.confusionMatrix
    ? `<h2>Confusion matrix</h2><pre>${escapeHtml(JSON.stringify(report.confusionMatrix, null, 2))}</pre>`
    : "";
  const trend = report.trend
    ? `<h2>Trend vs ${escapeHtml(report.trend.baselineDatasetVersion)}</h2><pre>${escapeHtml(JSON.stringify(report.trend.metricDeltas, null, 2))}</pre>`
    : "";
  const gate = report.gate
    ? `<h2>Gate: ${report.gate.passed ? "PASS" : "FAIL"}</h2><pre>${escapeHtml(JSON.stringify(report.gate, null, 2))}</pre>`
    : "";
  const datasetProvenance = report.dataset.provenance
    ? `<h2>Dataset provenance</h2><pre>${escapeHtml(JSON.stringify(report.dataset.provenance, null, 2))}</pre>`
    : "";
  const provenance = report.provenance
    ? `<h2>Provenance</h2><pre>${escapeHtml(JSON.stringify(report.provenance, null, 2))}</pre>`
    : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font:14px system-ui,sans-serif;max-width:1100px;margin:2rem auto;padding:0 1rem;color:#17202a}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ccd1d1;padding:.5rem;text-align:left;vertical-align:top}pre{white-space:pre-wrap;overflow-wrap:anywhere}.pass{color:#18794e}.fail{color:#b42318}</style></head>
<body><h1>${escapeHtml(title)}</h1><p>Dataset ${escapeHtml(report.dataset.datasetVersion)} · ${report.dataset.sampleCount} samples · generated ${escapeHtml(report.generatedAt)}</p><h2>Metrics</h2><table><tbody>${metricRows}</tbody></table>${gate}${datasetProvenance}${provenance}${trend}${matrix}<h2>Failures (${report.failures.length})</h2><table><thead><tr><th>Sample</th><th>Reason</th><th>Details</th></tr></thead><tbody>${failureRows}</tbody></table></body></html>
`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character] ?? character;
  });
}

function formatMetric(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

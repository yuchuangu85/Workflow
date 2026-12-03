import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { JiraDownloadSkill } from "../src/jira-download-skill";

const body = `import os, sys, json
r = json.load(sys.stdin)
assert r['protocol'] == 'jira-agent.skill.v1' and r['role'] == 'download'
assert len(sys.argv) == 1
assert os.environ['JIRA_TOKEN'] == 'fixture-secret'
assert 'WORKFLOW_TEST_SECRET' not in os.environ
p = os.path.join(r['outputDir'], 'device.log')
with open(p, 'xb') as f: f.write(b'ok')
print('jira-agent.progress '+json.dumps({'stage':'downloading','filesCompleted':1,'totalFiles':1,'bytesDownloaded':2,'totalBytes':2}), file=sys.stderr, flush=True)
print(json.dumps({'ticket':{'key':r['ticketKey']}, 'files':[{'path':p,'kind':'log','attachmentId':'1'}], 'unavailable':[]}))
`;
function setup(source = body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-canonical-skill-"));
  const resources = path.join(root, "skill"); fs.mkdirSync(path.join(resources, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(resources, "SKILL.md"), "canonical fixture instructions");
  fs.writeFileSync(path.join(resources, "scripts/jira_log_downloader.py"), source);
  const manifest = Object.fromEntries(["SKILL.md", "scripts/jira_log_downloader.py"].map((p) => [p, createHash("sha256").update(fs.readFileSync(path.join(resources, p))).digest("hex")]));
  fs.writeFileSync(path.join(resources, "manifest.json"), JSON.stringify(manifest));
  const credentials = vi.fn(async () => ({ baseUrl: "https://jira.fixture.invalid/", token: "fixture-secret" }));
  const skill = new JiraDownloadSkill({ skillDirectory: resources, artifactRoot: path.join(root, "artifacts"), downloadRoot: () => path.join(root, "logs"), credentials, jira: () => ({ listAttachments: async () => [] }) });
  return { skill, root, credentials, resources };
}
const input = { ticketKey: "MX-1", attachments: [{ attachmentId: "1", filename: "device.log", sizeBytes: 2 }] };
describe("canonical jira-agent download Skill bridge", () => {
  it("runs JSON mode once, env-only credentials, real file checks and streamed safe progress", async () => {
    const { skill } = setup(); const progress = vi.fn();
    process.env.WORKFLOW_TEST_SECRET = "must-not-be-inherited";
    try {
      const result = await skill.download({ ...input, onProgress: progress });
      expect(result.files).toHaveLength(1);
      expect(fs.readFileSync(result.files[0]!, "utf8")).toBe("ok");
      expect(result.unavailable).toEqual([]);
      expect(progress).toHaveBeenCalledWith({ stage: "downloading", filesCompleted: 1, totalFiles: 1, bytesDownloaded: 2, totalBytes: 2 });
    } finally { delete process.env.WORKFLOW_TEST_SECRET; }
  });
  it("executes the packaged canonical Python JSON entrypoint with offline HTTP fixtures", async () => {
    const canonical = path.resolve("resources/jira-agent-skills/jira-log-downloader/scripts/jira_log_downloader.py");
    const wrapper = `import importlib.util, io, json, sys
spec = importlib.util.spec_from_file_location('canonical_download_skill', ${JSON.stringify(canonical)})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
class Response:
    status = 200
    def __init__(self, data):
        self.body = io.BytesIO(data)
        self.headers = {'content-length': str(len(data))}
    def read(self, size): return self.body.read(size)
    def close(self): self.body.close()
def fetch(url, headers, timeout):
    if '?fields=' in url:
        return Response(json.dumps({'key':'MX-1','fields':{'summary':'Offline fixture','description':'','attachment':[{'id':'1','filename':'device.log','size':2,'content':'https://jira.fixture.invalid/rest/api/2/attachment/content/1'}]}}).encode())
    assert url == 'https://jira.fixture.invalid/rest/api/2/attachment/content/1'
    return Response(b'ok')
module._skill_fetch = fetch
sys.exit(module.skill_main())
`;
    const { skill } = setup(wrapper);
    const progress = vi.fn();
    const result = await skill.download({ ...input, onProgress: progress });
    expect(result.files).toHaveLength(1);
    expect(fs.readFileSync(result.files[0]!, "utf8")).toBe("ok");
    expect(progress.mock.calls.some(([event]) => event.stage === "completed" && event.bytesDownloaded === 2)).toBe(true);
    expect(result.unavailable).toEqual([]);
  });

  it("does not invoke changed or missing Skill resources or fall back", async () => {
    const { skill, resources, credentials } = setup();
    fs.appendFileSync(path.join(resources, "scripts/jira_log_downloader.py"), "# altered");
    await expect(skill.download(input)).rejects.toThrow(/校验失败/);
    expect(credentials).not.toHaveBeenCalled();
  });
  it("fails closed on bad ticket identity and path or file-size receipts", async () => {
    const wrongTicket = setup(body.replace("{'key':r['ticketKey']}", "{'key':'OTHER-1'}"));
    await expect(wrongTicket.skill.download(input)).rejects.toThrow(/回执无效/);
    const wrongSize = setup();
    await expect(wrongSize.skill.download({ ...input, attachments: [{ ...input.attachments[0]!, sizeBytes: 3 }] })).rejects.toThrow(/核验失败/);
  });
  it("reports incomplete receipts rather than converting exit zero into success", async () => {
    const incomplete = setup(`import json, sys
r=json.load(sys.stdin)
print(json.dumps({'ticket':{'key':r['ticketKey']},'files':[],'unavailable':[{'name':'device.log','reason':'unavailable'}]}))`);
    const result = await incomplete.skill.download(input);
    expect(result.files).toEqual([]); expect(result.unavailable).toHaveLength(1);
  });
  it("abort before execution never starts the child or resolves credentials", async () => {
    const { skill, credentials } = setup(); const abort = new AbortController(); abort.abort();
    await expect(skill.download({ ...input, signal: abort.signal })).rejects.toMatchObject({ code: "E_ABORTED" });
    expect(credentials).not.toHaveBeenCalled();
  });
  it("stops instead of silently swallowing a revoked progress observer", async () => {
    const { skill } = setup();
    await expect(skill.download({ ...input, onProgress: () => { throw new Error("authorization revoked"); } })).rejects.toThrow(/状态处理失败/);
  });

  it("uses fresh inventory provider on every call", async () => {
    let available = false;
    const list = vi.fn(async () => []);
    const skill = new JiraDownloadSkill({ credentials: async () => ({ baseUrl: "https://example.invalid", token: "test" }), jira: () => available ? { listAttachments: list } : undefined, downloadRoot: () => os.tmpdir() });
    await expect(skill.inventory("MX-1")).rejects.toThrow(/配置 Jira/);
    available = true; await expect(skill.inventory("MX-1")).resolves.toEqual([]); expect(list).toHaveBeenCalledOnce();
  });
});

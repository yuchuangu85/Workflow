/// <reference lib="dom" />
import { mainMenu, openMainNavigation } from "./main-navigation";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { _electron as electron } from "playwright";

// Full offline fixture: real canonical Python adapter, real task gates and renderer.
// No real credentials, Jira requests, downloads or OS folder windows are used.
const root = path.resolve(process.cwd(), "../..");
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-skill-download-smoke-"));
const home = path.join(fixture, "home");
const downloadRoot = path.join(fixture, "configured-downloads");
const resources = path.join(fixture, "fixture-skill");
fs.mkdirSync(home); fs.mkdirSync(downloadRoot); fs.mkdirSync(path.join(resources, "scripts"), { recursive: true });
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ version: 1, workspace: { downloads: { root: downloadRoot } } }));
fs.writeFileSync(path.join(home, "mcp-servers.json"), JSON.stringify({ version: 1, servers: [] }));
const size = 2 * 1024 * 1024;
const canonical = path.join(root, "packages/app-main/resources/jira-agent-skills/jira-log-downloader/scripts/jira_log_downloader.py");
const wrapper = `import importlib.util, io, json, sys, time
spec=importlib.util.spec_from_file_location('canonical_download', ${JSON.stringify(canonical)})
m=importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
class Response:
    status=200
    def __init__(self, data, delay=0):
        self.body=io.BytesIO(data)
        self.headers={'content-length':str(len(data))}
        self.delay=delay
    def read(self,size):
        time.sleep(self.delay)
        return self.body.read(size)
    def close(self): self.body.close()
def fetch(url, headers, timeout):
    if '?fields=' in url:
        return Response(json.dumps({'key':'SMOKE-1','fields':{'summary':'Offline download','description':'','attachment':[{'id':'one','filename':'device.log','size':${size},'content':'https://jira.fixture.invalid/rest/attachment/one'}]}}).encode())
    assert url=='https://jira.fixture.invalid/rest/attachment/one'
    return Response(b'x'*${size},0.05)
m._skill_fetch=fetch
sys.exit(m.skill_main())
`;
fs.writeFileSync(path.join(resources, "SKILL.md"), "Offline fixture delegates to the real packaged canonical Skill.");
fs.writeFileSync(path.join(resources, "scripts/jira_log_downloader.py"), wrapper);
fs.writeFileSync(path.join(resources, "manifest.json"), JSON.stringify(Object.fromEntries(["SKILL.md", "scripts/jira_log_downloader.py"].map((p) => [p, createHash("sha256").update(fs.readFileSync(path.join(resources, p))).digest("hex")]))));
const entry = path.join(fixture, "main.cjs");
fs.writeFileSync(entry, `
const {shell}=require('electron');
globalThis.openedLogFolders=[];
shell.openPath=async(directory)=>{globalThis.openedLogFolders.push(directory);return ''};
const root=${JSON.stringify(root)};
const path=require('node:path');
const skill=require(path.join(root,'packages/app-main/dist/jira-download-skill.js'));
const Actual=skill.JiraDownloadSkill;
const attachment={id:'one',filename:'device.log',size:${size},mimeType:'text/plain',created:'2026-11-24'};
skill.JiraDownloadSkill=class extends Actual{constructor(options){super({...options,skillDirectory:${JSON.stringify(resources)},credentials:async()=>({baseUrl:'https://jira.fixture.invalid/',token:'offline-token'}),jira:()=>({listAttachments:async()=>[attachment]})})}};
const handlers=require(path.join(root,'packages/app-main/dist/handlers.js'));
const register=handlers.registerIpcHandlers;
const ticket={key:'SMOKE-1',title:'Offline canonical download smoke',status:'Open',type:'Bug',priority:null,assignee:null,reporter:null,project:'SMOKE',components:[],labels:[],fixVersions:[],affectsVersions:[],descriptionMd:'Offline fixture',environment:null,url:'',createdAt:'2026-11-24',updatedAt:'2026-11-24'};
handlers.registerIpcHandlers=(port,broadcast,options)=>register(port,broadcast,{...options,background:false,jiraMcpSource:{getIssue:async()=>ticket,searchPage:async()=>({issues:[ticket],total:1,startAt:0,isLast:true}),search:async()=>[ticket],searchNaturalLanguage:async()=>[ticket]}});
require(path.join(root,'packages/app-main/dist/main.js'));
`);
const env: Record<string, string> = { MX_AGENT_HOME: home };
for (const [key, value] of Object.entries(process.env)) if (typeof value === "string" && key !== "MX_AGENT_HOME") env[key] = value;
delete env.MX_WEB_URL; delete env.ELECTRON_RUN_AS_NODE;

async function run(): Promise<void> {
  const app = await electron.launch({ args: [entry], cwd: root, env, timeout: 30_000 });
  try {
    const page = await app.firstWindow();
    await mainMenu(page).waitFor();
    const created = await page.evaluate(() => (window as unknown as { mxBridge: { invoke(name: string, value: unknown): Promise<{ ok: boolean; data: { taskId: string } }> } }).mxBridge.invoke("task.create", { key: "SMOKE-1" }));
    assert.equal(created.ok, true);
    await (await openMainNavigation(page)).getByRole("button", { name: "任务中心", exact: true }).click();
    await page.getByRole("row").filter({ hasText: "SMOKE-1" }).getByRole("button", { name: "查看", exact: true }).click();
    await page.getByRole("button", { name: "下载日志并分析", exact: true }).click();
    const feedback = page.getByRole("status", { name: "日志下载 Agent", exact: true });
    await feedback.getByText("正在下载日志", { exact: true }).waitFor({ timeout: 15_000 });
    await feedback.getByText("下载完成", { exact: true }).waitFor({ timeout: 30_000 });
    assert.ok((await feedback.innerText()).includes("jira-log-downloader"));
    const location = await feedback.locator("code").innerText();
    assert.ok(path.relative(downloadRoot, location).startsWith("SMOKE-1" + path.sep));
    assert.equal(fs.statSync(path.join(location, "one--device.log")).size, size);
    await feedback.getByRole("button", { name: "打开日志文件夹", exact: true }).click();
    assert.deepEqual(await app.evaluate(() => (globalThis as unknown as { openedLogFolders: string[] }).openedLogFolders), [fs.realpathSync(location)]);
    const checkpoint = await page.evaluate((taskId) => (window as unknown as { mxBridge: { invoke(name: string, value: unknown): Promise<{ ok: boolean; data: { pending: { gate: string }; output: { logAgent: { status: string } } } }> } }).mxBridge.invoke("task.get", { taskId }), created.data.taskId);
    assert.equal(checkpoint.data.pending.gate, "LOG_ANALYSIS");
    assert.equal(checkpoint.data.output.logAgent.status, "completed");
    await page.screenshot({ path: path.join(fixture, "download-completed.png") });
    console.log("PASS offline Electron: canonical Python Skill -> real task progress -> saved log path -> authorized open-folder bridge; analysis gate retained");
    console.log("Evidence directory:", fixture);
  } finally { await app.close(); }
}
void run().catch((error: unknown) => { console.error(error); process.exitCode = 1; });

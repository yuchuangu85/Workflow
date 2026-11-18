import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TypedError, type AgentRequest, type FixSnapshot } from "@jira/shared-ipc";
import { AgentRunService } from "../src/agent-run-service";
import { activeJiraFixProfile, type JiraFixModelFactory, JiraFixService, createJiraFixAdapter, jiraFixDefinition, jiraFixProfile, type JiraFixEvidenceLoader } from "../src/jira-fix-service";

const actor = {id: "test-local-user", capabilities: ["read", "control"], human: false};
const approve = {...actor, capabilities:["read","approve"]};
const read = { ...actor, capabilities: ["read"] };
const fix = {ticketKey: "MX-42", commandId: "fixture-42"};
const text = "FATAL EXCEPTION: main\njava.lang.IllegalStateException: private-customer-payload\n    at com.example.Main.open(Main.java:42)\n";
const sha256 = createHash("sha256").update(text).digest("hex");
const source = {ticket:{key:"MX-42",title:"fixture",description:""}, evidence:[{id:"file42",text,sha256}]};

describe("M1 managed Jira analysis", () => {
  let root: string;
  let agents: AgentRunService;
  let service: JiraFixService;
  function open(loadEvidence: JiraFixEvidenceLoader, model?: JiraFixModelFactory, confirm?: ConstructorParameters<typeof JiraFixService>[2], file = path.join(root,"agent.sqlite")) {
    const adapter = createJiraFixAdapter({loadEvidence, model, workRoot:path.join(root,"stage")});
    agents = new AgentRunService({file, adapters:[adapter], authorize: () => ({profile:activeJiraFixProfile(model), capabilities:["read"]})});
    service = new JiraFixService(agents,model,confirm);
  }
  async function pending(task:{taskId:string}, kind:"input"|"permission", reader=actor) {
    for (let n=0; n<200; n++) {
      const snapshot = service.snapshot(task,reader);
      if (snapshot.pending?.kind === kind) return snapshot;
      await new Promise(r=>setTimeout(r,5));
    }
    throw new Error("Expected pending "+kind);
  }
  const reply = (snapshot:FixSnapshot, decision=true, commandId="reply-key") => ({
    taskId:snapshot.taskId, commandId, expectedRevision:snapshot.revision, requestId:snapshot.pending!.requestId,
    requestRevision:snapshot.pending!.revision,intentHash:snapshot.pending!.intentHash,decision
  });
  beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fix-host-"))); });
  afterEach(async () => { await agents?.close(); fs.rmSync(root,{recursive:true,force:true}); });
  it("accepts once and replays one ordered event history and report from the real shared analysis", async () => {
    const load = vi.fn(async () => source);
    open(load);
    const accepted = service.start(fix,actor);
    expect(accepted.phase).toBe("queued");
    expect(accepted.taskId).not.toBe(accepted.agentRunId);
    expect(service.start(fix,actor)).toEqual(accepted);
    expect(() => service.start({...fix,ticketKey:"MX-43"},actor)).toThrow(/different content/);
    expect(() => service.start(fix,read)).toThrow(/control/);
    expect(() => service.snapshot(accepted,{...read,id:"someone-else"})).toThrow(/inaccessible/);
    expect(() => service.start({...fix,ticketKey:"../MX-42"},actor)).toThrow(/ticket/);
    await agents.wait(accepted.agentRunId,read);
    const snap = service.snapshot(accepted,read);
    expect(snap).toMatchObject({taskId:accepted.taskId,phase:"analyzed",evidence:[{id:"file42",sha256}]});
    expect(snap.report).toContain("java.lang.IllegalStateException");
    expect(JSON.stringify(snap)).not.toContain("private-customer-payload");
    expect(JSON.stringify(snap)).not.toContain(root);
    const first = service.events({...accepted,limit:2},read);
    const second = service.events({...accepted,after:first.nextCursor},read);
    const events = [...first.events,...second.events];
    expect(events.map(e=>e.seq)).toEqual(Array.from({length:snap.highWatermark}, (_,i)=>i+1));
    expect(events.map(e=>e.type)).toEqual(["accepted","running","stage.fetch","stage.stage","stage.inspect","stage.crash","stage.reconstruct","stage.report","completed"]);
    expect(service.events({...accepted,after:snap.highWatermark},read)).toEqual({events:[],nextCursor:snap.highWatermark,highWatermark:snap.highWatermark});
    expect(() => service.events({...accepted,after:snap.highWatermark+1},read)).toThrow(/cursor/);
    expect(service.list({ticketKey:"MX-43"},read)).toEqual([]);
    expect(service.list({ticketKey:"MX-42"},read)).toHaveLength(1);
    expect(load).toHaveBeenCalledTimes(1);
    await agents.close(); open(load);
    expect(service.snapshot(accepted,read)).toEqual(snap);
    expect(service.start(fix,actor).taskId).toBe(accepted.taskId);
    expect(load).toHaveBeenCalledTimes(1);
  });
  it("distinguishes absent/unsupported evidence from a successful analysis; never publishes raw error details", async () => {
    const load = vi.fn<JiraFixEvidenceLoader>()
      .mockRejectedValueOnce(new TypedError("E_AUTH","private-user-secret /private/path"))
      .mockResolvedValueOnce({...source, evidence:[{ id:"f",text:"user note",sha256:createHash("sha256").update("user note").digest("hex") }]})
      .mockResolvedValueOnce({...source, ticket:{...source.ticket,key:"OTHER-1"}})
      .mockRejectedValueOnce(new Error("private-user-secret /private/path"));
    open(load);
    const outcomes = [];
    for (let n=0;n<4;n++){
      const task = service.start({...fix,commandId:"test-"+n},actor);
      await agents.wait(task.agentRunId,read);
      outcomes.push(service.snapshot(task,read));
    }
    expect(outcomes.map(s=>[s.phase,s.error?.code])).toEqual([["blocked","E_AUTH"],["blocked","E_FIX_UNSUPPORTED"],["blocked","E_VALIDATION"],["failed","E_AGENT_EXECUTION"]]);
    expect(outcomes.every(s=> !s.report && !s.evidence.length)).toBe(true);
    expect(JSON.stringify(outcomes)).not.toMatch(/private-user-secret|private\/path/);
  });
  it("never silently falls back from an invalid binding; retry after config change returns the original task", async () => {
    const load = vi.fn(async()=>source);
    let invalid = true;
    open(load, () => { if (invalid) throw new Error("secret model config"); return undefined; });
    const accepted = service.start(fix,actor);
    await agents.wait(accepted.agentRunId,read);
    expect(service.snapshot(accepted,read)).toMatchObject({ phase: "blocked", error:{code:"E_FIX_PROFILE"} });
    invalid = false;
    expect(service.start(fix,actor).taskId).toBe(accepted.taskId);
    expect(load).not.toHaveBeenCalled();
    const next = service.start({...fix,commandId:"fresh"},actor);
    await agents.wait(next.agentRunId,read);
    expect(service.snapshot(next,read).phase).toBe("analyzed");
  });
  it("pins inference to the initial profile between evidence reads and never sends to a replacement", async () => {
    let hash = "first";
    const invoke = vi.fn(async () => { throw new Error("must not be called"); });
    open(async () => { hash="second"; return source; }, () => ({
      profile:{id:"host-model",revision:1,configHash:hash}, invoke
    }));
    const accepted=service.start(fix,actor);
    await agents.wait(accepted.agentRunId,read);
    expect(invoke).not.toHaveBeenCalled();
    expect(service.snapshot(accepted,read)).toMatchObject({phase:"blocked"});
    expect(agents.get(accepted.agentRunId,read).profile.configHash).toBe("first");
  });
  it("blocks a queued run if the selected model became invalid before dispatch", async () => {
    let valid = true;
    const load = vi.fn(async()=>source), invoke = vi.fn(async()=>({}));
    open(load, () => {
      if (!valid) throw new Error("sensitive provider");
      return {profile:{id:"model",revision:1,configHash:"pinned"}, invoke};
    });
    const accepted = service.start(fix,actor);
    valid = false;
    await agents.wait(accepted.agentRunId,read);
    expect(service.snapshot(accepted,read)).toMatchObject({phase:"blocked",error:{code:"E_FIX_PROFILE"}});
    expect(load).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });
  it("a real managed stage pipeline with a bound model strips sensitive fields and terminal control codes before persistence",async()=>{
    open(async()=>source, () => ({profile:{id:"test-model",revision:1,configHash:"v1"},invoke:async ({role})=>{
      if(role==="inspect")return {builds:[{id:"unresolved",packageName:"",versionName:"",versionCode:"",buildId:"",logPaths:["file42"],mappingRequired:false,decodeRequired:false,evidence:[]}],categories:["crash"],videoPaths:[]};
      if(role==="crash")return {summary:"finding\u001b[31m\npassword=cleartext\n`/private/customer/file`",hypotheses:[{cause:"header",confidence:0.5,evidence:[{path:"file42",startLine:1,endLine:1,quote:"FATAL EXCEPTION: main"}]}],videoEvidence:[],limitations:["not reproduced"]};
      return {scenario:{timeline:[{event:"observed",evidenceRefs:["file42:1-1"]}],preconditions:[],steps:[],expected:"unknown",actual:"error"},reproduction:{status:"hypothesis",model:"unverified",steps:[],testPlan:[],limitations:["no device"]}};
    }}), async()=>true);
    const accepted=service.start(fix,actor);
    const decision = reply(await pending(accepted,"permission",approve));
    await service.permit(decision,approve);
    const run=await agents.wait(accepted.agentRunId,read);
    expect(service.snapshot(accepted,read)).toMatchObject({phase:"analyzed",summary:expect.any(String)});
    expect(JSON.stringify(run.result)).not.toMatch(/cleartext|private\/customer|31m|private-customer-payload/);
  });
  it("pauses before fetching, consumes exactly one scoped answer and replays its original revision after restart",async()=>{
    const load=vi.fn(async()=>source);
    open(load);
    const accepted = service.start({...fix,reviewBeforeFetch:true},actor);
    const snapshot=await pending(accepted,"input");
    expect(service.list({ticketKey:fix.ticketKey},read)).toHaveLength(1);
    expect(() => service.start(fix,actor)).toThrow(/different content/);
    expect(service.snapshot(accepted,read)).toMatchObject({pending:{canRespond:false,confirmation:"not-required"},canCancel:false});
    expect(load).not.toHaveBeenCalled();
    const d=reply(snapshot);
    expect(()=>service.answer({...d,expectedRevision:d.expectedRevision-1},actor)).toThrow(/revision/);
    expect(()=>service.answer({...d,intentHash:"forged"},actor)).toThrow(/matches/);
    expect(()=>service.answer(d,read)).toThrow(/authority/);
    expect(()=>agents.provideInput({agentRunId:accepted.agentRunId,commandId:"generic",requestId:d.requestId,revision:d.requestRevision,value:true},actor)).toThrow(/owning business/);
    await expect(agents.cancel(accepted.agentRunId,actor)).rejects.toThrow(/owning business/);
    await expect(service.permit(d,approve)).rejects.toThrow(/matches/);
    expect(()=>service.answer({...d,commandId:fix.commandId},actor)).toThrow(/different managed operation/);
    const receipt = service.answer(d,actor);
    expect(()=>service.start({...fix,commandId:d.commandId},actor)).toThrow(/different managed operation/);
    expect(receipt.acceptedRevision).toBe(d.expectedRevision+1);
    expect(service.answer(d,actor)).toEqual(receipt);
    expect(()=>service.answer({...d,commandId:"loser"},actor)).toThrow(/revision/);
    expect(()=>service.answer({...d,decision:false},actor)).toThrow(/different/);
    await agents.wait(accepted.agentRunId,read);
    expect(load).toHaveBeenCalledTimes(1);
    await agents.close(); open(load);
    expect(service.answer(d,actor)).toEqual(receipt);
    expect(service.snapshot(accepted,read).phase).toBe("analyzed");
    expect(load).toHaveBeenCalledTimes(1);
  });
  it("does not treat stop, cancel or host-restart recovery as permission to read or replay",async()=>{
    const load=vi.fn(async()=>source); open(load);
    const first=service.start({...fix,reviewBeforeFetch:true},actor);
    const input=await pending(first,"input");
    service.answer(reply(input,false),actor);
    await agents.wait(first.agentRunId,read);
    expect(service.snapshot(first,read)).toMatchObject({phase:"blocked",error:{code:"E_FIX_STOPPED"}});
    const other=service.start({...fix,commandId:"new-run",reviewBeforeFetch:true},actor);
    const snap=await pending(other,"input");
    const file=path.join(root,"crashed.sqlite"), db=new DatabaseSync(path.join(root,"agent.sqlite"));
    try { db.prepare("VACUUM INTO ?").run(file); } finally {db.close();}
    const c={taskId:other.taskId,expectedRevision:snap.revision,commandId:"cancel-once"};
    await expect(service.cancel({...c,commandId:"reply-key"},actor)).rejects.toThrow(/different/);
    const receipt=await service.cancel(c,actor);
    expect(await service.cancel(c,actor)).toEqual(receipt);
    expect(service.snapshot(other,actor)).toMatchObject({phase:"cancelled",canCancel:false});
    expect(()=>service.answer(reply(snap),actor)).toThrow();
    await agents.close(); open(load, undefined, undefined, file);
    expect(service.snapshot(other,actor)).toMatchObject({phase:"interrupted",canCancel:false});
    expect(service.snapshot(other,actor).pending).toBeUndefined();
    expect(()=>service.answer(reply(snap),actor)).toThrow();
    expect(load).not.toHaveBeenCalled();
  });
  it("never releases model evidence for input/control or headless approval; a stale native result cannot win against cancellation",async()=>{
    const invoke=vi.fn(async()=>({})), model=()=>({profile:{id:"model",revision:1,configHash:"config"},invoke});
    open(async()=>source,model);
    const task=service.start(fix,actor); const decision=reply(await pending(task,"permission",approve));
    expect(service.snapshot(task,approve)).toMatchObject({pending:{confirmation:"unavailable",canRespond:false,humanOnly:true}});
    await expect(service.permit(decision,{...approve,human:true})).rejects.toThrow(/原生/);
    expect(()=>service.answer(decision,actor)).toThrow(/matches/);
    expect(agents.interactions(approve)).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
    let release!: (value:boolean)=>void;
    const confirm=vi.fn(()=>new Promise<boolean>(r=>{release=r;}));
    // Alternate client sees the exact same pending decision. Only an actual owner callback can attest.
    const desktop=new JiraFixService(agents,model,confirm);
    expect(desktop.snapshot(task,approve)).toMatchObject({pending:{confirmation:"owner-native",canRespond:true}});
    const a=desktop.permit(decision,approve), b=desktop.permit(decision,approve);
    await Promise.resolve();
    expect(confirm).toHaveBeenCalledTimes(1);
    await expect(desktop.permit({...decision,commandId:"other-client"},approve)).rejects.toThrow(/确认请求/);
    await desktop.cancel({...decision,commandId:"cancel-during-prompt"},actor);
    release(true);
    await expect(a).rejects.toThrow(/revision/);
    await expect(b).rejects.toThrow(/revision/);
    expect(invoke).not.toHaveBeenCalled();
  });
  it("expires a fetch decision without downloading evidence or replaying a late reply",async()=>{
    const load=vi.fn(async()=>source); open(load);
    vi.useFakeTimers();
    try {
      const task=service.start({...fix,reviewBeforeFetch:true},actor);
      await vi.advanceTimersByTimeAsync(1);
      const d=reply(service.snapshot(task,actor));
      await vi.advanceTimersByTimeAsync(90_001);
      expect(service.snapshot(task,actor)).toMatchObject({phase:"blocked",error:{code:"E_FIX_EXPIRED"}});
      expect(()=>service.answer(d,actor)).toThrow(/revision/);
      expect(load).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it("times out a hung native prompt, and never consumes its late positive response",async()=>{
    let release!:(yes:boolean)=>void;
    const invoke=vi.fn(async()=>({})), confirm=vi.fn(()=>new Promise<boolean>(r=>{ release=r; }));
    open(async()=>source,()=>({profile:{id:"model",revision:1,configHash:"same"},invoke}),confirm);
    vi.useFakeTimers();
    try {
      const task=service.start(fix,actor);
      await vi.advanceTimersByTimeAsync(1);
      const d=reply(service.snapshot(task,approve));
      const timedOut=expect(service.permit(d,approve)).rejects.toThrow(/过期/);
      await vi.advanceTimersByTimeAsync(90_001);
      await timedOut;
      release(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(service.snapshot(task,read)).toMatchObject({phase:"blocked",error:{code:"E_FIX_EXPIRED"}});
      expect(invoke).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it("native confirmation of a refusal consumes only that decision, never calls the model",async()=>{
    const invoke=vi.fn(async()=>({})), confirm=vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    open(async()=>source,()=>({profile:{id:"model",revision:1,configHash:"config"},invoke}),confirm);
    const task=service.start(fix,actor), d=reply(await pending(task,"permission",approve),false);
    await expect(service.permit(d,approve)).rejects.toThrow(/未通过/);
    expect(service.snapshot(task,approve).phase).toBe("needs_permission");
    const [one,two] = await Promise.all([service.permit(d,approve),service.permit(d,approve)]);
    expect(two).toEqual(one); expect(await service.permit(d,approve)).toEqual(one);
    expect(confirm).toHaveBeenCalledTimes(2);
    await agents.wait(task.agentRunId,read);
    expect(service.snapshot(task,actor)).toMatchObject({phase:"blocked",error:{code:"E_FIX_REFUSED"}});
    expect(invoke).not.toHaveBeenCalled();
  });
  it("does not register or admit the managed read under generic public agent requests", () => {
    const load = vi.fn(async()=>source);
    open(load);
    const request: AgentRequest = { schemaVersion:1,commandId:"forged",definition:jiraFixDefinition,profile:jiraFixProfile,
      inputSchemaVersion:1,outputSchemaVersion:1,input:{ticketKey:"MX-42"},budget:{maxCalls:1,maxParallel:1,maxDepth:0,timeoutMs:1000},goal:"forged" };
    expect(agents.catalog()).toEqual([]);
    expect(()=>agents.start(request,actor)).toThrow(/owning business/);
    expect(load).not.toHaveBeenCalled();
  });
});

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { analyzePreparedEvidence } from "../src/managed.mjs";
import { execute } from "../src/workflow.mjs";
import { hash, runProcess } from "../src/io.mjs";
import { SkillRunner } from "../src/skills.mjs";

const text = "FATAL EXCEPTION: main\njava.lang.IllegalStateException: private-description\n    at com.example.Main.open(Main.java:42)\n";
const evidence = (content = text) => [{ id: "log-88", text: content, sha256:hash(content) }];
const ticket = {key:"TEST-1", title:"App stopped", description:"private ticket detail"};
const fixture = t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "managed-test-")));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  return root;
};

test("managed offline analysis reports only verified fatal stack location and removes its private staging", async t => {
  const workRoot = fixture(t), progress = [];
  const result = await analyzePreparedEvidence({workRoot, ticket, evidence:evidence(), onProgress:p => progress.push(p)});
  assert.deepEqual(progress, ["stage","inspect","crash","reconstruct"]);
  assert.deepEqual(result.stages, progress);
  assert.deepEqual(result.evidence, [{id:"log-88",sha256:hash(text)}]);
  assert.match(result.report, /java.lang.IllegalStateException/);
  assert.match(result.report, /log-88:1-3/);
  assert.doesNotMatch(result.report, /private-description|private ticket detail|managed-test/);
  assert.deepEqual(fs.readdirSync(workRoot), []);
});

test("invalid, ambiguous or unsupported logs never become successful completed diagnoses", async t => {
  const workRoot = fixture(t);
  for (const item of [
    [evidence("FATAL EXCEPTION: main"),"E_FIX_UNSUPPORTED"],
    [evidence("am_anr ANR in package"),"E_FIX_UNSUPPORTED"],
    [evidence(text+text),"E_FIX_UNSUPPORTED"],
    [evidence(text.replace("com.example.Main.open(Main.java:42)", "a.b.c(SourceFile:42)")),"E_FIX_UNSUPPORTED"],
    [evidence("11-19 09:13:01.000  123  111 E AndroidRuntime: FATAL EXCEPTION: main\n11-19 09:13:01.001  456  222 E AndroidRuntime: java.lang.IllegalArgumentException: a"),"E_FIX_UNSUPPORTED"],
    [[{...evidence()[0], sha256:"f".repeat(64)}], "E_FIX_EVIDENCE"],
    [[{...evidence()[0], id:"../secret"}], "E_FIX_EVIDENCE"],
    [[...evidence(), ...evidence()], "E_FIX_EVIDENCE"],
  ]) await assert.rejects(analyzePreparedEvidence({workRoot,ticket,evidence:item[0]}),{code:item[1]});
  assert.deepEqual(fs.readdirSync(workRoot), []);
});

test("cancellation is checked between real stages and does not leak files", async t => {
  const workRoot = fixture(t), controller = new AbortController(), stages = [];
  await assert.rejects(analyzePreparedEvidence({workRoot,ticket,evidence:evidence(),signal:controller.signal,onProgress:stage=>{
    stages.push(stage); if (stage === "crash") controller.abort();
  }}), {code:"E_FIX_CANCELLED"});
  assert.deepEqual(stages, ["stage","inspect","crash"]);
  assert.deepEqual(fs.readdirSync(workRoot), []);
});

test("the same bytes in a replaced staging file do not preserve evidence identity; cleanup never follows a replaced directory", async t => {
  const workRoot = fixture(t);
  await assert.rejects(analyzePreparedEvidence({workRoot,ticket,evidence:evidence(),onProgress(stage){
    if (stage === "inspect") {
      const staged = path.join(workRoot,fs.readdirSync(workRoot)[0],"input-0.log");
      fs.renameSync(staged, staged+".old");
      fs.writeFileSync(staged, text);
    }
  }}),{code:"E_FIX_EVIDENCE"});
  assert.deepEqual(fs.readdirSync(workRoot),[]);
  await assert.rejects(analyzePreparedEvidence({workRoot,ticket,evidence:evidence(),onProgress(stage){
    if (stage === "inspect") {
      const run = path.join(workRoot,fs.readdirSync(workRoot)[0]);
      fs.renameSync(run,run+".old"); fs.mkdirSync(run);
      fs.writeFileSync(path.join(run,"unrelated"),"do not delete");
    }
  }}),{code:"E_FIX_STAGING"});
  assert.equal(fs.readdirSync(workRoot).length,2);
  const unchanged = fs.readdirSync(workRoot).find(name=>!name.endsWith(".old"));
  assert.equal(fs.readFileSync(path.join(workRoot,unchanged,"unrelated"),"utf8"),"do not delete");
});

const agent = fileURLToPath(new URL("../", import.meta.url));
const skillScript = path.join(agent,"test","fixtures","skill.mjs");
test("real standalone skill command and managed assembly use identical fixtures, stage schemas, validated citations and result", async t => {
  const root = fixture(t), workRoot = path.join(root, "private"), roles = ["download","inspect","crash","reconstruct"];
  const config = {base:agent, downloadRoot:path.join(root,"standalone"), skills:Object.fromEntries(roles.map(r=>[r,{command:process.execPath,args:[skillScript]}])), limits:{maxFileBytes:262144,maxTotalBytes:524288,timeoutMs:10000}};
  const skill = new SkillRunner(config), calls = [], managedCalls=[];
  const state = await execute(config,ticket.key,{runner:{call(role,input,options){calls.push(role);return skill.call(role,input,options);}}});
  assert.deepEqual(calls, roles);
  const bytes = fs.readFileSync(state.artifacts[0].path, "utf8");
  const invoke = async ({role,instructions,input,schema,signal})=>{
    managedCalls.push(role);
    assert.ok(instructions.includes("untrusted")); assert.equal(schema.type,"object");
    assert.ok(!JSON.stringify(input).includes(root));
    return JSON.parse((await runProcess(process.execPath,[skillScript],{input:JSON.stringify({role,...input}),signal})).stdout);
  };
  const managed = await analyzePreparedEvidence({workRoot,ticket:state.ticket,evidence:evidence(bytes),invoke});
  assert.deepEqual(managedCalls, roles.slice(1));
  assert.equal(state.status,"analyzed"); assert.deepEqual(managed.evidence.map(e=>e.sha256),state.artifacts.map(e=>e.sha256));
  const [candidate] = state.analyses[0].result.hypotheses;
  assert.equal(state.analyses[0].role,"crash");
  assert.match(managed.summary,/Crash.*Java FATAL EXCEPTION/);
  assert.ok(managed.report.includes("log-88:" + candidate.evidence[0].startLine + "-" + candidate.evidence[0].endLine));
  const echo = "raw-token-A0123456789" + bytes + ticket.description;
  const tainted = await analyzePreparedEvidence({workRoot,ticket,evidence:evidence(bytes),invoke:async req=>{
    const result = await invoke(req);
    if (req.role === "crash") {result.summary=echo; result.hypotheses[0].cause=echo; result.limitations=[echo];}
    if (req.role === "reconstruct") result.scenario.timeline[0].event=echo;
    return result;
  }});
  assert.equal(tainted.report,managed.report);
  assert.doesNotMatch(JSON.stringify(tainted), /raw-token|private ticket detail|package=com.fixture/);
  assert.match(managed.report,/log-88:2-2/); assert.deepEqual(fs.readdirSync(workRoot),[]);
  for (const overridden of ["unknown-ref","bad-quote","permission","mapping","anr","cancel"]) {
    const abort = new AbortController(), stages = [];
    await assert.rejects(analyzePreparedEvidence({workRoot,ticket,evidence:evidence(bytes),signal:abort.signal,onProgress:s=>stages.push(s),invoke:async req=>{
      const result = await invoke(req);
      if (req.role === "inspect") {
        if (overridden === "permission") return {...result, tool:"write"};
        if (overridden === "mapping") result.builds[0].mappingRequired = true;
        if (overridden === "anr") result.categories=["anr"];
        if (overridden === "cancel") abort.abort();
      } else if (req.role === "crash") {
        if (overridden === "bad-quote") result.hypotheses[0].evidence[0].quote = "injected";
        if (overridden === "unknown-ref") result.hypotheses[0].evidence[0].path = "/private/unregistered";
      }
      return result;
    }}));
    assert.ok(!stages.includes("reconstruct")); assert.deepEqual(fs.readdirSync(workRoot),[]);
  }
});

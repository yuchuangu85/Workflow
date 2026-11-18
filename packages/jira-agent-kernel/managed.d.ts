export type ManagedStage = "stage" | "inspect" | "crash" | "general" | "reconstruct";
export interface ManagedEvidence { id:string; text:string; sha256:string }
export interface ManagedSkillRequest {
  role:Exclude<ManagedStage,"stage">; instructions:string; input:Record<string,unknown>;
  schema:Record<string,unknown>; signal?:AbortSignal;
}
export interface ManagedAnalysis {
  summary:string; report:string; stages:ManagedStage[]; evidence:Omit<ManagedEvidence,"text">[];
}
export function analyzePreparedEvidence(options:{
  ticket:{key:string;title:string;description:string}; evidence:ManagedEvidence[];
  workRoot:string; signal?:AbortSignal; onProgress?:(stage:ManagedStage)=>void;
  invoke?:(request:ManagedSkillRequest)=>Promise<unknown>;
}):Promise<ManagedAnalysis>;

export function validateRepairProposal(input:{rootCause:string;patch:string}):void | Promise<void>;
export function generateRepairDiff(file:string,before:string,after:string):string | Promise<string>;
export function inspectRepairDiff(patch:string,allowed:ReadonlySet<string>,readBase:(file:string)=>Promise<string>):Promise<Map<string,string>>;

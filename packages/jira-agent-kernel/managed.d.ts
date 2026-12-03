export type ManagedStage = "stage" | "inspect" | "crash" | "general" | "reconstruct";
export interface ManagedEvidence { id:string; text:string; sha256:string }
export interface ManagedSkillRequest {
  role:Exclude<ManagedStage,"stage">; instructions:string; input:Record<string,unknown>;
  schema:Record<string,unknown>; signal?:AbortSignal;
}
export interface ManagedAnalysis {
  summary:string; report:string; stages:ManagedStage[]; evidence:Omit<ManagedEvidence,"text">[];
  categories: Array<"crash" | "general">; references: Array<{id:string;line:number}>;
}
export function analyzePreparedEvidence(options:{
  ticket:{key:string;title:string;description:string}; evidence:ManagedEvidence[];
  workRoot:string; signal?:AbortSignal; onProgress?:(stage:ManagedStage)=>void;
  invoke?:(request:ManagedSkillRequest)=>Promise<unknown>; crashOnly?:boolean;
}):Promise<ManagedAnalysis>;

export function loadManagedRepairInstructions(): string | Promise<string>;
export function validateRepairProposal(input:{rootCause:string;patch:string}):void | Promise<void>;
export function generateRepairDiff(file:string,before:string,after:string):string | Promise<string>;
export function inspectRepairDiff(patch:string,allowed:ReadonlySet<string>,readBase:(file:string)=>Promise<string>):Promise<Map<string,string>>;

interface ChatEvidenceRef {kind:"evidence"|"report";id:string;sha256:string;quote?:string}
interface ChatAnswer {text:string;citations:ChatEvidenceRef[];suggestedStage?:"repair"|"deliver"|"transition"}
interface ChatInput {
  question:string;
  snapshot:{phase:string;ticketKey?:string;summary?:string;report?:string;evidence:{id:string;sha256:string}[];error?:{code:string}};
  history?:{status:string;question:string;answer?:ChatAnswer}[];
}
interface ChatFactPlan {direct?:ChatAnswer;choices:{key:string;kind:string;text:string;citations:ChatEvidenceRef[]}[]}
export function conversationAnswerPlan(input:ChatInput):ChatFactPlan|Promise<ChatFactPlan>;
export function renderConversationAnswer(plan:ChatFactPlan,choices?:string[]):ChatAnswer|Promise<ChatAnswer>;
export function offlineConversationAnswer(input:ChatInput):ChatAnswer|Promise<ChatAnswer>;

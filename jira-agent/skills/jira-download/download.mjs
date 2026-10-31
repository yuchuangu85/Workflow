#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL, URL } from "node:url";
import { Buffer } from "node:buffer";
import process from "node:process";

const BUFFER_BYTES = 64 * 1024;
const MAX_ISSUE_BYTES = 4 * 1024 * 1024;
const LOG = /\.(?:log|txt|gz|zip|7z|tar|tgz)$/i;
const VIDEO = /\.(?:mp4|mov|mkv|webm|avi|m4v)$/i;

function validateRequest(request) {
  if (!request || !/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(request.ticketKey)) {
    throw new Error("ticketKey must be a canonical Jira key");
  }
  if (typeof request.outputDir !== "string" || !path.isAbsolute(request.outputDir) || path.resolve(request.outputDir) !== request.outputDir) {
    throw new Error("outputDir must be a normalized absolute directory");
  }
  for (const key of ["maxFileBytes", "maxTotalBytes"]) {
    if (!Number.isSafeInteger(request.limits?.[key]) || request.limits[key] < 1) {
      throw new Error(`limits.${key} must be a positive safe integer`);
    }
  }
}

function directoryIdentity(directory) {
  const stat = fs.lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory() || fs.realpathSync(directory) !== directory) {
    throw new Error("outputDir must not contain symlinks");
  }
  return { dev: stat.dev, ino: stat.ino };
}

function prepareDirectory(directory) {
  const root = path.parse(directory).root;
  let current = root;
  directoryIdentity(root);
  for (const segment of directory.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try { fs.mkdirSync(current, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    directoryIdentity(current);
  }
  const expected = directoryIdentity(directory);
  return () => {
    const actual = directoryIdentity(directory);
    if (actual.dev !== expected.dev || actual.ino !== expected.ino) throw new Error("outputDir identity changed");
  };
}

function safeName(name) {
  let value = path.posix.basename(String(name).replaceAll("\\", "/")).normalize("NFC")
    .replace(/[<>:"|?*]/g, "_").replace(/[. ]+$/g, "");
  value = [...value].map(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 ? "_" : character).join("");
  while (Buffer.byteLength(value) > 160) value = value.slice(0, -1);
  return value && value !== "." && value !== ".." ? value : "attachment";
}

function descriptionText(value) {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  if (value.type === "hardBreak") return "\n";
  const text = typeof value.text === "string" ? value.text : "";
  const children = Array.isArray(value.content) ? value.content.map(descriptionText).join("") : "";
  return text + children + (["paragraph", "heading", "listItem"].includes(value.type) ? "\n" : "");
}

async function boundedJson(response) {
  if (!response.ok || !response.body) throw new Error(`Jira issue request failed (HTTP ${response.status})`);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_ISSUE_BYTES) throw new Error("Jira issue response exceeds metadata limit");
    chunks.push(Buffer.from(chunk));
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("Jira issue response is not valid JSON"); }
}

async function writeAll(handle, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, Math.min(BUFFER_BYTES, buffer.length - offset));
    if (bytesWritten === 0) throw new Error("Attachment write made no progress");
    offset += bytesWritten;
  }
}

/** Explicit standalone Jira adapter: no Workflow host, desktop Vault, or implicit login access. */
export async function downloadJira(request, { fetchImpl = globalThis.fetch, env = process.env, signal } = {}) {
  validateRequest(request);
  const base = new URL(env.JIRA_BASE_URL ?? "");
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
    throw new Error("JIRA_BASE_URL must be an HTTPS URL without credentials, query, or fragment");
  }
  if (typeof env.JIRA_TOKEN !== "string" || !env.JIRA_TOKEN || /[\r\n]/.test(env.JIRA_TOKEN)) {
    throw new Error("JIRA_TOKEN must be explicitly configured");
  }
  if (env.JIRA_USERNAME !== undefined && (typeof env.JIRA_USERNAME !== "string" || !env.JIRA_USERNAME || /[:\r\n]/.test(env.JIRA_USERNAME))) {
    throw new Error("JIRA_USERNAME is invalid");
  }
  const authorization = env.JIRA_USERNAME
    ? `Basic ${Buffer.from(`${env.JIRA_USERNAME}:${env.JIRA_TOKEN}`).toString("base64")}`
    : `Bearer ${env.JIRA_TOKEN}`;
  base.pathname = base.pathname.replace(/\/+$/, "") + "/";
  signal?.throwIfAborted();
  const checkDirectory = prepareDirectory(request.outputDir);
  const issueUrl = new URL(`rest/api/2/issue/${encodeURIComponent(request.ticketKey)}?fields=summary,description,attachment`, base);
  const response = await fetchImpl(issueUrl, { headers: { authorization, accept: "application/json" }, redirect: "error", signal });
  const issue = await boundedJson(response);
  if (issue.key !== request.ticketKey || !issue.fields || typeof issue.fields.summary !== "string") {
    throw new Error("Jira issue response identity or fields do not match request");
  }
  const ticket = { key: issue.key, title: issue.fields.summary, description: descriptionText(issue.fields.description) };
  const files = [];
  const unavailable = [];
  const ids = new Set();
  let totalBytes = 0;
  const attachments = issue.fields.attachment ?? [];
  if (!Array.isArray(attachments)) throw new Error("Jira attachment inventory is invalid");
  // Links in issue text are untrusted evidence, not executable download instructions.
  const links = new Set((JSON.stringify(issue.fields.description ?? "").match(/https?:\/\/[^\s<>"\\]+/g) ?? []));
  for (const link of links) {
    let label = "description link";
    try { const url = new URL(link); label = `${url.origin}${url.pathname}`; } catch { /* No raw link or credential is logged. */ }
    unavailable.push({ name: label, reason: "Description links require an explicit external download Skill; not downloaded" });
  }
  for (const attachment of attachments) {
    signal?.throwIfAborted();
    const name = safeName(attachment?.filename ?? "attachment");
    const kind = VIDEO.test(name) ? "video" : LOG.test(name) ? "log" : undefined;
    if (!kind) { unavailable.push({ name, reason: "Unsupported attachment format" }); continue; }
    const id = String(attachment.id ?? "");
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || ids.has(id)) {
      unavailable.push({ name, reason: "Invalid or duplicate attachment identity" }); continue;
    }
    ids.add(id);
    let content;
    try { content = new URL(attachment.content, base); }
    catch { unavailable.push({ name, reason: "Attachment content URL is invalid" }); continue; }
    if (typeof attachment.content !== "string" || content.origin !== base.origin || content.username || content.password || content.hash) {
      unavailable.push({ name, reason: "Attachment URL must remain on the configured Jira origin" }); continue;
    }
    const size = attachment.size;
    if (!Number.isSafeInteger(size) || size < 0) {
      unavailable.push({ name, reason: "Attachment size is invalid" }); continue;
    }
    if (size > request.limits.maxFileBytes || size > request.limits.maxTotalBytes - totalBytes) {
      unavailable.push({ name, reason: "Attachment exceeds configured byte limits" }); continue;
    }
    const destination = path.join(request.outputDir, `${id}--${name}`);
    let partial;
    let handle;
    try {
      checkDirectory();
      if (fs.existsSync(destination) || fs.lstatSync(destination, { throwIfNoEntry: false })) throw new Error("Destination already exists; evidence will not be overwritten");
      const data = await fetchImpl(content, { headers: { authorization }, redirect: "error", signal });
      if (!data.ok || !data.body) throw new Error(`Attachment request failed (HTTP ${data.status})`);
      const length = data.headers.get("content-length");
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > request.limits.maxFileBytes || Number(length) > request.limits.maxTotalBytes - totalBytes)) {
        await data.body.cancel();
        throw new Error("Attachment response exceeds configured byte limits");
      }
      checkDirectory();
      partial = path.join(request.outputDir, `.partial-${id}-${randomUUID()}`);
      handle = await fs.promises.open(partial, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
      let bytes = 0;
      for await (const chunk of data.body) {
        signal?.throwIfAborted();
        checkDirectory();
        if (chunk.byteLength > request.limits.maxFileBytes - bytes || chunk.byteLength > request.limits.maxTotalBytes - totalBytes) {
          throw new Error("Attachment stream exceeds configured byte limits; partial evidence retained");
        }
        bytes += chunk.byteLength;
        totalBytes += chunk.byteLength;
        await writeAll(handle, Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      }
      if (bytes !== size) throw new Error("Attachment byte count does not match Jira metadata; partial evidence retained");
      await handle.sync();
      const pinned = await handle.stat();
      await handle.close();
      handle = undefined;
      checkDirectory();
      const current = fs.lstatSync(partial);
      if (!current.isFile() || current.dev !== pinned.dev || current.ino !== pinned.ino) throw new Error("Partial attachment identity changed");
      // Hard-link publication is exclusive: unlike rename, it never replaces another run's evidence.
      fs.linkSync(partial, destination);
      fs.unlinkSync(partial);
      partial = undefined;
      checkDirectory();
      files.push({ path: destination, kind, attachmentId: id });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Attachment download failed";
      // Network error messages may contain URLs/tokens; expose only host-generated reasons.
      const reason = /^(Attachment (request|response|stream|byte)|Destination |outputDir |Partial attachment)/.test(message)
        ? message : "Attachment download failed; inspect Jira connectivity and permissions";
      unavailable.push({ name, reason: reason + (partial ? ` (partial: ${path.basename(partial)})` : "") });
      if (signal?.aborted) throw signal.reason ?? new Error("Download aborted");
    } finally {
      if (handle) await handle.close();
    }
  }
  if (files.length === 0 && attachments.length === 0) unavailable.push({ name: request.ticketKey, reason: "No Jira attachments were returned" });
  return { ticket, files, unavailable };
}

async function main() {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 1024 * 1024) throw new Error("Download request exceeds 1 MiB");
    chunks.push(chunk);
  }
  const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const result = await downloadJira(request, { signal: globalThis.AbortSignal.timeout(15 * 60 * 1000) });
  process.stdout.write(JSON.stringify(result) + "\n");
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => { process.stderr.write("Jira download Skill failed; check explicit configuration, request, and connectivity. Existing evidence is retained.\n"); process.exitCode = 1; });
}

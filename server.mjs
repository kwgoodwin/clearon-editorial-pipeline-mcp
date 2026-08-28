#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditText } from "./lib/audit.mjs";
import { CONTENT_FORMATS, CONTENT_TYPES, EditorialPipeline } from "./lib/pipeline.mjs";
import { fail, ok } from "./lib/results.mjs";

const protocolVersion = "2024-11-05";
function defaultProjectRoot() {
  if (process.env.CLEARON_EDITORIAL_ROOT) return process.env.CLEARON_EDITORIAL_ROOT;
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "clearon-editorial-pipeline-mcp", "projects");
  if (process.platform === "win32") return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "clearon-editorial-pipeline-mcp", "projects");
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "clearon-editorial-pipeline-mcp", "projects");
}
function defaultSourceAuditRoot() {
  if (process.env.CLEARON_SOURCE_AUDIT_ROOT) return process.env.CLEARON_SOURCE_AUDIT_ROOT;
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "clearon-source-audit-mcp", "source-audits");
  if (process.platform === "win32") return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "clearon-source-audit-mcp", "source-audits");
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "clearon-source-audit-mcp", "source-audits");
}
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(defaultProjectRoot());
const pipeline = new EditorialPipeline(root, { sourceAuditRoot: defaultSourceAuditRoot() });

async function health() { await pipeline.initialize(); return ok({ server: "clearon-editorial-pipeline-mcp", version: "0.1.0", protocol_version: protocolVersion, project_root: root, source_audit_root: pipeline.sourceAuditRoot, editorial_standard: "human review required" }); }
async function createProject(args) { try { return ok(await pipeline.createProject(args)); } catch (error) { return fail(error.message); } }
async function listProjects() { try { return ok({ projects: await pipeline.listProjects() }); } catch (error) { return fail(error.message); } }
async function getProject(args) { try { return ok(await pipeline.getProject(args.slug, args.revision)); } catch (error) { return fail(error.message); } }
async function auditRevision(args) { try { const selected = await pipeline.readRevision(args.slug, args.revision); return ok({ revision: selected.metadata, audit: auditText(selected.content) }); } catch (error) { return fail(error.message); } }
async function proposeRevision(args) { try { return ok(await pipeline.proposeRevision(args)); } catch (error) { return fail(error.message); } }
async function applyRevision(args) { try { return ok(await pipeline.applyRevision(args)); } catch (error) { return fail(error.message); } }
async function approveRevision(args) { try { return ok(await pipeline.approveRevision(args)); } catch (error) { return fail(error.message); } }
async function exportWordpressPayload(args) { try { return ok(await pipeline.exportWordpressPayload(args)); } catch (error) { return fail(error.message); } }

const tools = [
  { name: "get_server_health", description: "Report editorial pipeline health, storage root, and review boundary.", inputSchema: { type: "object", properties: {} } },
  { name: "create_editorial_project", description: "Create a new Clearon editorial project with an immutable initial revision.", inputSchema: { type: "object", properties: { slug: { type: "string" }, title: { type: "string" }, content_type: { type: "string", enum: CONTENT_TYPES }, content_format: { type: "string", enum: CONTENT_FORMATS }, content: { type: "string" }, protected_passages: { type: "array", items: { type: "string" }, description: "Exact passages, such as quotations or required language, that later revisions may not alter or remove." }, source_urls: { type: "array", items: { type: "string" } } }, required: ["slug", "title", "content_type", "content_format", "content"] } },
  { name: "list_editorial_projects", description: "List editorial projects and their workflow status.", inputSchema: { type: "object", properties: {} } },
  { name: "get_editorial_project", description: "Read project metadata and a current or specified immutable revision.", inputSchema: { type: "object", properties: { slug: { type: "string" }, revision: { type: "integer" } }, required: ["slug"] } },
  { name: "audit_revision", description: "Run transparent Clearon style heuristics against a revision. This is not an AI-authorship detector.", inputSchema: { type: "object", properties: { slug: { type: "string" }, revision: { type: "integer" } }, required: ["slug"] } },
  { name: "propose_revision", description: "Validate a proposed rewrite without saving it; checks the current fingerprint, protected passages, and style heuristics.", inputSchema: { type: "object", properties: { slug: { type: "string" }, base_sha256: { type: "string" }, revised_content: { type: "string" }, change_summary: { type: "string" } }, required: ["slug", "base_sha256", "revised_content"] } },
  { name: "apply_revision", description: "Append an immutable revision after an exact proposal review; never overwrites prior text.", inputSchema: { type: "object", properties: { slug: { type: "string" }, base_sha256: { type: "string" }, revised_content: { type: "string" }, change_summary: { type: "string" } }, required: ["slug", "base_sha256", "revised_content", "change_summary"] } },
  { name: "approve_revision", description: "Approve the current revision only after explicit editorial, factual, and quotation review confirmations.", inputSchema: { type: "object", properties: { slug: { type: "string" }, revision: { type: "integer" }, revision_sha256: { type: "string" }, approved_by: { type: "string" }, editorial_review_completed: { type: "boolean" }, factual_review_completed: { type: "boolean" }, quotation_review_completed: { type: "boolean" }, note: { type: "string" } }, required: ["slug", "revision", "revision_sha256", "editorial_review_completed", "factual_review_completed", "quotation_review_completed"] } },
  { name: "export_wordpress_payload", description: "Create a draft-only payload from the approved revision for a separate publishing dry run. Does not publish.", inputSchema: { type: "object", properties: { slug: { type: "string" }, excerpt: { type: "string" }, local_featured_image: { type: "string" }, categories: { type: "array", items: { type: "integer" } }, tags: { type: "array", items: { type: "integer" } }, trusted_html: { type: "boolean", description: "Required when exporting content_format=html because raw HTML is passed through without sanitization." } }, required: ["slug"] } }
];

const handlers = { get_server_health: health, create_editorial_project: createProject, list_editorial_projects: listProjects, get_editorial_project: getProject, audit_revision: auditRevision, propose_revision: proposeRevision, apply_revision: applyRevision, approve_revision: approveRevision, export_wordpress_payload: exportWordpressPayload };
function write(message) { process.stdout.write(`${JSON.stringify(message)}\n`); }
function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") return write({ jsonrpc: "2.0", id, result: { protocolVersion, serverInfo: { name: "clearon-editorial-pipeline-mcp", version: "0.1.0" }, capabilities: { tools: {} } } });
  if (method === "ping") return write({ jsonrpc: "2.0", id, result: {} });
  if (method === "tools/list") return write({ jsonrpc: "2.0", id, result: { tools } });
  if (["resources/list", "resources/templates/list", "prompts/list"].includes(method)) return write({ jsonrpc: "2.0", id, result: method === "resources/templates/list" ? { resourceTemplates: [] } : method === "resources/list" ? { resources: [] } : { prompts: [] } });
  if (["notifications/initialized", "notifications/cancelled", "notifications/progress"].includes(method)) return;
  if (method === "tools/call") {
    const handler = handlers[params?.name];
    if (!handler) return write({ jsonrpc: "2.0", id, result: fail(`Unknown tool: ${params?.name}`) });
    return Promise.resolve(handler(params.arguments || {})).then((result) => write({ jsonrpc: "2.0", id, result })).catch((error) => write({ jsonrpc: "2.0", id, result: fail(error.message) }));
  }
  write({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
}

let buffer = "";
const maxInputBytes = 10 * 1024 * 1024;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  if (Buffer.byteLength(buffer, "utf8") > maxInputBytes) { buffer = ""; return write({ jsonrpc: "2.0", error: { code: -32700, message: "MCP input exceeds the 10 MB limit" } }); }
  while (buffer.includes("\n")) {
    const index = buffer.indexOf("\n");
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    try { handle(JSON.parse(line)); } catch (error) { write({ jsonrpc: "2.0", error: { code: -32700, message: error.message } }); }
  }
});
process.stdin.resume();

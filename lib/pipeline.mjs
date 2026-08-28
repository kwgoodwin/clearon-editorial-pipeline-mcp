import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { marked } from "marked";
import { acquireFileLock } from "./file-lock.mjs";
import { auditText } from "./audit.mjs";

export const CONTENT_FORMATS = ["markdown", "html", "plain"];
export const CONTENT_TYPES = ["article", "linkedin", "x", "page", "other"];

export function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function validateSlug(slug) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(String(slug || ""))) throw new Error("slug must contain lowercase letters, numbers, and single hyphens only");
  return slug;
}

function revisionName(number) { return String(number).padStart(4, "0"); }
function now() { return new Date().toISOString(); }
function enforceContentSize(value) {
  if (Buffer.byteLength(String(value || ""), "utf8") > 2 * 1024 * 1024) throw new Error("editorial content exceeds the 2 MB limit");
}
function clean(value) {
  return String(value || "").trim();
}
function validateUrl(value, label = "URL") {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid absolute URL`);
  }
  if (!["http:", "https:"].includes(parsed.protocol)) throw new Error(`${label} must use http or https`);
  if (parsed.username || parsed.password) throw new Error(`${label} must not contain URL credentials`);
  parsed.hash = "";
  return parsed.toString();
}
function uniqueValidatedUrls(values) {
  return [...new Set((values || []).map((value) => clean(value)).filter(Boolean).map((value) => validateUrl(value, "source_url")))];
}
function paragraphBlocks(content) {
  return String(content).split(/\n\s*\n/).map((block) => block.trim()).filter(Boolean);
}
function protectedBlocks(content, passages) {
  return [...new Set((passages || []).map((passage) => {
    const text = clean(passage);
    if (!text) return "";
    const block = paragraphBlocks(content).find((candidate) => candidate.includes(text));
    if (!block) throw new Error(`protected_passage was not found in the initial content: ${text}`);
    return block;
  }).filter(Boolean))];
}

async function atomicJson(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, file);
}

async function withLock(projectDir, operation) {
  const lockPath = path.join(projectDir, ".lock");
  const release = await acquireFileLock(lockPath, { busyMessage: "project is currently being updated; retry after the other operation finishes" });
  try { return await operation(); }
  finally { await release(); }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
}

function safeMarkdownUrl(value) {
  const text = String(value || "").trim();
  if (/^(?:https?:|mailto:)/i.test(text) || /^(?:\/|#)/.test(text)) return text;
  return "";
}

export function markdownToHtml(markdown) {
  const renderer = new marked.Renderer();
  renderer.html = (token) => escapeHtml(token.text);
  renderer.link = function (token) {
    const href = safeMarkdownUrl(token.href);
    const label = this.parser.parseInline(token.tokens);
    if (!href) return label;
    const title = token.title ? ` title="${escapeHtml(token.title)}"` : "";
    return `<a href="${escapeHtml(href)}"${title}>${label}</a>`;
  };
  renderer.image = (token) => {
    const source = safeMarkdownUrl(token.href);
    if (!source) return escapeHtml(token.text || "");
    const title = token.title ? ` title="${escapeHtml(token.title)}"` : "";
    return `<img src="${escapeHtml(source)}" alt="${escapeHtml(token.text || "")}"${title}>`;
  };
  return marked.parse(String(markdown), { gfm: true, breaks: false, renderer }).trim();
}

function summarizeSourceAudit(report) {
  return {
    slug: report.slug,
    report_number: report.report_number,
    generated_at: report.generated_at,
    revision: report.revision,
    revision_sha256: report.revision_sha256,
    ready_for_human_approval: report.ready_for_human_approval === true,
    ready_for_publish_or_update: report.ready_for_publish_or_update === true,
    publish_update_gate: report.publish_update_gate || { blocked: true, reason: "missing_publish_update_gate" },
    publish_update_review_required_findings: report.publish_update_review_required_findings || [],
    pending_publish_update_review_findings: report.pending_publish_update_review_findings || [],
    approved_publish_update_findings: report.approved_publish_update_findings || []
  };
}

export class EditorialPipeline {
  constructor(root, options = {}) {
    this.root = path.resolve(root);
    this.sourceAuditRoot = options.sourceAuditRoot ? path.resolve(options.sourceAuditRoot) : "";
  }
  projectDir(slug) { return path.join(this.root, validateSlug(slug)); }
  async initialize() { await mkdir(this.root, { recursive: true, mode: 0o700 }); }
  async latestSourceAuditReport(slug) {
    if (!this.sourceAuditRoot) throw new Error("source audit root is not configured");
    const reportsDir = path.join(this.sourceAuditRoot, validateSlug(slug), "reports");
    let entries;
    try {
      entries = await readdir(reportsDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") throw new Error("no source audit reports were found for this article");
      throw error;
    }
    const reportNames = entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .filter((name) => /^\d+\.json$/.test(name))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const latest = reportNames.at(-1);
    if (!latest) throw new Error("no source audit reports were found for this article");
    return JSON.parse(await readFile(path.join(reportsDir, latest), "utf8"));
  }

  async createProject(args) {
    await this.initialize();
    const slug = validateSlug(args.slug);
    if (!args.title?.trim() || !args.content?.trim()) throw new Error("title and content are required");
    enforceContentSize(args.content);
    if (!CONTENT_FORMATS.includes(args.content_format)) throw new Error(`content_format must be one of: ${CONTENT_FORMATS.join(", ")}`);
    if (!CONTENT_TYPES.includes(args.content_type)) throw new Error(`content_type must be one of: ${CONTENT_TYPES.join(", ")}`);
    const dir = this.projectDir(slug);
    await mkdir(dir, { recursive: false, mode: 0o700 });
    try {
      await mkdir(path.join(dir, "revisions"), { recursive: false, mode: 0o700 });
      await mkdir(path.join(dir, "approvals"), { mode: 0o700 });
      await mkdir(path.join(dir, "handoffs"), { mode: 0o700 });
      const createdAt = now();
      const content = args.content.trimEnd() + "\n";
      const project = {
        schema_version: 1, slug, title: args.title.trim(), content_type: args.content_type,
        content_format: args.content_format, status: "draft", current_revision: 1,
        protected_passages: [...new Set((args.protected_passages || []).map((value) => clean(value)).filter(Boolean))],
        protected_blocks: protectedBlocks(content, args.protected_passages || []),
        source_urls: uniqueValidatedUrls(args.source_urls), created_at: createdAt, updated_at: createdAt
      };
      await writeFile(path.join(dir, "revisions", "0001.txt"), content, { encoding: "utf8", mode: 0o600 });
      await atomicJson(path.join(dir, "revisions", "0001.json"), { revision: 1, sha256: sha256(content), change_summary: "Initial draft", created_at: createdAt });
      await atomicJson(path.join(dir, "project.json"), project);
      return this.getProject(slug);
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  async readProject(slug) {
    const file = path.join(this.projectDir(slug), "project.json");
    return JSON.parse(await readFile(file, "utf8"));
  }

  async readRevision(slug, revision) {
    const project = await this.readProject(slug);
    const number = revision || project.current_revision;
    if (!Number.isInteger(number) || number < 1 || number > project.current_revision) throw new Error("revision is outside the project revision range");
    const base = path.join(this.projectDir(slug), "revisions", revisionName(number));
    const [content, metadata] = await Promise.all([readFile(`${base}.txt`, "utf8"), readFile(`${base}.json`, "utf8").then(JSON.parse)]);
    const contentSha256 = sha256(content);
    if (metadata.sha256 !== contentSha256) throw new Error(`stored revision content does not match recorded sha256 for revision ${number}`);
    return { content, metadata };
  }

  async getProject(slug, revision) {
    const project = await this.readProject(slug);
    const selected = await this.readRevision(slug, revision);
    return { project, revision: selected.metadata, content: selected.content };
  }

  async listProjects() {
    await this.initialize();
    const entries = await readdir(this.root, { withFileTypes: true });
    const projects = [];
    for (const entry of entries.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      try { projects.push(await this.readProject(entry.name)); } catch { /* ignore non-project directories */ }
    }
    return projects;
  }

  async proposeRevision(args) {
    const project = await this.readProject(args.slug);
    const current = await this.readRevision(args.slug, project.current_revision);
    if (args.base_sha256 !== current.metadata.sha256) throw new Error("base_sha256 does not match the current revision; reload the project before revising");
    if (!args.revised_content?.trim()) throw new Error("revised_content is required");
    enforceContentSize(args.revised_content);
    const content = args.revised_content.trimEnd() + "\n";
    const missingProtected = project.protected_passages.filter((passage) => !content.includes(passage));
    const missingProtectedBlocks = (project.protected_blocks || []).filter((block) => !paragraphBlocks(content).includes(block));
    return {
      ready_to_apply: missingProtected.length === 0 && missingProtectedBlocks.length === 0 && content !== current.content,
      base_revision: project.current_revision, base_sha256: current.metadata.sha256,
      proposed_revision: project.current_revision + 1, proposed_sha256: sha256(content),
      missing_protected_passages: missingProtected,
      changed_protected_blocks: missingProtectedBlocks,
      unchanged: content === current.content,
      audit: auditText(content),
      instruction: "Review the exact revision, protected-passage result, factual accuracy, quotations, and audit findings before calling apply_revision."
    };
  }

  async applyRevision(args) {
    const dir = this.projectDir(args.slug);
    return withLock(dir, async () => {
      const proposal = await this.proposeRevision(args);
      if (!proposal.ready_to_apply) {
        if (proposal.unchanged) throw new Error("revised content is unchanged");
        if (proposal.changed_protected_blocks?.length) throw new Error("revision removes or changes a protected block");
        throw new Error("revision removes or changes a protected passage");
      }
      const project = await this.readProject(args.slug);
      const number = project.current_revision + 1;
      const content = args.revised_content.trimEnd() + "\n";
      const createdAt = now();
      const base = path.join(dir, "revisions", revisionName(number));
      await writeFile(`${base}.txt`, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await atomicJson(`${base}.json`, { revision: number, sha256: sha256(content), base_sha256: args.base_sha256, change_summary: String(args.change_summary || "Editorial revision").trim(), created_at: createdAt });
      project.current_revision = number;
      project.status = "in_review";
      project.updated_at = createdAt;
      await atomicJson(path.join(dir, "project.json"), project);
      return this.getProject(args.slug);
    });
  }

  async approveRevision(args) {
    const dir = this.projectDir(args.slug);
    return withLock(dir, async () => {
      const project = await this.readProject(args.slug);
      const selected = await this.readRevision(args.slug, args.revision);
      if (args.revision !== project.current_revision) throw new Error("only the current revision can be approved");
      if (args.revision_sha256 !== selected.metadata.sha256) throw new Error("revision_sha256 does not match the selected revision");
      const checks = ["editorial_review_completed", "factual_review_completed", "quotation_review_completed"];
      const missing = checks.filter((key) => args[key] !== true);
      if (missing.length) throw new Error(`approval requires true confirmations for: ${missing.join(", ")}`);
      const approval = { revision: args.revision, revision_sha256: args.revision_sha256, approved_at: now(), approved_by: String(args.approved_by || "user").trim(), checks: Object.fromEntries(checks.map((key) => [key, true])), note: String(args.note || "").trim() };
      await atomicJson(path.join(dir, "approvals", `${revisionName(args.revision)}.json`), approval);
      project.status = "approved";
      project.updated_at = approval.approved_at;
      project.approved_revision = args.revision;
      project.approved_sha256 = args.revision_sha256;
      await atomicJson(path.join(dir, "project.json"), project);
      return { project, approval };
    });
  }

  async exportWordpressPayload(args) {
    const dir = this.projectDir(args.slug);
    return withLock(dir, async () => {
      const project = await this.readProject(args.slug);
      if (project.status !== "approved" || !project.approved_revision) throw new Error("project must have an approved current revision before export");
      const selected = await this.readRevision(args.slug, project.approved_revision);
      if (selected.metadata.sha256 !== project.approved_sha256) throw new Error("approved revision fingerprint mismatch");
      if (project.content_format === "html" && args.trusted_html !== true) {
        throw new Error("HTML export requires trusted_html=true because raw HTML is passed through without sanitization");
      }
      const content = project.content_format === "html" ? selected.content : project.content_format === "markdown" ? markdownToHtml(selected.content) : `<p>${selected.content.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n\s*\n/g, "</p>\n\n<p>").replace(/\n/g, "<br>\n")}</p>`;
      let sourceAudit = null;
      if (project.content_type === "article") {
        const report = await this.latestSourceAuditReport(project.slug);
        if (report.revision_sha256 !== project.approved_sha256) {
          throw new Error("latest source audit report does not match the approved revision fingerprint");
        }
        if (report.ready_for_human_approval !== true) {
          throw new Error("article export requires a source audit report that is ready for human approval");
        }
        sourceAudit = summarizeSourceAudit(report);
      }
      const exportedAt = now();
      const payload = {
        title: project.title, slug: project.slug, status: "draft", excerpt: String(args.excerpt || "").trim(), content,
        ...(args.local_featured_image ? { local_featured_image: args.local_featured_image } : {}),
        ...(Array.isArray(args.categories) ? { categories: args.categories } : {}),
        ...(Array.isArray(args.tags) ? { tags: args.tags } : {}),
        editorial_approval: { revision: project.approved_revision, sha256: project.approved_sha256, exported_at: exportedAt },
        ...(sourceAudit ? { source_audit: sourceAudit } : {})
      };
      const file = path.join(dir, "handoffs", `wordpress-r${revisionName(project.approved_revision)}.json`);
      await atomicJson(file, payload);
      project.status = "ready_for_wordpress";
      project.updated_at = exportedAt;
      await atomicJson(path.join(dir, "project.json"), project);
      const publishGateMessage = sourceAudit && sourceAudit.ready_for_publish_or_update !== true
        ? " Source-integrity review items are recorded in payload.source_audit.pending_publish_update_review_findings; dry runs may proceed, but publish/update must wait for explicit user approval."
        : "";
      return { payload_path: file, payload, instruction: `Run this payload through your separate WordPress or CMS dry-run workflow first. This tool does not publish.${publishGateMessage}` };
    });
  }
}

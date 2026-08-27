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

export class EditorialPipeline {
  constructor(root) { this.root = path.resolve(root); }
  projectDir(slug) { return path.join(this.root, validateSlug(slug)); }
  async initialize() { await mkdir(this.root, { recursive: true, mode: 0o700 }); }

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
        protected_passages: [...new Set(args.protected_passages || [])],
        source_urls: [...new Set(args.source_urls || [])], created_at: createdAt, updated_at: createdAt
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
    return {
      ready_to_apply: missingProtected.length === 0 && content !== current.content,
      base_revision: project.current_revision, base_sha256: current.metadata.sha256,
      proposed_revision: project.current_revision + 1, proposed_sha256: sha256(content),
      missing_protected_passages: missingProtected,
      unchanged: content === current.content,
      audit: auditText(content),
      instruction: "Review the exact revision, protected-passage result, factual accuracy, quotations, and audit findings before calling apply_revision."
    };
  }

  async applyRevision(args) {
    const dir = this.projectDir(args.slug);
    return withLock(dir, async () => {
      const proposal = await this.proposeRevision(args);
      if (!proposal.ready_to_apply) throw new Error(proposal.unchanged ? "revised content is unchanged" : "revision removes or changes a protected passage");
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
      const payload = {
        title: project.title, slug: project.slug, status: "draft", excerpt: String(args.excerpt || "").trim(), content,
        ...(args.local_featured_image ? { local_featured_image: args.local_featured_image } : {}),
        ...(Array.isArray(args.categories) ? { categories: args.categories } : {}),
        ...(Array.isArray(args.tags) ? { tags: args.tags } : {}),
        editorial_approval: { revision: project.approved_revision, sha256: project.approved_sha256, exported_at: now() }
      };
      const file = path.join(dir, "handoffs", `wordpress-r${revisionName(project.approved_revision)}.json`);
      await atomicJson(file, payload);
      project.status = "ready_for_wordpress";
      project.updated_at = payload.editorial_approval.exported_at;
      await atomicJson(path.join(dir, "project.json"), project);
      return { payload_path: file, payload, instruction: "Run this payload through your separate WordPress or CMS dry-run workflow first. This tool does not publish." };
    });
  }
}

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { auditText } from "../lib/audit.mjs";
import { EditorialPipeline, markdownToHtml } from "../lib/pipeline.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "clearon-editorial-"));
  const sourceAuditRoot = await mkdtemp(path.join(os.tmpdir(), "clearon-source-audit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(sourceAuditRoot, { recursive: true, force: true }));
  const pipeline = new EditorialPipeline(root, { sourceAuditRoot });
  const created = await pipeline.createProject({ slug: "test-article", title: "Test Article", content_type: "article", content_format: "markdown", content: "# A Title\n\nExperts say this is a pivotal moment.\n\n\"Protected quotation.\"", protected_passages: ["\"Protected quotation.\""], source_urls: ["https://example.com/source"] });
  return { pipeline, created, sourceAuditRoot };
}

async function writeSourceAuditReport({ sourceAuditRoot, slug, revisionSha256, readyForHumanApproval = true, readyForPublishOrUpdate = true, pendingFindings = [] }) {
  const reportsDir = path.join(sourceAuditRoot, slug, "reports");
  await mkdir(reportsDir, { recursive: true, mode: 0o700 });
  const report = {
    schema_version: 1,
    report_number: 1,
    generated_at: "2026-08-28T12:00:00.000Z",
    slug,
    revision: 2,
    revision_sha256: revisionSha256,
    ready_for_human_approval: readyForHumanApproval,
    ready_for_publish_or_update: readyForPublishOrUpdate,
    publish_update_gate: {
      blocked: !readyForPublishOrUpdate,
      reason: readyForPublishOrUpdate ? "" : "source_integrity_user_approval_required"
    },
    publish_update_review_required_findings: pendingFindings,
    pending_publish_update_review_findings: pendingFindings,
    approved_publish_update_findings: []
  };
  await writeFile(path.join(reportsDir, "0001.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

test("style audit exposes heuristics without claiming authorship detection", () => {
  const result = auditText("Moreover, experts say this is a pivotal moment — highlighting change.");
  assert.ok(result.finding_count >= 4);
  assert.match(result.detector_disclaimer, /not an AI-authorship detector/i);
});

test("Markdown export renders links and blocks unsafe HTML and URL schemes", () => {
  const html = markdownToHtml("A [source](https://example.com/a?b=1) and [unsafe](javascript:alert(1)).\n\n<strong>raw</strong>");
  assert.match(html, /<a href="https:\/\/example\.com\/a\?b=1">source<\/a>/);
  assert.doesNotMatch(html, /javascript:/);
  assert.match(html, /&lt;strong&gt;raw&lt;\/strong&gt;/);
});

test("revision proposal blocks removal of protected passages", async (t) => {
  const { pipeline, created } = await fixture(t);
  const proposal = await pipeline.proposeRevision({ slug: "test-article", base_sha256: created.revision.sha256, revised_content: "A rewrite without the quote." });
  assert.equal(proposal.ready_to_apply, false);
  assert.deepEqual(proposal.missing_protected_passages, ["\"Protected quotation.\""]);
});

test("revision proposal also blocks changing the protected block around preserved text", async (t) => {
  const { pipeline, created } = await fixture(t);
  const revised = '# A Title\n\nExperts say this is a pivotal moment.\n\nLead-in to "Protected quotation."';
  const proposal = await pipeline.proposeRevision({ slug: "test-article", base_sha256: created.revision.sha256, revised_content: revised });
  assert.equal(proposal.ready_to_apply, false);
  assert.equal(proposal.changed_protected_blocks.length, 1);
  await assert.rejects(() => pipeline.applyRevision({ slug: "test-article", base_sha256: created.revision.sha256, revised_content: revised, change_summary: "Context tweak" }), /protected block/);
});

test("project creation validates and normalizes source_urls", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "clearon-editorial-urls-"));
  const sourceAuditRoot = await mkdtemp(path.join(os.tmpdir(), "clearon-source-audit-urls-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(sourceAuditRoot, { recursive: true, force: true }));
  const pipeline = new EditorialPipeline(root, { sourceAuditRoot });
  await assert.rejects(() => pipeline.createProject({
    slug: "bad-urls",
    title: "Bad URLs",
    content_type: "article",
    content_format: "markdown",
    content: "# Title\n\nBody",
    source_urls: ["not a url"]
  }), /source_url/);
  const created = await pipeline.createProject({
    slug: "good-urls",
    title: "Good URLs",
    content_type: "article",
    content_format: "markdown",
    content: "# Title\n\nBody",
    source_urls: ["https://example.com/a#frag", " https://example.com/a "]
  });
  assert.deepEqual(created.project.source_urls, ["https://example.com/a"]);
});

test("stale fingerprints cannot append a revision", async (t) => {
  const { pipeline, created } = await fixture(t);
  const revised = "# A Title\n\nThe filing changes the deadline.\n\n\"Protected quotation.\"";
  await pipeline.applyRevision({ slug: "test-article", base_sha256: created.revision.sha256, revised_content: revised, change_summary: "Direct rewrite" });
  await assert.rejects(() => pipeline.applyRevision({ slug: "test-article", base_sha256: created.revision.sha256, revised_content: `${revised}\nMore`, change_summary: "Stale edit" }), /does not match/);
});

test("readRevision rejects tampered stored content even when metadata hash is unchanged", async (t) => {
  const { pipeline, created } = await fixture(t);
  const revised = "# A Title\n\nThe filing changes the deadline.\n\n\"Protected quotation.\"";
  await pipeline.applyRevision({ slug: "test-article", base_sha256: created.revision.sha256, revised_content: revised, change_summary: "Direct rewrite" });
  const tamperedPath = path.join(pipeline.projectDir("test-article"), "revisions", "0002.txt");
  await writeFile(tamperedPath, `${revised}\nTampered.\n`, { encoding: "utf8", mode: 0o600 });
  await assert.rejects(() => pipeline.readRevision("test-article", 2), /does not match recorded sha256/);
});

test("approval requires all human review confirmations and export stays draft-only", async (t) => {
  const { pipeline, created, sourceAuditRoot } = await fixture(t);
  const applied = await pipeline.applyRevision({ slug: "test-article", base_sha256: created.revision.sha256, revised_content: "# A Title\n\nThe filing changes the deadline.\n\n\"Protected quotation.\"", change_summary: "Direct rewrite" });
  await assert.rejects(() => pipeline.approveRevision({ slug: "test-article", revision: 2, revision_sha256: applied.revision.sha256, editorial_review_completed: true, factual_review_completed: false, quotation_review_completed: true }), /requires true/);
  await pipeline.approveRevision({ slug: "test-article", revision: 2, revision_sha256: applied.revision.sha256, editorial_review_completed: true, factual_review_completed: true, quotation_review_completed: true, approved_by: "test" });
  await writeSourceAuditReport({ sourceAuditRoot, slug: "test-article", revisionSha256: applied.revision.sha256 });
  const handoff = await pipeline.exportWordpressPayload({ slug: "test-article", excerpt: "Summary" });
  assert.equal(handoff.payload.status, "draft");
  assert.match(handoff.payload.content, /<h1>A Title<\/h1>/);
  assert.equal(handoff.payload.source_audit.ready_for_publish_or_update, true);
  assert.match(handoff.instruction, /dry-run workflow/i);
});

test("article export requires a matching source-audit report that is ready for human approval", async (t) => {
  const { pipeline, created } = await fixture(t);
  const applied = await pipeline.applyRevision({ slug: "test-article", base_sha256: created.revision.sha256, revised_content: "# A Title\n\nThe filing changes the deadline.\n\n\"Protected quotation.\"", change_summary: "Direct rewrite" });
  await pipeline.approveRevision({ slug: "test-article", revision: 2, revision_sha256: applied.revision.sha256, editorial_review_completed: true, factual_review_completed: true, quotation_review_completed: true, approved_by: "test" });
  await assert.rejects(() => pipeline.exportWordpressPayload({ slug: "test-article", excerpt: "Summary" }), /source audit report/);
});

test("article export records pending source-integrity publish or update review items without blocking dry-run handoff", async (t) => {
  const { pipeline, created, sourceAuditRoot } = await fixture(t);
  const applied = await pipeline.applyRevision({ slug: "test-article", base_sha256: created.revision.sha256, revised_content: "# A Title\n\nThe filing changes the deadline.\n\n\"Protected quotation.\"", change_summary: "Direct rewrite" });
  await pipeline.approveRevision({ slug: "test-article", revision: 2, revision_sha256: applied.revision.sha256, editorial_review_completed: true, factual_review_completed: true, quotation_review_completed: true, approved_by: "test" });
  await writeSourceAuditReport({
    sourceAuditRoot,
    slug: "test-article",
    revisionSha256: applied.revision.sha256,
    readyForHumanApproval: true,
    readyForPublishOrUpdate: false,
    pendingFindings: [{ type: "source_integrity", source_id: "src-1", warning: "Registered source text no longer matches its recorded integrity fingerprint." }]
  });
  const handoff = await pipeline.exportWordpressPayload({ slug: "test-article", excerpt: "Summary" });
  assert.equal(handoff.payload.source_audit.ready_for_human_approval, true);
  assert.equal(handoff.payload.source_audit.ready_for_publish_or_update, false);
  assert.equal(handoff.payload.source_audit.pending_publish_update_review_findings.length, 1);
  assert.match(handoff.instruction, /publish\/update must wait/i);
});

test("HTML export requires explicit trusted_html opt-in", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "clearon-editorial-html-"));
  const sourceAuditRoot = await mkdtemp(path.join(os.tmpdir(), "clearon-source-audit-html-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(sourceAuditRoot, { recursive: true, force: true }));
  const pipeline = new EditorialPipeline(root, { sourceAuditRoot });
  const created = await pipeline.createProject({
    slug: "html-article",
    title: "HTML Article",
    content_type: "article",
    content_format: "html",
    content: "<p>Trusted HTML</p>"
  });
  await pipeline.approveRevision({
    slug: "html-article",
    revision: 1,
    revision_sha256: created.revision.sha256,
    editorial_review_completed: true,
    factual_review_completed: true,
    quotation_review_completed: true
  });
  await assert.rejects(() => pipeline.exportWordpressPayload({ slug: "html-article" }), /trusted_html=true/);
  await assert.rejects(() => pipeline.exportWordpressPayload({ slug: "html-article", trusted_html: true }), /source audit report/);
});

test("non-article HTML export still requires explicit trusted_html opt-in but not a source-audit report", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "clearon-editorial-html-page-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceAuditRoot = await mkdtemp(path.join(os.tmpdir(), "clearon-source-audit-page-"));
  t.after(() => rm(sourceAuditRoot, { recursive: true, force: true }));
  const pipeline = new EditorialPipeline(root, { sourceAuditRoot });
  const created = await pipeline.createProject({
    slug: "html-page",
    title: "HTML Page",
    content_type: "page",
    content_format: "html",
    content: "<p>Trusted HTML</p>"
  });
  await pipeline.approveRevision({
    slug: "html-page",
    revision: 1,
    revision_sha256: created.revision.sha256,
    editorial_review_completed: true,
    factual_review_completed: true,
    quotation_review_completed: true
  });
  await assert.rejects(() => pipeline.exportWordpressPayload({ slug: "html-page" }), /trusted_html=true/);
  const handoff = await pipeline.exportWordpressPayload({ slug: "html-page", trusted_html: true });
  assert.equal(handoff.payload.content, "<p>Trusted HTML</p>\n");
});

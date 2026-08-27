import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { auditText } from "../lib/audit.mjs";
import { EditorialPipeline, markdownToHtml } from "../lib/pipeline.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "clearon-editorial-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pipeline = new EditorialPipeline(root);
  const created = await pipeline.createProject({ slug: "test-article", title: "Test Article", content_type: "article", content_format: "markdown", content: "# A Title\n\nExperts say this is a pivotal moment.\n\n\"Protected quotation.\"", protected_passages: ["\"Protected quotation.\""], source_urls: ["https://example.com/source"] });
  return { pipeline, created };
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
  const { pipeline, created } = await fixture(t);
  const applied = await pipeline.applyRevision({ slug: "test-article", base_sha256: created.revision.sha256, revised_content: "# A Title\n\nThe filing changes the deadline.\n\n\"Protected quotation.\"", change_summary: "Direct rewrite" });
  await assert.rejects(() => pipeline.approveRevision({ slug: "test-article", revision: 2, revision_sha256: applied.revision.sha256, editorial_review_completed: true, factual_review_completed: false, quotation_review_completed: true }), /requires true/);
  await pipeline.approveRevision({ slug: "test-article", revision: 2, revision_sha256: applied.revision.sha256, editorial_review_completed: true, factual_review_completed: true, quotation_review_completed: true, approved_by: "test" });
  const handoff = await pipeline.exportWordpressPayload({ slug: "test-article", excerpt: "Summary" });
  assert.equal(handoff.payload.status, "draft");
  assert.match(handoff.payload.content, /<h1>A Title<\/h1>/);
  assert.match(handoff.instruction, /dry-run workflow/i);
});

test("HTML export requires explicit trusted_html opt-in", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "clearon-editorial-html-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pipeline = new EditorialPipeline(root);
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
  const handoff = await pipeline.exportWordpressPayload({ slug: "html-article", trusted_html: true });
  assert.equal(handoff.payload.content, "<p>Trusted HTML</p>\n");
});

const checks = [
  ["negative_pivot", /\b(?:it(?:'s| is)|this is) not\b[^.!?]{0,120}\b(?:it(?:'s| is)|but|rather)\b/gi, "Replace hollow 'not X, but Y' framing with the direct point."],
  ["filler_frame", /\b(?:to be clear|let's be clear|it(?:'s| is) worth noting|to be honest|quite frankly|at the end of the day)\b/gi, "State the point without a throat-clearing phrase."],
  ["formulaic_transition", /\b(?:moreover|furthermore|additionally|in today's|in an era where|when it comes to)\b/gi, "Use direct connective prose when a transition is needed."],
  ["inflated_vocabulary", /\b(?:robust|comprehensive|leverage|underscores?|delve|seamless|pivotal|landscape|realm|tapestry|showcasing|actionable|impactful|ever-evolving)\b/gi, "Prefer a simpler, more specific word."],
  ["vague_attribution", /\b(?:experts say|observers note|critics argue|industry reports|some believe)\b/gi, "Name the source or make the attribution precise."],
  ["inflated_significance", /\b(?:pivotal moment|broader shift|turning point|deeply important|crucial moment)\b/gi, "Explain the concrete consequence instead of asserting importance."],
  ["fake_depth_ing", /\b(?:highlighting|underscoring|reflecting|symbolizing|showcasing|demonstrating)\b/gi, "Check whether the participial phrase adds evidence or only fog."],
  ["inflated_copula", /\b(?:serves as|stands as|boasts)\b/gi, "Prefer 'is' or 'has' when it is clearer."],
  ["em_dash", /—/g, "Use ordinary punctuation unless the dash is genuinely necessary."],
  ["decorative_bold", /\*\*[^*]+\*\*/g, "Keep bold only when it has a real navigational purpose."]
];

function excerpt(text, index, length) {
  const start = Math.max(0, index - 45);
  const end = Math.min(text.length, index + length + 45);
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

export function auditText(text) {
  const findings = [];
  for (const [rule, expression, guidance] of checks) {
    expression.lastIndex = 0;
    for (const match of text.matchAll(expression)) {
      findings.push({ rule, match: match[0], excerpt: excerpt(text, match.index, match[0].length), guidance });
      if (findings.length >= 100) break;
    }
  }
  const paragraphs = text.split(/\n\s*\n/).map((value) => value.trim()).filter(Boolean);
  const openingWords = paragraphs.map((value) => value.toLowerCase().match(/[a-z']+/)?.[0]).filter(Boolean);
  const repeatedOpenings = [...new Set(openingWords.filter((word, index) => openingWords.indexOf(word) !== index))];
  return {
    standard: "clearon-human-draft-editor",
    detector_disclaimer: "These are transparent editorial heuristics, not an AI-authorship detector or probability score.",
    finding_count: findings.length,
    findings,
    structural_notes: repeatedOpenings.length ? [`Repeated paragraph openings: ${repeatedOpenings.join(", ")}`] : [],
    requires_human_judgment: true
  };
}

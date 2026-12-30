export function buildGithubIssueTemplate(targetLabel = "agent-ready"): string {
  return [
    `name: "LDCA Agent Task"`,
    `description: "Create a structured task for LDCA (triggers automatically when labeled ${targetLabel})"`,
    `title: "[LDCA] "`,
    `labels: ["${targetLabel}"]`,
    `body:`,
    `  - type: markdown`,
    `    attributes:`,
    `      value: |`,
    `        This issue triggers LDCA when the \`${targetLabel}\` label is applied.`,
    `        Priority labels: \`production-bug\`/\`p0\` (highest), \`bug\`/\`security\`/\`p1\`, \`high\`/\`p2\`, \`enhancement\`/\`p3\`, \`docs\` (7), \`low\` (9).`,
    `  - type: dropdown`,
    `    id: area`,
    `    attributes:`,
    `      label: "Area / Scope"`,
    `      options:`,
    `        - "Bug fix"`,
    `        - "Feature / Enhancement"`,
    `        - "Tests / Verification"`,
    `        - "Refactor / Chore"`,
    `        - "Docs"`,
    `    validations:`,
    `      required: true`,
    `  - type: textarea`,
    `    id: goal`,
    `    attributes:`,
    `      label: "Task Description & Context"`,
    `      description: "What should LDCA investigate and change?"`,
    `      placeholder: "Describe the expected behavior, affected files, and reproduction steps if applicable."`,
    `    validations:`,
    `      required: true`,
    `  - type: textarea`,
    `    id: acceptance`,
    `    attributes:`,
    `      label: "Acceptance Criteria"`,
    `      placeholder: "- [ ] Tests pass\\n- [ ] Typecheck and lint pass"`,
    `    validations:`,
    `      required: true`,
    `  - type: textarea`,
    `    id: constraints`,
    `    attributes:`,
    `      label: "Constraints (Optional)"`,
    `      placeholder: "Files not to touch, branch/PR notes, etc."`,
  ].join("\n") + "\n";
}

export function buildGitlabIssueTemplate(targetLabel = "agent-ready"): string {
  return [
    `## Task Description & Context`,
    ``,
    `<!-- What should LDCA investigate and change? -->`,
    ``,
    `## Area / Scope`,
    ``,
    `- [ ] Bug fix`,
    `- [ ] Feature / Enhancement`,
    `- [ ] Tests / Verification`,
    `- [ ] Refactor / Chore`,
    `- [ ] Docs`,
    ``,
    `## Acceptance Criteria`,
    ``,
    `- [ ] Tests pass`,
    `- [ ] Typecheck and lint pass`,
    ``,
    `## Constraints (Optional)`,
    ``,
    `<!-- Files not to touch, branch/MR notes, etc. -->`,
    ``,
    `/label ~"${targetLabel}"`,
    `<!-- Priority labels: production-bug / p0 (highest), bug / security / p1, high / p2, enhancement / p3, docs (7), low (9) -->`,
  ].join("\n") + "\n";
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

export function extractRuleLabel(matchText: string, fallback = "agent-ready"): string {
  try {
    const parsed = JSON.parse(matchText || "{}") as Record<string, unknown>;
    const v = parsed["label.name"];
    return typeof v === "string" && v.trim() ? v.trim() : fallback;
  } catch {
    return fallback;
  }
}

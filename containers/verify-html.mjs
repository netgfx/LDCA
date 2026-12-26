// Runs inside a SECOND clean Podman container with --network=none and zero host mounts.
// Reads artifact JSON from stdin and prints structured pass/fail verification JSON.

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (raw += chunk));
process.stdin.on("end", () => {
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (err) {
    console.log(
      JSON.stringify({
        passed: false,
        checks: [{ name: "stdin-json", passed: false, detail: err.message }],
      })
    );
    process.exit(1);
  }

  const content = String(payload.content || "");
  const requiredTerms = Array.isArray(payload.requiredTerms) ? payload.requiredTerms : [];
  const lower = content.toLowerCase();

  const checks = [
    {
      name: "non-empty-size",
      passed: content.length >= 1000,
      detail: `${content.length} chars (minimum 1000)`,
    },
    {
      name: "html5-structure",
      passed:
        lower.includes("<!doctype html>") &&
        lower.includes("<html") &&
        lower.includes("<head>") &&
        lower.includes("<body>") &&
        lower.includes("</html>"),
      detail: "Valid <!doctype html>, <html>, <head>, and <body> structure",
    },
    {
      name: "self-contained-styles",
      passed: lower.includes("<style>") && lower.includes("</style>"),
      detail: "Inline CSS present (renders cleanly offline)",
    },
  ];

  const scriptBodies = [...content.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join("\n");
  const hasUnsafeEval = /\beval\s*\(|new\s+Function\s*\(/.test(scriptBodies);
  checks.push({
    name: "no-dynamic-eval",
    passed: !hasUnsafeEval,
    detail: hasUnsafeEval
      ? "Found eval() or new Function() inside a <script> block"
      : "No eval() or new Function() found in <script> blocks",
  });

  const hasDarkPreLightCodeBug =
    /pre\s*\{[^}]*background\s*:\s*#[0-3]/i.test(content) &&
    /(?:^|\n|\s)code\s*\{[^}]*background\s*:/i.test(content) &&
    !/pre\s+code\s*\{[^}]*background\s*:\s*(?:transparent|none|inherit)/i.test(content);
  checks.push({
    name: "pre-code-contrast",
    passed: !hasDarkPreLightCodeBug,
    detail: hasDarkPreLightCodeBug
      ? "Nested <code> inside dark <pre> overrides background (add `pre code { background: transparent; }`)"
      : "No nested dark-<pre> / light-<code> contrast override detected",
  });

  const missingTerms = requiredTerms.filter((t) => !lower.includes(String(t).toLowerCase()));
  checks.push({
    name: "required-architecture-terms",
    passed: missingTerms.length === 0,
    detail:
      missingTerms.length === 0
        ? `All ${requiredTerms.length} required terms present`
        : `Missing terms: ${missingTerms.join(", ")}`,
  });

  const passed = checks.every((c) => c.passed);
  console.log(JSON.stringify({ passed, checks }));
  process.exit(passed ? 0 : 1);
});

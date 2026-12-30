/**
 * Built-in agent question helper (zero dependencies, delivered via sessionPlan.filesToWrite).
 * Allows any containerized agent CLI to pause its run and ask the human a clarifying question
 * (replied on GitHub/GitLab mentioning the issue creator, or via desktop notification + LDCA UI).
 */

export const QUESTION_HELPER_PATH = "/tmp/ldca-session/ldca-ask.mjs";

export function buildQuestionInstruction(): string {
  return [
    "## Asking the human (when blocked)",
    "If you hit an ambiguity, missing requirement, or choice between options that you",
    "cannot resolve safely from the repository or guardrails, DO NOT guess.",
    "Ask the human through your shell tool:",
    `  node ${QUESTION_HELPER_PATH} \\`,
    '    --question "<one clear question>" \\',
    '    [--option "<Option A>"] [--option "<Option B>"] \\',
    '    [--context "<relevant file path or brief rationale>"]',
    "",
    "After this command succeeds, STOP immediately without editing further or guessing.",
    "The host pauses this task in Waiting for Response, notifies the human (GitHub/GitLab",
    "issue reply mentioning the creator, or desktop notification + LDCA UI), and resumes",
    "you automatically with their answer.",
    "Never include secrets, credentials, tokens, or .env contents in a question.",
  ].join("\n");
}

/** Zero-dependency ESM CLI helper invoked inside isolated containers via `node`. */
export function buildQuestionHelperSource(): string {
  return `// LDCA per-run human question helper (delivered via sessionPlan.filesToWrite).
// Zero external dependencies; uses LDCA_GATEWAY_URL + LDCA_TASK_TOKEN from env.
const BASE = (process.env.LDCA_GATEWAY_URL || "").replace(/\\/+$/, "");
const TOKEN = process.env.LDCA_TASK_TOKEN || "";
const TIMEOUT_MS = 15_000;

function fail(msg) {
  process.stderr.write(\`[ldca-ask] \${msg}\\n\`);
  process.exit(1);
}

if (!BASE || !TOKEN) {
  fail("Missing LDCA_GATEWAY_URL or LDCA_TASK_TOKEN");
}

function parseArgs(argv) {
  let question = "";
  let context = "";
  const options = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--question" && i + 1 < argv.length) {
      question = String(argv[++i]);
    } else if (a === "--option" && i + 1 < argv.length) {
      options.push(String(argv[++i]));
    } else if (a === "--context" && i + 1 < argv.length) {
      context = String(argv[++i]);
    }
  }
  return { question: question.trim(), options: options.map((s) => s.trim()).filter(Boolean), context: context.trim() };
}

async function main() {
  const { question, options, context } = parseArgs(process.argv.slice(2));
  if (!question) {
    fail('Usage: node ${QUESTION_HELPER_PATH} --question "<question>" [--option "<opt>"] [--context "<why>"]');
  }
  const payload = {
    question,
    options,
    ...(context ? { context } : {}),
  };
  const res = await fetch(\`\${BASE}/broker/questions\`, {
    method: "POST",
    headers: {
      authorization: \`Bearer \${TOKEN}\`,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const errMsg = json && typeof json.error === "string" ? json.error : text || \`HTTP \${res.status}\`;
    fail(\`\${res.status}: \${errMsg}\`);
  }
  console.log(\`[ldca-ask] Question \${json?.questionId || "recorded"} posted via \${json?.channel || "local"} (status=waiting_for_response). Stop now and wait for the human reply.\`);
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
`;
}

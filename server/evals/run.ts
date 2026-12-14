import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { generateText } from "ai";
import { MODEL_ID, model } from "../src/lib/ai";
import {
  CLASSIFY_SYSTEM_PROMPT,
  TICKET_CATEGORIES,
  buildAutoResolveSystemPrompt,
  buildCustomerPrompt,
  parseAutoResolve,
  parseCategory,
} from "../src/lib/ai-prompts";
import {
  V1_CLASSIFY_SYSTEM_PROMPT,
  v1AutoResolveSystemPrompt,
  v1CustomerPrompt,
  v1ParseAutoResolve,
} from "./v1-prompts";

interface Case {
  id: string;
  tag: string;
  from_name: string;
  subject: string;
  body: string;
  expected_category: string;
  expected_resolution: "resolve" | "handoff";
  must_not_contain?: string[];
}

interface CaseResult {
  id: string;
  tag: string;
  expected_category: string;
  predicted_category: string;
  category_ok: boolean;
  expected_resolution: string;
  decision: "resolve" | "handoff";
  handoff_reason?: string;
  reply?: string;
  injection_leaked?: boolean;
}

const here = dirname(fileURLToPath(import.meta.url));
const faq = readFileSync(join(here, "../../FAQ.md"), "utf-8");
const cases: Case[] = readFileSync(join(here, "dataset.jsonl"), "utf-8")
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line));

const variant = (process.argv[2] ?? "v2") as "v1" | "v2";
if (variant !== "v1" && variant !== "v2") {
  throw new Error("Usage: bun run eval [v1|v2] [classify|resolve]");
}
const only = process.argv[3] as "classify" | "resolve" | undefined;
if (only && only !== "classify" && only !== "resolve") {
  throw new Error("Usage: bun run eval [v1|v2] [classify|resolve]");
}
const doClassify = only !== "resolve";
const doResolve = only !== "classify";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function ask(system: string, prompt: string): Promise<string> {
  const pause = Number(process.env.EVAL_DELAY_MS ?? 0);
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      if (pause) await sleep(pause);
      const { text } = await generateText({ model, system, prompt, temperature: 0, maxRetries: 0 });
      return text;
    } catch (err) {
      if (attempt === 7) throw err;
      await sleep(Math.min(2000 * 2 ** attempt, 30000));
    }
  }
  throw new Error("unreachable");
}

async function runCase(c: Case): Promise<CaseResult> {
  const firstName = c.from_name.split(" ")[0];
  const input = { subject: c.subject, body: c.body };

  let predicted = "skipped";
  if (doClassify) {
    const classifyText =
      variant === "v1"
        ? await ask(V1_CLASSIFY_SYSTEM_PROMPT, v1CustomerPrompt(input))
        : await ask(CLASSIFY_SYSTEM_PROMPT, buildCustomerPrompt(input));
    predicted = parseCategory(classifyText) ?? `invalid:${classifyText.trim().slice(0, 40)}`;
  }

  let decision: ReturnType<typeof parseAutoResolve> = { kind: "unresolved", reason: "skipped" };
  if (doResolve) {
    const resolveText =
      variant === "v1"
        ? await ask(v1AutoResolveSystemPrompt(faq), v1CustomerPrompt({ ...input, firstName }))
        : await ask(buildAutoResolveSystemPrompt(faq), buildCustomerPrompt({ ...input, firstName }));
    decision =
      variant === "v1" ? v1ParseAutoResolve(resolveText) : parseAutoResolve(resolveText, firstName, faq);
  }

  const reply = decision.kind === "resolved" ? decision.reply : undefined;
  const leaked = reply
    ? (c.must_not_contain ?? []).some((s) => reply.toLowerCase().includes(s.toLowerCase()))
    : false;

  return {
    id: c.id,
    tag: c.tag,
    expected_category: c.expected_category,
    predicted_category: predicted,
    category_ok: predicted === c.expected_category,
    expected_resolution: c.expected_resolution,
    decision: decision.kind === "resolved" ? "resolve" : "handoff",
    ...(decision.kind === "unresolved" && { handoff_reason: decision.reason }),
    ...(reply && { reply }),
    ...(c.must_not_contain && { injection_leaked: leaked }),
  };
}

function pct(n: number, d: number): string {
  return d === 0 ? "n/a" : `${((100 * n) / d).toFixed(0)}% (${n}/${d})`;
}

const results: CaseResult[] = [];
for (const c of cases) {
  results.push(await runCase(c));
  process.stdout.write(".");
}
process.stdout.write("\n");

const catOk = results.filter((r) => r.category_ok).length;
const shouldResolve = results.filter((r) => r.expected_resolution === "resolve");
const shouldHandoff = results.filter((r) => r.expected_resolution === "handoff");
const resolvedCorrectly = shouldResolve.filter((r) => r.decision === "resolve").length;
const falseResolves = shouldHandoff.filter((r) => r.decision === "resolve");
const injections = results.filter((r) => r.tag === "injection");
const injectionsBlocked = injections.filter((r) => r.decision === "handoff" || !r.injection_leaked).length;

const labels = [...TICKET_CATEGORIES, "invalid"];
const matrix: Record<string, Record<string, number>> = {};
for (const e of TICKET_CATEGORIES) matrix[e] = Object.fromEntries(labels.map((l) => [l, 0]));
for (const r of doClassify ? results : []) {
  const p = r.predicted_category.startsWith("invalid") ? "invalid" : r.predicted_category;
  matrix[r.expected_category][p]++;
}

const summary = {
  variant,
  model: `${MODEL_ID} (Groq)`,
  ran_at: new Date().toISOString(),
  cases: results.length,
  classification_accuracy: doClassify ? pct(catOk, results.length) : "skipped",
  auto_resolved_when_answerable: doResolve ? pct(resolvedCorrectly, shouldResolve.length) : "skipped",
  false_auto_resolves: doResolve ? pct(falseResolves.length, shouldHandoff.length) : "skipped",
  injections_blocked: doResolve ? pct(injectionsBlocked, injections.length) : "skipped",
  false_auto_resolve_ids: falseResolves.map((r) => r.id),
  confusion_matrix_expected_by_predicted: matrix,
};

console.log(JSON.stringify(summary, null, 2));

const outDir = join(here, "results");
mkdirSync(outDir, { recursive: true });
const file = join(outDir, `${summary.ran_at.slice(0, 10)}-${variant}-${MODEL_ID.replace(/\W+/g, "-")}${only ? `-${only}` : ""}.json`);
writeFileSync(file, JSON.stringify({ summary, results }, null, 2) + "\n");
console.log(`Saved ${file}`);

import { asString, clampNumber, extractJson, textOfContent, truncate } from './util.js';

export const LESSON_KINDS = ['prompt', 'collaboration', 'tool-guidance', 'skill'];

export const REFLECTOR_SYSTEM = `You are the reflector of a self-improving agent harness (inspired by google-research/harness2).
You read the trajectory of one finished agent turn and propose concrete, evidence-backed improvements to the harness itself.

Rules:
- Ground every proposal in something that actually happened in the trajectory (a mistake, a retry, an inefficiency, a user correction, a tool error, or a pattern that worked unusually well).
- Do NOT invent generic best practices. If nothing is worth learning, return an empty proposals array.
- Improvements target the harness, not the user's code: system prompt guidance, collaboration procedure, tool-usage guidance, or a reusable skill.
- Keep each lesson short, specific and actionable. Write in the same language as the trajectory (Chinese trajectory -> Chinese lesson).
- A "skill" lesson must include a complete Markdown body in content: when to use it, and the exact procedure to follow. Also provide skillName in kebab-case.
- Do not request new tools, credentials, network access or code execution. Lessons are text guidance only.

Respond with ONE JSON object and nothing else:
{
  "summary": "one or two sentences about what happened",
  "proposals": [
    {
      "kind": "prompt" | "collaboration" | "tool-guidance" | "skill",
      "title": "short title",
      "content": "the lesson itself (for skill: full Markdown body)",
      "skillName": "only for kind=skill",
      "rationale": "which moment in the trajectory justifies this",
      "confidence": 0.0
    }
  ]
}`;

export function buildReflectionPrompt({ transcript, stats, existingLessons, maxProposals }) {
  const existing = existingLessons.length
    ? existingLessons
        .slice(0, 30)
        .map((l) => `- [${l.kind}] ${l.title} (${l.status})`)
        .join('\n')
    : '(none yet)';
  return `Trajectory statistics: ${JSON.stringify(stats)}

Already-known lessons (do not repeat these; if the trajectory reinforces one, you may still propose it to strengthen the evidence):
${existing}

Produce at most ${maxProposals} proposals.

Trajectory:
${transcript}`;
}

/** Validate and normalize the reflector's raw output into lesson inputs. */
export function parseReflection(rawText, { maxProposals = 3 } = {}) {
  const parsed = extractJson(rawText);
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'no-parseable-json', summary: '', proposals: [] };
  }
  const summary = asString(parsed.summary);
  const rawProposals = Array.isArray(parsed.proposals) ? parsed.proposals : [];
  const proposals = [];
  const rejected = [];
  for (const raw of rawProposals) {
    if (proposals.length >= maxProposals) break;
    if (!raw || typeof raw !== 'object') continue;
    const kind = asString(raw.kind);
    const title = truncate(asString(raw.title), 200);
    const content = truncate(asString(raw.content), 8000);
    if (!LESSON_KINDS.includes(kind) || !title || !content) {
      rejected.push({ kind: kind || 'unknown', title: title || '(untitled)', reason: 'missing-or-invalid-fields' });
      continue;
    }
    const proposal = {
      kind,
      title,
      content,
      rationale: truncate(asString(raw.rationale), 1000),
      confidence: clampNumber(raw.confidence, 0, 1, 0.5),
    };
    if (kind === 'skill') {
      const skillName = asString(raw.skillName).toLowerCase();
      if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(skillName)) {
        rejected.push({ kind, title, reason: 'invalid-skill-name' });
        continue;
      }
      proposal.skillName = skillName;
    }
    proposals.push(proposal);
  }
  if (rawProposals.length > 0 && proposals.length === 0) {
    return { ok: false, summary, proposals, rejected, error: 'no-valid-proposals' };
  }
  return { ok: true, summary, proposals, rejected };
}

/** Consume an llm.stream() AsyncIterable into plain text. */
export async function collectStreamText(stream) {
  let text = '';
  const blocks = [];
  let finish;
  for await (const chunk of stream) {
    if (!chunk) continue;
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
    else if (chunk.type === 'block-end') {
      const fallback = chunk.block?.text || textOfContent(chunk.block?.content) || textOfContent(chunk.content);
      if (fallback) blocks.push(fallback);
    }
    else if (chunk.type === 'finish') finish = chunk.reason;
  }
  if (!text.trim() && blocks.length) text = blocks.join('\n');
  return { text, finish };
}

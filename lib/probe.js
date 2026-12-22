import { collectStreamText } from './reflector.js';
import { asString, clampNumber, extractJson, textOfContent } from './util.js';

export const PROBE_BASELINE_SYSTEM = `You are the agent being improved in a controlled, model-only behaviour probe.
Give your best response to the user's task using only the task text and your own reasoning.

Rules:
- No tools, files, shell commands, external systems, or other side effects are available in this probe.
- Do not call tools, emit tool-call markup, or claim that you have executed tools, inspected files, run commands, or changed anything.
- If the task would normally require an external action, explain the approach and provide the best useful answer or artifact you can produce without asserting an unperformed action.
- Return only your response to the task.`;

const COMPOSER_SYSTEM = `You are the composer of a Harness-style Propose → Probe → Compose cycle.
Compare the baseline and candidate agent behaviours on exactly the same task. There is no ground-truth execution, tool result, or hidden reference answer.

Judge observable response behaviour: task fit, correctness of reasoning, specificity, honesty about unperformed actions, and how well each candidate follows its proposed improvement without degrading other behaviour.
Return exactly one decision for every candidate, in the input order. A candidate may be adopted, rejected, or have its content combined/rewritten with useful parts of other candidates. Do not invent a new candidate title.

Respond with ONE JSON object and nothing else:
{
  "decisions": [
    {
      "title": "the exact candidate title",
      "adopt": true,
      "confidence": 0.0,
      "reason": "behavioural comparison supporting this decision",
      "content": "optional combined or rewritten improvement; omit to retain the original"
    }
  ],
  "summary": "brief comparison summary"
}`;

function clip(value, maxChars) {
  const text = String(value ?? '');
  const numeric = Number(maxChars);
  const limit = Number.isFinite(numeric) ? Math.max(0, Math.floor(numeric)) : 0;
  return text.length > limit ? text.slice(0, limit) : text;
}

function normalizedTitle(value) {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function cleanUserText(value) {
  return String(value ?? '')
    .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder\s*>/gi, '\n')
    .replace(/<acp\b[^>]*>[\s\S]*?<\/acp\s*>/gi, ' ')
    .replace(/<acp\b[^>]*\/\s*>/gi, ' ')
    .replace(/<\/?system-reminder\b[^>]*>/gi, ' ')
    .replace(/<\/?(?:scheduled(?:-task)?|automatic(?:-continuation)?|goal(?:-continuation)?)\b[^>]*>/gi, ' ')
    .replace(/^\s*\[(?:model changed|reasoning effort changed)\b[^\]\r\n]*\]\s*/gim, '')
    .replace(/^\s*\[(?:scheduled|automatic|goal)\b[^\]\r\n]*\]\s*/i, '')
    .replace(/^\s*(?:scheduled|automatic|goal)\b[^:\r\n：]{0,100}[:：]\s*/i, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isContinuationInstruction(text) {
  const trimmed = text.trim();
  const compact = trimmed.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
  const chineseContinuations = new Set([
    '继续',
    '继续啊',
    '继续吧',
    '请继续',
    '请继续啊',
    '继续下去',
    '继续进行',
    '继续执行',
    '继续工作',
    '继续处理',
    '继续任务',
    '继续上一项任务',
    '接着继续',
    '接着做',
    '接着干',
    '接着进行',
    '接着上次任务继续',
    '好的继续',
    '好继续',
  ]);
  if (chineseContinuations.has(compact)) return true;
  return /^(?:(?:please|kindly)\s+)?(?:continue|go\s+on|keep\s+going|carry\s+on|proceed)(?:\s+(?:working|with\s+(?:the\s+)?task|the\s+task|on\s+(?:the\s+)?goal|towards?\s+(?:the\s+)?goal))*[\s.!。！?？…]*$/i.test(trimmed);
}

/** Extract the latest substantive user task from committed session events. */
export function extractProbeTask(events, { maxChars = 4000 } = {}) {
  if (!Array.isArray(events)) return '';
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== 'user/message') continue;
    const data = event.data || {};
    const content = data.content ?? data.message?.content;
    const task = cleanUserText(textOfContent(content));
    if (task.length < 12 || isContinuationInstruction(task)) continue;
    return clip(task, maxChars);
  }
  return '';
}

/** Normalize composer output and fail closed for every unmatched proposal. */
export function parseComposition(text, proposals) {
  const parsed = extractJson(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid-composition-json');
  }

  const inputs = Array.isArray(proposals) ? proposals : [];
  const rawDecisions = Array.isArray(parsed.decisions) ? parsed.decisions : [];
  const consumed = new Set();
  const decisions = inputs.map((proposal) => {
    const title = String(proposal?.title ?? '');
    let matchIndex = rawDecisions.findIndex(
      (decision, index) => !consumed.has(index) && decision?.title === title,
    );
    if (matchIndex < 0) {
      const key = normalizedTitle(title);
      matchIndex = rawDecisions.findIndex(
        (decision, index) => !consumed.has(index) && normalizedTitle(decision?.title) === key,
      );
    }
    const decision = matchIndex >= 0 ? rawDecisions[matchIndex] : undefined;
    if (matchIndex >= 0) consumed.add(matchIndex);

    const originalContent = proposal?.content;
    let content = originalContent;
    if (decision && typeof decision.content === 'string' && decision.content.trim()) {
      content = clip(decision.content.trim(), 4000);
    }
    return {
      title,
      adopt: decision?.adopt === true || decision?.adopt === 1,
      confidence: clampNumber(decision?.confidence, 0, 1, 0),
      reason: decision
        ? clip(asString(decision.reason), 500)
        : 'missing-decision',
      content,
    };
  });

  return { decisions, summary: asString(parsed.summary) };
}

function buildComposerPrompt(task, baselineOutput, candidates, maxOutputChars) {
  const sections = [
    `Task:\n${task}`,
    `Baseline response (no proposed improvement):\n${clip(baselineOutput, maxOutputChars)}`,
  ];
  candidates.forEach((proposal, index) => {
    const output = proposal.output;
    sections.push(
      `Candidate ${index + 1}\nTitle: ${proposal.title}\nProposed improvement:\n${proposal.content}\nCandidate response:\n${clip(output, maxOutputChars)}`,
    );
  });
  sections.push('Compare these behaviours and compose exactly one decision per candidate. There is no ground truth beyond the task itself.');
  return sections.join('\n\n---\n\n');
}

function assertSuccessfulFinish(finish) {
  if (finish === undefined || finish === null) return;
  const kind = typeof finish === 'string' ? finish : finish?.kind;
  if (kind === 'stop') return;
  const failure = typeof finish === 'object' ? finish?.failure : undefined;
  const detail = failure?.message ? ` ${failure.message}` : '';
  throw new Error(`finish:${kind || 'unknown'}${detail}`);
}

async function collectInference(stream, options) {
  const collected = await collectStreamText(stream(options));
  assertSuccessfulFinish(collected.finish);
  return collected.text;
}

/** Run model-only baseline/candidate probes, then compose behavioural decisions. */
export async function runProbeCycle({
  task,
  proposals,
  provider,
  model,
  sessionId,
  stream,
  maxCandidates = 2,
  maxOutputChars = 4000,
  timeoutMs = 120000,
  maxTokens = 2048,
  temperature = null,
}) {
  const cleanTask = String(task ?? '').trim();
  if (!cleanTask || !Array.isArray(proposals) || proposals.length === 0) {
    return { baseline: null, probes: [], decisions: [], summary: 'skipped' };
  }
  if (typeof stream !== 'function') throw new TypeError('stream must be a function');

  const candidateCount = Math.max(0, Math.floor(Number(maxCandidates) || 0));
  const candidates = proposals.slice(0, candidateCount);
  const requestFor = (system, prompt, purpose) => ({
    provider,
    model,
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    maxTokens,
    ...(temperature === null || temperature === undefined ? {} : { temperature }),
    sessionId,
    purpose,
    signal: AbortSignal.timeout(timeoutMs),
  });

  const baselinePromise = collectInference(
    stream,
    requestFor(PROBE_BASELINE_SYSTEM, cleanTask, 'harness-loop-probe'),
  );
  const candidatePromises = candidates.map((proposal) => {
    const system = `${PROBE_BASELINE_SYSTEM}\n\nFor this candidate probe, additionally apply the following proposed harness improvement.\nTitle: ${proposal.title}\nImprovement:\n${proposal.content}`;
    return collectInference(stream, requestFor(system, cleanTask, 'harness-loop-probe'));
  });
  const [baselineOutput, ...candidateOutputs] = await Promise.all([baselinePromise, ...candidatePromises]);

  const candidatesWithOutputs = candidates.map((proposal, index) => ({
    ...proposal,
    output: candidateOutputs[index],
  }));
  const composerPrompt = buildComposerPrompt(cleanTask, baselineOutput, candidatesWithOutputs, maxOutputChars);
  const compositionText = await collectInference(
    stream,
    requestFor(COMPOSER_SYSTEM, composerPrompt, 'harness-loop-compose'),
  );
  const composed = parseComposition(compositionText, candidates);

  return {
    baseline: { output: baselineOutput },
    probes: candidates.map((proposal, index) => ({
      title: proposal.title,
      output: candidateOutputs[index],
    })),
    decisions: composed.decisions,
    summary: composed.summary,
  };
}

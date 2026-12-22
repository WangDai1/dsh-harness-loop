import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROBE_BASELINE_SYSTEM,
  extractProbeTask,
  parseComposition,
  runProbeCycle,
} from '../lib/probe.js';

function userEvent(content) {
  return { type: 'user/message', data: { content } };
}

function successfulStream(text) {
  return (async function* () {
    yield { type: 'text-delta', text };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
}

const TWO_PROPOSALS = [
  { title: 'Search before reading', content: 'Search for the relevant symbol before reading a large file.' },
  { title: 'Cite evidence', content: 'Include file and line references for every claimed defect.' },
];

test('extractProbeTask finds the latest substantive task across supported content shapes', () => {
  const events = [
    userEvent('这是一个较早但足够长的用户任务，不应被最后选中。'),
    {
      type: 'user/message',
      data: {
        message: {
          content: [
            { type: 'text', text: '<acp tokens="8" type="text">m00042</acp>\n为探针模块补齐任务提取、组合解析以及异常路径测试。' },
            { type: 'image', url: 'not-a-text-block' },
          ],
        },
      },
    },
    userEvent('<system-reminder>private runtime metadata</system-reminder>'),
    userEvent('修复bug'),
    userEvent('  go on!  '),
    { type: 'assistant/message', data: { content: '这个助手消息不应该成为任务。' } },
  ];

  assert.equal(
    extractProbeTask(events),
    '为探针模块补齐任务提取、组合解析以及异常路径测试。',
  );
});

test('extractProbeTask removes system wrappers, skips continuation-only messages, and truncates', () => {
  const task = '请检查计划任务的生产配置，并提供一份足够具体的修复方案。';
  const events = [
    userEvent(`[Scheduled task: nightly verification]\n${task}`),
    userEvent('[Goal continuation round 2]\n继续啊'),
    userEvent('[model changed: assistant switched models for this turn]'),
    userEvent('[reasoning effort changed: high]'),
    userEvent('<system-reminder>only metadata</system-reminder>'),
  ];
  assert.equal(extractProbeTask(events), task);
  assert.equal(extractProbeTask([userEvent('继续')], { maxChars: 40 }), '');
  assert.equal(extractProbeTask([userEvent(task)], { maxChars: 24 }).length, 24);
});

test('parseComposition normalizes titles and fields, ignores unknown titles, and fails closed when missing', () => {
  const proposals = [
    { title: '  Search  Before Reading ', content: 'original search lesson' },
    { title: 'Cite evidence', content: 'original evidence lesson' },
  ];
  const parsed = parseComposition(
    `Composer prose before JSON.\n\`\`\`json\n${JSON.stringify({
      decisions: [
        {
          title: 'SEARCH   BEFORE READING',
          adopt: 1,
          confidence: 4,
          reason: 'r'.repeat(700),
          content: '  rewritten lesson  ',
        },
        { title: 'unknown proposal', adopt: true, confidence: 1, reason: 'ignore me' },
      ],
      summary: '  comparison complete  ',
    })}\n\`\`\`\nTrailing prose.`,
    proposals,
  );

  assert.equal(parsed.summary, 'comparison complete');
  assert.equal(parsed.decisions.length, 2);
  assert.deepEqual(parsed.decisions[0], {
    title: '  Search  Before Reading ',
    adopt: true,
    confidence: 1,
    reason: 'r'.repeat(500),
    content: 'rewritten lesson',
  });
  assert.deepEqual(parsed.decisions[1], {
    title: 'Cite evidence',
    adopt: false,
    confidence: 0,
    reason: 'missing-decision',
    content: 'original evidence lesson',
  });

  const emptyRewrite = parseComposition(
    JSON.stringify({ decisions: [{ title: 'Cite evidence', adopt: 'false', content: '   ' }] }),
    [{ title: 'Cite evidence', content: 'keep the original' }],
  );
  assert.equal(emptyRewrite.decisions[0].adopt, false, 'string false must never activate a lesson');
  assert.equal(emptyRewrite.decisions[0].content, 'keep the original');
  assert.throws(() => parseComposition('{"decisions":[}', proposals), /invalid-composition-json/);
});

test('runProbeCycle calls baseline, selected candidates, and composer once with default temperature omitted', async () => {
  const calls = [];
  const proposals = [...TWO_PROPOSALS, { title: 'Not selected', content: 'must not be probed' }];
  const stream = (options) => {
    calls.push(options);
    if (options.purpose === 'harness-loop-compose') {
      return successfulStream(JSON.stringify({
        decisions: TWO_PROPOSALS.map((proposal) => ({
          title: proposal.title,
          adopt: true,
          confidence: 0.8,
          reason: `${proposal.title} improved the response`,
        })),
        summary: 'both candidates helped',
      }));
    }
    if (options.system === PROBE_BASELINE_SYSTEM) return successfulStream('baseline output');
    if (options.system.includes(TWO_PROPOSALS[0].title)) return successfulStream('first candidate output');
    return successfulStream('second candidate output');
  };

  const result = await runProbeCycle({
    task: 'Review this sufficiently detailed task without using tools.',
    proposals,
    provider: 'provider-test',
    model: 'model-test',
    sessionId: 'session-test',
    stream,
    maxCandidates: 2,
    maxTokens: 1234,
  });

  assert.equal(calls.length, 4);
  assert.deepEqual(
    calls.map((call) => call.purpose),
    ['harness-loop-probe', 'harness-loop-probe', 'harness-loop-probe', 'harness-loop-compose'],
  );
  for (const call of calls) {
    assert.equal(call.provider, 'provider-test');
    assert.equal(call.model, 'model-test');
    assert.equal(call.sessionId, 'session-test');
    assert.equal(call.maxTokens, 1234);
    assert.equal('temperature' in call, false);
    assert.ok(call.signal instanceof AbortSignal);
    assert.equal(call.messages[0].role, 'user');
    assert.equal(call.messages[0].content[0].type, 'text');
  }
  assert.equal(calls[0].system, PROBE_BASELINE_SYSTEM);
  assert.ok(calls[1].system.startsWith(PROBE_BASELINE_SYSTEM));
  assert.match(calls[1].system, /Search before reading/);
  assert.match(calls[1].system, /Search for the relevant symbol/);
  assert.match(calls[2].system, /Cite evidence/);
  assert.ok(!calls.some((call) => call.system.includes('Not selected')));

  assert.deepEqual(result.baseline, { output: 'baseline output' });
  assert.deepEqual(result.probes, [
    { title: 'Search before reading', output: 'first candidate output' },
    { title: 'Cite evidence', output: 'second candidate output' },
  ]);
  assert.equal(result.decisions.length, 2);
  assert.equal(result.summary, 'both candidates helped');
  assert.deepEqual(Object.keys(result).sort(), ['baseline', 'decisions', 'probes', 'summary']);
});

test('runProbeCycle skips empty task or proposals without calling stream', async () => {
  let calls = 0;
  const stream = () => {
    calls += 1;
    return successfulStream('must not be called');
  };
  const common = { provider: 'p', model: 'm', sessionId: 's', stream };

  assert.deepEqual(
    await runProbeCycle({ ...common, task: '  \n ', proposals: TWO_PROPOSALS }),
    { baseline: null, probes: [], decisions: [], summary: 'skipped' },
  );
  assert.deepEqual(
    await runProbeCycle({ ...common, task: 'A substantive task with enough detail.', proposals: [] }),
    { baseline: null, probes: [], decisions: [], summary: 'skipped' },
  );
  assert.equal(calls, 0);
});

test('composer can combine and rewrite candidate content and only receives truncated outputs', async () => {
  const calls = [];
  const stream = (options) => {
    calls.push(options);
    if (options.purpose === 'harness-loop-compose') {
      return successfulStream(JSON.stringify({
        decisions: [
          {
            title: TWO_PROPOSALS[0].title,
            adopt: true,
            confidence: 0.91,
            reason: 'The combination retained focused reading and verifiable evidence.',
            content: '先检索再按区间读取，并引用命中的文件与行号。',
          },
          {
            title: TWO_PROPOSALS[1].title,
            adopt: false,
            confidence: 0.7,
            reason: 'Its useful evidence rule was combined into the first decision.',
          },
        ],
        summary: 'combined the useful behaviours',
      }));
    }
    if (options.system === PROBE_BASELINE_SYSTEM) return successfulStream('B'.repeat(120));
    if (options.system.includes(TWO_PROPOSALS[0].title)) return successfulStream('A'.repeat(120));
    return successfulStream('C'.repeat(120));
  };

  const result = await runProbeCycle({
    task: 'Compare these responses to a detailed code review task.',
    proposals: TWO_PROPOSALS,
    provider: 'p',
    model: 'm',
    sessionId: 's',
    stream,
    maxOutputChars: 40,
    temperature: 0,
  });

  const composerPrompt = calls.at(-1).messages[0].content[0].text;
  assert.ok(composerPrompt.includes('B'.repeat(40)));
  assert.ok(composerPrompt.includes('A'.repeat(40)));
  assert.ok(composerPrompt.includes('C'.repeat(40)));
  assert.ok(!composerPrompt.includes('B'.repeat(41)));
  assert.ok(!composerPrompt.includes('A'.repeat(41)));
  assert.ok(!composerPrompt.includes('C'.repeat(41)));
  assert.match(composerPrompt, /Search for the relevant symbol/);
  assert.match(composerPrompt, /Include file and line references/);
  assert.ok(calls.every((call) => call.temperature === 0));
  assert.equal(result.baseline.output.length, 120, 'returned probe output remains complete');
  assert.equal(result.decisions[0].content, '先检索再按区间读取，并引用命中的文件与行号。');
  assert.equal(result.decisions[0].adopt, true);
  assert.equal(result.decisions[1].content, TWO_PROPOSALS[1].content);
  assert.equal(result.summary, 'combined the useful behaviours');
});

test('a non-stop probe finish rejects the cycle before composer runs', async () => {
  const purposes = [];
  const stream = (options) => {
    purposes.push(options.purpose);
    if (options.system === PROBE_BASELINE_SYSTEM) {
      return (async function* () {
        yield { type: 'text-delta', text: 'partial baseline' };
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'provider exploded' } } };
      })();
    }
    return successfulStream('candidate output');
  };

  await assert.rejects(
    runProbeCycle({
      task: 'A detailed task whose baseline probe will fail.',
      proposals: [TWO_PROPOSALS[0]],
      provider: 'p',
      model: 'm',
      sessionId: 's',
      stream,
    }),
    /finish:error provider exploded/,
  );
  assert.ok(!purposes.includes('harness-loop-compose'));
});

test('malformed composer JSON rejects instead of silently adopting proposals', async () => {
  const stream = (options) => {
    if (options.purpose === 'harness-loop-compose') return successfulStream('not valid JSON');
    return successfulStream('probe output');
  };
  await assert.rejects(
    runProbeCycle({
      task: 'A detailed task whose composer output is malformed.',
      proposals: [TWO_PROPOSALS[0]],
      provider: 'p',
      model: 'm',
      sessionId: 's',
      stream,
    }),
    /invalid-composition-json/,
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply as installPlugin } from '../index.js';
import { HarnessLoop } from '../lib/engine.js';
import { parseReflection } from '../lib/reflector.js';
import { extractJson } from '../lib/util.js';

const REFLECTION_JSON = JSON.stringify({
  summary: '会话中agent先全量读取大日志再搜索，浪费了上下文。',
  proposals: [
    {
      kind: 'prompt',
      title: '先grep后read定位大文件',
      content: '处理大文件时先用grep定位关键行，再按行号区间read，避免整文件读取挤占上下文。',
      rationale: '轨迹显示整文件读取后被截断，关键字搜索一次即命中。',
      confidence: 0.8,
    },
    {
      kind: 'skill',
      title: '大文件巡检流程',
      skillName: 'large-file-triage',
      content: '# 大文件巡检\n\n1. 先统计行数与文件大小。\n2. 用grep拿行号。\n3. 按区间read。\n4. 需要全文时分块摘要。',
      rationale: '重复出现的大文件处理需求值得沉淀为可调用的技能。',
      confidence: 0.9,
    },
  ],
});

function makeEvents() {
  return [
    { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: '帮我分析这个大日志文件的报错' }] } },
    { seq: 2, type: 'turn/start', data: { turnId: 't1', origin: 'user' } },
    { seq: 3, type: 'assistant/message', data: { channel: 'analysis', phase: 'commentary', content: [{ type: 'text', text: '先读取整个文件看看' }] }, usage: { inputTokens: 1000, outputTokens: 50 } },
    { seq: 4, type: 'tool/call', data: { callId: 'c1', name: 'read', args: { file_path: 'big.log' } } },
    { seq: 5, type: 'tool/result', data: { callId: 'c1', name: 'read', isError: true, text: 'file too large, truncated' } },
    { seq: 6, type: 'assistant/message', data: { channel: 'analysis', phase: 'commentary', content: [{ type: 'text', text: '改用grep定位' }] } },
    { seq: 7, type: 'tool/call', data: { callId: 'c2', name: 'grep', args: { pattern: 'ERROR' } } },
    { seq: 8, type: 'tool/result', data: { callId: 'c2', name: 'grep', text: '1234: ERROR disk full' } },
    { seq: 9, type: 'turn/end', data: { turnId: 't1', status: 'completed' } },
  ];
}

function makeHost({ reflectionText = REFLECTION_JSON, events = makeEvents(), config = {} } = {}) {
  const listeners = new Map();
  const tools = new Map();
  const skills = new Map();
  const requests = [];
  const sections = [];
  const ctx = {
    logger: { info() {}, warn() {} },
    on(event, fn) {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    },
    effect() {
      return () => {};
    },
    llm: {
      async *stream(request) {
        requests.push(request);
        yield { type: 'text-delta', text: reflectionText };
        yield { type: 'block-end', blockIndex: 0, finishReason: 'stop', block: { blockId: 'b', kind: 'text', content: [reflectionText] }, content: [reflectionText] };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
    systemPrompt: {
      section(def) {
        sections.push(def);
        return () => {};
      },
    },
    tools: {
      register(def) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    get(name) {
      if (name === 'skills') {
        return {
          register(def) {
            skills.set(def.name, def);
            return () => skills.delete(def.name);
          },
        };
      }
      return undefined;
    },
  };
  const session = {
    id: 'session-test',
    seq: events.at(-1).seq,
    header: { origin: 'main', agentType: 'build', config: { provider: 'session-p', model: 'session-m' } },
    snapshotEvents: () => events,
    requestContext: () => ({ provider: 'session-p', model: 'session-m' }),
  };
  return { ctx, session, listeners, tools, skills, requests, sections, config };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('waitFor timed out');
}

test('turn/end triggers reflection, stores lessons, auto-applies prompt lessons and re-injects them', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-loop-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const config = { dataDir, reflection: { cooldownMs: 0, minEvents: 1 }, probe: { enabled: false }, autoApply: { skills: true } };
  const host = makeHost({ config });
  const loop = new HarnessLoop(host.ctx, config);
  t.after(() => loop.dispose());
  await loop.ready;

  loop.handleEvent(host.session, { seq: 9, type: 'turn/end' });
  await waitFor(() => loop.store.runs.length && loop.store.runs[0].status === 'succeeded');

  assert.equal(host.requests.length, 1);
  assert.equal(host.requests[0].provider, 'session-p');
  assert.equal(host.requests[0].model, 'session-m');
  assert.equal(host.requests[0].purpose, 'harness-loop-reflection');
  assert.ok(!('temperature' in host.requests[0]), 'default reflection does not impose a model-specific temperature');
  const lessons = loop.store.list();
  assert.equal(lessons.length, 2);
  assert.ok(lessons.every((l) => l.status === 'active'), 'both lessons above threshold are auto-applied');
  assert.ok(lessons.every((l) => l.evidence.length === 1 && l.evidence[0].sessionId === 'session-test'));

  const prompt = loop.promptText({ session: host.session });
  assert.match(prompt, /先grep后read定位大文件/);
  assert.match(prompt, /Active lessons:/);

  const persisted = JSON.parse(await fs.readFile(path.join(dataDir, 'lessons.json'), 'utf8'));
  assert.equal(persisted.length, 2);

  // A repeated turn/end with no new events is skipped by the cursor (no duplicate run).
  loop.handleEvent(host.session, { seq: 9, type: 'turn/end' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(loop.store.runs.length, 1);

  // New trajectory events for the same pattern reinforce instead of duplicating.
  const moreEvents = [
    ...host.session.snapshotEvents(),
    { seq: 10, type: 'user/message', data: { content: [{ type: 'text', text: '另一个大文件也帮我看下' }] } },
    { seq: 11, type: 'assistant/message', data: { channel: 'analysis', phase: 'commentary', content: [{ type: 'text', text: '这次直接grep' }] } },
    { seq: 12, type: 'turn/end', data: { turnId: 't2', status: 'completed' } },
  ];
  host.session.snapshotEvents = () => moreEvents;
  host.session.seq = 12;
  loop.handleEvent(host.session, { seq: 12, type: 'turn/end' });
  await waitFor(() => loop.store.runs.length === 2 && loop.store.runs[1].status === 'succeeded');
  assert.equal(loop.store.list().length, 2);
  assert.ok(loop.store.list().every((l) => l.confidence > 0.8));
});

test('plugin registers harness_loop tool, dynamic prompt section, and runtime skills', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-loop-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const host = makeHost();
  installPlugin(host.ctx, { dataDir, reflection: { cooldownMs: 0 }, probe: { enabled: false }, autoApply: { skills: true } });
  assert.ok(host.tools.has('harness_loop'));
  assert.equal(host.sections.length, 1);

  const tool = host.tools.get('harness_loop');
  host.listeners.get('session/event')(host.session, { seq: 9, type: 'user/message' });
  const result = await tool.execute({ action: 'reflect', force: true }, { agent: { id: 'session-test' } });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.lessons.length, 2);
  assert.deepEqual(result, JSON.parse(JSON.stringify(result)), 'tool output is lossless JSON');
  assert.ok(host.skills.has('large-file-triage'), 'skill lesson was registered as a runtime skill');

  const status = await tool.execute({ action: 'status' }, { agent: { id: 'session-test' } });
  assert.equal(status.counts.active, 2);
  assert.equal(status.counts.skillsRegistered, 1);
  assert.deepEqual(status, JSON.parse(JSON.stringify(status)), 'status has no undefined fields');

  const list = await tool.execute({ action: 'list', kind: 'prompt' }, {});
  assert.equal(list.count, 1);
  const read = await tool.execute({ action: 'read', lessonId: list.lessons[0].id }, {});
  assert.match(read.content, /grep/);

  const rejected = await tool.execute({ action: 'reject', lessonId: read.id, reason: '不适合当前项目' }, {});
  assert.equal(rejected.ok, true);
  assert.equal(rejected.lesson.status, 'rejected');
  const prompt = host.sections[0].text({ session: host.session });
  assert.doesNotMatch(prompt, /先grep后read定位大文件/);

  const skillLesson = (await tool.execute({ action: 'list', kind: 'skill' }, {})).lessons[0];
  await tool.execute({ action: 'deactivate', lessonId: skillLesson.id }, {});
  assert.ok(!host.skills.has('large-file-triage'), 'deactivating a skill lesson disposes its runtime registration');
});

test('Propose–Probe–Compose gates activation and stores composed lesson content', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-loop-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const host = makeHost();
  host.ctx.llm.stream = async function* (request) {
    host.requests.push(request);
    let text;
    if (request.purpose === 'harness-loop-reflection') text = REFLECTION_JSON;
    else if (request.purpose === 'harness-loop-probe') {
      text = request.system.includes('先grep后read定位大文件')
        ? '先用 grep 定位 ERROR，再读取命中行附近内容。'
        : '先读取完整日志，再分析报错。';
    } else if (request.purpose === 'harness-loop-compose') {
      text = JSON.stringify({
        summary: '候选一直接减少无关读取；技能候选证据不足。',
        decisions: [
          { title: '先grep后read定位大文件', adopt: true, confidence: 0.9, reason: '行为更聚焦', content: '处理大日志先用 grep 定位错误行，再按区间 read；除非确有必要，不读取整份日志。' },
          { title: '大文件巡检流程', adopt: false, confidence: 0.4, reason: '一次轨迹不足以沉淀技能' },
        ],
      });
    } else throw new Error(`unexpected purpose ${request.purpose}`);
    yield { type: 'text-delta', text };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  const loop = new HarnessLoop(host.ctx, { dataDir, reflection: { cooldownMs: 0, minEvents: 1 } });
  t.after(() => loop.dispose());
  await loop.ready;
  const result = await loop.run(host.session, 'manual', { force: true });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.probe.status, 'succeeded');
  assert.deepEqual(host.requests.map((r) => r.purpose), [
    'harness-loop-reflection', 'harness-loop-probe', 'harness-loop-probe', 'harness-loop-probe', 'harness-loop-compose',
  ]);
  const prompt = loop.store.list().find((lesson) => lesson.kind === 'prompt');
  const skill = loop.store.list().find((lesson) => lesson.kind === 'skill');
  assert.equal(prompt.status, 'active');
  assert.match(prompt.content, /除非确有必要/);
  assert.equal(prompt.probe.adopt, true);
  assert.equal(skill.status, 'candidate');
  assert.equal(skill.probe.adopt, false);
  assert.equal(loop.store.runs[0].probe.decisions.length, 2);
  assert.match(loop.promptText({ session: host.session }), /除非确有必要/);
});

test('probe failures are fail-closed and leave all proposals pending', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-loop-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const host = makeHost();
  host.ctx.llm.stream = async function* (request) {
    host.requests.push(request);
    if (request.purpose === 'harness-loop-reflection') {
      yield { type: 'text-delta', text: REFLECTION_JSON };
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }
    yield { type: 'finish', reason: { kind: 'error', failure: { message: 'probe unavailable' } } };
  };
  const loop = new HarnessLoop(host.ctx, {
    dataDir,
    reflection: { cooldownMs: 0, minEvents: 1 },
    autoApply: { skills: true },
  });
  t.after(() => loop.dispose());
  await loop.ready;
  const result = await loop.run(host.session, 'manual', { force: true });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.probe.status, 'failed');
  assert.match(result.probe.reason, /probe unavailable/);
  assert.ok(loop.store.list().every((lesson) => lesson.status === 'candidate'));
  assert.equal(loop.store.runs[0].probe.status, 'failed');
});

test('skips side channels and unsubstantial trajectories without calling the model', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-loop-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const host = makeHost({ events: [{ seq: 1, type: 'system/message', data: { content: 'boot' } }] });
  const loop = new HarnessLoop(host.ctx, { dataDir, reflection: { cooldownMs: 0 } });
  t.after(() => loop.dispose());
  await loop.ready;
  const result = await loop.run(host.session, 'turn-end');
  assert.equal(result.status, 'skipped');
  assert.equal(host.requests.length, 0);

  const side = { ...host.session, id: 'side-1', header: { origin: 'side', agentType: 'build' } };
  loop.schedule(side, 'turn-end');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(loop.store.runs.length, 0);
});

test('reflection parser tolerates prose around JSON and rejects malformed proposals', () => {
  const parsed = parseReflection(`以下是分析结果：\n${REFLECTION_JSON}\n以上。`);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.proposals.length, 2);
  assert.equal(parsed.proposals[1].skillName, 'large-file-triage');

  const bad = parseReflection(JSON.stringify({ proposals: [{ kind: 'nope', title: 'x', content: 'y' }] }));
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'no-valid-proposals');
  assert.equal(bad.rejected.length, 1);

  assert.equal(extractJson('no json here'), undefined);
  assert.deepEqual(extractJson('prefix {"a":"} not a close"} suffix'), { a: '} not a close' });
});

test('no model route and provider failures are recorded, never thrown', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-loop-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const host = makeHost();
  host.session.requestContext = () => undefined;
  host.session.header.config = {};
  const loop = new HarnessLoop(host.ctx, { dataDir, reflection: { cooldownMs: 0 } });
  t.after(() => loop.dispose());
  await loop.ready;
  const noRoute = await loop.run(host.session, 'manual', { force: true });
  assert.equal(noRoute.status, 'failed');
  assert.equal(noRoute.reason, 'no-model-route');

  host.session.requestContext = () => ({ provider: 'p', model: 'm' });
  host.ctx.llm.stream = async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { message: 'provider exploded' } } };
  };
  const failed = await loop.run(host.session, 'manual', { force: true });
  assert.equal(failed.status, 'failed');
  assert.match(failed.reason, /provider exploded/);
  assert.equal(loop.store.runs.length, 2);
});

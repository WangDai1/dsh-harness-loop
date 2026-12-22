import os from 'node:os';
import path from 'node:path';
import { Store } from './store.js';
import { buildTranscript, isWorthReflecting } from './transcript.js';
import {
  REFLECTOR_SYSTEM,
  buildReflectionPrompt,
  parseReflection,
  collectStreamText,
} from './reflector.js';
import { extractProbeTask, runProbeCycle } from './probe.js';
import { clampNumber, now, textOfContent, truncate } from './util.js';

export const DEFAULT_CONFIG = {
  enabled: true,
  dataDir: '',
  reflection: {
    enabled: true,
    minEvents: 6,
    cooldownMs: 120000,
    maxTranscriptChars: 24000,
    maxProposals: 3,
    provider: '',
    model: '',
    maxTokens: 2048,
    temperature: null,
    timeoutMs: 120000,
  },
  probe: {
    enabled: true,
    maxCandidates: 2,
    maxOutputChars: 4000,
    maxTokens: 2048,
    timeoutMs: 120000,
  },
  injection: {
    enabled: true,
    maxLessons: 6,
    maxLessonChars: 700,
    includePending: true,
  },
  autoApply: {
    prompt: true,
    skills: false,
    minConfidence: 0.6,
  },
};

export function defaultDataDir(env = process.env) {
  // Directory names are kept on purpose: existing installs already store their
  // lessons here, and the rename to dsh-harness2 must not lose that history.
  if (env.DSH_PROFILE_DIR) return path.join(env.DSH_PROFILE_DIR, 'harness-loop');
  return path.join(os.homedir(), '.dsh-harness-loop');
}

export function normalizeConfig(config = {}) {
  const reflection = { ...DEFAULT_CONFIG.reflection, ...(config.reflection || {}) };
  const probe = { ...DEFAULT_CONFIG.probe, ...(config.probe || {}) };
  const injection = { ...DEFAULT_CONFIG.injection, ...(config.injection || {}) };
  const autoApply = { ...DEFAULT_CONFIG.autoApply, ...(config.autoApply || {}) };
  reflection.minEvents = clampNumber(reflection.minEvents, 1, 1000, 6);
  reflection.cooldownMs = clampNumber(reflection.cooldownMs, 0, 3600000, 120000);
  reflection.maxTranscriptChars = clampNumber(reflection.maxTranscriptChars, 2000, 200000, 24000);
  reflection.maxProposals = clampNumber(reflection.maxProposals, 1, 10, 3);
  reflection.timeoutMs = clampNumber(reflection.timeoutMs, 1000, 600000, 120000);
  probe.maxCandidates = clampNumber(probe.maxCandidates, 1, 5, 2);
  probe.maxOutputChars = clampNumber(probe.maxOutputChars, 500, 12000, 4000);
  probe.maxTokens = clampNumber(probe.maxTokens, 256, 8192, 2048);
  probe.timeoutMs = clampNumber(probe.timeoutMs, 1000, 600000, 120000);
  if (reflection.temperature !== null && reflection.temperature !== undefined && reflection.temperature !== '') {
    reflection.temperature = clampNumber(reflection.temperature, 0, 2, null);
  } else {
    reflection.temperature = null;
  }
  autoApply.minConfidence = clampNumber(autoApply.minConfidence, 0, 1, 0.6);
  return {
    ...DEFAULT_CONFIG,
    ...config,
    enabled: config.enabled !== false,
    dataDir: config.dataDir || defaultDataDir(),
    reflection,
    probe,
    injection,
    autoApply,
  };
}

export class HarnessLoop {
  constructor(ctx, config) {
    this.ctx = ctx;
    this.config = normalizeConfig(config);
    this.store = new Store(this.config.dataDir);
    this.disposed = false;
    this.skillDisposers = new Map();
    this.sessions = new Map();
    this.queue = Promise.resolve();
    this.lastError = undefined;
    this.ready = this.store
      .load()
      .then(() => this.restoreSkills())
      .catch((error) => {
        this.lastError = String(error && error.message ? error.message : error);
        this.log('warn', `failed to load store: ${this.lastError}`);
      });
  }

  log(level, message) {
    try {
      const logger = this.ctx.logger;
      if (logger && typeof logger[level] === 'function') logger[level](`[harness-loop] ${message}`);
    } catch {
      /* logging must never break the loop */
    }
  }

  stateFor(sessionId) {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = { pending: new Set(), queued: false, running: false, again: false, lastTrigger: '' };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  /** session/event listener entry point. */
  handleEvent(session, event) {
    if (this.disposed || !session || !event) return;
    this.lastSession = session;
    if (event.type !== 'turn/end') return;
    this.schedule(session, 'turn-end');
  }

  schedule(session, trigger) {
    if (this.disposed || !this.config.enabled || !this.config.reflection.enabled) return;
    if (session.header?.origin === 'side') return;
    const state = this.stateFor(session.id);
    state.lastTrigger = trigger;
    if (state.queued || state.running) {
      state.again = true;
      return;
    }
    const cursor = this.store.cursor(session.id);
    if (now() - (cursor.lastRunAt || 0) < this.config.reflection.cooldownMs) return;
    state.queued = true;
    this.queue = this.queue
      .then(async () => {
        if (this.disposed) return;
        state.running = true;
        try {
          await this.run(session, trigger);
        } catch (error) {
          this.lastError = String(error && error.message ? error.message : error);
          this.log('warn', `reflection failed: ${this.lastError}`);
        } finally {
          state.running = false;
          state.queued = false;
          if (state.again && !this.disposed) {
            state.again = false;
            this.schedule(session, trigger);
          }
        }
      })
      .catch(() => undefined);
  }

  selectModel(session) {
    const { provider, model } = this.config.reflection;
    if (provider && model) return { provider, model, source: 'config' };
    const requestContext = session?.requestContext?.();
    if (requestContext?.provider && requestContext?.model) {
      return { provider: requestContext.provider, model: requestContext.model, source: 'session' };
    }
    const header = session?.requestHeader?.();
    if (header?.config?.provider && header?.config?.model) {
      return { provider: header.config.provider, model: header.config.model, source: 'session-header' };
    }
    const defaults = this.ctx.get?.('agentDefaultModel');
    const selection = defaults?.currentSelection?.();
    if (selection?.provider && selection?.model) {
      return { provider: selection.provider, model: selection.model, source: 'profile-default' };
    }
    return { provider: '', model: '', source: 'none' };
  }

  /** Run one reflection over the events since the session cursor. */
  async run(session, trigger = 'manual', { force = false } = {}) {
    await this.ready;
    if (this.disposed) return { status: 'skipped', reason: 'disposed' };
    const cursor = this.store.cursor(session.id);
    const all = session.snapshotEvents?.() || [];
    const events = all.filter((e) => e && typeof e.seq === 'number' && e.seq > (cursor.lastSeq || 0));
    const { stats, text } = buildTranscript(events, {
      maxChars: this.config.reflection.maxTranscriptChars,
    });
    if (!force && !isWorthReflecting(stats, { minEvents: this.config.reflection.minEvents })) {
      this.store.setCursor(session.id, { lastSeq: session.seq || cursor.lastSeq });
      await this.store.saveCursors();
      return { status: 'skipped', reason: 'not-enough-substance', stats };
    }
    const selection = this.selectModel(session);
    const run = this.store.addRun({
      sessionId: session.id,
      trigger,
      provider: selection.provider,
      model: selection.model,
      modelSource: selection.source,
      fromSeq: cursor.lastSeq || 0,
      toSeq: session.seq || 0,
      stats,
    });
    await this.store.saveRuns();
    if (!selection.provider || !selection.model) {
      run.status = 'failed';
      run.error = 'no-model-route';
      run.finishedAt = now();
      await this.store.saveRuns();
      return { status: 'failed', reason: 'no-model-route', runId: run.id };
    }

    const lastUser = [...events].reverse().find((e) => e.type === 'user/message');
    const excerpt = truncate(textOfContent(lastUser?.data?.content), 300);
    const prompt = buildReflectionPrompt({
      transcript: text,
      stats,
      existingLessons: this.store.list({ limit: 30 }),
      maxProposals: this.config.reflection.maxProposals,
    });

    let collected;
    try {
      const stream = this.ctx.llm.stream({
        provider: selection.provider,
        model: selection.model,
        system: REFLECTOR_SYSTEM,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens: this.config.reflection.maxTokens,
        ...(this.config.reflection.temperature === null
          ? {}
          : { temperature: this.config.reflection.temperature }),
        sessionId: session.id,
        purpose: 'harness-loop-reflection',
        signal: AbortSignal.timeout(this.config.reflection.timeoutMs),
      });
      collected = await collectStreamText(stream);
    } catch (error) {
      run.status = 'failed';
      run.error = String(error && error.message ? error.message : error);
      run.finishedAt = now();
      await this.store.saveRuns();
      return { status: 'failed', reason: run.error, runId: run.id };
    }

    if (collected.finish && collected.finish.kind && collected.finish.kind !== 'stop') {
      run.status = 'failed';
      run.error = `finish:${collected.finish.kind}${collected.finish.failure ? ` ${collected.finish.failure.message}` : ''}`;
      run.finishedAt = now();
      await this.store.saveRuns();
      return { status: 'failed', reason: run.error, runId: run.id };
    }

    const parsed = parseReflection(collected.text, { maxProposals: this.config.reflection.maxProposals });
    run.summary = parsed.summary;
    run.responseExcerpt = truncate(collected.text, 1200);
    if (!parsed.ok) {
      run.status = 'failed';
      run.error = parsed.error;
      run.finishedAt = now();
      await this.store.saveRuns();
      return { status: 'failed', reason: parsed.error, runId: run.id };
    }

    // Harness² Propose → Probe → Compose. Probes are deliberately model-only:
    // they compare behaviour on the same task without executing agent tools.
    let probeResult;
    if (this.config.probe.enabled && parsed.proposals.length) {
      const task = extractProbeTask(events);
      if (!task) {
        probeResult = { status: 'skipped', reason: 'no-substantive-task' };
      } else {
        try {
          const cycle = await runProbeCycle({
            task,
            proposals: parsed.proposals,
            provider: selection.provider,
            model: selection.model,
            sessionId: session.id,
            stream: (options) => this.ctx.llm.stream(options),
            maxCandidates: this.config.probe.maxCandidates,
            maxOutputChars: this.config.probe.maxOutputChars,
            maxTokens: this.config.probe.maxTokens,
            timeoutMs: this.config.probe.timeoutMs,
            temperature: this.config.reflection.temperature,
          });
          probeResult = { status: 'succeeded', ...cycle };
          run.probe = {
            status: 'succeeded',
            task: truncate(task, 1000),
            baseline: cycle.baseline ? truncate(cycle.baseline.output, 1200) : '',
            candidates: cycle.probes.map((probe) => ({ title: probe.title, output: truncate(probe.output, 1200) })),
            decisions: cycle.decisions,
            summary: cycle.summary || '',
          };
        } catch (error) {
          probeResult = { status: 'failed', reason: String(error && error.message ? error.message : error) };
        }
      }
    } else {
      probeResult = { status: 'skipped', reason: this.config.probe.enabled ? 'no-proposals' : 'disabled' };
    }
    run.probe = run.probe || probeResult;
    const decisions = new Map((probeResult.decisions || []).map((decision) => [decision.title, decision]));

    const state = this.stateFor(session.id);
    const touched = [];
    for (const proposal of parsed.proposals) {
      const decision = decisions.get(proposal.title);
      if (decision?.content) proposal.content = decision.content;
      const evidence = [{ sessionId: session.id, seq: session.seq || 0, trigger, excerpt, at: now() }];
      let lesson = this.store.findDuplicate(proposal.kind, proposal.title);
      if (lesson) {
        const previousConfidence = lesson.confidence || 0;
        lesson.evidence = [...(lesson.evidence || []), ...evidence].slice(-10);
        lesson.confidence = Math.min(0.95, Math.max(previousConfidence, proposal.confidence) + 0.05);
        if (decision?.content || proposal.confidence >= previousConfidence) lesson.content = proposal.content;
        this.store.touch(lesson, 'reinforced', proposal.rationale);
      } else {
        lesson = this.store.addLesson({ ...proposal, evidence, sourceRunId: run.id });
      }
      if (decision) {
        lesson.probe = {
          runId: run.id,
          adopt: decision.adopt,
          confidence: decision.confidence,
          reason: decision.reason,
        };
        this.store.touch(lesson, 'composed', `${decision.adopt ? 'adopt' : 'hold'}: ${decision.reason}`);
      } else if (probeResult.status !== 'succeeded') {
        this.store.touch(lesson, 'probe-pending', probeResult.reason || probeResult.status);
      }
      if (lesson.status === 'candidate') {
        const probeAdopted = !this.config.probe.enabled || decision?.adopt === true;
        const confidence = decision ? Math.min(lesson.confidence || 0, decision.confidence || 0) : lesson.confidence || 0;
        const auto =
          (lesson.kind === 'skill' ? this.config.autoApply.skills : this.config.autoApply.prompt) &&
          probeAdopted && confidence >= this.config.autoApply.minConfidence;
        if (auto) this.activate(lesson, 'auto');
        else state.pending.add(lesson.id);
      }
      touched.push({ id: lesson.id, kind: lesson.kind, title: lesson.title, status: lesson.status });
    }
    run.lessons = touched;
    run.rejected = parsed.rejected;
    run.status = 'succeeded';
    run.finishedAt = now();
    this.store.setCursor(session.id, { lastSeq: session.seq || cursor.lastSeq, lastRunAt: now(), runs: (cursor.runs || 0) + 1 });
    await Promise.all([this.store.saveLessons(), this.store.saveRuns(), this.store.saveCursors()]);
    this.log('info', `reflection ${run.id} on ${session.id}: ${touched.length} lesson(s)`);
    return {
      status: 'succeeded',
      runId: run.id,
      summary: parsed.summary,
      lessons: touched,
      probe: {
        status: probeResult.status,
        reason: probeResult.reason,
        summary: probeResult.summary,
        decisions: probeResult.decisions || [],
      },
    };
  }

  activate(lesson, reason = 'manual') {
    if (!lesson || lesson.status === 'active') return lesson;
    lesson.status = 'active';
    lesson.applications = (lesson.applications || 0) + 1;
    this.store.touch(lesson, 'activated', reason);
    if (lesson.kind === 'skill') this.registerSkill(lesson);
    return lesson;
  }

  deactivate(lesson, reason = 'manual') {
    if (!lesson) return lesson;
    lesson.status = 'candidate';
    this.store.touch(lesson, 'deactivated', reason);
    this.disposeSkill(lesson.id);
    return lesson;
  }

  reject(lesson, reason = 'manual') {
    if (!lesson) return lesson;
    lesson.status = 'rejected';
    this.store.touch(lesson, 'rejected', reason);
    this.disposeSkill(lesson.id);
    return lesson;
  }

  registerSkill(lesson) {
    if (!lesson?.skillName || this.skillDisposers.has(lesson.id)) return;
    const skills = this.ctx.get?.('skills');
    if (!skills?.register) return;
    try {
      const dispose = skills.register({
        name: lesson.skillName,
        description: truncate(lesson.title, 200),
        whenToUse: truncate(lesson.rationale || lesson.title, 400),
        content: lesson.content,
        source: 'runtime',
        provider: 'dsh-harness2',
        invocation: { modelInvocable: true, userInvocable: true },
        metadata: { lessonId: lesson.id, evidence: lesson.evidence?.length || 0 },
      });
      this.skillDisposers.set(lesson.id, dispose);
    } catch (error) {
      this.log('warn', `skill registration failed for ${lesson.skillName}: ${error?.message || error}`);
    }
  }

  disposeSkill(lessonId) {
    const dispose = this.skillDisposers.get(lessonId);
    if (!dispose) return;
    this.skillDisposers.delete(lessonId);
    try {
      dispose();
    } catch {
      /* ignore */
    }
  }

  restoreSkills() {
    for (const lesson of this.store.active()) {
      if (lesson.kind === 'skill') this.registerSkill(lesson);
    }
  }

  /** Dynamic system-prompt section: active lessons + pending proposals for this session. */
  promptText(assembleContext = {}) {
    if (!this.config.enabled || !this.config.injection.enabled || !this.store.loaded) return '';
    const { maxLessons, maxLessonChars, includePending } = this.config.injection;
    const active = this.store
      .active()
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, maxLessons);
    const sessionId = assembleContext.session?.id;
    const pendingIds = sessionId ? [...this.stateFor(sessionId).pending] : [];
    const pending = pendingIds
      .map((lessonId) => this.store.byId(lessonId))
      .filter((l) => l && l.status === 'candidate');
    if (!active.length && !(includePending && pending.length)) return '';
    const lines = [
      '## Harness loop — lessons learned from your own past sessions',
      'These lessons were extracted by reflecting on real trajectories of this harness. Apply them when relevant; they are evidence-backed heuristics, not absolute rules. If one conflicts with the user\'s current instruction, the user wins.',
    ];
    if (active.length) {
      lines.push('', 'Active lessons:');
      active.forEach((lesson, index) => {
        lines.push(`${index + 1}. [${lesson.kind}] ${lesson.title} (${lesson.id})`);
        lines.push(truncate(lesson.content, maxLessonChars));
      });
    }
    if (includePending && pending.length) {
      lines.push('', 'Candidate improvements proposed from this session (not yet applied):');
      for (const lesson of pending.slice(0, 3)) {
        lines.push(`- [${lesson.kind}] ${lesson.title} (${lesson.id})`);
      }
      lines.push('Use the dsh-harness2 tool (action=list/read/apply/reject) to review them when the task allows.');
    }
    return lines.join('\n');
  }

  status(sessionId) {
    const lessons = this.store.lessons;
    return {
      enabled: this.config.enabled,
      dataDir: this.config.dataDir,
      loaded: this.store.loaded,
      probe: { enabled: this.config.probe.enabled, maxCandidates: this.config.probe.maxCandidates },
      lastError: this.lastError,
      counts: {
        total: lessons.length,
        active: lessons.filter((l) => l.status === 'active').length,
        candidate: lessons.filter((l) => l.status === 'candidate').length,
        rejected: lessons.filter((l) => l.status === 'rejected').length,
        skillsRegistered: this.skillDisposers.size,
        runs: this.store.runs.length,
      },
      pendingForSession: sessionId ? [...this.stateFor(sessionId).pending] : [],
      recentRuns: this.store.runs.slice(-5).map((r) => ({
        id: r.id,
        sessionId: r.sessionId,
        status: r.status,
        trigger: r.trigger,
        model: r.model,
        error: r.error,
        lessons: r.lessons?.length || 0,
        startedAt: r.startedAt,
      })),
    };
  }

  async dispose() {
    this.disposed = true;
    for (const lessonId of [...this.skillDisposers.keys()]) this.disposeSkill(lessonId);
    this.sessions.clear();
  }
}

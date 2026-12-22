import { HarnessLoop } from './lib/engine.js';
import { truncate } from './lib/util.js';

export const inject = ['llm', 'systemPrompt', 'tools'];

// Host tool results must be lossless JSON: omit undefined object fields rather
// than passing values that the transport cannot represent.
function lossless(value) {
  return JSON.parse(JSON.stringify(value ?? null));
}

function summarizeLesson(lesson) {
  return {
    id: lesson.id,
    version: lesson.version,
    kind: lesson.kind,
    title: lesson.title,
    status: lesson.status,
    confidence: lesson.confidence,
    skillName: lesson.skillName,
    applications: lesson.applications || 0,
    evidenceCount: lesson.evidence?.length || 0,
    content: truncate(lesson.content, 300),
    updatedAt: lesson.updatedAt,
  };
}

/**
 * dsh-harness-loop — a Harness²-style reflect → learn → apply loop for DSH.
 * Host plugin: session/event → reflection (ctx.llm) → lesson store →
 * systemPrompt section (+ optional runtime skill registration) → review tool.
 */
export function apply(ctx, config = {}) {
  const loop = new HarnessLoop(ctx, config);

  ctx.systemPrompt.section({
    name: 'harness-loop-lessons',
    order: 60,
    text: (assembleContext) => loop.promptText(assembleContext),
  });

  ctx.on('session/event', (session, event) => loop.handleEvent(session, event));

  ctx.tools.register({
    name: 'harness_loop',
    description:
      'Review and steer the harness self-improvement loop: reflect on the current session, run model-only Propose–Probe–Compose checks, list/read learned lessons, apply or reject proposed improvements, and inspect loop status.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'reflect', 'list', 'read', 'apply', 'deactivate', 'reject'],
          description: 'status: loop health; reflect: run reflection now; list/read: inspect lessons; apply/deactivate/reject: change lesson state.',
        },
        lessonId: { type: 'string', description: 'Lesson id (les_...), required for read/apply/deactivate/reject.' },
        kind: { type: 'string', enum: ['prompt', 'collaboration', 'tool-guidance', 'skill'], description: 'Optional list filter.' },
        status: { type: 'string', enum: ['candidate', 'active', 'rejected'], description: 'Optional list filter.' },
        force: { type: 'boolean', description: 'reflect: run even when the trajectory looks unsubstantial.' },
        reason: { type: 'string', description: 'Optional note recorded in the lesson history.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const { action } = args;
      if (action === 'status') return lossless(loop.status(exec.agent?.id));
      if (action === 'list') {
        const lessons = loop.store.list({ kind: args.kind, status: args.status, limit: 50 });
        return lossless({ count: lessons.length, lessons: lessons.map(summarizeLesson) });
      }
      if (action === 'reflect') {
        const session =
          loop.lastSession?.id === exec.agent?.id
            ? loop.lastSession
            : undefined;
        if (!session) return { ok: false, error: 'reflect requires an agent session context' };
        await loop.ready;
        return lossless(await loop.run(session, 'manual', { force: args.force === true }));
      }
      const lesson = loop.store.byId(args.lessonId);
      if (!lesson) return { ok: false, error: `lesson not found: ${args.lessonId || '(missing lessonId)'}` };
      if (action === 'read') return lossless(lesson);
      if (action === 'apply') loop.activate(lesson, args.reason || 'tool');
      if (action === 'deactivate') loop.deactivate(lesson, args.reason || 'tool');
      if (action === 'reject') loop.reject(lesson, args.reason || 'tool');
      await loop.store.saveLessons();
      return lossless({ ok: true, lesson: summarizeLesson(lesson) });
    },
    output: {
      schema: { type: 'object' },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
      },
    },
  });

  ctx.effect(async () => {
    await loop.ready;
    return async () => {
      await loop.dispose();
    };
  });
}

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { id, now, normalizeKey } from './util.js';

const LESSONS = 'lessons.json';
const RUNS = 'runs.json';
const CURSORS = 'cursors.json';
const MAX_RUNS = 200;

async function readJson(file, fallback) {
  try {
    const raw = await readFile(file, 'utf8');
    const value = JSON.parse(raw);
    return value ?? fallback;
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      // Preserve a corrupt file for inspection instead of silently dropping data.
      try {
        await rename(file, `${file}.corrupt-${Date.now()}`);
      } catch {
        /* ignore */
      }
    }
    return fallback;
  }
}

async function writeJson(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
}

/**
 * Profile-level experience store. Deliberately dependency-free JSON files:
 * lessons (experience library), reflection runs (audit trail), per-session cursors.
 */
export class Store {
  constructor(dir) {
    this.dir = dir;
    this.lessons = [];
    this.runs = [];
    this.cursors = {};
    this.loaded = false;
  }

  async load() {
    await mkdir(this.dir, { recursive: true });
    await mkdir(path.join(this.dir, 'skills'), { recursive: true });
    const [lessons, runs, cursors] = await Promise.all([
      readJson(path.join(this.dir, LESSONS), []),
      readJson(path.join(this.dir, RUNS), []),
      readJson(path.join(this.dir, CURSORS), {}),
    ]);
    this.lessons = Array.isArray(lessons) ? lessons.filter((l) => l && l.id) : [];
    this.runs = Array.isArray(runs) ? runs.filter((r) => r && r.id).slice(-MAX_RUNS) : [];
    this.cursors = cursors && typeof cursors === 'object' ? cursors : {};
    this.loaded = true;
  }

  async saveLessons() {
    await writeJson(path.join(this.dir, LESSONS), this.lessons);
  }

  async saveRuns() {
    this.runs = this.runs.slice(-MAX_RUNS);
    await writeJson(path.join(this.dir, RUNS), this.runs);
  }

  async saveCursors() {
    await writeJson(path.join(this.dir, CURSORS), this.cursors);
  }

  byId(lessonId) {
    return this.lessons.find((l) => l.id === lessonId);
  }

  findDuplicate(kind, title) {
    const key = normalizeKey(title);
    if (!key) return undefined;
    return this.lessons.find((l) => l.kind === kind && l.status !== 'rejected' && normalizeKey(l.title) === key);
  }

  list({ kind, status, limit = 50 } = {}) {
    let out = this.lessons.slice();
    if (kind) out = out.filter((l) => l.kind === kind);
    if (status) out = out.filter((l) => l.status === status);
    out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return out.slice(0, Math.max(1, Math.min(200, limit)));
  }

  active() {
    return this.lessons.filter((l) => l.status === 'active');
  }

  addLesson(input) {
    const timestamp = now();
    const lesson = {
      id: id('les'),
      version: 1,
      kind: input.kind,
      title: input.title,
      content: input.content,
      skillName: input.skillName,
      status: input.status || 'candidate',
      confidence: input.confidence ?? 0.5,
      rationale: input.rationale || '',
      evidence: input.evidence || [],
      sourceRunId: input.sourceRunId,
      applications: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
      history: [{ at: timestamp, action: 'proposed', note: input.rationale || '' }],
    };
    this.lessons.push(lesson);
    return lesson;
  }

  touch(lesson, action, note = '') {
    lesson.updatedAt = now();
    lesson.history = Array.isArray(lesson.history) ? lesson.history : [];
    lesson.history.push({ at: lesson.updatedAt, action, note });
    if (lesson.history.length > 50) lesson.history = lesson.history.slice(-50);
  }

  addRun(input) {
    const run = {
      id: id('run'),
      startedAt: now(),
      status: 'running',
      ...input,
    };
    this.runs.push(run);
    return run;
  }

  cursor(sessionId) {
    return this.cursors[sessionId] || { lastSeq: 0, lastRunAt: 0, runs: 0 };
  }

  setCursor(sessionId, patch) {
    this.cursors[sessionId] = { ...this.cursor(sessionId), ...patch };
    const keys = Object.keys(this.cursors);
    if (keys.length > 500) {
      for (const key of keys.slice(0, keys.length - 500)) delete this.cursors[key];
    }
  }
}

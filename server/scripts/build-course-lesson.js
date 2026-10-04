// Builds (or rebuilds) tutor-written lessons inside an existing course without
// tracks, e.g. the 3-hour summary at the head of Hoffmann's course. Each
// <dir>/lesson-<n>[b|c].txt (sentinel format, see lib/sentinel-lessons.js)
// becomes the lesson at position n of the course; its blocks are wiped and
// re-inserted (refused when it has saved chats, unless --force).
// Usage (from server/): node scripts/build-course-lesson.js <dir> <courseId> <pdf filename> <teacher tag> [--force]
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../src/db.js';
import { parseFile, writeLessonItems } from './lib/sentinel-lessons.js';

const args = process.argv.slice(2);
const FORCE = args.includes('--force');
const [DIR, courseIdArg, FILENAME, TEACHER] = args.filter((a) => !a.startsWith('--'));
if (!DIR || !courseIdArg || !FILENAME || !TEACHER) throw new Error('usage: node scripts/build-course-lesson.js <dir> <courseId> <pdf filename> <teacher tag> [--force]');
const course = db.prepare('SELECT * FROM courses WHERE id = ?').get(Number(courseIdArg));
if (!course) throw new Error(`course ${courseIdArg} not found`);

const lessonsByNum = new Map();
for (const f of fs.readdirSync(DIR).filter((f) => /^lesson-\d+[a-z]?\.txt$/.test(f)).sort()) {
  const n = Number(f.match(/\d+/)[0]);
  if (!lessonsByNum.has(n)) lessonsByNum.set(n, []);
  lessonsByNum.get(n).push(...parseFile(fs.readFileSync(path.join(DIR, f), 'utf8')));
}
if (lessonsByNum.size === 0) throw new Error(`no lesson-<n>.txt files in ${DIR}`);

for (const [n, items] of [...lessonsByNum.entries()].sort((a, b) => a[0] - b[0])) {
  const header = items.find((it) => it.type === 'LESSON');
  const title = header?.get('TITLE');
  if (!title) throw new Error(`lesson ${n}: missing ===LESSON=== header or TITLE`);
  const description = header.get('DESCRIPTION') || '';

  let lesson = db.prepare('SELECT * FROM lessons WHERE course_id = ? AND position = ?').get(course.id, n);
  if (!lesson) {
    const li = db.prepare('INSERT INTO lessons (course_id, title, description, position) VALUES (?, ?, ?, ?)').run(course.id, title, description, n);
    lesson = db.prepare('SELECT * FROM lessons WHERE id = ?').get(li.lastInsertRowid);
  } else {
    db.prepare('UPDATE lessons SET title = ?, description = ? WHERE id = ?').run(title, description, lesson.id);
  }
  let pdfRow = db.prepare('SELECT * FROM pdfs WHERE lesson_id = ? ORDER BY position LIMIT 1').get(lesson.id);
  if (!pdfRow) {
    const pi = db
      .prepare("INSERT INTO pdfs (lesson_id, title, teacher, filename, position, status) VALUES (?, ?, ?, ?, 1, 'ready')")
      .run(lesson.id, title, TEACHER, FILENAME);
    pdfRow = db.prepare('SELECT * FROM pdfs WHERE id = ?').get(pi.lastInsertRowid);
  } else {
    db.prepare("UPDATE pdfs SET title = ?, teacher = ?, filename = ?, status = 'ready' WHERE id = ?").run(title, TEACHER, FILENAME, pdfRow.id);
  }

  const chats = db.prepare('SELECT COUNT(*) n FROM messages WHERE section_id IN (SELECT id FROM sections WHERE pdf_id = ?)').get(pdfRow.id).n;
  if (chats > 0 && !FORCE) throw new Error(`lesson ${n} "${title}" has ${chats} saved chat messages — rerun with --force to wipe them`);

  const { blocks, rows } = writeLessonItems(db, pdfRow.id, items, header.get('INTRO'), `lesson ${n}`);
  console.log(`lesson ${n} "${title}": ${blocks} blocks, ${rows} rows (lesson ${lesson.id}, pdf ${pdfRow.id})`);
}

// Parser for the tutor-written lesson files (sentinel line format: ===LESSON===,
// ===BLOCK===, ===NOTE=== followed by KEY: value fields; multi-line fields run
// until the next key). Shared by build-condensed-course.js and build-track-course.js.
const SINGLE = new Set(['KIND', 'TITLE', 'IMPORTANCE', 'HIGHLIGHT', 'DESCRIPTION']);
const KEYS = ['KIND', 'TITLE', 'IMPORTANCE', 'HIGHLIGHT', 'DESCRIPTION', 'INTRO', 'STATEMENT', 'PROOF', 'REFRESH', 'EXPLANATION', 'DEEP', 'EXAMPLE', 'NOTE', 'CONTENT'];
const KEY_RE = new RegExp(`^(${KEYS.join('|')}):\\s*(.*)$`);

export function parseFile(raw) {
  const text = raw.replace(/\r\n/g, '\n');
  const items = [];
  const chunks = text.split(/^===(LESSON|BLOCK|NOTE)===\s*$/m);
  for (let i = 1; i < chunks.length; i += 2) {
    const type = chunks[i];
    const body = chunks[i + 1] || '';
    const fields = {};
    let current = null;
    for (const line of body.split('\n')) {
      const m = line.match(KEY_RE);
      if (m) {
        current = m[1];
        fields[current] = SINGLE.has(current) ? [m[2]] : m[2].trim() ? [m[2]] : [];
      } else if (current && !SINGLE.has(current)) {
        fields[current].push(line);
      }
    }
    const val = (k) => {
      const t = (fields[k] || []).join('\n').trim();
      if (!t || /^\(none\)$/i.test(t)) return null;
      return t;
    };
    items.push({ type, get: val });
  }
  return items;
}


// Replaces the blocks of one pdf with the parsed items of a lesson file, in one
// transaction: the INTRO as a "Before we start" note, then ===NOTE=== items as
// tutor notes and ===BLOCK=== items as statements. Returns { blocks, rows }.
export function writeLessonItems(db, pdfId, items, intro, label) {
  const insertSection = db.prepare(
    `INSERT INTO sections (pdf_id, title, kind, content_text, ai_explanation, proof, importance, tutor_note, position, highlight, extra_explanation, extra_example, refresh)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  let pos = 1;
  let blocks = 0;
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM sections WHERE pdf_id = ?').run(pdfId);
    if (intro) insertSection.run(pdfId, 'Before we start', 'tutor_note', intro, null, null, null, null, pos++, 0, null, null, null);
    for (const it of items) {
      if (it.type === 'LESSON') continue;
      if (it.type === 'NOTE') {
        const t = it.get('TITLE');
        const c = it.get('CONTENT');
        if (!t || !c) throw new Error(`${label}: NOTE needs TITLE and CONTENT`);
        insertSection.run(pdfId, t, 'tutor_note', c, null, null, null, null, pos++, 0, null, null, null);
        continue;
      }
      const kind = it.get('KIND');
      const t = it.get('TITLE') || '';
      const statement = it.get('STATEMENT');
      const expl = it.get('EXPLANATION');
      const deep = it.get('DEEP');
      if (!kind || !statement || !expl || !deep) throw new Error(`${label}, block "${t}": KIND, STATEMENT, EXPLANATION and DEEP are required`);
      const proof = it.get('PROOF');
      const importance = proof ? it.get('IMPORTANCE') : null;
      if (proof && !['imp', 'half imp', 'not imp'].includes(importance)) throw new Error(`${label}, block "${t}": a proof needs IMPORTANCE imp | half imp | not imp`);
      const highlight = it.get('HIGHLIGHT') === '1' ? 1 : 0;
      insertSection.run(pdfId, t, kind, statement, expl, proof, importance, it.get('NOTE'), pos++, highlight, deep, it.get('EXAMPLE'), it.get('REFRESH'));
      blocks++;
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { blocks, rows: pos - 1 };
}

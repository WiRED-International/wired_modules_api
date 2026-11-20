const ExamQuestions = require('../models/examModels/examQuestions');
const ExamTemplateQuestions = require('../models/examModels/examTemplateQuestions');
const Exams = require('../models/examModels/exams');

/**
 * Calculate score against the total # of questions.
 * - Supports correct_answers as 'a'|'b'|'c'|'d' OR as the option TEXT.
 * - Unanswered or invalid answers count as incorrect.
 */
async function calculateScore(answers, exam_id, { transaction } = {}) {
  try {
    const safeAnswers = Array.isArray(answers) ? answers : [];

    // 1️⃣ Load questions
    const exam = await Exams.findByPk(exam_id, transaction ? { transaction } : undefined);

    if (!exam) {
      console.warn(`⚠️ [calculateScore] Exam not found for exam_id=${exam_id}`);
      throw new Error('Exam grading source is missing');
    }

    let examQuestions = [];

    let usingTemplate = false;

    // ✅ TEMPLATE-BASED EXAM
    if (exam.exam_template_id) {

      usingTemplate = true;

      examQuestions = await ExamTemplateQuestions.findAll({
        where: {
          exam_template_id: exam.exam_template_id
        },
        attributes: [
          'id',
          'question_type',
          'correct_answers',
          'options'
        ],
        order: [['order', 'ASC']],
        ...(transaction ? { transaction } : {}),
      });

    }

    // ✅ LEGACY EXAM
    else {

      examQuestions = await ExamQuestions.findAll({
        where: {
          exam_id
        },
        attributes: [
          'id',
          'question_type',
          'correct_answers',
          'options'
        ],
        order: [['id', 'ASC']],
        ...(transaction ? { transaction } : {}),
      });

    }

    if (!Array.isArray(examQuestions)) {
      throw new Error('Invalid exam grading source');
    }
    const total = examQuestions.length;
    if (total === 0) {
      console.warn(`⚠️ [calculateScore] No questions found for exam_id=${exam_id}`);
      throw new Error('Exam grading source has no questions');
    }

    // 2️⃣ Build correct answers map
    console.log('Sample question data:', examQuestions[0]?.toJSON());
    const correctMap = new Map();
    for (const q of examQuestions) {
      const qid = Number(q.id);
      const ca = q.correct_answers;
      const qtype = q.question_type || 'single';

      let correctKeys = [];

      // A server-side key must be usable for every question, including those
      // the learner left unanswered. Never turn corrupt grading data into a miss.
      const rawKeys = Array.isArray(ca) ? ca : typeof ca === 'string' ? [ca] : [];
      if (rawKeys.length === 0 || rawKeys.some(key =>
        !((typeof key === 'string' && key.trim()) ||
          (typeof key === 'number' && Number.isFinite(key))))) {
        throw new Error('Missing or invalid exam answer key');
      }

      if (Array.isArray(ca)) {
        correctKeys = ca.map(k => String(k).trim().toLowerCase());
      } else if (typeof ca === 'string') {
        correctKeys = [String(ca).trim().toLowerCase()];
      }

      // Existing exams may store option IDs or option text as their keys.
      const options = q.options;
      if (!options || typeof options !== 'object' || Array.isArray(options)) {
        throw new Error('Invalid exam options');
      }
      const usableKeys = new Set([
        ...Object.keys(options),
        ...Object.values(options).filter(value => typeof value === 'string'),
      ].map(value => value.trim().toLowerCase()));
      if (!correctKeys.every(key => usableKeys.has(key))) {
        throw new Error('Exam answer key does not match its options');
      }
      correctMap.set(qid, { type: qtype, keys: correctKeys });
    }

    // 3️⃣ Build user answers map
    const selectedMap = new Map();
    for (const a of safeAnswers) {
      const qid = Number(a?.question_id);
      if (!Number.isFinite(qid)) continue;

      let selected = [];
      if (Array.isArray(a?.selected_option_ids)) {
        selected = a.selected_option_ids.map(k => String(k).trim().toLowerCase());
      } else if (Array.isArray(a?.selected_options)) {
        selected = a.selected_options.map(k => String(k).trim().toLowerCase());
      } else if (a?.selected_option_id) {
        selected = [String(a.selected_option_id).trim().toLowerCase()];
      } else if (a?.selected_option) {
        selected = [String(a.selected_option).trim().toLowerCase()];
      }

      if (selected.length > 0) selectedMap.set(qid, selected);
    }

    // ✅ Debug check — after both maps are filled
    for (const q of examQuestions) {
      const qid = Number(q.id);
      console.log(
        `Q${qid}: correct=${JSON.stringify(correctMap.get(qid)?.keys)}, user=${JSON.stringify(selectedMap.get(qid))}`
      );
    }

    // 4️⃣ Compare answers
    let correctCount = 0;
    for (const q of examQuestions) {
      const qid = Number(q.id);
      const correctObj = correctMap.get(qid);
      const selected = selectedMap.get(qid);
      if (!correctObj || !selected) continue;

      const correctKeys = correctObj.keys;

      const selectedSet = new Set(selected);
      const correctSet = new Set(correctKeys);

      const allMatch =
        selectedSet.size === correctSet.size &&
        [...selectedSet].every(x => correctSet.has(x));

      if (allMatch) correctCount++;
    }

    const score = (correctCount / total) * 100;

    console.log(
      `📊 [calculateScore] exam_id=${exam_id} (${usingTemplate ? 'template' : 'legacy'}) -> ${correctCount}/${total} correct (${score.toFixed(2)}%)`
    );
    return { score, correctCount, total };
  } catch (err) {
    console.error('❌ Error calculating score:', err);
    const gradingError = new Error('Exam grading failed', { cause: err });
    gradingError.code = 'EXAM_GRADING_FAILED';
    throw gradingError;
  }
}

/**
 * Fisher-Yates shuffle — unbiased random order
 */
function shuffleArray(array) {
  if (!Array.isArray(array)) return array;
  const result = [...array];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/**
 * Shuffles exam questions and each question’s options.
 * Includes explicit question and option presentation order.
 */
function shuffleExamQuestions(questions, deepShuffle = true) {
  if (!Array.isArray(questions)) {
    console.warn(`⚠️ [shuffleExamQuestions] Expected an array, got:`, questions);
    return { shuffledQuestions: [] };
  }

  // Fisher-Yates shuffle
  const shuffled = [...questions].sort(() => Math.random() - 0.5);

  const processed = shuffled.map((q, index) => {
    let shuffledOptions = q.options;

    // Shuffle options if enabled
    if (deepShuffle && q.options && typeof q.options === 'object') {
      const opts = Object.entries(q.options);
      const shuffledOpts = opts.sort(() => Math.random() - 0.5);
      shuffledOptions = Object.fromEntries(shuffledOpts);
    }

    // 🧠 Always preserve the question ID and add display order
    return {
      id: q.id, // ✅ keep real DB ID
      order: index + 1,
      question_type: q.question_type || 'single',
      question_text: q.question_text,
      options: shuffledOptions,
      option_order: Object.keys(shuffledOptions || {}),
    };
  });

  return { shuffledQuestions: processed };
}

module.exports = {
  calculateScore,
  shuffleArray,
  shuffleExamQuestions,
};

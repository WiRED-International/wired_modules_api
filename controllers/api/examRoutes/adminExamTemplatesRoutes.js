const router = require('express').Router();
const { Op } = require('sequelize');
const withExamTemplate = require('../../../services/exams/withExamTemplate');

const auth = require("../../../middleware/auth");
const isAdmin = require('../../../middleware/isAdmin');
const isSuperAdmin = require("../../../middleware/isSuperAdmin");
const multer = require('multer');
const { parseDocxExamTemplate, DocxParseError } = require('../../../services/exams/parseDocxExamTemplate');
const { LIMITS } = require('../../../services/exams/docxArchive');
const saveExamTemplateImport = require('../../../services/exams/saveExamTemplateImport');
const { TemplateImportError } = require('../../../services/exams/validateExamTemplateImport');
const { parseTemplateImportJson } = require('../../../middleware/jsonBodyParser');

const {
  ExamTemplates,
  ExamTemplateQuestions,
  Exams,
  ExamSessions
} = require('../../../models');

const EXAM_TYPE_PROGRAMS = {
  basic_qualifying: 'Basic Training',
  act_final: 'ACT',
  specialization_final: 'Specialization',
};

const VALID_EXAM_TYPES = [
  'general',
  'practice',
  'basic_qualifying',
  'act_final',
  'specialization_final',
];

function validateExamType(examType, program) {
  if (!VALID_EXAM_TYPES.includes(examType)) {
    return 'A valid exam type is required.';
  }

  const requiredProgram = EXAM_TYPE_PROGRAMS[examType];

  if (requiredProgram && program !== requiredProgram) {
    return `${examType} must belong to ${requiredProgram}.`;
  }

  return null;
}

// =====================================================
// TEMPLATE ROUTES
// =====================================================

const previewUpload = multer({
  storage: multer.memoryStorage(),
  // Busboy signals its limit at equality. Allow one sentinel byte, then check
  // the buffer below so the parser's exact 10 MiB maximum remains inclusive.
  limits: { fileSize: LIMITS.inputBytes + 1, files: 1, fields: 0, parts: 2, headerPairs: 100 },
  fileFilter: (_req, file, callback) => {
    const allowedMimeTypes = [
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/octet-stream',
      'application/zip',
    ];
    if (!/\.docx$/i.test(file.originalname) || !allowedMimeTypes.includes(file.mimetype)) {
      const error = new Error('Invalid DOCX upload');
      error.code = 'INVALID_DOCX_UPLOAD';
      return callback(error);
    }
    callback(null, true);
  },
}).single('file');

// Parse/preview only. Authorization runs before buffering or interpreting uploads.
router.post('/templates/import/preview', auth, isSuperAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!req.is('multipart/form-data')) {
    return res.status(400).json({ code: 'INVALID_UPLOAD', message: 'Use multipart/form-data with one DOCX file in the file field.' });
  }
  previewUpload(req, res, async uploadError => {
    if (uploadError) {
      if (uploadError.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ code: 'DOCX_LIMIT_EXCEEDED', message: 'DOCX uploads must not exceed 10 MiB.' });
      }
      return res.status(400).json({ code: 'INVALID_UPLOAD', message: 'Upload one .docx file in the file field, with no additional files or fields.' });
    }
    if (!req.file) {
      return res.status(400).json({ code: 'MISSING_FILE', message: 'A DOCX file is required in the file field.' });
    }
    if (req.file.buffer.length > LIMITS.inputBytes) {
      return res.status(413).json({ code: 'DOCX_LIMIT_EXCEEDED', message: 'DOCX uploads must not exceed 10 MiB.' });
    }
    try {
      // Extension/MIME checks are only a first filter. The parser validates the
      // actual ZIP, document content type and OOXML structure without writes.
      const preview = await parseDocxExamTemplate(req.file.buffer);
      return res.status(200).json(preview);
    } catch (error) {
      if (error instanceof DocxParseError) {
        const messages = {
          INVALID_DOCX: 'The file is not a valid DOCX document.',
          UNSUPPORTED_DOCX: 'The DOCX document uses an unsupported format or feature.',
          UNSAFE_XML: 'The DOCX document contains unsupported XML declarations.',
          DOCX_LIMIT_EXCEEDED: 'The document exceeds DOCX processing limits.',
        };
        if (Object.hasOwn(messages, error.code)) {
          return res.status(error.code === 'DOCX_LIMIT_EXCEEDED' ? 413 : 400)
            .json({ code: error.code, message: messages[error.code] });
        }
      }
      return res.status(500).json({ code: 'DOCX_PREVIEW_FAILED', message: 'Unable to preview the exam template.' });
    }
  });
});

router.post('/templates/import/save', auth, isSuperAdmin, parseTemplateImportJson, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!req.is('application/json')) {
    return res.status(400).json({ code: 'INVALID_TEMPLATE_IMPORT', message: 'Use application/json for the reviewed template payload.' });
  }
  try {
    const saved = await saveExamTemplateImport(req.body, req.user.id);
    return res.status(saved.replayed ? 200 : 201).json(saved);
  } catch (error) {
    if (error instanceof TemplateImportError) {
      return res.status(error.status).json({ code: error.code, message: error.message,
        ...(error.errors.length ? { errors: error.errors } : {}) });
    }
    return res.status(500).json({ code: 'TEMPLATE_IMPORT_FAILED', message: 'Unable to save the exam template. Retry with the same idempotency key.' });
  }
});

router.get('/templates', auth, isSuperAdmin, async (req, res) => {
  try {

    const status = req.query.status || 'active';
    if (!['active', 'archived', 'all'].includes(status)) {
      return res.status(400).json({ message: 'status must be active, archived, or all' });
    }
    const where = {};
    if (status !== 'all') where.is_archived = status === 'archived';
    if (req.query.program) where.program = req.query.program;
    if (req.query.search) {
      where[Op.or] = ['title', 'description'].map(field => ({
        [field]: { [Op.like]: `%${req.query.search}%` },
      }));
    }
    const options = { where, order: [['created_at', 'DESC']] };
    if (req.query.page !== undefined || req.query.limit !== undefined) {
      const page = Number(req.query.page || 1);
      const limit = Number(req.query.limit || 20);
      if (!Number.isSafeInteger(page) || page < 1 ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
          !Number.isSafeInteger((page - 1) * limit)) {
        return res.status(400).json({ message: 'Use a positive page and a limit from 1 to 100' });
      }
      options.limit = limit;
      options.offset = (page - 1) * limit;
    }
    const templates = await ExamTemplates.findAll(options);

    res.json(templates);

  } catch (error) {

    console.error('❌ Failed to load templates:', error);

    res.status(500).json({
      message: 'Failed to load templates',
      error: error.message
    });
  }
});

// Match instructional module archive/restore conventions.
for (const [action, archived] of [['archive', true], ['restore', false]]) {
  router.patch(`/templates/:templateId/${action}`, auth, isSuperAdmin, async (req, res) => {
    try {
      const template = await withExamTemplate(req.params.templateId, false, async (template, transaction) => {
        if (template.is_archived !== archived) {
          await template.update({ is_archived: archived }, { transaction });
        }
        return template;
      });
      return res.json({ message: `Template ${archived ? 'archived' : 'restored'} successfully.`, template });
    } catch (error) {
      return res.status(error.status || 500).json({ message: error.status ? error.message : 'Unable to update template archive status.' });
    }
  });
}

router.post('/templates', auth, isSuperAdmin, async (req, res) => {

  const {
    title,
    description,
    program,
    exam_type
  } = req.body;

  try {

    const requiredProgram =
      EXAM_TYPE_PROGRAMS[exam_type];

    const selectedProgram =
      requiredProgram || program || 'Basic Training';

    const validationError =
      validateExamType(exam_type, selectedProgram);

    if (validationError) {
      return res.status(400).json({
        message: validationError,
      });
    }

    const template = await ExamTemplates.create({
      title,
      description,
      program: selectedProgram,
      exam_type,
    });

    res.status(201).json({
      message: '✅ Template created successfully',
      template
    });

  } catch (error) {

    console.error('❌ Failed to create template:', error);

    res.status(500).json({
      message: 'Failed to create template',
      error: error.message
    });
  }
});

router.get('/templates/:templateId', auth, isSuperAdmin, async (req, res) => {

  const { templateId } = req.params;

  try {

    const template = await ExamTemplates.findByPk(templateId, {
      include: [
        {
          model: ExamTemplateQuestions,
          as: 'exam_template_questions',
        }
      ],
      order: [
        [{ model: ExamTemplateQuestions, as: 'exam_template_questions' }, 'order', 'ASC']
      ]
    });

    if (!template) {
      return res.status(404).json({
        message: 'Template not found'
      });
    }

    const exams = await Exams.findAll({
      where: {
        exam_template_id: template.id,
      },
      attributes: ['id'],
    });

    const examIds = exams.map(exam => exam.id);

    const sessions = await ExamSessions.findAll({
      where: {
        exam_id: examIds,
        active: false, // completed exams
      },
    });

    const questionStats = {};

    template.exam_template_questions.forEach(question => {
      questionStats[question.id] = {
        attempts: 0,
        correct: 0,
      };
    });

      for (const session of sessions) {

        const answerMap = {};

        (session.answers || []).forEach(answer => {
          answerMap[answer.question_id] = answer;
        });
        for (const question of template.exam_template_questions) {

        const userAnswer = answerMap[question.id];

        if (!userAnswer) {
          continue;
        }

        const selected = userAnswer.selected_option_ids || [];
        const correct = question.correct_answers || [];

        const isCorrect =
          selected.length === correct.length &&
          selected.every(id => correct.includes(id));

        questionStats[question.id].attempts++;

        if (isCorrect) {
          questionStats[question.id].correct++;
        }

      }
    }
    
    template.exam_template_questions.forEach(question => {

      const stats = questionStats[question.id];

      const attempts = stats.attempts;

      const correctRate =
        attempts > 0
          ? Number(((stats.correct / attempts) * 100).toFixed(1))
          : 0;

      let difficulty = 'No Data';

      if (attempts > 0) {

        if (correctRate >= 90) {
          difficulty = 'Easy';

        } else if (correctRate >= 70) {
          difficulty = 'Medium';

        } else {
          difficulty = 'Hard';
        }

      }

      question.setDataValue('attempts', attempts);
      question.setDataValue('correctRate', correctRate);
      question.setDataValue('difficulty', difficulty);

    });
    
    console.log('Exam IDs:', examIds);
    console.log('Completed Sessions:', sessions.length);
    res.json(template);

  } catch (error) {

    console.error('❌ Failed to load template:', error);

    res.status(500).json({
      message: 'Failed to load template',
      error: error.message
    });
  }
});

router.put('/templates/:templateId', auth, isSuperAdmin, async (req, res) => {

  const { templateId } = req.params;

  const {
    title,
    description,
    program,
    exam_type
  } = req.body;

  try {

    const template =
      await ExamTemplates.findByPk(templateId);

    if (!template) {
      return res.status(404).json({
        message: 'Template not found',
      });
    }

    const validationError =
      validateExamType(exam_type, program);

    if (validationError) {
      return res.status(400).json({
        message: validationError,
      });
    }

    await template.update({
      title,
      description,
      program,
      exam_type,
    });

    res.json({
      message: '✅ Template updated successfully',
      template,
    });

  } catch (error) {

    console.error(
      '❌ Failed to update template:',
      error
    );

    res.status(500).json({
      message: 'Failed to update template',
      error: error.message,
    });
  }
});

router.delete('/templates/:templateId', auth, isSuperAdmin, async (req, res) => {

  const { templateId } = req.params;

  try {

    await withExamTemplate(templateId, false, async (template, transaction) => {
      const examCount = await Exams.count({ where: { exam_template_id: templateId }, transaction });
      if (examCount > 0) {
        throw Object.assign(new Error('This template cannot be deleted because it has been used to create exams.'), { status: 409 });
      }
      await template.destroy({ transaction });
    });

    res.json({
      message: '✅ Template deleted successfully',
    });

  } catch (error) {

    console.error(
      '❌ Failed to delete template:',
      error
    );

    res.status(error.status || 500).json({
      message: error.status ? error.message : 'Failed to delete template',
      error: error.message,
    });

  }

});

router.get('/templates/:templateId/questions', auth, isSuperAdmin, async (req, res) => {

  const { templateId } = req.params;
  const includeAnswers = req.query.includeAnswers === 'true';
  const userRole = req.user?.roleId;

  try {

    const canViewAnswers =
      includeAnswers && (userRole === 2 || userRole === 3);

    const questions = await ExamTemplateQuestions.findAll({
      where: {
        exam_template_id: templateId
      },
      order: [['order', 'ASC']],
      attributes: canViewAnswers
        ? undefined
        : { exclude: ['correct_answers'] },
    });

    if (!questions.length) {
      return res.status(404).json({
        message: `No questions found for template ID ${templateId}`
      });
    }

    res.json({
      count: questions.length,
      questions
    });

  } catch (error) {

    console.error('❌ Failed to fetch template questions:', error);

    res.status(500).json({
      message: 'Failed to fetch template questions',
      error: error.message
    });
  }
});

router.post('/templates/:templateId/questions', auth, isSuperAdmin, async (req, res) => {

  const { templateId } = req.params;
  const { questions } = req.body;

  try {

    if (!Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({
        message: 'Questions array is required'
      });
    }

    const formattedQuestions = questions.map((q, index) => {

      let correctAnswers = [];

      if (Array.isArray(q.correct_answers)) {
        correctAnswers = q.correct_answers;

      } else if (typeof q.correct_answers === 'string') {

        try {
          correctAnswers = JSON.parse(q.correct_answers);

        } catch {
          correctAnswers = [];
        }
      }

      return {
        exam_template_id: templateId,

        question_type: q.question_type || 'single',

        question_text: q.question_text?.trim(),

        options: q.options || {},

        correct_answers: correctAnswers,

        order: q.order ?? index + 1,

        created_at: new Date(),
        updated_at: new Date(),
      };
    });

    const created =
      await ExamTemplateQuestions.bulkCreate(formattedQuestions);

    res.status(201).json({
      message: '✅ Template questions added successfully',
      count: created.length,
    });

  } catch (error) {

    console.error('❌ Failed to add template questions:', error);

    res.status(500).json({
      message: 'Failed to add template questions',
      error: error.message,
    });
  }
});

router.put('/templates/:templateId/questions/:questionId', auth, isSuperAdmin, async (req, res) => {

    const { templateId, questionId } = req.params;

    const {
      question_text,
      options,
      correct_answers,
      question_type,
    } = req.body;

    try {

      const question =
        await ExamTemplateQuestions.findOne({
          where: {
            id: questionId,
            exam_template_id: templateId,
          },
        });

      if (!question) {
        return res.status(404).json({
          message: 'Question not found',
        });
      }

      await question.update({
        question_text,
        options,
        correct_answers,
        question_type,
      });

      res.json({
        message:
          '✅ Question updated successfully',
        question,
      });

    } catch (error) {

      console.error(
        '❌ Failed to update question:',
        error
      );

      res.status(500).json({
        message:
          'Failed to update question',
        error: error.message,
      });
    }
  }
);

router.delete(
  "/templates/:templateId/questions/:questionId",
  auth,
  isSuperAdmin,
  async (req, res) => {

    const { templateId, questionId } = req.params;

    try {

      const question =
        await ExamTemplateQuestions.findOne({
          where: {
            id: questionId,
            exam_template_id: templateId,
          },
        });

      if (!question) {

        return res.status(404).json({
          message: "Question not found",
        });

      }

      const deletedOrder = question.order;

      await question.destroy();

      const remainingQuestions =
        await ExamTemplateQuestions.findAll({
          where: {
            exam_template_id: templateId,
          },
          order: [["order", "ASC"]],
        });

      for (const q of remainingQuestions) {

        if (q.order > deletedOrder) {

          await q.update({
            order: q.order - 1,
          });

        }

      }

      res.json({
        message: "✅ Question deleted successfully",
      });

    } catch (error) {

      console.error(
        "❌ Failed to delete question:",
        error
      );

      res.status(500).json({
        message: "Failed to delete question",
        error: error.message,
      });

    }

  }
);

router.get(
  '/templates/:templateId/questions/:questionId',
  auth,
  isSuperAdmin,
  async (req, res) => {

    const { templateId, questionId } = req.params;

    try {

      const question =
        await ExamTemplateQuestions.findOne({
          where: {
            id: questionId,
            exam_template_id: templateId,
          },
        });

      if (!question) {

        return res.status(404).json({
          message: 'Question not found',
        });
      }

      res.json(question);

    } catch (error) {

      console.error(
        '❌ Failed to load question:',
        error
      );

      res.status(500).json({
        message:
          'Failed to load question',
        error: error.message,
      });
    }
  }
);

// =====================================================
// CREATE SINGLE QUESTION
// =====================================================

router.post(
  '/templates/:templateId/question',
  auth,
  isSuperAdmin,
  async (req, res) => {

    const { templateId } = req.params;

    const {
      question_type,
      question_text,
      options,
      correct_answers,
    } = req.body;

    try {

      // Find the next display order
      const maxOrder =
        await ExamTemplateQuestions.max(
          'order',
          {
            where: {
              exam_template_id: templateId,
            },
          }
        );

      const question =
        await ExamTemplateQuestions.create({

          exam_template_id: templateId,

          question_type:
            question_type || "single",

          question_text,

          options,

          correct_answers,

          order:
            (maxOrder || 0) + 1,

        });

      res.status(201).json({

        message:
          "✅ Question created successfully",

        question,

      });

    } catch (error) {

      console.error(
        "❌ Failed to create question:",
        error
      );

      res.status(500).json({

        message:
          "Failed to create question",

        error: error.message,

      });

    }

  }
);
module.exports = router;
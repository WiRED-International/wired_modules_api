const express = require('express');
const router = express.Router();
const {
  Users,
  Exams,
  ExamQuestions,
  ExamSessions,
  ExamUserAccess,
  ExamTemplateQuestions,
  ClassEnrollments
} = require('../../../models');
const auth = require("../../../middleware/auth");
const ROLES = require("../../../utils/roles");
const { Op } = require('sequelize');
const { shuffleExamQuestions } = require("../../../utils/examUtils");
const { isValidLearnerQuestionSnapshot } = require('../../../utils/learnerQuestionSnapshot');
const {
  syncEnrolledClassesExamAccessForUser,
} = require("../../../services/exams/syncClassExamAccess");

// GET /exams/available
router.get('/available', auth, async (req, res) => {
  try {
    // Always compare in UTC
    const now = new Date();
    console.log("🕒 Current server UTC time:", now.toISOString());

    const exam = await Exams.findOne({
      where: {
        available_from: { [Op.lte]: now },
        available_until: { [Op.gte]: now },
      },
      order: [['available_from', 'ASC']],
    });

    if (!exam) {
      console.log("⚠️ No active exam found for current time window.");
      return res.status(404).json({ message: 'No active exam available' });
    }

    console.log("✅ Found active exam:", exam.title);

    return res.status(200).json({
      id: exam.id,
      title: exam.title,
      available_from: exam.available_from,
      available_until: exam.available_until,
      duration_minutes: exam.duration_minutes,
    });
  } catch (err) {
    console.error("❌ Error fetching available exam:", err);
    res.status(500).json({ message: 'Failed to check available exams' });
  }
});

// 👤 GET /exams/assigned (list all exams assigned to the current user)
router.get('/assigned', auth, async (req, res) => {
  try {
    const userId = req.user.id;

    // Backfill ExamUserAccess for any exams assigned to the user's enrolled classes
    await syncEnrolledClassesExamAccessForUser(userId);

    const assignedList = await ExamUserAccess.findAll({
      where: { user_id: userId },
      include: [
        {
          model: Exams,
          as: 'exams',
          attributes: [
            'id',
            'title',
            'description',
            'available_from',
            'available_until',
            'duration_minutes'
          ],
        }
      ],
      order: [['created_at', 'DESC']]
    });

    if (!Array.isArray(assignedList) || assignedList.length === 0) {
      return res.json([]); // No exam assigned
    }

    // Use Luxon for safe UTC handling
    const { DateTime } = require("luxon");
    const nowUTC = DateTime.now().toUTC();

    const openExams = [];
    const upcomingExams = [];

    for (const assigned of assignedList) {
      const exam = assigned?.exams;
      if (!exam) continue;

      const startUTC = DateTime.fromJSDate(new Date(exam.available_from)).toUTC();
      const endUTC = DateTime.fromJSDate(new Date(exam.available_until)).toUTC();

      if (!startUTC.isValid || !endUTC.isValid || nowUTC > endUTC) {
        continue;
      }

      const item = {
        exam_id: exam.id,
        title: exam.title,
        description: exam.description,
        duration_minutes: exam.duration_minutes,
        available_from: startUTC.toISO(),
        available_until: endUTC.toISO(),
        status: nowUTC >= startUTC ? 'open' : 'upcoming',
      };

      if (nowUTC >= startUTC) {
        openExams.push(item);
      } else {
        upcomingExams.push(item);
      }
    }

    upcomingExams.sort(
      (a, b) => new Date(a.available_from).getTime() - new Date(b.available_from).getTime()
    );

    return res.json([...openExams, ...upcomingExams]);

  } catch (err) {
    console.error("❌ Error fetching assigned exam:", err);
    res.status(500).json({ message: "Failed to fetch assigned exam" });
  }
});

// Recovery is read-only and intentionally independent of new-attempt eligibility.
// Register before dynamic exam handlers; ownership comes only from the JWT.
router.get('/:id/active-session', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
}, auth, async (req, res) => {
  const examId = Number(req.params.id);
  if (!/^[1-9]\d*$/.test(req.params.id) || !Number.isSafeInteger(examId) || examId > 2147483647) {
    return res.status(400).json({ code: 'INVALID_EXAM_ID', message: 'Invalid exam ID' });
  }
  if (!Number.isSafeInteger(req.user?.id) || req.user.id <= 0) {
    return res.status(401).json({ message: 'Invalid authenticated user' });
  }

  try {
    const sessions = await ExamSessions.findAll({
      where: { exam_id: examId, user_id: req.user.id, active: true, submitted_at: null },
      attributes: ['id', 'exam_id', 'class_id', 'attempt_number', 'createdAt', 'questions_snapshot'],
      limit: 2,
    });
    if (sessions.length === 0) {
      return res.status(404).json({ message: 'Active exam session not found' });
    }
    if (sessions.length > 1) {
      return res.status(409).json({
        code: 'MULTIPLE_ACTIVE_SESSIONS', message: 'Multiple active exam sessions exist',
      });
    }
    const session = sessions[0];
    if (!isValidLearnerQuestionSnapshot(session.questions_snapshot)) {
      return res.status(409).json({
        code: 'ORIGINAL_QUESTIONS_UNAVAILABLE', message: 'Original exam questions are unavailable',
      });
    }
    const exam = await Exams.findByPk(examId, {
      attributes: ['id', 'title', 'available_from', 'available_until', 'duration_minutes'],
    });
    if (!exam) return res.status(404).json({ message: 'Exam not found' });

    return res.json({
      session_id: session.id,
      exam_id: session.exam_id,
      class_id: session.class_id,
      attempt_number: session.attempt_number,
      started_at: session.createdAt,
      exam: {
        id: exam.id,
        title: exam.title,
        available_from: exam.available_from,
        available_until: exam.available_until,
        duration_minutes: exam.duration_minutes,
      },
      questions: session.questions_snapshot.map(q => ({
        id: q.id, order: q.order, question_type: q.question_type,
        question_text: q.question_text, options: q.options, option_order: q.option_order,
      })),
    });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to recover exam session' });
  }
});

// GET /exams/:id - Get exam metadata
router.get('/:id', auth, async (req, res) => {
  try {
    const exam = await Exams.findByPk(req.params.id);

    if (!exam) {
      return res.status(404).json({ message: 'Exam not found' });
    }

    res.json(exam);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Failed to fetch exam' });
  }
});

// GET /exams/:id/questions - Get all questions
router.get('/:id/questions', auth, async (req, res) => {

  try {
    const examId = Number(req.params.id);
    const userId = req.user.id;
    const userRole = Number(req.user.roleId ?? req.user.role_id);

    const exam = await Exams.findByPk(examId);

    if (!exam) {
      return res.status(404).json({
        message: 'Exam not found'
      });
    }

    const isAdminOrSuperAdmin =
      userRole === ROLES.ADMIN || userRole === ROLES.SUPER_ADMIN;

    if (!isAdminOrSuperAdmin) {
      await syncEnrolledClassesExamAccessForUser(userId);

      const now = new Date();
      if (now < new Date(exam.available_from) || now > new Date(exam.available_until)) {
        return res.status(403).json({
          message: 'Exam not currently available'
        });
      }

      const access = await ExamUserAccess.findOne({
        where: {
          exam_id: examId,
          user_id: userId,
        },
      });

      if (!access) {
        return res.status(403).json({
          message: 'Access not granted for this exam'
        });
      }
    }

    let questions = [];

    // ✅ NEW TEMPLATE-BASED EXAMS
    if (exam.exam_template_id) {

      questions = await ExamTemplateQuestions.findAll({
        where: {
          exam_template_id: exam.exam_template_id
        },
        attributes: ['id', 'question_text', 'options'],
        order: [['order', 'ASC']]
      });

    }

    // ✅ LEGACY EXAMS
    else {

      questions = await ExamQuestions.findAll({
        where: { exam_id: req.params.id },
        attributes: ['id', 'question_text', 'options'],
        order: [['order', 'ASC']]
      });

    }

    res.json(questions);

  } catch (err) {

    console.error(err);

    res.status(500).json({
      message: 'Failed to fetch questions'
    });
  }
});


// POST /exams/:id/start-session
router.post('/:id/start-session', auth, async (req, res) => {
  const exam_id = parseInt(req.params.id);
  const user_id = req.user.id;

  try {
    // ✅ Include correct field name (correct_answers instead of correct_answer)
    const exam = await Exams.findByPk(exam_id);

    if (!exam) {
      return res.status(404).json({ message: 'Exam not found' });
    }

    let examQuestions = [];

    // TEMPLATE-BASED EXAM
    if (exam.exam_template_id) {

      examQuestions = await ExamTemplateQuestions.findAll({
        where: {
          exam_template_id: exam.exam_template_id
        },
        attributes: [
          'id',
          'question_type',
          'question_text',
          'options',
          'correct_answers'
        ],
        order: [['order', 'ASC']]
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
          'question_text',
          'options',
          'correct_answers'
        ],
        order: [['id', 'ASC']]
      });

    }

    if (!examQuestions.length) {
      return res.status(404).json({
        message: 'No questions found for this exam'
      });
    }

    // Shuffle questions and their options
    const { shuffledQuestions } = shuffleExamQuestions(examQuestions, true);

    const now = new Date();
    if (now < exam.available_from || now > exam.available_until) {
      return res.status(403).json({ message: 'Exam not currently available' });
    }

    // Backfill ExamUserAccess for any exams assigned to the user's enrolled classes
    await syncEnrolledClassesExamAccessForUser(user_id);

    // 🔍 Check access permissions
    const access = await ExamUserAccess.findOne({
      where: { exam_id, user_id },
    });
    if (!access) {
      return res.status(403).json({ message: 'Access not granted for this exam' });
    }

    // 🔍 Resolve the class for this exam attempt
    const assignedClasses = await exam.getClasses({
      attributes: [
        'id',
        'program_id',
        'organization_id'
      ],
      joinTableAttributes: [],
    });

    let class_id = null;

    if (assignedClasses.length > 0) {

      const assignedClassIds =
        assignedClasses.map(classItem => classItem.id);

      const enrollments = await ClassEnrollments.findAll({
        where: {
          user_id,
          class_id: {
            [Op.in]: assignedClassIds,
          },
          status: 'enrolled',
        },
        attributes: ['class_id'],
      });

      if (enrollments.length === 0) {
        return res.status(403).json({
          message:
            'You are not enrolled in a class assigned to this exam',
        });
      }

      if (enrollments.length > 1) {
        return res.status(409).json({
          message:
            'This exam is assigned to more than one of your classes. The exam class could not be determined.',
        });
      }

      class_id = enrollments[0].class_id;
    }

    // Access rows are not unique per user/exam. Lock the existing user PK so
    // every start for this student shares one mutex, even during access backfill.
    // No response is sent until the managed transaction has committed.
    const outcome = await ExamSessions.sequelize.transaction(async transaction => {
      const student = await Users.findByPk(user_id, {
        attributes: ['id'], transaction, lock: transaction.LOCK.UPDATE,
      });
      if (!student) return { status: 403, body: { message: 'Access not granted for this exam' } };
      const lockedAccess = await ExamUserAccess.findOne({
        where: { exam_id, user_id }, transaction,
      });
      if (!lockedAccess) return { status: 403, body: { message: 'Access not granted for this exam' } };

      const activeSession = await ExamSessions.findOne({
        where: { exam_id, user_id, active: true, submitted_at: null },
        transaction,
      });
      if (activeSession) {
        return { status: 403, body: {
          message: 'You already have an active exam session. Please finish or submit it before starting a new one.',
          session_id: activeSession.id,
        } };
      }

      const attemptCount = await ExamSessions.count({ where: { user_id, exam_id }, transaction });
      if (lockedAccess.max_attempts !== null && attemptCount >= lockedAccess.max_attempts) {
        return { status: 403, body: {
          message: `Maximum attempts (${lockedAccess.max_attempts}) reached for this exam.`,
        } };
      }

      // A successful start must always produce a recoverable learner snapshot.
      if (!isValidLearnerQuestionSnapshot(shuffledQuestions)) {
        return { status: 409, body: {
          code: 'INVALID_QUESTION_SNAPSHOT',
          message: 'Exam questions are invalid; no exam session was created.',
        } };
      }

      const session = await ExamSessions.create({
        user_id,
        exam_id,
        class_id,
        attempt_number: attemptCount + 1,
        created_at: now,
        active: true,
        questions_snapshot: shuffledQuestions,
      }, { transaction });

      return { status: 201, body: {
        session_id: session.id,
        exam: {
          id: exam.id,
          title: exam.title,
          available_from: exam.available_from,
          available_until: exam.available_until,
          duration_minutes: exam.duration_minutes
        },
        questions: session.questions_snapshot,
      } };
    });
    return res.status(outcome.status).json(outcome.body);
  } catch (err) {
    console.error('❌ Error starting exam session:', err);
    return res.status(500).json({ message: 'Failed to start exam session', error: err.message });
  }
});

module.exports = router;

const router = require("express").Router();
const {
  Users,
  Roles,
  QuizScores,
  Modules,
  Programs,
  Countries,
  Cities,
  Organizations,
  Specializations,
  ClassEnrollments,
  ClassEnrollmentSpecializations,
  AdminPermissions,
} = require('../../../models');
const auth = require("../../../middleware/auth");
const isAdmin = require("../../../middleware/isAdmin");
const { buildUserQueryFilters } = require("../../../middleware/accessControl");
const { Op, Sequelize, UniqueConstraintError } = require("sequelize");
const normalizeEmail = require("../../../utils/normalizeEmail");
const ROLES = require("../../../utils/roles")
const calculateCmeCreditsBulk = require("../../../services/certificates/calculateCmeCreditsBulk");
const calculateCmeCredits = require("../../../services/certificates/calculateCmeCredits");

const sortAscend = 'ASC';
const sortDescend = 'DESC';

router.get('/me', auth, async (req, res) => {
  try {
    // Fetch the authenticated user's details
    const user = await Users.findByPk(req.user.id, {
      attributes: ['id', 'first_name', 'last_name', 'email', 'createdAt'],
      include: [
        {
          model: Roles,
          as: 'role',
          attributes: ['name'],
        },
        {
          model: QuizScores,
          as: 'quizScores',
          attributes: ['score', 'date_taken'],
          include: [
            {
              model: Modules,
              as: 'module',
              attributes: ['id', 'name', 'module_id', 'credit_type'],
            },
          ],
        },
        {
          model: Countries,
          as: 'country',
          attributes: ['name', 'id'],
        },
        {
          model: Organizations,
          as: 'organization',
          attributes: ['name'],
        },
      ],
    });

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const year = new Date().getFullYear();
    const cmeCredits = {
      status: 'unavailable',
      annualRequirement: 50,
      currentYear: { year, earnedCredits: null },
      previousYear: { year: year - 1, earnedCredits: null },
    };

    try {
      const [current, previous] = await Promise.all([
        calculateCmeCredits(req.user.id, year),
        calculateCmeCredits(req.user.id, year - 1),
      ]);
      cmeCredits.status = 'available';
      cmeCredits.currentYear.earnedCredits = current.credits;
      cmeCredits.previousYear.earnedCredits = previous.credits;
    } catch (error) {
      console.error(`Failed to calculate CME credits for user ${req.user.id}:`, error);
    }

    return res.status(200).json({ ...user.toJSON(), cmeCredits });
  } catch (err) {
    console.log(err);
    return res.status(500).json({ message: err.message });
  }
});

router.get("/search", auth, isAdmin, async (req, res) => {
  //users can be searched by one or more of the following fields. searches are case-insensitive
  const { email, first_name, last_name, countryId, cityId, organizationId, roleId } = req.query;

  try {
    const where = buildUserQueryFilters(req, { countryId, cityId, organizationId, roleId });

    // Add case-insensitive search filters if provided
    if (email) {
      where.email = { [Op.like]: '%' + email + '%' }
    }

    if (first_name) {
      where.first_name = { [Op.like]: '%' + first_name + '%' }
    }

    if (last_name) {
      where.last_name = { [Op.like]: '%' + last_name + '%' }
    }

    // Fetch the users with filters
    const users = await Users.findAll({
      where, // Use the correct `where` object
      attributes: ["id", "first_name", "last_name", "email",],
      include: [
        {
          model: Organizations,
          as: "organization",
          attributes: ["name", "id"],
        },
        {
          model: Roles,
          as: "role",
          attributes: ["name", "id"],
        },
        {
          model: Countries,
          as: "country",
          attributes: ["name", "id"],
        },
        {
          model: Cities,
          as: "city",
          attributes: ["name"],
        },
        {
          model: QuizScores,
          as: 'quizScores',
          attributes: ['score', 'date_taken'],
          include: [
            {
              model: Modules,
              as: 'module',
              attributes: ['name', 'module_id',],
            },
          ],
        },
        {
          model: Specializations,
          as: 'specializations',
          attributes: ['name'],
        }
      ],
    });

    return res.status(200).json(users);
  } catch (err) {
    console.log(err);
    return res.status(500).json({ message: err.message });
  }
});

router.get("/:userId/learning-progress", auth, isAdmin, async (req, res) => {
  try {
    const targetUserId = Number(req.params.userId);
    const requester = req.user;

    if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
      return res.status(400).json({
        message: "Valid userId is required.",
      });
    }

    const targetUser = await Users.findByPk(targetUserId, {
      attributes: [
        "id",
        "organization_id",
        "role_id",
      ],
    });

    if (!targetUser) {
      return res.status(404).json({
        message: "User not found.",
      });
    }

    if (requester.roleId === ROLES.ADMIN) {
      if (requester.id !== targetUserId) {
        const adminPermissions = await AdminPermissions.findAll({
          where: {
            admin_id: requester.id,
          },
          attributes: ["organization_id"],
        });

        const allowedOrgIds = adminPermissions.map(
          (permission) => permission.organization_id
        );

        if (!allowedOrgIds.includes(targetUser.organization_id)) {
          return res.status(403).json({
            message:
              "Access denied. You can only view users within your assigned organizations.",
          });
        }

        if (targetUser.role_id !== ROLES.USER) {
          return res.status(403).json({
            message:
              "Access denied. Admins can only view users with role 'User'.",
          });
        }
      }
    }

    const { userId } = req.params;

    // Load the specialization selections this student has made
    // through their class enrollments.
    const specializationSelections =
      await ClassEnrollmentSpecializations.findAll({
        include: [
          {
            model: ClassEnrollments,
            as: "class_enrollment",
            attributes: ["id", "user_id", "class_id"],
            where: {
              user_id: userId,
            },
            required: true,
          },
          {
            model: Specializations,
            as: "specialization",
            attributes: ["id", "name"],
            required: true,
          },
        ],
      });

    // Get the unique specializations this student has selected.
    const selectedSpecializationIds = [
      ...new Set(
        specializationSelections.map(
          (selection) => selection.specialization.id
        )
      ),
    ];

    // Load those specializations with their assigned modules.
    let selectedSpecializations = [];

    if (selectedSpecializationIds.length > 0) {
      selectedSpecializations = await Specializations.findAll({
        where: {
          id: {
            [Op.in]: selectedSpecializationIds,
          },
        },
        attributes: [
          "id",
          "name",
        ],
        include: [
          {
            model: Modules,
            as: "modules",
            attributes: [
              "id",
              "module_id",
              "name",
              "has_quiz",
            ],
            through: {
              attributes: [],
            },
          },
        ],
        order: [["name", "ASC"]],
      });
    }

    // Load the Basic and ACT programs with their assigned modules.
    const programs = await Programs.findAll({
      where: {
        training_type: {
          [Op.in]: ["basic", "act"],
        },
      },
      attributes: [
        "id",
        "name",
        "training_type",
      ],
      include: [
        {
          model: Modules,
          as: "modules",
          attributes: [
            "id",
            "module_id",
            "name",
            "has_quiz",
          ],
          through: {
            attributes: [],
          },
        },
      ],
    });

    const basicProgram = programs.find(
      (program) => program.training_type === "basic"
    );

    const actProgram = programs.find(
      (program) => program.training_type === "act"
    );

    // Only modules with an assessment count toward progress.
    const basicAssessedModules = (basicProgram?.modules ?? []).filter(
      (module) => module.has_quiz
    );

    const actAssessedModules = (actProgram?.modules ?? []).filter(
      (module) => module.has_quiz
    );

    // Get the assessed modules for the student's selected specializations.
    const specializationAssessedModules =
      selectedSpecializations.flatMap((specialization) =>
        (specialization.modules ?? []).filter(
          (module) => module.has_quiz
        )
      );

    // Get all assessed module IDs relevant to Basic, ACT,
    // and the student's selected specializations.
    const assessedModuleIds = [
      ...new Set([
        ...basicAssessedModules.map((module) => module.id),
        ...actAssessedModules.map((module) => module.id),
        ...specializationAssessedModules.map(
          (module) => module.id
        ),
      ]),
    ];

    // Load this student's quiz scores only for assessed
    // Basic, ACT, and selected specialization modules.
    let quizScores = [];

    if (assessedModuleIds.length > 0) {
      quizScores = await QuizScores.findAll({
        where: {
          user_id: userId,
          module_id: {
            [Op.in]: assessedModuleIds,
          },
        },
        attributes: [
          "id",
          "module_id",
          "score",
          "date_taken",
        ],
      });
    }

    function calculateProgress(modules) {
      const moduleIds = new Set(
        modules.map((module) => module.id)
      );

      const passedModuleIds = new Set();

      quizScores.forEach((quizScore) => {
        if (
          quizScore.score >= 80 &&
          moduleIds.has(quizScore.module_id)
        ) {
          passedModuleIds.add(quizScore.module_id);
        }
      });

      const completed = passedModuleIds.size;
      const total = modules.length;

      return {
        completed,
        total,
        percent:
          total > 0
            ? Number(((completed / total) * 100).toFixed(2))
            : 0,
      };
    }

    const basicTraining = calculateProgress(
      basicAssessedModules
    );

    const act = calculateProgress(
      actAssessedModules
    );

    const specializations = selectedSpecializations.map(
      (specialization) => {
        const assessedModules = (
          specialization.modules ?? []
        ).filter((module) => module.has_quiz);

        return {
          id: specialization.id,
          name: specialization.name,
          ...calculateProgress(assessedModules),
        };
      }
    );

    return res.json({
      basicTraining,
      act,
      specializations,
    });
  } catch (err) {
    console.error(err);

    return res.status(500).json({
      message: err.message,
    });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /search/broad
// Paginated, sortable, searchable user listing (with count cache)
// ─────────────────────────────────────────────────────────────
const countCache = new Map(); // Simple in-memory cache
const CACHE_TTL_MS = 10_000; // 10 seconds per unique query key

router.get("/search/broad", auth, isAdmin, async (req, res) => {
  const {
    query,
    rowsPerPage = 10,
    pageNumber = 1,
    sortBy,
    sortOrder,
    roleId,
    organizationId,
  } = req.query;

  try {
    const user = req.user;
    const AND = [];

    // ── Role-based visibility ───────────────────────────────
    if (user.roleId === ROLES.ADMIN) {
      const adminPermissions = await AdminPermissions.findAll({
        where: { admin_id: user.id },
        attributes: ["organization_id"],
      });

      const allowedOrgIds = adminPermissions.map((p) => p.organization_id).filter(Boolean);
      if (allowedOrgIds.length === 0)
        return res.status(403).json({ message: "No organization access assigned to this admin." });

      AND.push({ organization_id: { [Op.in]: allowedOrgIds } });
      AND.push({ [Op.or]: [{ role_id: ROLES.USER }, { id: user.id }] });
    } else if (user.roleId !== ROLES.SUPER_ADMIN) {
      AND.push({ id: user.id });
    }

    // ── Free-text search ───────────────────────────────
    const buildBroadSearch = (term) => {
      if (!term || !term.trim()) return {};
      const q = term.trim();
      return {
        [Op.or]: [
          { first_name: { [Op.like]: `%${q}%` } },
          { last_name:  { [Op.like]: `%${q}%` } },
          { email:      { [Op.like]: `%${q}%` } },
          { "$organization.name$": { [Op.like]: `%${q}%` } },
          { "$role.name$":         { [Op.like]: `%${q}%` } },
          { "$country.name$":      { [Op.like]: `%${q}%` } },
          { "$city.name$":         { [Op.like]: `%${q}%` } },
        ],
      };
    };

    const where = {
      [Op.and]: [
        ...AND,
        buildBroadSearch(query),
        roleId ? { role_id: parseInt(roleId, 10) } : {},
        organizationId
          ? { organization_id: parseInt(organizationId, 10) }
          : {},
      ],
    };

    const limit = parseInt(rowsPerPage, 10);
    const page = parseInt(pageNumber, 10);
    const offset = (page - 1) * limit;

    // ── Common includes ───────────────────────────────
    const includeBase = [
      { model: Organizations, as: "organization", attributes: ["id", "name"], required: false },
      { model: Roles,         as: "role",         attributes: ["id", "name"], required: false },
      { model: Countries,     as: "country",      attributes: ["id", "name"], required: false },
      { model: Cities,        as: "city",         attributes: ["id", "name"], required: false },
    ];

    // ── Sorting ───────────────────────────────
    const order = [];
    const direction = sortOrder?.toUpperCase() === "DESC" ? "DESC" : "ASC";

    switch (sortBy) {
      case "organization":
      case "organization.name":
        order.push([{ model: Organizations, as: "organization" }, "name", direction]);
        break;
      case "role":
      case "role.name":
        order.push([{ model: Roles, as: "role" }, "name", direction]);
        break;
      case "country":
      case "country.name":
        order.push([{ model: Countries, as: "country" }, "name", direction]);
        break;
      case "city":
      case "city.name":
        order.push([{ model: Cities, as: "city" }, "name", direction]);
        break;
      case "previousYearCmeCredits":
      case "currentYearCmeCredits":
        // These are calculated after the database query,
        // so they are sorted after the users are fetched.
        break;
      case "email":
        order.push(["email", direction]);
        break;

      case "first_name":
        order.push(["first_name", direction]);
        order.push(["last_name", direction]);
        break;

      case "last_name":
        order.push(["last_name", direction]);
        order.push(["first_name", direction]);
        break;
      default:
        order.push(["last_name", "ASC"]);
    }

    const isCmeSort =
      sortBy === "previousYearCmeCredits" ||
      sortBy === "currentYearCmeCredits";

    const effectiveSortBy =
      sortBy || "last_name";

    let extraOrderCol = [];

    if (effectiveSortBy === "first_name") {
      extraOrderCol = ["first_name", "last_name"];
    } else if (effectiveSortBy === "last_name") {
      extraOrderCol = ["last_name", "first_name"];
    } else if (effectiveSortBy === "email") {
      extraOrderCol = ["email"];
    }

    // ── Step 1: Fetch distinct user IDs ───────────────────────────────
    let userIds;

    if (isCmeSort) {
      // CME values are calculated fields, so we need all matching
      // user IDs before sorting and pagination.
      const allUserIdRows = await Users.findAll({
        where,
        include: includeBase,
        attributes: [
          [Sequelize.fn("DISTINCT", Sequelize.col("Users.id")), "id"],
        ],
        raw: true,
        subQuery: false,
      });

      const allUserIds = allUserIdRows.map((r) => Number(r.id));

      const currentYear = new Date().getFullYear();
      const previousYear = currentYear - 1;

      const cmeYear =
        sortBy === "previousYearCmeCredits"
          ? previousYear
          : currentYear;

      const cmeResults = await calculateCmeCreditsBulk(
        allUserIds,
        cmeYear
      );

      allUserIds.sort((a, b) => {
        const aCredits =
          cmeResults.get(a)?.credits ?? 0;

        const bCredits =
          cmeResults.get(b)?.credits ?? 0;

        if (aCredits === bCredits) {
          // Stable, deterministic secondary sort.
          return a - b;
        }

        return direction === "DESC"
          ? bCredits - aCredits
          : aCredits - bCredits;
      });

      // Only fetch the users belonging to the requested page.
      userIds = allUserIds.slice(
        offset,
        offset + limit
      );
    } else {
      // Normal database-backed sorting can still be paginated
      // directly in MySQL.
      const userIdRows = await Users.findAll({
        where,
        include: includeBase,
        attributes: [
          [Sequelize.fn("DISTINCT", Sequelize.col("Users.id")), "id"],
          ...extraOrderCol.map((col) => Sequelize.col(`Users.${col}`)),
        ],
        order,
        limit,
        offset,
        raw: true,
        subQuery: false,
      });

      userIds = userIdRows.map((r) => r.id);
    }
    if (userIds.length === 0)
      return res.status(200).json({ users: [], totalUsers: 0, page, rowsPerPage: limit, pageCount: 0 });

    // ── Step 2: Fetch full user data ───────────────────────────────
    const users = await Users.findAll({
      where: { id: { [Op.in]: userIds } },
      include: [
        ...includeBase,
        { model: Specializations, as: "specializations", attributes: ["name"], required: false },
      ],
      order,
      subQuery: false,
      attributes: ["id", "first_name", "last_name", "email"],
    });

    if (isCmeSort) {
      const userOrder = new Map(
        userIds.map((id, index) => [Number(id), index])
      );

      users.sort((a, b) => {
        return (
          userOrder.get(Number(a.id)) -
          userOrder.get(Number(b.id))
        );
      });
    }

    // ── Step 3: Compute derived fields ───────────────────────────────
    const currentYear = new Date().getFullYear();
    const previousYear = currentYear - 1;

    const previousYearCme = await calculateCmeCreditsBulk(
      userIds,
      previousYear
    );

    const currentYearCme = await calculateCmeCreditsBulk(
      userIds,
      currentYear
    );

    for (const user of users) {
      // ✅ CME credits for previous and current year
      const previousYearCmeCredits =
        previousYearCme.get(Number(user.id))?.credits ?? 0;

      const currentYearCmeCredits =
        currentYearCme.get(Number(user.id))?.credits ?? 0;

      user.setDataValue(
        "previousYearCmeCredits",
        previousYearCmeCredits
      );

      user.setDataValue(
        "currentYearCmeCredits",
        currentYearCmeCredits
      );
    }

    // ── Step 4: Cached total count ───────────────────────────────
    const cacheKey = JSON.stringify({
      query,
      roleId,
      organizationId,
      userRole: user.roleId,
      userId: user.id,
    });
    const cached = countCache.get(cacheKey);
    let totalUsers;

    if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
      totalUsers = cached.value;
    } else {
      totalUsers = await Users.count({ where, distinct: true, col: "id", include: includeBase });
      countCache.set(cacheKey, { value: totalUsers, timestamp: Date.now() });
    }

    const pageCount = Math.ceil(totalUsers / limit);

    // ── Response ───────────────────────────────
    return res.status(200).json({
      users,
      totalUsers,
      page,
      rowsPerPage: limit,
      pageCount,
      cacheHit: !!cached,
    });

  } catch (err) {
    console.error("❌ Error in /search/broad:", err);
    return res.status(500).json({ message: "Internal server error" });
  }
});

router.get("/:id", auth, isAdmin, async (req, res) => {
  const targetUserId = req.params.id;

  try {
    // Find the user by ID
    const user = await Users.findOne({
      where: { id: targetUserId },
      attributes: [
        "id",
        "first_name",
        "last_name",
        "email",
        "organization_id",
        "country_id",
        "city_id",
        "role_id"
      ],
      include: [
        {
          model: Organizations,
          as: "organization",
          attributes: ["name"],
        },
        {
          model: Roles,
          as: "role",
          attributes: ["name", "id"],
        },
        {
          model: Countries,
          as: "country",
          attributes: ["name", "id"],
        },
        {
          model: Cities,
          as: "city",
          attributes: ["name", "id"],
        },
        {
          model: QuizScores,
          as: 'quizScores',
          attributes: ['score', 'date_taken'],
          include: [
            {
              model: Modules,
              as: 'module',
              attributes: ['id', 'name', 'module_id', 'categories', 'credit_type', 'cme_credits'],
            },
          ],
        },
        {
          model: Specializations,
          as: 'specializations',
          attributes: ['name', 'id'],
        }
      ],
    });

    // Check if user exists
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const requester = req.user;

    // SUPER ADMIN → full access
    if (requester.roleId === ROLES.SUPER_ADMIN) {
      return res.status(200).json(user);
    }

    // 🧩 ADMIN → limited access
    if (requester.roleId === ROLES.ADMIN) {
      // Allow admins to always view their own profile
      if (Number(requester.id) === Number(targetUserId)) {
        return res.status(200).json(user);
      }
      // Get all orgs this admin has permission for
      const adminPermissions = await AdminPermissions.findAll({
        where: { admin_id: requester.id },
        attributes: ["organization_id"],
      });
      const allowedOrgIds = adminPermissions.map(p => p.organization_id);

      // Restrict to allowed orgs only
      if (!allowedOrgIds.includes(user.organization_id)) {
        return res.status(403).json({
          message: "Access denied. You can only view users within your assigned organizations.",
        });
      }

      // Optional city restriction
      // if (requester.city_id && user.city_id !== requester.city_id) {
      //   return res.status(403).json({ message: "Access denied. You can only view users within your assigned city." });
      // }

      // Role restriction
      if (user.role_id !== ROLES.USER) {
        return res.status(403).json({ message: "Access denied. Admins can only view users with role 'User'." });
      }
    }

    return res.status(200).json(user);
  } catch (err) {
    console.error(err);
    return res.status(403).json({ message: err.message });
  }
});

router.get("/:id/transcript", auth, isAdmin, async (req, res) => {
  const targetUserId = req.params.id;
  const requester = req.user;
  const { buildLearnerTranscript, } = require("../../../services/learner/learnerTranscriptService");

  try {

    const user = await Users.findOne({
      where: {
        id: targetUserId,
      },

      attributes: [
        "id",
        "organization_id",
        "role_id",
      ],

      include: [
        {
          model: QuizScores,
          as: "quizScores",
          attributes: [
            "id",
            "score",
            "date_taken",
          ],
          include: [
            {
              model: Modules,
              as: "module",
              attributes: [
                "module_id",
                "name",
                "categories",
                "credit_type",
              ],
            },
          ],
        },
      ],
    });

    if (!user) {
      return res.status(404).json({
        message: "User not found",
      });
    }

    // SUPER ADMIN → full access
    if (requester.roleId !== ROLES.SUPER_ADMIN) {

      // ADMIN → limited access
      if (requester.roleId === ROLES.ADMIN) {

        // Admins may always view their own transcript.
        if (Number(requester.id) !== Number(targetUserId)) {

          const adminPermissions = await AdminPermissions.findAll({
            where: {
              admin_id: requester.id,
            },
            attributes: [
              "organization_id",
            ],
          });

          const allowedOrgIds = adminPermissions.map(
            (permission) => permission.organization_id
          );

          if (!allowedOrgIds.includes(user.organization_id)) {
            return res.status(403).json({
              message:
                "Access denied. You can only view users within your assigned organizations.",
            });
          }

          if (user.role_id !== ROLES.USER) {
            return res.status(403).json({
              message:
                "Access denied. Admins can only view users with role 'User'.",
            });
          }
        }
      }
    }

    const { parseCmeYear } = require("../../../services/learner/transcriptCmeService");
    const cmeYear = parseCmeYear(req.query.cmeYear);
    const result = await buildLearnerTranscript(targetUserId, { includeCme: true, cmeYear });

    return res.json(result);

  } catch (err) {

    console.error(err);

    return res.status(err.status === 400 ? 400 : 500).json({
      message: err.message,
    });

  }
});

// this route is for updating the user's OWN information
router.put("/", auth, async (req, res) => {
  const userId = req.user.id; // Authenticated user's ID
  const updatedData = req.body; // Data to update

  try {
    // Fetch the authenticated user
    const user = await Users.findByPk(userId);

    if (!user) {
      return res.status(404).json({ message: "Authenticated user not found" });
    }

    // Ensure only allowed fields are updated
    // user should not be allowed to update their role_id, organization_id, city_id, or country_id
    const allowedUpdates = [
      "first_name",
      "last_name",
      "email",
      "password",
    ];
    const filteredUpdates = Object.keys(updatedData)
      .filter((key) => allowedUpdates.includes(key))
      .reduce((obj, key) => {
        obj[key] = updatedData[key];
        return obj;
      }, {});
    // if no valid updates are provided
    if (Object.keys(filteredUpdates).length === 0) {
      return res.status(400).json({ message: "No valid updates provided" });
    }
    // Perform the update
    await user.update(filteredUpdates);

    // Fetch the updated user with excluded sensitive fields
    const updatedUser = await Users.findByPk(userId, {
      attributes: { exclude: ["password"] }, // Exclude sensitive fields
    });

    res.status(200).json({
      message: "User updated successfully",
      user: updatedUser,
    });
  } catch (err) {
    console.log(err);
    res.status(500).json({ message: err.message });
  }
})

// this route is for updating OTHER users only.
router.put("/:id", auth, isAdmin, async (req, res) => {
  const userRoleId = req.user.roleId; // Authenticated user's role ID
  const { id: unparsedTargetUserId } = req.params; // Target user ID
  //parse the targetUserId to an integer
  const targetUserId = parseInt(unparsedTargetUserId);
  const updatedData = req.body; // Data to update

  //normal users have been blocked by the isAdmin middleware

  try {
    // Fetch the target user
    const targetUser = await Users.findByPk(targetUserId);

    if (!targetUser) {
      return res.status(404).json({ message: "Target user not found" });
    }

    const targetUserIsAdmin = targetUser.role_id === ROLES.ADMIN;
    const targetUserIsSuperAdmin = targetUser.role_id === ROLES.SUPER_ADMIN;
    const disallowedFields = ["country_id", "city_id", "organization_id"];
    // Prevent Admins from modifying sensitive fields
    if (userRoleId !== ROLES.SUPER_ADMIN) {

      const invalidFields = Object.keys(updatedData).filter(key => disallowedFields.includes(key));

      if (invalidFields.length > 0) {
        return res.status(400).json({
          message: `You are not allowed to update the following fields: ${invalidFields.join(", ")}`
        });
      }
    }

    if (userRoleId === ROLES.SUPER_ADMIN && updatedData.role_id !== undefined) {
      const parsedRoleId = parseInt(updatedData.role_id);
      if (![ROLES.USER, ROLES.ADMIN, ROLES.SUPER_ADMIN, ROLES.INSTRUCTOR].includes(parsedRoleId)) {
        return res.status(400).json({ message: "Invalid role_id provided for user being updated" });
      }
      updatedData.role_id = parsedRoleId;
    }

    // Validate relationship input before applying any changes.
    const specializationIds = userRoleId === ROLES.SUPER_ADMIN
      ? updatedData.specialization_ids : undefined;
    if (specializationIds !== undefined && !Array.isArray(specializationIds)) {
      return res.status(400).json({ message: "Specializations must be an array of specialization IDs" });
    }

    // First: Validate allowed update fields
    const allowedUpdates = [
      "first_name",
      "last_name",
      "email",
      ...(userRoleId === ROLES.SUPER_ADMIN ? ["role_id", "country_id", "city_id", "organization_id"] : []),
    ].filter(Boolean);

    const filteredUpdates = Object.keys(updatedData)
      .filter((key) => allowedUpdates.includes(key))
      .reduce((obj, key) => {
        obj[key] = updatedData[key];
        return obj;
      }, {});

    if (userRoleId === ROLES.SUPER_ADMIN && updatedData.role_id !== undefined) {
      filteredUpdates.role_id = updatedData.role_id;
    }

    // No valid fields provided, return 400 before any access control checks
    if (Object.keys(filteredUpdates).length === 0 && specializationIds === undefined) {
      return res.status(400).json({ message: "No valid updates provided" });
    }

    // aditional role based access control. these are after the fetch of the target user because we need to know certain details about the target user to determine access. could/should we have done this before the fetch by getting the info some other way? 
    // if a user is admin, they cannot update a user outside of their organization
    if (userRoleId === ROLES.ADMIN) {
      // if a user is admin, they cannot update any other admin or any super admin
      if (targetUserIsAdmin || targetUserIsSuperAdmin) {
        return res.status(403).json({
          message: "You do not have permission to update another admin",
        });
      }

      if (targetUser.organization_id !== req.user.organization_id || targetUser.country_id !== req.user.country_id) {
        return res.status(403).json({
          message: "Access denied. You can only update users within your assigned country and organization.",
        });
      }

      if (req.user.city_id && targetUser.city_id !== req.user.city_id) {
        return res.status(403).json({
          message: "Access denied. You can only update users within your assigned city.",
        });
      }
    }

    // Validate only supplied profile fields; unrelated edits remain partial updates.
    const errors = {};
    for (const field of ["first_name", "last_name", "email"]) {
      if (!Object.prototype.hasOwnProperty.call(filteredUpdates, field)) continue;
      const value = filteredUpdates[field];
      if (typeof value !== "string" || !value.trim() || Array.from(value.trim()).length > 255) {
        errors[field] = `${field} must be nonempty text of at most 255 characters.`;
        continue;
      }
      filteredUpdates[field] = field === "email" ? normalizeEmail(value) : value.trim();
      if (field === "email" && !Sequelize.Validator.isEmail(filteredUpdates.email)) {
        errors.email = "Enter a valid email address.";
      }
    }
    if (Object.keys(errors).length > 0) {
      return res.status(400).json({ message: "Invalid user details.", errors });
    }
    if (filteredUpdates.email !== undefined) {
      const duplicate = await Users.findOne({
        where: { email: filteredUpdates.email, id: { [Op.ne]: targetUserId } },
        attributes: ["id"],
      });
      if (duplicate) {
        return res.status(400).json({ message: "Email address is already in use.", errors: { email: "Email address is already in use." } });
      }
    }

    // Updating this allowlist leaves identity, password and training records intact.
    if (Object.keys(filteredUpdates).length > 0) await targetUser.update(filteredUpdates);
    if (specializationIds !== undefined) await targetUser.setSpecializations(specializationIds);

    // Fetch the updated user with excluded sensitive fields
    const updatedUser = await Users.findByPk(targetUserId, {
      attributes: { exclude: ["password"] }, // Exclude sensitive fields
      include: [
        {
          model: Organizations,
          as: "organization",
          attributes: ["name"],
        },
        {
          model: Roles,
          as: "role",
          attributes: ["name", "id"],
        },
        {
          model: Countries,
          as: "country",
          attributes: ["name", "id"],
        },
        {
          model: Cities,
          as: "city",
          attributes: ["name", "id"],
        },
        {
          model: Specializations,
          as: 'specializations',
          attributes: ['name', 'id'],
        }
      ],
    });

    return res.status(200).json({
      message: "User updated successfully",
      user: updatedUser,
    });
  } catch (err) {
    // The database unique constraint also protects against concurrent email edits.
    if (err instanceof UniqueConstraintError &&
        (Object.prototype.hasOwnProperty.call(err.fields || {}, "email") ||
         err.errors.some(error => error.path === "email"))) {
      return res.status(400).json({ message: "Email address is already in use.", errors: { email: "Email address is already in use." } });
    }
    console.log(err);
    return res.status(500).json({ message: err.message });
  }
});



router.delete('/delete-account', auth, async (req, res) => {
  try {

    if (!req.user || !req.user.id) {
      return res.status(400).json({ message: 'User not found' });
    }

    // Fetch the user from the database
    const user = await Users.findByPk(req.user.id);

    if (!user) {
      return res.status(404).json({ message: "User does not exist." });
    }

    await user.destroy(); // Now `destroy()` will work

    return res.status(200).json({ message: "Your account has been deleted." });
  } catch (err) {
    console.log(err);
    return res.status(500).json({ message: err.message });
  }
});

router.delete("/:id", auth, isAdmin, async (req, res) => {
  const userId = req.user.id; // Authenticated user's ID
  const userRoleId = req.user.roleId; // Authenticated user's role ID
  const userOrganizationId = req.user.organization_id; // Authenticated user's organization ID

  const { id: targetUserId } = req.params; // Target user ID to delete

  if (Number(targetUserId) === Number(userId)) {
    return res.status(403).json({
      message: "You cannot delete your own user account",
    });
  }
  try {
    // Fetch the target user
    const targetUser = await Users.findByPk(targetUserId);
    const targetUserIsAdmin = targetUser.role_id === 2;
    const targetUserIsSuperAdmin = targetUser.role_id === 3;

    if (!targetUser) {
      return res.status(404).json({ message: "Target user not found" });
    }

    // Role-based deletion rules
    if (userRoleId === ROLES.ADMIN) {
      // Admins can only delete users within the same organization
      if (targetUser.organization_id !== userOrganizationId) {
        return res.status(403).json({
          message: "You do not have permission to delete a user outside of your organization",
        });
      }
    }
    // admin cannot delete another admin or a super admin
    if (userRoleId === ROLES.ADMIN && (targetUserIsAdmin || targetUserIsSuperAdmin)) {
      return res.status(403).json({
        message: "You do not have permission to delete another admin",
      });
    }

    // Super admins can delete any user

    // Proceed with deletion
    await targetUser.destroy();

    res.status(200).json({
      message: `User ${targetUser.first_name} ${targetUser.last_name} has been deleted successfully`,
    });
  } catch (err) {
    console.log(err);
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;

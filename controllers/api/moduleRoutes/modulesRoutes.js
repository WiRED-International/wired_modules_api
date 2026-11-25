const router = require('express').Router();
const fetchModuleList = require('../../../services/modules/fetchModuleList');
const auth = require('../../../middleware/auth');
const requireRoles = require('../../../middleware/requireRoles');
const ROLES = require('../../../utils/roles');
const identity = require('../../../services/modules/packageIdentity');
const { sequelize } = require('../../../models');
const {
  Modules,
  SubCategories,
  Categories,
  Letters,
  Keywords,
  Programs,
  Specializations,
} = require('../../../models');

// ============================================
// GET active modules for HealthMAP
// ============================================
router.get('/', async (req, res) => {
  try {
    const modules = await fetchModuleList({
      subcategoryId: req.query.subcategoryId,
      type: req.query.type,
      includeArchived: false,
    });

    return res.status(200).json(modules);
  } catch (err) {
    console.error('Error fetching active modules:', err);

    return res.status(500).json({
      message: 'Unable to retrieve modules.',
    });
  }
});

// ============================================
// 🔹 GET module names only
// ============================================
router.get('/names', async (req, res) => {
  try {
    const modules = await Modules.findAll({
      where: { is_archived: false },
      attributes: ['id', 'module_id', 'name', 'credit_type', 'cme_credits', 'categories'],
      order: [['name', 'ASC']],
    });
    res.status(200).json(modules);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const module = await Modules.findByPk(req.params.id, {
        include: [
            {
                model: Modules,
                as: 'redirectedModule',
                attributes: ['id', 'name', 'module_id', 'description', 'downloadLink', 'language'],
            },
            {
              model: SubCategories,
              as: 'subCategories',
              attributes: ['id', 'name', 'category_id'],
              through: { attributes: [] },
              include: [
                {
                  model: Categories,
                  as: 'category',
                  attributes: ['id', 'name'],
                },
              ],
            },
            {
              model: Letters,
              as: 'letters',
              attributes: ['id', 'letters'],
              through: { attributes: [] },
            },
            {
              model: Keywords,
              as: 'keywords',
              attributes: ['id', 'name'],
              through: { attributes: [] },
            },
            {
              model: Programs,
              as: 'programs',
              attributes: ['id', 'name', 'training_type'],
              through: { attributes: [] },
            },
            {
              model: Specializations,
              as: 'specializations',
              attributes: ['id', 'name'],
              through: { attributes: [] },
            },
        ],
    });
    if (!module) {
      return res.status(404).json({ message: 'Module not found' });
    }
    res.status(200).json(module);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.post('/', auth, requireRoles(ROLES.SUPER_ADMIN), async (req, res) => {
    const {
      name,
      module_id,
      description,
      version,
      downloadLink,
      language,
      packageSize,
      content_updated_at,
      redirect_module_id,
      type,
      has_quiz,
      credit_type,
      cme_credits,
      categories,
      program_ids,
      specialization_ids,
      letter_ids,
      subcategory_ids,
      keyword_ids,
    } = req.body;
  try {
    if (typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({
        message: 'Module name is required.',
      });
    }

    if (
      credit_type === 'cme' &&
      (
        cme_credits === undefined ||
        cme_credits === '' ||
        cme_credits === null ||
        !Number.isInteger(Number(cme_credits)) ||
        Number(cme_credits) < 1
      )
    ) {
      return res.status(400).json({
        message: 'CME credits must be a positive whole number for CME modules.',
      });
    }

    if (
      credit_type !== 'none' &&
      cme_credits !== undefined &&
      cme_credits !== null &&
      (
        cme_credits === '' ||
        !Number.isInteger(Number(cme_credits)) ||
        Number(cme_credits) < 1
      )
    ) {
      return res.status(400).json({
        message: 'CME credits must be a positive whole number.',
      });
    }

    const relationshipFields = [
      ['program_ids', program_ids],
      ['specialization_ids', specialization_ids],
      ['letter_ids', letter_ids],
      ['subcategory_ids', subcategory_ids],
      ['keyword_ids', keyword_ids],
    ];

    for (const [fieldName, value] of relationshipFields) {
      if (value !== undefined && !Array.isArray(value)) {
        return res.status(400).json({
          message: `${fieldName} must be an array.`,
        });
      }
    }

    const externalId = identity.normalizeModuleId(module_id);
    await identity.assertAvailable(Modules, externalId);
    if (downloadLink) {
      const metadata = await identity.inspectObject(downloadLink);
      identity.assertIdentity(metadata, { module_id: externalId, name });
    }
    const newModule = await Modules.create({
        name,
        module_id: externalId,
        description,
        version,
        downloadLink,
        language,
        packageSize,
        content_updated_at: content_updated_at ?? null,
        package_uploaded_at: downloadLink ? new Date() : null,
        redirect_module_id,
        type,
        has_quiz,
        credit_type,
        cme_credits:
          credit_type === 'none'
            ? null
            : cme_credits,
        categories,
      });

    if (program_ids !== undefined) {
      await newModule.setPrograms(program_ids);
    }

    if (specialization_ids !== undefined) {
      await newModule.setSpecializations(specialization_ids);
    }

    if (letter_ids !== undefined) {
      await newModule.setLetters(letter_ids);
    }

    if (subcategory_ids !== undefined) {
      await newModule.setSubCategories(subcategory_ids);
    }

    if (keyword_ids !== undefined) {
      await newModule.setKeywords(keyword_ids);
    }

    res.status(201).json({ module: newModule });
  } catch (err) {
    res.status(identity.identityStatus(err)).json({ message: identity.identityMessage(err) });
  }
});

router.put('/:id', auth, requireRoles(ROLES.SUPER_ADMIN), async (req, res) => {
    const {
      name,
      module_id,
      description,
      version,
      downloadLink,
      language,
      packageSize,
      content_updated_at,
      redirect_module_id,
      type,
      has_quiz,
      credit_type,
      cme_credits,
      categories,
      program_ids,
      specialization_ids,
      letter_ids,
      subcategory_ids,
      keyword_ids,
    } = req.body;
  try {

    const effectiveCreditType =
      credit_type !== undefined
        ? credit_type
        : undefined;

    if (
      effectiveCreditType === 'cme' &&
      (
        cme_credits === undefined ||
        cme_credits === '' ||
        cme_credits === null ||
        !Number.isInteger(Number(cme_credits)) ||
        Number(cme_credits) < 1
      )
    ) {
      return res.status(400).json({
        message: 'CME credits must be a positive whole number for CME modules.',
      });
    }

    if (
      effectiveCreditType !== 'none' &&
      cme_credits !== undefined &&
      cme_credits !== null &&
      (
        cme_credits === '' ||
        !Number.isInteger(Number(cme_credits)) ||
        Number(cme_credits) < 1
      )
    ) {
      return res.status(400).json({
        message: 'CME credits must be a positive whole number.',
      });
    }

    // Validate all relationship fields before updating the database.
    const relationshipFields = [
      ['program_ids', program_ids],
      ['specialization_ids', specialization_ids],
      ['letter_ids', letter_ids],
      ['subcategory_ids', subcategory_ids],
      ['keyword_ids', keyword_ids],
    ];

    for (const [fieldName, value] of relationshipFields) {
      if (value !== undefined && !Array.isArray(value)) {
        return res.status(400).json({
          message: `${fieldName} must be an array.`,
        });
      }
    }

    const module = await Modules.findByPk(req.params.id);
    if (!module) {
      return res.status(404).json({ message: 'Module not found' });
    }
    const updates = {};

    const externalId = module_id !== undefined ? identity.normalizeModuleId(module_id) : module.module_id;
    if (module_id !== undefined && externalId !== module.module_id) {
      await identity.assertAvailable(Modules, externalId, module.id);
    }
    const identityChanged = (module_id !== undefined && externalId !== module.module_id)
      || (name !== undefined && name !== module.name);
    const linkChanged = downloadLink !== undefined && downloadLink !== module.downloadLink;
    if (linkChanged && module.downloadLink) {
      throw new identity.PackageIdentityError('Use the ZIP replacement workflow to change a module package.');
    }
    if (identityChanged || linkChanged) {
      // Do not let the generic edit endpoint bypass package identity validation.
      const currentPrefix = `https://${require('../../../services/s3/s3Client').healthMapBucket}.s3.${require('../../../services/s3/s3Client').region}.amazonaws.com/`;
      if (module.downloadLink?.startsWith(currentPrefix)) {
        const currentMetadata = await identity.inspectObject(module.downloadLink);
        identity.assertIdentity(currentMetadata, { module_id: externalId, name: name ?? module.name });
      }
      if (linkChanged) {
        if (downloadLink) {
          const metadata = await identity.inspectObject(downloadLink);
          identity.assertIdentity(metadata, { module_id: externalId, name: name ?? module.name }, true);
        }
      }
    }

    if (name !== undefined) {
      updates.name = name;
    }

    if (module_id !== undefined) {
      updates.module_id = externalId;
    }

    if (description !== undefined) {
      updates.description = description;
    }

    if (version !== undefined) {
      updates.version = version;
    }

    if (downloadLink !== undefined) {
      updates.downloadLink = downloadLink;
    }

    if (language !== undefined) {
      updates.language = language;
    }

    if (packageSize !== undefined) {
      updates.packageSize = packageSize;
    }

    if (content_updated_at !== undefined) {
      const validDate =
        content_updated_at === null ||
        (
          typeof content_updated_at === 'string' &&
          /^\d{4}-\d{2}-\d{2}$/.test(content_updated_at) &&
          !Number.isNaN(Date.parse(content_updated_at)) &&
          new Date(content_updated_at).toISOString().slice(0, 10) ===
            content_updated_at
        );

      if (!validDate) {
        return res.status(400).json({
          message: 'Content Updated must be a valid YYYY-MM-DD date or null.',
        });
      }

      updates.content_updated_at = content_updated_at;
    }

    if (redirect_module_id !== undefined) {
      updates.redirect_module_id = redirect_module_id;
    }

    if (type !== undefined) {
      updates.type = type;
    }

    if (has_quiz !== undefined) {
      updates.has_quiz = has_quiz;
    }

    if (credit_type !== undefined) {
      updates.credit_type = credit_type;

      if (credit_type === 'none') {
        updates.cme_credits = null;
      }
    }

    if (
      cme_credits !== undefined &&
      credit_type !== 'none'
    ) {
      updates.cme_credits = cme_credits;
    }

    if (categories !== undefined) {
      updates.categories = categories;
    }

    await module.sequelize.transaction(async (transaction) => {
      await module.update(updates, { transaction });

      if (program_ids !== undefined) {
        await module.setPrograms(program_ids, { transaction });
      }

      if (specialization_ids !== undefined) {
        await module.setSpecializations(specialization_ids, { transaction });
      }

      if (letter_ids !== undefined) {
        await module.setLetters(letter_ids, { transaction });
      }

      if (subcategory_ids !== undefined) {
        await module.setSubCategories(subcategory_ids, { transaction });
      }

      if (keyword_ids !== undefined) {
        await module.setKeywords(keyword_ids, { transaction });
      }
    });

    res.status(200).json({ message: "Module updated successfully", module});
  } catch (err) {
    res.status(identity.identityStatus(err)).json({ message: identity.identityMessage(err) });
  }
});

module.exports = router;

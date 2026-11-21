const { Model, DataTypes } = require('sequelize');
const sequelize = require('../../config/connection');

class ExamTemplateImports extends Model {}
ExamTemplateImports.init({
  user_id: { type: DataTypes.INTEGER, allowNull: false, primaryKey: true },
  idempotency_key: { type: DataTypes.STRING(36), allowNull: false, primaryKey: true },
  payload_hash: { type: DataTypes.STRING(64), allowNull: false },
  response: { type: DataTypes.JSON, allowNull: true },
}, {
  sequelize, modelName: 'ExamTemplateImports', tableName: 'exam_template_imports',
  freezeTableName: true, underscored: true, timestamps: true, updatedAt: false,
});

module.exports = ExamTemplateImports;

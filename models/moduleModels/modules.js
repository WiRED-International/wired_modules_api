const { Model, DataTypes } = require('sequelize');
const sequelize = require('../../config/connection');

class Modules extends Model {}

Modules.init(
    {
        id: {
            type: DataTypes.INTEGER,
            allowNull: false,
            primaryKey: true,
            autoIncrement: true
        },
        name: {
            type: DataTypes.STRING,
            allowNull: false,
            unique: true
        },
        module_id: {
            type: DataTypes.STRING,
            allowNull: true,
            unique: 'modules_external_module_id_unique',
        },
        description: {
            type: DataTypes.TEXT,
            allowNull: true
        },
        version: {
            type: DataTypes.STRING,
            allowNull: true
        },
        downloadLink: {
            type: DataTypes.STRING,
            allowNull: true,
        },
        language: {
            type: DataTypes.STRING,
            allowNull: true
        },
        packageSize: {
            type: DataTypes.STRING,
            allowNull: true
        },
        content_updated_at: {
            type: DataTypes.DATEONLY,
            allowNull: true,
            defaultValue: null,
            comment: 'Date the educational content was last revised',
        },
        package_uploaded_at: {
            type: DataTypes.DATE,
            allowNull: true,
            defaultValue: null,
            comment: 'Date the current module ZIP was published',
        },
        redirect_module_id: {
            type: DataTypes.INTEGER,
            allowNull: true, 
            references: {
              model: 'modules',
              key: 'id',
            },
	    onDelete: 'SET NULL',
	    onUpdate: 'CASCADE',
        },
        type: {
            type: DataTypes.ENUM('module', 'animation'),
            allowNull: false,
            defaultValue: 'module',
        },
        training_type: {
            type: DataTypes.ENUM('basic', 'act', 'specialization'),
            allowNull: true,
        },
        has_quiz: {
            type: DataTypes.BOOLEAN,
            allowNull: false,
            defaultValue: true,
            comment: 'Indicates whether the learning module contains a final quiz',
        },
        is_archived: {
            type: DataTypes.BOOLEAN,
            allowNull: false,
            defaultValue: false,
            comment: 'Archived modules are hidden from learners but retained for historical records',
        },
        credit_type: {
            type: DataTypes.ENUM('none', 'cme'),
            allowNull: false,
            defaultValue: 'cme',
            comment: 'Determines whether module awards CME credits on passing'
        },
        cme_credits: {
          type: DataTypes.INTEGER,
          allowNull: true,
          defaultValue: null,
          validate: {
            isInt: {
              msg: 'CME credits must be a whole number.',
            },
            min: {
              args: [1],
              msg: 'CME credits must be at least 1.',
            },
          },
          comment: 'Number of CME credits awarded when the module is passed',
        },
        categories: {
            type: DataTypes.JSON,
            allowNull: true,
            comment: 'List of tags such as specialization areas or topics'
        },
    }, {
        sequelize,
        modelName: 'Modules',
        tableName: 'modules',
        timestamps: false,
        freezeTableName: true,
        underscored: true,
    }
);

Modules.belongsTo(Modules, { as: 'redirectedModule', foreignKey: 'redirect_module_id' });
module.exports = Modules;

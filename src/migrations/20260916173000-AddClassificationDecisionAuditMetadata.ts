import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddClassificationDecisionAuditMetadata20260916173000
  implements MigrationInterface
{
  name = 'AddClassificationDecisionAuditMetadata20260916173000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      IF COL_LENGTH('dbo.ClassificationAudit', 'EvidenceCategory') IS NULL
        ALTER TABLE [dbo].[ClassificationAudit]
        ADD [EvidenceCategory] VARCHAR(50) NULL;
    `);
    await queryRunner.query(`
      IF COL_LENGTH('dbo.ClassificationAudit', 'PreprocessingApplied') IS NULL
        ALTER TABLE [dbo].[ClassificationAudit]
        ADD [PreprocessingApplied] BIT NOT NULL CONSTRAINT [DF_ClassificationAudit_PreprocessingApplied] DEFAULT 0;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      IF OBJECT_ID('dbo.DF_ClassificationAudit_PreprocessingApplied', 'D') IS NOT NULL
        ALTER TABLE [dbo].[ClassificationAudit]
        DROP CONSTRAINT [DF_ClassificationAudit_PreprocessingApplied];
      IF COL_LENGTH('dbo.ClassificationAudit', 'PreprocessingApplied') IS NOT NULL
        ALTER TABLE [dbo].[ClassificationAudit]
        DROP COLUMN [PreprocessingApplied];
    `);
    await queryRunner.query(`
      IF COL_LENGTH('dbo.ClassificationAudit', 'EvidenceCategory') IS NOT NULL
        ALTER TABLE [dbo].[ClassificationAudit]
        DROP COLUMN [EvidenceCategory];
    `);
  }
}

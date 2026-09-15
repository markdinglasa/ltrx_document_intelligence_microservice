import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddClassificationReviewMetadata20260915100000 implements MigrationInterface {
  name = 'AddClassificationReviewMetadata20260915100000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      IF COL_LENGTH('dbo.Document', 'ClassificationReviewStatus') IS NULL
        ALTER TABLE [dbo].[Document]
        ADD [ClassificationReviewStatus] VARCHAR(30) NULL;
    `);
    await queryRunner.query(`
      IF COL_LENGTH('dbo.Document', 'ClassificationReviewReason') IS NULL
        ALTER TABLE [dbo].[Document]
        ADD [ClassificationReviewReason] NVARCHAR(MAX) NULL;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      IF COL_LENGTH('dbo.Document', 'ClassificationReviewReason') IS NOT NULL
        ALTER TABLE [dbo].[Document] DROP COLUMN [ClassificationReviewReason];
    `);
    await queryRunner.query(`
      IF COL_LENGTH('dbo.Document', 'ClassificationReviewStatus') IS NOT NULL
        ALTER TABLE [dbo].[Document] DROP COLUMN [ClassificationReviewStatus];
    `);
  }
}

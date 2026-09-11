import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddExtractedFieldPlaceholder20260911170000 implements MigrationInterface {
  name = 'AddExtractedFieldPlaceholder20260911170000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      IF EXISTS (
        SELECT * FROM sys.objects
        WHERE object_id = OBJECT_ID(N'[dbo].[ExtractedFields]')
          AND type IN (N'U')
      )
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'Placeholder'
          AND Object_ID = Object_ID(N'[dbo].[ExtractedFields]')
      )
      BEGIN
        ALTER TABLE [dbo].[ExtractedFields]
        ADD [Placeholder] VARCHAR(255) NULL;
      END
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      IF EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'Placeholder'
          AND Object_ID = Object_ID(N'[dbo].[ExtractedFields]')
      )
      BEGIN
        ALTER TABLE [dbo].[ExtractedFields] DROP COLUMN [Placeholder];
      END
    `);
  }
}

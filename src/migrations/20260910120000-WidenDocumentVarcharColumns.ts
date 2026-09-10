import { MigrationInterface, QueryRunner } from 'typeorm';

export class WidenDocumentVarcharColumns20260910120000 implements MigrationInterface {
  name = 'WidenDocumentVarcharColumns20260910120000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Widen OCRProcessFailedReason: varchar(255) → nvarchar(max)
    // Reason: Long error messages from pdf-lib, LibreOffice, and Textract can exceed 255 characters,
    // causing TDS protocol errors (0xE7 invalid data length) that reject the entire INSERT/UPDATE.
    await queryRunner.query(`
      IF EXISTS (
        SELECT 1 FROM sys.columns
        WHERE object_id = OBJECT_ID(N'[dbo].[Document]')
          AND Name = N'OCRProcessFailedReason'
          AND max_length <> -1
      )
      BEGIN
        ALTER TABLE [dbo].[Document] ALTER COLUMN [OCRProcessFailedReason] NVARCHAR(MAX) NULL;
      END
    `);

    // Widen OriginalFileName: varchar(255) → nvarchar(max)
    // Reason: Formatted filenames combine buyer name + transaction number + requirement name + date,
    // which can exceed 255 characters when any component is long.
    await queryRunner.query(`
      IF EXISTS (
        SELECT 1 FROM sys.columns
        WHERE object_id = OBJECT_ID(N'[dbo].[Document]')
          AND Name = N'OriginalFileName'
          AND max_length <> -1
      )
      BEGIN
        ALTER TABLE [dbo].[Document] ALTER COLUMN [OriginalFileName] NVARCHAR(MAX) NULL;
      END
    `);

    // Widen FileURL: varchar(500) → nvarchar(max)
    // Reason: S3 keys constructed from transaction IDs + formatted filenames can exceed 500 characters
    // for documents with long dynamic path components.
    await queryRunner.query(`
      IF EXISTS (
        SELECT 1 FROM sys.columns
        WHERE object_id = OBJECT_ID(N'[dbo].[Document]')
          AND Name = N'FileURL'
          AND max_length <> -1
      )
      BEGIN
        ALTER TABLE [dbo].[Document] ALTER COLUMN [FileURL] NVARCHAR(MAX) NOT NULL;
      END
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Rollback: Truncate back to original limits.
    // WARNING: Any values currently stored that exceed the limit will be silently truncated.
    await queryRunner.query(`
      IF EXISTS (
        SELECT 1 FROM sys.columns
        WHERE object_id = OBJECT_ID(N'[dbo].[Document]')
          AND Name = N'OCRProcessFailedReason'
          AND max_length = -1
      )
      BEGIN
        ALTER TABLE [dbo].[Document] ALTER COLUMN [OCRProcessFailedReason] NVARCHAR(255) NULL;
      END
    `);

    await queryRunner.query(`
      IF EXISTS (
        SELECT 1 FROM sys.columns
        WHERE object_id = OBJECT_ID(N'[dbo].[Document]')
          AND Name = N'OriginalFileName'
          AND max_length = -1
      )
      BEGIN
        ALTER TABLE [dbo].[Document] ALTER COLUMN [OriginalFileName] NVARCHAR(255) NULL;
      END
    `);

    await queryRunner.query(`
      IF EXISTS (
        SELECT 1 FROM sys.columns
        WHERE object_id = OBJECT_ID(N'[dbo].[Document]')
          AND Name = N'FileURL'
          AND max_length = -1
      )
      BEGIN
        ALTER TABLE [dbo].[Document] ALTER COLUMN [FileURL] NVARCHAR(500) NOT NULL;
      END
    `);
  }
}

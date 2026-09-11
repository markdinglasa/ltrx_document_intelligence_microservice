import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddDocumentContentHash20260911160000 implements MigrationInterface {
  name = 'AddDocumentContentHash20260911160000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      IF EXISTS (SELECT * FROM sys.objects WHERE object_id = OBJECT_ID(N'[dbo].[Document]') AND type = N'U')
      BEGIN
        IF NOT EXISTS (
          SELECT * FROM sys.columns
          WHERE Name = N'ContentHash' AND Object_ID = Object_ID(N'[dbo].[Document]')
        )
        BEGIN
          ALTER TABLE [dbo].[Document] ADD [ContentHash] VARCHAR(64) NULL;
        END

        IF NOT EXISTS (
          SELECT * FROM sys.indexes
          WHERE name = N'IX_Document_ContentHash' AND object_id = OBJECT_ID(N'[dbo].[Document]')
        )
        BEGIN
          CREATE NONCLUSTERED INDEX [IX_Document_ContentHash]
          ON [dbo].[Document] ([ContentHash]);
        END
      END
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      IF EXISTS (SELECT * FROM sys.indexes WHERE name = N'IX_Document_ContentHash' AND object_id = OBJECT_ID(N'[dbo].[Document]'))
      BEGIN
        DROP INDEX [IX_Document_ContentHash] ON [dbo].[Document];
      END

      IF EXISTS (SELECT * FROM sys.columns WHERE Name = N'ContentHash' AND Object_ID = Object_ID(N'[dbo].[Document]'))
      BEGIN
        ALTER TABLE [dbo].[Document] DROP COLUMN [ContentHash];
      END
    `);
  }
}

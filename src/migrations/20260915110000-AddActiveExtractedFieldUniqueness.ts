import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Canonicalizes existing active extraction rows and prevents concurrent OCR
 * attempts from creating more than one active value for a document/field pair.
 *
 * Canonical selection is deterministic:
 * 1. Prefer a user-modified row over generated rows.
 * 2. Otherwise keep the newest row by UpdatedDate, CreatedDate, then Id.
 * All other active duplicates are retained historically and soft-deleted.
 */
export class AddActiveExtractedFieldUniqueness20260915110000 implements MigrationInterface {
  name = 'AddActiveExtractedFieldUniqueness20260915110000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      IF EXISTS (
        SELECT * FROM sys.objects
        WHERE object_id = OBJECT_ID(N'[dbo].[ExtractedFields]')
          AND type = N'U'
      )
      AND NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE name = N'UX_ExtractedFields_Active_Document_Field'
          AND object_id = OBJECT_ID(N'[dbo].[ExtractedFields]')
      )
      BEGIN
        ;WITH RankedActiveFields AS (
          SELECT
            [Id],
            ROW_NUMBER() OVER (
              PARTITION BY [DocumentId], LOWER(LTRIM(RTRIM([Field])))
              ORDER BY
                CASE WHEN [IsUserModified] = 1 THEN 0 ELSE 1 END,
                [UpdatedDate] DESC,
                [CreatedDate] DESC,
                [Id] DESC
            ) AS [RowNumber]
          FROM [dbo].[ExtractedFields]
          WHERE [DeletedDate] IS NULL
        )
        UPDATE fields
        SET [DeletedDate] = GETUTCDATE()
        FROM [dbo].[ExtractedFields] fields
        INNER JOIN RankedActiveFields ranked ON ranked.[Id] = fields.[Id]
        WHERE ranked.[RowNumber] > 1;

        CREATE UNIQUE NONCLUSTERED INDEX [UX_ExtractedFields_Active_Document_Field]
        ON [dbo].[ExtractedFields] ([DocumentId], [Field])
        WHERE [DeletedDate] IS NULL;
      END
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      IF EXISTS (
        SELECT * FROM sys.indexes
        WHERE name = N'UX_ExtractedFields_Active_Document_Field'
          AND object_id = OBJECT_ID(N'[dbo].[ExtractedFields]')
      )
      BEGIN
        DROP INDEX [UX_ExtractedFields_Active_Document_Field]
        ON [dbo].[ExtractedFields];
      END
    `);
  }
}

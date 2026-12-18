import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddIsClassificationEnabledToRequirement20260921112000 implements MigrationInterface {
  name = 'AddIsClassificationEnabledToRequirement20260921112000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      IF COL_LENGTH('dbo.Requirement', 'IsClassificationEnabled') IS NULL
      BEGIN
        ALTER TABLE [dbo].[Requirement] ADD [IsClassificationEnabled] BIT NOT NULL DEFAULT 1;
      END
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      IF COL_LENGTH('dbo.Requirement', 'IsClassificationEnabled') IS NOT NULL
      BEGIN
        -- First drop the default constraint generated for the column
        DECLARE @ConstraintName nvarchar(200)
        SELECT @ConstraintName = Name 
        FROM sys.default_constraints
        WHERE parent_object_id = OBJECT_ID('dbo.Requirement')
        AND parent_column_id = (
          SELECT column_id FROM sys.columns
          WHERE name = 'IsClassificationEnabled'
          AND object_id = OBJECT_ID('dbo.Requirement')
        )
        IF @ConstraintName IS NOT NULL
          EXEC('ALTER TABLE [dbo].[Requirement] DROP CONSTRAINT ' + @ConstraintName)
          
        ALTER TABLE [dbo].[Requirement] DROP COLUMN [IsClassificationEnabled];
      END
    `);
  }
}

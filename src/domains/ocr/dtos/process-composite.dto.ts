import { IsNotEmpty, IsNumber, IsOptional, IsString, IsArray, ValidateNested, ArrayMaxSize, ValidatorConstraint, ValidatorConstraintInterface, ValidationArguments, Validate } from 'class-validator';
import { Type } from 'class-transformer';

export class CompositeFileDto {
  @IsString()
  @IsNotEmpty()
  s3Key!: string;

  @IsString()
  @IsNotEmpty()
  fileName!: string;

  @IsNumber()
  fileSize!: number;

  @IsString()
  @IsNotEmpty()
  fileType!: string;
}

@ValidatorConstraint({ name: 'totalFileSizeLimit', async: false })
export class TotalFileSizeLimit implements ValidatorConstraintInterface {
  validate(files: CompositeFileDto[], args: ValidationArguments) {
    if (!files || !Array.isArray(files)) return true; // Let other validators handle this
    const totalSize = files.reduce((acc, file) => acc + (file.fileSize || 0), 0);
    return totalSize <= 20 * 1024 * 1024; // 20MB limit
  }

  defaultMessage(args: ValidationArguments) {
    return 'Total file size of all uploaded files cannot exceed 20MB.';
  }
}

export class ProcessCompositeBatchDto {
  @IsString()
  @IsNotEmpty()
  transactionId!: string;

  @IsString()
  @IsOptional()
  serviceId?: string | null;

  @IsString()
  @IsOptional()
  transactionServiceId?: string | null;

  @IsString()
  @IsOptional()
  documentId?: string | null;

  @IsString()
  @IsOptional()
  requirementId?: string | null;

  @IsString()
  @IsNotEmpty()
  userId!: string;

  @IsString()
  @IsOptional()
  s3Key?: string;

  @IsString()
  @IsOptional()
  fileName?: string;

  @IsNumber()
  @IsOptional()
  fileSize?: number;

  @IsString()
  @IsOptional()
  fileType?: string;

  @IsArray()
  @IsOptional()
  @ValidateNested({ each: true })
  @ArrayMaxSize(5)
  @Type(() => CompositeFileDto)
  @Validate(TotalFileSizeLimit)
  files?: CompositeFileDto[];
}

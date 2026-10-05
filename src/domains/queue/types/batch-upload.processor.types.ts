import TransactionEntity from 'src/shared/infrastructure/database/entities/transaction.entity';

export interface GroupAndValidatePagesParams {
  globalPageTexts: any[];
  sourceBuffers: Buffer[];
  serviceId: string | null;
  transaction: TransactionEntity | null;
  jobFiles?: any[];
  parentDocumentId?: string | null;
  jobRequirementId?: string | null;
  transactionServiceId?: string | null;
}

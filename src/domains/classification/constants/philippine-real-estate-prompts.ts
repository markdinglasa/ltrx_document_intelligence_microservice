/**
 * Built-in Philippine Real Estate Document Classification Prompts & Guidelines.
 *
 * Provides domain-specific visual and textual cues for standard Philippine real estate documents.
 * Used as default guidance whenever requirement.classificationPrompt is not explicitly set in the database.
 */

export interface RequirementPromptGuideline {
  code?: string;
  namePatterns: RegExp[];
  guideline: string;
}

export const PHILIPPINE_DOCUMENT_PROMPTS: Record<string, string> = {
  // Title Documents (CCT, TCT, OCT)
  'TTR-REQ-001':
    'Official land or condominium title certificate issued by the Land Registration Authority (LRA) and Registry of Deeds. Contains headers "REPUBLIC OF THE PHILIPPINES", "DEPARTMENT OF JUSTICE", "LAND REGISTRATION AUTHORITY", "REGISTRY OF DEEDS". Includes title number ("CCT No." or "TCT No." or "OCT No."), technical descriptions of lot or condominium unit, boundaries, survey details, registered owner name, and official seal/signature of the Register of Deeds.',
  TITLE_DOC:
    'Official land or condominium title certificate issued by the Land Registration Authority (LRA) and Registry of Deeds. Contains headers "REPUBLIC OF THE PHILIPPINES", "DEPARTMENT OF JUSTICE", "LAND REGISTRATION AUTHORITY", "REGISTRY OF DEEDS". Includes title number ("CCT No." or "TCT No." or "OCT No."), technical descriptions of lot or condominium unit, boundaries, survey details, registered owner name, and official seal/signature of the Register of Deeds.',

  // Special Power of Attorney
  'TTR-REQ-002':
    'Special Power of Attorney (SPA) legal document appointing LandTrax Tech Solutions or an attorney-in-fact/representative to act on behalf of the principal/owner. Contains "SPECIAL POWER OF ATTORNEY", "KNOW ALL MEN BY THESE PRESENTS", powers granted, principal signature, and notarial jurat/acknowledgment.',
  SPA:
    'Special Power of Attorney (SPA) legal document appointing an attorney-in-fact/representative to act on behalf of the principal/owner. Contains "SPECIAL POWER OF ATTORNEY", "KNOW ALL MEN BY THESE PRESENTS", powers granted, principal signature, and notarial jurat/acknowledgment.',

  // Deed of Absolute Sale
  'TTR-REQ-003':
    'Deed of Absolute Sale (DOAS) conveying real estate from Vendor/Seller to Vendee/Buyer. Contains "DEED OF ABSOLUTE SALE", names of Vendor and Vendee, technical description of property or title number, purchase price/consideration, signatures of parties and witnesses, and a Notary Public jurat/acknowledgment ("BEFORE ME, a Notary Public...", Doc No., Page No., Book No., Series).',
  DEED_SALE:
    'Deed of Absolute Sale (DOAS) conveying real estate from Vendor/Seller to Vendee/Buyer. Contains "DEED OF ABSOLUTE SALE", names of Vendor and Vendee, technical description of property or title number, purchase price/consideration, signatures of parties and witnesses, and a Notary Public jurat/acknowledgment ("BEFORE ME, a Notary Public...", Doc No., Page No., Book No., Series).',

  // Tax Declaration
  'TTR-REQ-009':
    'Tax Declaration of Real Property issued by the City or Municipal Assessor Office. Contains "TAX DECLARATION OF REAL PROPERTY", Assessment Roll, Property Index Number (PIN), Assessment Roll Number (ARP), market value, assessed value, assessment level, declared owner name, and Assessor signature.',
  TAX_DECL:
    'Tax Declaration of Real Property issued by the City or Municipal Assessor Office. Contains "TAX DECLARATION OF REAL PROPERTY", Assessment Roll, Property Index Number (PIN), Assessment Roll Number (ARP), market value, assessed value, assessment level, declared owner name, and Assessor signature.',

  // TIN Verification Slip - Buyer
  'TTR-REQ-010':
    'TIN (Taxpayer Identification Number) Verification Slip or BIR Form 1904/stamp issued by the Bureau of Internal Revenue (BIR) for the BUYER/Purchaser. Contains BIR header, taxpayer name matching buyer, and 9 to 12 digit TIN.',

  // TIN Verification Slip - Seller
  'TTR-REQ-011':
    'TIN (Taxpayer Identification Number) Verification Slip or BIR Form 1904/stamp issued by the Bureau of Internal Revenue (BIR) for the SELLER/Vendor. Contains BIR header, taxpayer name matching seller, and 9 to 12 digit TIN.',

  // Real Property Tax Clearance
  'TTR-REQ-012':
    'Tax Clearance Certificate issued by the City or Municipal Treasurer certifying that real property taxes on the property have been paid in full. Contains "REAL PROPERTY TAX CLEARANCE" or "CERTIFICATE OF TAX CLEARANCE", Treasurer header, property ARP/PIN, and official seal/signature.',

  // Government ID - Buyer
  'TTR-REQ-013':
    'Official government-issued identification card of the BUYER / APPLICANT (such as Philippine Passport, Driver License, UMID, SSS, PhilSys National ID, PRC ID, Postal ID) accompanied by 3 handwritten specimen signatures of the BUYER. Name on ID must match the Buyer/Applicant.',

  // Government ID - Seller
  'TTR-REQ-014':
    'Official government-issued identification card of the SELLER / VENDOR (such as Philippine Passport, Driver License, UMID, SSS, PhilSys National ID, PRC ID, Postal ID) accompanied by 3 handwritten specimen signatures of the SELLER. Name on ID must match the Seller/Vendor.',

  // Government ID (General)
  GOV_ID:
    'Official government-issued identification card (such as Philippine Passport, Driver License, UMID, SSS, PhilSys National ID, PRC ID, Postal ID) showing photo, full legal name, ID number, and signature.',

  // Real Property Tax Receipts
  'TTR-REQ-006':
    'Official Receipts for property tax payments covering 1 whole year to fully settle. Issued by City or Municipal Treasurer.',
  'TTR-REQ-007':
    'Transfer Tax Payment / Receipt issued by the City or Municipal Treasurer for transfer tax.',
  'TTR-REQ-008':
    'Latest Real Property Tax (RPT) official receipt(s) issued by City or Municipal Treasurer.',
  'TTR-REQ-015':
    'Official Receipt (OR) for Real Property Tax payment issued by the Local Government Unit (LGU) City or Municipal Treasurer. Contains "OFFICIAL RECEIPT", "REPUBLIC OF THE PHILIPPINES", payment breakdown for Basic Tax and SEF, and receipt number.',
  RPT_RECEIPT:
    'Official Receipt (OR) for Real Property Tax payment issued by the Local Government Unit (LGU) City or Municipal Treasurer.',

  // Corporate Docs
  CORPORATE_DOCS:
    'Corporate documentation including SEC Certificate of Registration, Articles of Incorporation, By-Laws, and Secretary Certificate or Board Resolution authorizing the transaction.',

  // eCAR / Electronic Certificate Authorizing Registration
  ECAR:
    'Electronic Certificate Authorizing Registration (eCAR) issued by the Bureau of Internal Revenue (BIR) authorizing the Registry of Deeds to transfer title. Contains BIR logo, Barcode, eCAR Number, CAR details, Tax Type (CGT, DST, etc.).',
};

const NAME_PATTERN_GUIDELINES: RequirementPromptGuideline[] = [
  // Buyer Government ID with specimen signatures
  {
    namePatterns: [
      /buyer.*(?:id|identification|signature)/i,
      /(?:id|identification).*buyer/i,
      /specimen.*buyer/i,
    ],
    guideline:
      'Official government-issued identification card of the BUYER / APPLICANT (e.g. Passport, Driver License, UMID, SSS, PhilSys, PRC, Postal ID) and/or 3 handwritten specimen signatures of the BUYER. Name on ID matches the Buyer/Applicant.',
  },
  // Seller Government ID with specimen signatures
  {
    namePatterns: [
      /seller.*(?:id|identification|signature)/i,
      /(?:id|identification).*seller/i,
      /specimen.*seller/i,
    ],
    guideline:
      'Official government-issued identification card of the SELLER / VENDOR (e.g. Passport, Driver License, UMID, SSS, PhilSys, PRC, Postal ID) and/or 3 handwritten specimen signatures of the SELLER. Name on ID matches the Seller/Vendor.',
  },
  // Condominium / Transfer Certificate of Title
  {
    namePatterns: [
      /condominium\s+certificate\s+of\s+title/i,
      /cct/i,
      /transfer\s+certificate\s+of\s+title/i,
      /tct/i,
      /certificate\s+of\s+title/i,
      /title\s+document/i,
    ],
    guideline:
      'Official land or condominium title certificate issued by the Land Registration Authority (LRA) and Registry of Deeds. Contains headers "REPUBLIC OF THE PHILIPPINES", "LAND REGISTRATION AUTHORITY", "REGISTRY OF DEEDS", title number (CCT / TCT / OCT No.), technical description, registered owner, and official seal/signature.',
  },
  // Deed of Absolute Sale
  {
    namePatterns: [
      /deed\s+of\s+(?:absolute\s+)?sale/i,
      /doas/i,
      /contract\s+to\s+sell/i,
      /sale\s+agreement/i,
    ],
    guideline:
      'Deed of Absolute Sale (DOAS) conveying real estate from Vendor/Seller to Vendee/Buyer. Contains "DEED OF ABSOLUTE SALE", names of Vendor and Vendee, property details/title number, purchase consideration, party and witness signatures, and Notary Public jurat/acknowledgment.',
  },
  // Tax Declaration
  {
    namePatterns: [
      /tax\s+declaration/i,
      /declaration\s+of\s+real\s+property/i,
    ],
    guideline:
      'Tax Declaration of Real Property issued by the City or Municipal Assessor Office. Contains "TAX DECLARATION OF REAL PROPERTY", Property Index Number (PIN), Assessment Roll Number (ARP), market value, assessed value, and Assessor signature.',
  },
  // Real Property Tax Clearance
  {
    namePatterns: [
      /tax\s+clearance/i,
      /rpt\s+clearance/i,
      /clearance.*tax/i,
    ],
    guideline:
      'Tax Clearance Certificate issued by the City or Municipal Treasurer certifying that real property taxes on the property have been settled in full. Contains "REAL PROPERTY TAX CLEARANCE", Treasurer header, and seal.',
  },
  // Real Property Tax Receipts / OR
  {
    namePatterns: [
      /official\s+receipt.*(?:rpt|tax)/i,
      /rpt.*receipt/i,
      /real\s+property\s+tax\s+receipt/i,
      /transfer\s+tax.*(?:receipt|payment)/i,
      /tax\s+receipt/i,
    ],
    guideline:
      'Official Receipt (OR) for real property tax or transfer tax payment issued by the City or Municipal Treasurer with official receipt number and tax breakdown.',
  },
  // TIN Verification Slip
  {
    namePatterns: [
      /tin\s+verification/i,
      /bir\s+(?:form\s+)?1904/i,
      /taxpayer\s+identification/i,
    ],
    guideline:
      'TIN (Taxpayer Identification Number) Verification Slip or BIR Form 1904/stamp issued by the Bureau of Internal Revenue (BIR) showing taxpayer name and 9 to 12 digit TIN.',
  },
  // Special Power of Attorney
  {
    namePatterns: [
      /special\s+power\s+of\s+attorney/i,
      /\bspa\b/i,
      /power\s+of\s+attorney/i,
    ],
    guideline:
      'Special Power of Attorney (SPA) legal document appointing an attorney-in-fact/representative to act on behalf of the principal/owner. Contains powers granted, principal signature, and notarial jurat/acknowledgment.',
  },
  // Corporate Documents
  {
    namePatterns: [
      /corporate\s+docs/i,
      /articles\s+of\s+incorporation/i,
      /sec\s+certificate/i,
      /board\s+resolution/i,
      /secretary\s+certificate/i,
    ],
    guideline:
      'Corporate legal documentation including SEC Certificate of Registration, Articles of Incorporation, By-Laws, or Secretary Certificate/Board Resolution authorizing transaction.',
  },
  // General Government ID
  {
    namePatterns: [
      /government\s+(?:issued\s+)?id/i,
      /valid\s+id/i,
      /identification\s+card/i,
    ],
    guideline:
      'Official government-issued identification card (e.g. Philippine Passport, Driver License, UMID, SSS, PhilSys National ID, PRC ID, Postal ID) showing photo, full legal name, ID number, and signature.',
  },
];

/**
 * Resolves the most appropriate classification prompt / guideline for a requirement.
 * Priority:
 * 1. Exact requirement code match in PHILIPPINE_DOCUMENT_PROMPTS
 * 2. Regex pattern match on requirement name in NAME_PATTERN_GUIDELINES
 * 3. Default fallback description
 */
export function getDefaultPromptForRequirement(
  requirementCode?: string | null,
  requirementName?: string | null,
): string {
  if (requirementCode) {
    const trimmedCode = requirementCode.trim().toUpperCase();
    if (PHILIPPINE_DOCUMENT_PROMPTS[trimmedCode]) {
      return PHILIPPINE_DOCUMENT_PROMPTS[trimmedCode];
    }
  }

  if (requirementName) {
    const trimmedName = requirementName.trim();
    for (const entry of NAME_PATTERN_GUIDELINES) {
      if (entry.namePatterns.some((pattern) => pattern.test(trimmedName))) {
        return entry.guideline;
      }
    }
  }

  return 'Official real estate transaction document or legal requirement matching this requirement category.';
}

/**
 * Built-in Philippine Real Estate Document Classification Prompts & Guidelines.
 *
 * Provides domain-specific visual and textual cues for standard Philippine real estate documents.
 * Used as default guidance whenever requirement.classificationPrompt is not explicitly set in the database.
 */

export interface RequirementPromptGuideline {
  namePatterns: RegExp[];
  guideline: string;
}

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
      /\bcct\b/i,
      /transfer\s+certificate\s+of\s+title/i,
      /\btct\b/i,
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
      /\bdoas\b/i,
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
      /(?:buyer|purchaser).*tin/i,
      /tin.*(?:buyer|purchaser)/i,
    ],
    guideline:
      'TIN (Taxpayer Identification Number) Verification Slip or BIR Form 1904/stamp issued by the Bureau of Internal Revenue (BIR) for the BUYER/Purchaser. Contains BIR header, taxpayer name matching buyer, and 9 to 12 digit TIN.',
  },
  // Seller TIN
  {
    namePatterns: [
      /(?:seller|vendor).*tin/i,
      /tin.*(?:seller|vendor)/i,
    ],
    guideline:
      'TIN (Taxpayer Identification Number) Verification Slip or BIR Form 1904/stamp issued by the Bureau of Internal Revenue (BIR) for the SELLER/Vendor. Contains BIR header, taxpayer name matching seller, and 9 to 12 digit TIN.',
  },
  // TIN verification slip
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
      /electronic\s+certificate\s+authorizing\s+registration/i,
      /\becar\b/i,
    ],
    guideline:
      'Electronic Certificate Authorizing Registration (eCAR) issued by the Bureau of Internal Revenue (BIR) authorizing the Registry of Deeds to transfer title. Contains BIR logo, barcode, eCAR number, CAR details, and tax type.',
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
 * Resolve built-in guidance from the configured requirement name only. Internal
 * requirement codes are deliberately excluded so they cannot influence model behavior.
 */
export function getDefaultPromptForRequirement(
  requirementName?: string | null,
): string {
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

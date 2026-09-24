/**
 * Document Aliases and Acronyms for Philippine Real Estate Documents.
 * Used by BedrockService and ClassificationService to resolve AI-returned abbreviations,
 * short names, and vernacular terms to canonical requirement candidates.
 */

export interface DocumentAliasDefinition {
  canonicalPattern: RegExp;
  aliases: string[];
}

/** Normalizes a configured or model-returned requirement name without using its internal code. */
export function normalizeRequirementName(value?: string | null): string {
  return (value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('&', ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export const PHILIPPINE_DOCUMENT_ALIASES: DocumentAliasDefinition[] = [
  // Philippine government-issued identification documents. Requirements are often
  // labelled generically (for example, "Valid Government Issued-ID") while the
  // document itself only identifies its issuer or card family.
  {
    // SONARQUBE ISSUE: Simplify this regular expression to reduce its complexity from 23 to the 20 allowed. [+12 locations]sonarqube(typescript:S5843)
    canonicalPattern:
      /(?:valid\s+)?government(?:\s+issued)?[\s-]*(?:id|identification)|(?:id|identification).*\b(?:buyer|seller|applicant)\b/i,
    aliases: [
      // UMID / SSS / GSIS
      'umid',
      'unified multi-purpose id',
      'unified multipurpose id',
      'sss id',
      'sss',
      'social security system',
      'gsis id',
      'gsis',
      // PhilSys / National ID
      'philsys',
      'national id',
      'philippine identification card',
      'philippine identification system',
      'psa',
      'psa id',
      // PhilHealth
      'philhealth',
      'philhealth id',
      // Driver's License
      'driver license',
      "driver's license",
      'lto',
      'land transportation office',
      // Passport
      'passport',
      'republic of the philippines',
      // PRC
      'prc id',
      'professional regulation commission',
      'prc',
      // Postal ID
      'postal id',
      // Voter ID
      'voter id',
      "voter's id",
      "voter's identification card",
      'comelec',
      // TIN ID
      'tin id',
      'tin card',
      'tin',
      'tax identification number',
      // NBI
      'nbi clearance',
      'nbi',
      'national bureau of investigation',
      // PNP
      'pnp id',
      'pnp',
      'philippine national police',
      // OWWA / OFW
      'owwa',
      'ofw id',
      // Senior Citizen
      'senior citizen id',
      'osca id',
      // PWD
      'pwd id',
      'persons with disability',
      // CRNS / IDs with CRN label
      'crn',
      'common reference number',
    ],
  },
  // Titles: CTC, TCT, CCT, OCT
  {
    canonicalPattern: /certificate\s+of\s+title/i,
    aliases: [
      'ctc',
      'tct',
      'cct',
      'oct',
      'transfer certificate of title',
      'condominium certificate of title',
      'original certificate of title',
      'certified true copy of title',
      'ctc of title',
      'land title',
      'condo title',
      'title certificate',
      'title',
    ],
  },
  // Deed of Absolute Sale / DOAS
  {
    canonicalPattern: /deed\s+of\s+(?:absolute\s+)?sale/i,
    aliases: [
      'doas',
      'deed of sale',
      'absolute deed of sale',
      'notarized deed of absolute sale',
      'notarized deed of sale',
      'contract of sale',
      'deed of conveyance',
    ],
  },
  // Special Power of Attorney / SPA
  {
    canonicalPattern: /special\s+power\s+of\s+attorney/i,
    aliases: [
      'spa',
      'power of attorney',
      'notarized spa',
      'consularized spa',
      'apostilled spa',
      'letter of attorney',
    ],
  },
  // Real Property Tax / RPT / Tax Declaration
  {
    canonicalPattern: /tax\s+declaration/i,
    aliases: ['tax dec', 'td', 'arp', 'pin', 'declaration of real property', 'rpt declaration'],
  },
  // Real Property Tax Clearance
  {
    canonicalPattern: /tax\s+clearance|rpt\s+clearance/i,
    aliases: [
      'rpt clearance',
      'tax clearance certificate',
      'treasurer tax clearance',
      'city tax clearance',
    ],
  },
  // Real Property Tax Receipts / OR
  {
    canonicalPattern: /official\s+receipt.*(?:rpt|tax)|real\s+property\s+tax\s+receipt/i,
    aliases: ['rpt receipt', 'rpt or', 'tax or', 'property tax receipt', 'tax payment receipt'],
  },
  // Transfer Tax Receipt
  {
    canonicalPattern: /transfer\s+tax/i,
    aliases: ['transfer tax receipt', 'transfer tax or', 'transfer fee receipt'],
  },
  // TIN Verification
  {
    canonicalPattern: /tin\s+verification/i,
    aliases: ['tin slip', 'tin form', 'bir form 1904', 'bir 1904', 'taxpayer id verification'],
  },
  // Electronic Certificate Authorizing Registration
  {
    canonicalPattern: /certificate\s+authorizing\s+registration|ecar/i,
    aliases: ['ecar', 'car', 'bir car', 'bir ecar'],
  },
];

/**
 * Checks if a given text contains or matches an alias for a canonical pattern.
 */
export function matchesDocumentAlias(returnedText: string, candidateName: string): boolean {
  if (!returnedText || !candidateName) return false;
  const lowerReturned = returnedText.toLowerCase().trim();
  const lowerCandidate = candidateName.toLowerCase().trim();

  for (const def of PHILIPPINE_DOCUMENT_ALIASES) {
    // Check if candidate matches the canonical pattern
    if (def.canonicalPattern.test(lowerCandidate)) {
      // Check if the returned text matches or includes any alias
      for (const alias of def.aliases) {
        if (
          lowerReturned === alias ||
          lowerReturned.startsWith(alias + ' ') ||
          lowerReturned.endsWith(' ' + alias) ||
          lowerReturned.includes(` ${alias} `) ||
          (alias.length >= 4 && lowerReturned.includes(alias))
        ) {
          return true;
        }
      }
    }
  }

  return false;
}

const STOP_WORDS = new Set([
  'of',
  'the',
  'and',
  'or',
  'in',
  'to',
  'for',
  'with',
  'if',
  'a',
  'an',
  'at',
  'by',
  'from',
  'on',
  'is',
]);

/**
 * Tokenizes text into lowercase alphanumeric words, filtering out short words and common stop words.
 */
export function tokenizeText(text: string): Set<string> {
  if (!text) return new Set();
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 1 && !STOP_WORDS.has(w)),
  );
}

/**
 * Computes overlap ratio between two sets of tokens.
 * Ratio is relative to the smaller set size (so subset matches score 1.0).
 */
export function computeTokenOverlapRatio(tokensA: Set<string>, tokensB: Set<string>): number {
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  let matches = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) matches++;
  }
  return matches / Math.min(tokensA.size, tokensB.size);
}

export type ConfidenceTier = 'HIGH' | 'MEDIUM' | 'LOW';

/**
 * Computes the confidence tier based on the confidence score:
 * - HIGH: >= 0.85
 * - MEDIUM: >= 0.60 and < 0.85
 * - LOW: < 0.60
 */
export function getConfidenceTier(confidence: number): ConfidenceTier {
  if (confidence >= 0.85) return 'HIGH';
  if (confidence >= 0.6) return 'MEDIUM';
  return 'LOW';
}

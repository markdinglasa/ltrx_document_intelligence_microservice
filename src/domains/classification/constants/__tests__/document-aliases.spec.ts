import {
  matchesDocumentAlias,
  normalizeRequirementName,
  tokenizeText,
  computeTokenOverlapRatio,
  getConfidenceTier,
} from '../document-aliases.js';

describe('document-aliases', () => {
  describe('matchesDocumentAlias - Government ID canonical pattern', () => {
    const governmentIdCandidates = [
      'Valid Government Issued-ID',
      '2 Valid Government Issued-ID with 3 original specimen signatures of Buyer',
      'Valid Government Issued ID of Seller',
      'Government ID',
      'Government Identification',
      'Valid Government-Issued ID of Buyer',
      'ID of Buyer',
      'Identification Card of Buyer',
      'Identification of Seller',
      'ID of Applicant',
    ];

    const governmentIdAliases = [
      'umid',
      'unified multipurpose id',
      'sss id',
      'gsis id',
      'philsys',
      'national id',
      'driver license',
      "driver's license",
      'passport',
      'prc id',
      'postal id',
      'voter id',
      'tin id',
      'nbi clearance',
      'pnp id',
      'senior citizen id',
      'pwd id',
    ];

    it.each(governmentIdCandidates)(
      'matches Government ID candidate "%s" against known aliases',
      (candidateName) => {
        expect(matchesDocumentAlias('Passport', candidateName)).toBe(true);
        expect(matchesDocumentAlias('UMID', candidateName)).toBe(true);
        expect(matchesDocumentAlias("Driver's License", candidateName)).toBe(true);
        expect(matchesDocumentAlias('PhilSys National ID', candidateName)).toBe(true);
      },
    );

    it.each(governmentIdAliases)(
      'matches alias "%s" against generic Valid Government Issued-ID requirement',
      (alias) => {
        expect(matchesDocumentAlias(alias, 'Valid Government Issued-ID')).toBe(true);
      },
    );

    it('rejects unmatched document combinations', () => {
      expect(matchesDocumentAlias('Passport', 'Transfer Certificate of Title')).toBe(false);
      expect(matchesDocumentAlias('Tax Declaration', 'Valid Government Issued-ID')).toBe(false);
      expect(matchesDocumentAlias('', 'Valid Government Issued-ID')).toBe(false);
      expect(matchesDocumentAlias('Passport', '')).toBe(false);
    });
  });

  describe('matchesDocumentAlias - Real Estate Document Types', () => {
    it('matches Certificate of Title aliases', () => {
      expect(matchesDocumentAlias('TCT', 'Certificate of Title')).toBe(true);
      expect(matchesDocumentAlias('Transfer Certificate of Title', 'Transfer Certificate of Title')).toBe(true);
      expect(matchesDocumentAlias('CCT', 'Condominium Certificate of Title')).toBe(true);
    });

    it('matches Deed of Absolute Sale aliases', () => {
      expect(matchesDocumentAlias('DOAS', 'Deed of Absolute Sale')).toBe(true);
      expect(matchesDocumentAlias('Deed of Sale', 'Deed of Sale')).toBe(true);
      expect(matchesDocumentAlias('Contract of Sale', 'Deed of Absolute Sale')).toBe(true);
    });

    it('matches Special Power of Attorney aliases', () => {
      expect(matchesDocumentAlias('SPA', 'Special Power of Attorney')).toBe(true);
      expect(matchesDocumentAlias('Power of Attorney', 'Special Power of Attorney')).toBe(true);
    });

    it('matches Tax Declaration aliases', () => {
      expect(matchesDocumentAlias('Tax Dec', 'Tax Declaration')).toBe(true);
      expect(matchesDocumentAlias('TD', 'Tax Declaration')).toBe(true);
    });

    it('matches Tax Clearance aliases', () => {
      expect(matchesDocumentAlias('RPT Clearance', 'Tax Clearance')).toBe(true);
      expect(matchesDocumentAlias('Tax Clearance Certificate', 'RPT Clearance')).toBe(true);
    });

    it('matches eCAR aliases', () => {
      expect(matchesDocumentAlias('eCAR', 'Certificate Authorizing Registration')).toBe(true);
      expect(matchesDocumentAlias('BIR CAR', 'Certificate Authorizing Registration')).toBe(true);
    });
  });

  describe('normalizeRequirementName', () => {
    it('normalizes accents, casing, ampersands, and extra spaces', () => {
      expect(normalizeRequirementName('Deed of Sale & Purchase')).toBe('deed of sale and purchase');
      expect(normalizeRequirementName('  Valid   Government-Issued   ID  ')).toBe('valid government issued id');
      expect(normalizeRequirementName(null)).toBe('');
      expect(normalizeRequirementName(undefined)).toBe('');
    });
  });

  describe('tokenizeText and computeTokenOverlapRatio', () => {
    it('tokenizes text and discards short and stop words', () => {
      const tokens = tokenizeText('The Deed of Absolute Sale');
      expect(tokens.has('the')).toBe(false);
      expect(tokens.has('of')).toBe(false);
      expect(tokens.has('deed')).toBe(true);
      expect(tokens.has('absolute')).toBe(true);
      expect(tokens.has('sale')).toBe(true);
    });

    it('computes token overlap ratio correctly', () => {
      const setA = new Set(['deed', 'sale']);
      const setB = new Set(['deed', 'sale', 'absolute']);
      expect(computeTokenOverlapRatio(setA, setB)).toBe(1.0);
      expect(computeTokenOverlapRatio(new Set(), setB)).toBe(0);
    });
  });

  describe('getConfidenceTier', () => {
    it('classifies confidence score into tiers correctly', () => {
      expect(getConfidenceTier(0.95)).toBe('HIGH');
      expect(getConfidenceTier(0.85)).toBe('HIGH');
      expect(getConfidenceTier(0.84)).toBe('MEDIUM');
      expect(getConfidenceTier(0.60)).toBe('MEDIUM');
      expect(getConfidenceTier(0.59)).toBe('LOW');
      expect(getConfidenceTier(0.10)).toBe('LOW');
    });
  });
});

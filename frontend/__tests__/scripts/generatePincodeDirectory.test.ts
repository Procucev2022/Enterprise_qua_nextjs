import fs from 'fs';
import os from 'os';
import path from 'path';

// The generator is a plain Node script; its helpers are exported for these tests.
const generator = require('../../scripts/generate-pincode-directory.cjs');

/** A stand-in for @devzoy/indian-pincode-geo with a few PINs. */
function fakeSource() {
  const offices: Record<string, Array<{ officeName: string; district: string | null; state: string | null }>> = {
    '251002': [
      { officeName: 'Khala Par SO', district: 'MUZAFFARNAGAR', state: 'UTTAR PRADESH' },
      { officeName: 'Khala Par  S.O', district: 'MUZAFFARNAGAR', state: 'UTTAR PRADESH' },
      { officeName: 'Ratheri B.O', district: 'MUZAFFARNAGAR', state: 'UTTAR PRADESH' },
    ],
    '251001': [
      { officeName: 'Unmapped B.O', district: null, state: null },
      { officeName: 'Muzaffarnagar H.O', district: 'MUZAFFARNAGAR', state: 'UTTAR PRADESH' },
    ],
    '396230': [{ officeName: 'Silvassa SO', district: 'DADRA AND NAGAR HAVELI', state: 'THE DADRA AND NAGAR HAVELI AND DAMAN AND DIU' }],
    '110001': [{ officeName: 'BO', district: 'NEW DELHI', state: 'DELHI' }],
  };
  const details: Record<string, { state: string | null; districts: string[] } | null> = {
    '251001': { state: 'UTTAR PRADESH', districts: ['MUZAFFARNAGAR'] },
    '251002': { state: 'UTTAR PRADESH', districts: ['MUZAFFARNAGAR'] },
    '396230': { state: 'THE DADRA AND NAGAR HAVELI AND DAMAN AND DIU', districts: ['DADRA AND NAGAR HAVELI'] },
    '110001': null,
  };
  return {
    DATA_VERSION: '2025.10.03',
    getPincodes: () => Object.keys(offices),
    lookup: (pin: string) => offices[pin],
    getDetails: (pin: string) => details[pin],
  };
}

describe('generate-pincode-directory naming helpers', () => {
  it.each([
    ['MUZAFFARNAGAR', 'Muzaffarnagar'],
    ['JAMMU AND KASHMIR', 'Jammu and Kashmir'],
    ['24 PARAGANAS NORTH', '24 Paraganas North'],
    ['Y.S.R.', 'Y.S.R.'],
    ['JANJGIR-CHAMPA', 'Janjgir-Champa'],
    ['KAIMUR (BHABUA)', 'Kaimur (Bhabua)'],
    ['AND OTHERS', 'And Others'],
    ['', ''],
    [null, ''],
  ])('writes %p in title case as %p', (input, expected) => {
    expect(generator.toTitleCase(input)).toBe(expected);
  });

  it('spells state names the way the app lists them', () => {
    expect(generator.toStateName('THE DADRA AND NAGAR HAVELI AND DAMAN AND DIU')).toBe('Dadra and Nagar Haveli and Daman and Diu');
    expect(generator.toStateName('TAMIL NADU')).toBe('Tamil Nadu');
  });

  it.each([
    ['Khala Par SO', 'Khala Par'],
    ['Andheri East S.O', 'Andheri East'],
    ['Bengaluru G.P.O.', 'Bengaluru'],
    ['Kavaratti H.O', 'Kavaratti'],
    ['Relawan B.O. B.O', 'Relawan'],
    ['ISI PO SO', 'ISI'],
    ['  Shamli   Road  ', 'Shamli Road'],
    ['BO', 'BO'],
    [undefined, ''],
  ])('removes office-type endings: %p -> %p', (input, expected) => {
    expect(generator.cleanOfficeName(input)).toBe(expected);
  });

  it('formats the attribution date as DD/MM/YYYY and keeps an unexpected version as it is', () => {
    expect(generator.attributionDate('2025.10.03')).toBe('03/10/2025');
    expect(generator.attributionDate('latest')).toBe('latest');
    expect(generator.attributionText('2025.10.03')).toContain('Open Government Data (OGD) Platform India, 03/10/2025');
    expect(generator.attributionText('2025.10.03')).toContain('https://www.data.gov.in/Godl');
  });
});

describe('generate-pincode-directory shards', () => {
  it('groups PINs by their first three digits with shared district and state tables', () => {
    const { shards, pincodeCount, postOfficeCount } = generator.buildShards(fakeSource());

    expect([...shards.keys()].sort()).toEqual(['110', '251', '396']);
    expect(pincodeCount).toBe(4);
    expect(postOfficeCount).toBe(6);

    const upShard = shards.get('251');
    expect(upShard).toEqual({
      format: generator.SHARD_FORMAT,
      dataVersion: '2025.10.03',
      districts: ['Muzaffarnagar'],
      states: ['Uttar Pradesh'],
      pins: {
        // Offices with a known district come first; the PIN's only district and state fill the gaps.
        '251001': [
          ['Unmapped', 0, 0],
          ['Muzaffarnagar', 0, 0],
        ],
        // "Khala Par SO" and "Khala Par S.O" are the same office once the endings are removed.
        '251002': [
          ['Khala Par', 0, 0],
          ['Ratheri', 0, 0],
        ],
      },
    });
    expect(shards.get('396').states).toEqual(['Dadra and Nagar Haveli and Daman and Diu']);
  });

  it('marks a district or state the source data does not give with -1 and lists such offices last', () => {
    const source = fakeSource();
    source.getPincodes = () => ['560001'];
    source.lookup = () => [
      { officeName: 'Nameless District B.O', district: null, state: null },
      { officeName: 'Bengaluru G.P.O.', district: 'BENGALURU URBAN', state: 'KARNATAKA' },
    ];
    source.getDetails = () => ({ state: null, districts: ['BENGALURU URBAN', 'BENGALURU RURAL'] });

    const { shards } = generator.buildShards(source);

    expect(shards.get('560').pins['560001']).toEqual([
      ['Bengaluru', 0, 0],
      ['Nameless District', -1, -1],
    ]);
  });
});

describe('generate-pincode-directory output', () => {
  let outputDirectory: string;

  beforeEach(() => {
    outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'pincode-directory-'));
  });

  afterEach(() => {
    fs.rmSync(outputDirectory, { recursive: true, force: true });
  });

  it('writes one file per prefix, an index and the licence, and removes files of prefixes that are gone', () => {
    fs.writeFileSync(path.join(outputDirectory, '999.json'), '{}');
    fs.writeFileSync(path.join(outputDirectory, 'notes.txt'), 'kept');

    const index = generator.writeDirectory(generator.buildShards(fakeSource()), {
      outputDirectory,
      dataVersion: '2025.10.03',
      sourceLabel: '@devzoy/indian-pincode-geo@2.1.0',
    });

    expect(fs.readdirSync(outputDirectory).sort()).toEqual([
      '110.json',
      '251.json',
      '396.json',
      'DATA_LICENSE.md',
      'index.json',
      'notes.txt',
    ]);
    expect(JSON.parse(fs.readFileSync(path.join(outputDirectory, '251.json'), 'utf8')).pins['251002']).toEqual([
      ['Khala Par', 0, 0],
      ['Ratheri', 0, 0],
    ]);
    expect(JSON.parse(fs.readFileSync(path.join(outputDirectory, 'index.json'), 'utf8'))).toEqual(index);
    expect(index).toEqual(
      expect.objectContaining({
        format: generator.SHARD_FORMAT,
        dataVersion: '2025.10.03',
        source: '@devzoy/indian-pincode-geo@2.1.0',
        pincodeCount: 4,
        postOfficeCount: 6,
        prefixes: ['110', '251', '396'],
        states: ['Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Uttar Pradesh'],
      })
    );
    const license = fs.readFileSync(path.join(outputDirectory, 'DATA_LICENSE.md'), 'utf8');
    expect(license).toContain(generator.attributionText('2025.10.03'));
    expect(license).toContain('@devzoy/indian-pincode-geo@2.1.0');
  });

  it('creates the output folder when it does not exist yet', () => {
    const nested = path.join(outputDirectory, 'public', 'pincodes');

    generator.writeDirectory(generator.buildShards(fakeSource()), {
      outputDirectory: nested,
      dataVersion: '2025.10.03',
      sourceLabel: 'test',
    });

    expect(fs.existsSync(path.join(nested, 'index.json'))).toBe(true);
  });
});

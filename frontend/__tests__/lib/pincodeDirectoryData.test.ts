import fs from 'fs';
import path from 'path';
import {
  INDIAN_STATES,
  isPincodeDirectoryShard,
  readPincodeDirectoryShard,
  resolveLocationFromPostalResult,
} from '@/lib/validationSchemas';
import type { PincodeDirectoryShard } from '@/lib/types';

/**
 * The India Post PIN directory shipped in public/pincodes (built by scripts/generate-pincode-directory.cjs).
 * The browser reads these files when the live postal service cannot be used, so a broken or partial
 * regeneration must fail here rather than in a buyer's RFQ form.
 */
const DIRECTORY = path.join(__dirname, '..', '..', 'public', 'pincodes');
const index = JSON.parse(fs.readFileSync(path.join(DIRECTORY, 'index.json'), 'utf8'));

function readShard(prefix: string): PincodeDirectoryShard {
  return JSON.parse(fs.readFileSync(path.join(DIRECTORY, `${prefix}.json`), 'utf8'));
}

describe('bundled India Post PIN directory', () => {
  it('has a readable file for every prefix in the index, and no others', () => {
    const files = fs
      .readdirSync(DIRECTORY)
      .filter((name) => /^\d{3}\.json$/.test(name))
      .map((name) => name.slice(0, 3))
      .sort();

    expect(files).toEqual(index.prefixes);
    expect(files.length).toBeGreaterThan(400);
  });

  it('lists every PIN under its own prefix, with counts that match the index', () => {
    let pincodes = 0;
    let postOffices = 0;
    for (const prefix of index.prefixes) {
      const shard = readShard(prefix);
      expect(isPincodeDirectoryShard(shard)).toBe(true);
      expect(shard.dataVersion).toBe(index.dataVersion);
      for (const [pin, offices] of Object.entries(shard.pins)) {
        expect(pin).toMatch(new RegExp(`^${prefix}\\d{3}$`));
        pincodes += 1;
        postOffices += offices.length;
      }
    }

    expect(pincodes).toBe(index.pincodeCount);
    expect(postOffices).toBe(index.postOfficeCount);
  });

  it('spells every state the way the app lists Indian states', () => {
    expect(index.states.filter((state: string) => !INDIAN_STATES.includes(state))).toEqual([]);
  });

  it('carries the attribution the data licence requires', () => {
    expect(index.attribution).toContain('Department of Posts, Ministry of Communications, Government of India');
    expect(index.license).toBe('https://www.data.gov.in/Godl');
    expect(fs.readFileSync(path.join(DIRECTORY, 'DATA_LICENSE.md'), 'utf8')).toContain(index.attribution);
  });

  it.each([
    ['251002', 'Muzaffarnagar, Uttar Pradesh'],
    ['110001', 'New Delhi, Delhi'],
    ['400069', 'Mumbai Suburban, Maharashtra'],
  ])('resolves %s to %s, as the forms fill the location', (pin, location) => {
    const offices = readPincodeDirectoryShard(readShard(pin.slice(0, 3)), pin);

    expect(offices?.length).toBeGreaterThan(0);
    expect(resolveLocationFromPostalResult(pin, offices ?? [])).toBe(location);
  });
});

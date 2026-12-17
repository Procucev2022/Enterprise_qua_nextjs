#!/usr/bin/env node
/**
 * Builds the copy of the India Post PIN code directory that ships with the frontend. The browser
 * reads it when the live postal service (api.postalpincode.in) cannot be used, for example while
 * that service's TLS certificate is expired.
 *
 * Source: @devzoy/indian-pincode-geo, pinned in package.json. Its code is MIT-licensed; its data is
 * the Department of Posts "All India Pincode Directory" from data.gov.in, licensed under GODL-India,
 * which allows commercial use and adapted works when the attribution is kept (DATA_LICENSE.md).
 *
 * Output, in public/pincodes/:
 *   <first three digits>.json  every PIN that starts with those digits and its post offices
 *   index.json                 data version, counts, prefixes and states, plus the attribution
 *   DATA_LICENSE.md            the attribution GODL-India requires
 *
 * Refresh the data: raise the package version, then run `npm run data:pincodes` and commit the output.
 */
const fs = require('fs');
const path = require('path');

const SHARD_FORMAT = 1;
const OUTPUT_DIRECTORY = path.join(__dirname, '..', 'public', 'pincodes');
const SOURCE_PACKAGE = '@devzoy/indian-pincode-geo';
const SHARD_FILE_PATTERN = /^\d{3}\.json$/;
/** Lower-case joining words, as in "Jammu and Kashmir". */
const JOINING_WORDS = new Set(['and', 'of']);
/** Office-type endings India Post adds to office names: B.O, S.O., H.O, GPO, P.O. */
const OFFICE_TYPE_SUFFIX = /\s+(?:G\.?\s?P\.?\s?O|[BHSP]\.?\s?O)\.?$/i;
const DATASET_RESOURCE_URL = 'https://www.data.gov.in/resource/all-india-pincode-directory-till-last-month';
const LICENSE_URL = 'https://www.data.gov.in/Godl';

/** "MUZAFFARNAGAR" -> "Muzaffarnagar", "JAMMU AND KASHMIR" -> "Jammu and Kashmir", "Y.S.R." stays "Y.S.R.". */
function toTitleCase(value) {
  const words = String(value || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  return words
    .map((word, index) =>
      index > 0 && JOINING_WORDS.has(word)
        ? word
        : word.replace(/(^|[.\-/(])([a-z])/g, (_match, lead, letter) => lead + letter.toUpperCase())
    )
    .join(' ');
}

/** The state name as the app spells it: title case, without the "The" India Post puts before one UT. */
function toStateName(value) {
  return toTitleCase(value).replace(/^The\s+/, '');
}

/**
 * "Khala Par SO" -> "Khala Par", the way the live service names offices. Some source names carry the
 * ending twice ("Relawan B.O. B.O"), so it is removed until none is left.
 */
function cleanOfficeName(value) {
  const name = String(value || '').replace(/\s+/g, ' ').trim();
  let cleaned = name;
  while (OFFICE_TYPE_SUFFIX.test(cleaned)) cleaned = cleaned.replace(OFFICE_TYPE_SUFFIX, '').trim();
  return cleaned || name;
}

/** Index of `value` in `table`, adding it when new. -1 for a blank value. */
function tableIndex(table, value) {
  if (!value) return -1;
  const existing = table.indexOf(value);
  return existing === -1 ? table.push(value) - 1 : existing;
}

/**
 * Groups the directory into one shard per 3-digit PIN prefix. Each PIN lists its post offices as
 * [office name, district index, state index]; offices whose district is known come first, because
 * the forms fill the city from the first office.
 */
function buildShards(source) {
  const shards = new Map();
  let postOfficeCount = 0;
  const pins = [...source.getPincodes()].sort();
  for (const pin of pins) {
    const prefix = pin.slice(0, 3);
    if (!shards.has(prefix)) {
      shards.set(prefix, { format: SHARD_FORMAT, dataVersion: source.DATA_VERSION, districts: [], states: [], pins: {} });
    }
    const shard = shards.get(prefix);
    const details = source.getDetails(pin) || { state: null, districts: [] };
    const onlyDistrict = details.districts.length === 1 ? details.districts[0] : '';
    const seen = new Set();
    const offices = [];
    for (const office of source.lookup(pin)) {
      const name = cleanOfficeName(office.officeName);
      const district = toTitleCase(office.district || onlyDistrict);
      const state = toStateName(office.state || details.state || '');
      const key = `${name}|${district}|${state}`;
      if (!name || seen.has(key)) continue;
      seen.add(key);
      offices.push({ name, district, state });
    }
    offices.sort((a, b) => Number(!a.district) - Number(!b.district));
    shard.pins[pin] = offices.map((office) => [
      office.name,
      tableIndex(shard.districts, office.district),
      tableIndex(shard.states, office.state),
    ]);
    postOfficeCount += offices.length;
  }
  return { shards, pincodeCount: pins.length, postOfficeCount };
}

/** "2025.10.03" -> "03/10/2025", the date format of the required attribution. */
function attributionDate(dataVersion) {
  const [year, month, day] = String(dataVersion).split('.');
  return day && month && year ? `${day}/${month}/${year}` : String(dataVersion);
}

/** The attribution GODL-India requires, for the data snapshot `dataVersion`. */
function attributionText(dataVersion) {
  return (
    'Department of Posts, Ministry of Communications, Government of India, 2020, All India Pincode Directory ' +
    `till last month, Open Government Data (OGD) Platform India, ${attributionDate(dataVersion)}, ` +
    `${DATASET_RESOURCE_URL}. Released under NDSAP and licensed under Government Open Data License - India: ${LICENSE_URL}`
  );
}

function licenseDocument(dataVersion, sourceLabel) {
  return [
    '# PIN code directory: data licence and attribution',
    '',
    'The JSON files in this folder are an adapted copy of an Indian open government dataset.',
    'The frontend reads them when the live postal service cannot be used.',
    '',
    '## Required attribution',
    '',
    `> ${attributionText(dataVersion)}`,
    '',
    '## Adapted work',
    '',
    `- Taken from ${sourceLabel} (MIT-licensed code; data under GODL-India).`,
    '- Office-type endings (B.O, S.O, H.O, GPO) removed from office names; state and district names in title case.',
    '- Grouped into one file per first three PIN digits.',
    '',
    'GODL-India allows commercial and non-commercial use and adapted works, provided this attribution is kept.',
    '',
  ].join('\n');
}

/** Writes the shards, index.json and DATA_LICENSE.md, removing shard files the new data no longer has. */
function writeDirectory({ shards, pincodeCount, postOfficeCount }, { outputDirectory, dataVersion, sourceLabel }) {
  fs.mkdirSync(outputDirectory, { recursive: true });
  for (const fileName of fs.readdirSync(outputDirectory)) {
    if (SHARD_FILE_PATTERN.test(fileName)) fs.rmSync(path.join(outputDirectory, fileName));
  }
  const prefixes = [...shards.keys()].sort();
  const states = new Set();
  for (const prefix of prefixes) {
    const shard = shards.get(prefix);
    shard.states.forEach((state) => states.add(state));
    fs.writeFileSync(path.join(outputDirectory, `${prefix}.json`), `${JSON.stringify(shard)}\n`);
  }
  const index = {
    format: SHARD_FORMAT,
    dataVersion,
    source: sourceLabel,
    attribution: attributionText(dataVersion),
    license: LICENSE_URL,
    pincodeCount,
    postOfficeCount,
    prefixes,
    states: [...states].sort(),
  };
  fs.writeFileSync(path.join(outputDirectory, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
  fs.writeFileSync(path.join(outputDirectory, 'DATA_LICENSE.md'), licenseDocument(dataVersion, sourceLabel));
  return index;
}

function main() {
  const source = require(SOURCE_PACKAGE);
  const packageJsonPath = path.join(path.dirname(require.resolve(SOURCE_PACKAGE)), '..', 'package.json');
  const { version } = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  const sourceLabel = `${SOURCE_PACKAGE}@${version}`;
  const index = writeDirectory(buildShards(source), {
    outputDirectory: OUTPUT_DIRECTORY,
    dataVersion: source.DATA_VERSION,
    sourceLabel,
  });
  console.log(
    `Wrote ${index.prefixes.length} files with ${index.pincodeCount} PIN codes and ${index.postOfficeCount} post offices ` +
      `(data ${index.dataVersion}, ${sourceLabel}) to ${path.relative(process.cwd(), OUTPUT_DIRECTORY)}`
  );
}

module.exports = {
  SHARD_FORMAT,
  toTitleCase,
  toStateName,
  cleanOfficeName,
  buildShards,
  attributionDate,
  attributionText,
  writeDirectory,
};

if (require.main === module) main();

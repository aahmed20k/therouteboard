// Spreadsheet importer.
//
// Takes any provider list as .xlsx/.csv and merges it into the database. Column
// names are matched by alias, so a different export (a vendor export,
// a payer list, a hand-built sheet) imports without a code change. NPI is the
// identity for a provider; the normalized street address is the identity for a
// site.
//
// Always runs as a dry run first so the manager sees what would change before
// committing.

const ExcelJS = require('exceljs');
const { words: W } = require('./terms');
const fs = require('fs');
const path = require('path');
const {
  normalizeAddress, titleCase, cleanText, classifyOrg, isIgRelevant, tierFor, CADENCE,
  therapyApplies,
} = require('./normalize');
const { assignZones } = require('./zones');
const lines = require('./lines');

const ZIP_CENTROIDS = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'data', 'zip-centroids.json'), 'utf8')
);

// Candidate header names, in priority order. Matching is case- and
// punctuation-insensitive.
const FIELD_ALIASES = {
  npi: ['npi', 'rndrngnpi', 'renderingnpi', 'providernpi', 'individualnpi', 'npinumber',
    'id', 'contactid', 'customerid', 'externalid'],
  name: ['name', 'providername', 'prescribername', 'physicianname', 'fullname', 'lastnamefirstname',
    'contactname', 'contact'],
  address: ['address', 'address1', 'streetaddress', 'street', 'practiceaddress', 'addressline1', 'location'],
  city: ['city', 'citytown', 'practicecity'],
  state: ['state', 'st', 'practicestate'],
  zip: ['zipcode', 'zip', 'postalcode', 'zip5', 'practicezip'],
  phone: ['phone', 'phonenumber', 'telephone', 'officephone', 'practicephone'],
  specialty: ['speciality', 'specialty', 'primaryspecialty', 'taxonomy', 'industry', 'sector',
    'businesstype'],
  subspecialty: ['subspeciality', 'subspecialty', 'secondaryspecialty'],
  credential: ['cred', 'credential', 'credentials', 'degree', 'title'],
  account: ['account', 'accountname', 'practicename', 'groupname', 'organization', 'group',
    'office', 'company', 'customer', 'store', 'locationname',
    'primaryofficelocation', 'officelocation', 'officename', 'medicalgroup',
    // Some exports name the group practice at length, and it is the best thing
    // in the file to call a place that has no account name of its own.
    'medicareffsmedicalgrouphighestpercentageofclaims', 'medicareffsmedicalgroup'],
  facility: ['facilityname', 'facility', 'billingorg', 'billingorganization', 'legalname'],
  sendsTo: ['organizationname', 'highestaffiliatedorganizationorganizationname',
    'organizationsent', 'orgsent', 'sendsto', 'currentsupplier', 'currentprovider', 'usesnow',
    'competitor', 'currentvendor',
    'referredto', 'highestaffiliatedorganization', 'affiliatedorganization'],
  sendShare: ['percentagesent', 'percentsent', 'share', 'pctsent', 'sendshare',
    // A common vendor layout: "% of Orders", beside Highest Affiliated Organization
    'oforders', 'oforder', 'percentoforders', 'ordersshare'],
  county: ['county', 'countyname', 'practicecounty'],
  lat: ['lat', 'latitude'],
  lng: ['lng', 'long', 'longitude'],
  // volume behind a provider on one therapy line
  // Vendor exports often split these by payer; the all-payer column is the one that means
  // "how much does this prescriber actually write", so it is matched first.
  // One common export names these inside a group heading: "Claim Counts"
  // above "Total - All", "Patient Counts" above "Total - All Payers". The
  // bare names are what the header row actually says.
  claims: ['totalall', 'claimcountstotalall', 'claimcountall', 'claimcounttotal', 'volume',
    'potential', 'annualvolume',
    'claims', 'claimcount', 'claims2025', 'totalclaims', 'numberofclaims', 'monthlyspend', 'spend',
    'annualspend',
    'orders', 'prescriptions', 'rxcount',
    'claimcountmedicareffs', 'claimcountmedicare'],
  patients: ['totalallpayers', 'patientcountstotalallpayers', 'patientcounttotalallpayers',
    'patientcounttotal', 'patientcountall',
    'patients', 'patientcount', 'pts', 'uniquepatients', 'beneficiaries',
    'numberofpatients',
    'patientcountmedicareffs', 'patientcountcommercial', 'patientcountmedicaid'],
  // an explicit therapy column, when one sheet mixes lines
  // Some exports call a therapy line a Code Set, and names it per row, which is
  // what lets one export per line import straight into the right line here.
  therapy: ['codeset', 'codesetname', 'codeset(s)', 'codesets', 'productline', 'productlines',
    'therapy', 'therapyline', 'serviceline', 'service', 'product', 'drugclass',
    'therapytype'],
};

// Columns whose emptiness changes what the app does, and what breaks when they
// are missing. The audit counts how many rows actually carried a value in each
// one, because a column that is present and empty looks identical to a healthy
// import from the row count alone — which is exactly how a whole therapy book
// came in with no claim counts and nobody noticed for weeks.
const FIELDS_WATCHED = {
  get claims() { return `volume behind each ${W().contact} — the opportunity score is zero without it`; },
  patients:     'patient counts, used where claim counts are missing',
  get sendsTo() { return `who currently gets the ${W().referral} — decides whether a site is winnable`; },
  sendShare:    'how much of their business goes there — decides how soft it is',
  get account() { return `the ${W().office} name; without it a site is named after ${W().a_contact}`; },
  zip:          'places the site on the map and into a zone',
  phone:        'whether the caller has a number to ring',
  get specialty() { return `which ${W().products} ${W().a_contact} is plausibly on`; },
  subspecialty: 'sharpens the specialty match',
  therapy:      'which line each row belongs to',
  city:         'shown on every screen that lists the site',
};

// Which product line a sheet name or a "Code Set" cell names. The patterns
// come from the account's product lines — each line's aliases, its name and
// its code — so a new line imports without a code change. See src/lines.js.
function therapyFromText(text) {
  return lines.fromText(text);
}

const slug = (s) => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, '');

// A file we cannot read is the file's problem, not the server's. Thrown with
// a status so the API answers 400 and shows the person which columns are
// missing, instead of swallowing it into "something went wrong on our end".
const badFile = (msg) => Object.assign(new Error(msg), { status: 400 });

/**
 * Read a sheet into objects, finding the header row rather than assuming it
 * is the first one.
 *
 * Some vendor exports open with a title row ("Explore: Physicians") and then a
 * row of group headings that span several columns ("Claim Counts", "Patient
 * Counts", "Highest Affiliated Organization") before the real header row.
 * Taking row one gave "Explore: Physicians, __EMPTY, __EMPTY_1 …" and the
 * import died claiming the file had no NPI column.
 *
 * Those group headings also leave two columns called "Medicare FFS" and a
 * "Total - All" beside a "Total - All Payers", so where a name repeats it is
 * prefixed with the group above it. That is what keeps claim counts and
 * patient counts from overwriting each other.
 */
function readSheet(grid) {
  if (!grid || !grid.length) return { headers: [], rows: [] };

  // The header row is the one that names the most things we recognise. Scan
  // only the first few: a data row can coincidentally match, but never as
  // well as the real header, and a header is never buried deep.
  let best = { score: 0, i: 0 };
  for (let i = 0; i < Math.min(10, grid.length); i += 1) {
    const cells = (grid[i] || []).filter((c) => c != null && String(c).trim() !== '');
    if (cells.length < 2) continue;
    const m = mapHeaders(cells.map(String));
    const score = Object.keys(m).length;
    if (score > best.score) best = { score, i };
  }
  if (!best.score) best = { score: 0, i: 0 };

  const groups = best.i > 0 ? (grid[best.i - 1] || []) : [];
  const raw = grid[best.i] || [];

  // Name each column, disambiguating repeats with the group heading above.
  const seen = new Map();
  const headers = raw.map((h, c) => {
    let name = h == null ? '' : String(h).trim();
    if (!name) return `__col${c}`;
    if (seen.has(slug(name))) {
      // walk left along the group row to find the heading that covers this
      let g = null;
      for (let k = c; k >= 0; k -= 1) {
        if (groups[k] != null && String(groups[k]).trim()) { g = String(groups[k]).trim(); break; }
      }
      if (g) name = `${g} ${name}`;
    }
    if (seen.has(slug(name))) name = `${name} ${c}`;
    seen.set(slug(name), true);
    return name;
  });

  const rows = [];
  for (let i = best.i + 1; i < grid.length; i += 1) {
    const r = grid[i] || [];
    if (!r.some((c) => c != null && String(c).trim() !== '')) continue;
    const o = {};
    headers.forEach((h, c) => { o[h] = r[c] === undefined ? null : r[c]; });
    rows.push(o);
  }
  return { headers, rows };
}

function mapHeaders(headers) {
  const bySlug = new Map();
  headers.forEach((h) => { if (h != null) bySlug.set(slug(h), h); });
  const mapping = {};
  for (const [field, aliases] of Object.entries(FIELD_ALIASES)) {
    for (const a of aliases) {
      if (bySlug.has(a)) { mapping[field] = bySlug.get(a); break; }
    }
  }
  return mapping;
}

function pick(row, mapping, field) {
  const col = mapping[field];
  if (!col) return null;
  const v = row[col];
  if (v === null || v === undefined || v === '') return null;
  return v;
}

function zip5(v) {
  const m = String(v == null ? '' : v).match(/(\d{5})/);
  return m ? m[1] : null;
}

function digits(v) {
  const d = String(v == null ? '' : v).replace(/\D/g, '');
  return d.length ? d : null;
}

function shareOf(v) {
  if (v === null || v === undefined || v === '') return null;
  let n = Number(v);
  if (!Number.isFinite(n)) return null;
  if (n > 1 && n <= 100) n = n / 100; // tolerate "85" meaning 85%
  if (n < 0 || n > 1) return null;
  return Math.round(n * 1000) / 1000;
}

function intOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[,\s]/g, ''));
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

function mostCommon(values) {
  const counts = new Map();
  for (const v of values) {
    const t = cleanText(v);
    if (!t || t === '0' || t.toLowerCase() === 'nan') continue;
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  if (!counts.size) return null;
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
}

/**
 * Read a workbook into plain grids — one array of rows per sheet, each row an
 * array of cell values.
 *
 * This used to be SheetJS, which has an open high-severity advisory
 * (prototype pollution and a ReDoS) with no fix published to npm, and it
 * parses files a manager uploads. exceljs reads the same formats and is
 * maintained. Only this function knows the difference: everything below it
 * works on grids.
 *
 * Cells are flattened to the primitive the rest of the importer expects. A
 * date arrives as a Date and goes out as a string, because nothing in a
 * provider list is a real date and a formatted one is what the old parser
 * gave us. A formula cell yields its cached result, which is what a person
 * reading the sheet would see.
 */
async function readWorkbook(filePath) {
  const wb = new ExcelJS.Workbook();

  // Which format, decided by the bytes rather than the name. The old reader
  // sniffed; this one has to be told, and the name is not available to tell
  // it: an upload is a multer temp file with no extension at all, so going
  // by the name sent every CSV through the xlsx parser and failed with
  // "is this a zip file?" — which it is not, and which says nothing useful
  // to a manager who uploaded a CSV.
  //
  // An .xlsx is a zip, so it starts with PK\x03\x04. Everything else we
  // accept is text.
  const head = Buffer.alloc(4);
  const fd = fs.openSync(filePath, 'r');
  try { fs.readSync(fd, head, 0, 4, 0); } finally { fs.closeSync(fd); }
  const isZip = head[0] === 0x50 && head[1] === 0x4b
    && (head[2] === 0x03 || head[2] === 0x05 || head[2] === 0x07);

  if (isZip) {
    await wb.xlsx.readFile(filePath);
  } else {
    await wb.csv.readFile(filePath);
  }

  const cell = (v) => {
    if (v == null) return null;
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if (typeof v === 'object') {
      // exceljs hands back objects for formulas, hyperlinks and rich text.
      if (v.result !== undefined) return cell(v.result);
      if (v.text !== undefined) return v.text;
      if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join('');
      if (v.hyperlink !== undefined) return v.hyperlink;
      if (v.error !== undefined) return null;
      return null;
    }
    return v;
  };

  const names = [];
  const grids = {};
  wb.eachSheet((ws) => {
    const grid = [];
    ws.eachRow({ includeEmpty: false }, (row) => {
      // row.values is 1-based with a hole at [0]; the rest of the importer
      // counts columns from zero.
      const vals = Array.isArray(row.values) ? row.values.slice(1) : [];
      const out = vals.map(cell);
      // blankrows: false, as the old reader was configured.
      if (out.some((v) => v !== null && String(v).trim() !== '')) grid.push(out);
    });
    names.push(ws.name);
    grids[ws.name] = grid;
  });
  return { names, grids };
}

/**
 * Parse a spreadsheet into site + provider records. No database access, so
 * the same function serves the dry-run preview and the committed import.
 */
/**
 * Apply the columns a person chose on the import screen over the ones guessed
 * from the headers. `chosen` is { field: header }; a header of '' means "this
 * file has no such column", which also stops a guess from being used.
 */
function applyChosen(auto, headers, chosen) {
  if (!chosen || typeof chosen !== 'object') return auto;
  const out = { ...auto };
  const have = new Set(headers);
  for (const [field, header] of Object.entries(chosen)) {
    if (!Object.prototype.hasOwnProperty.call(FIELD_ALIASES, field)) continue;
    if (header === '' || header === null) { delete out[field]; continue; }
    if (have.has(header)) out[field] = header;
  }
  // One column feeding two fields is always a mistake on the screen.
  return out;
}

// The fields a row cannot do without. The ID is not one of them: a list with
// no ID column gets one made from the name and the address.
const REQUIRED = ['name', 'address'];

/** An ID as the file wrote it: digits kept as digits, anything else tidied. */
function idOf(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  if (/^[\d\s().-]+$/.test(s)) return digits(s);
  return s.replace(/[^A-Za-z0-9_-]/g, '').toUpperCase().slice(0, 40);
}

/** A stable ID for a row with none: the same name at the same address. */
function madeId(name, addrKey) {
  const h = require('crypto').createHash('sha1')
    .update(`${String(name).toUpperCase()}|${addrKey}`).digest('hex').slice(0, 12);
  return `X${h.toUpperCase()}`;
}

async function parseWorkbook(filePath, originalName = '', opts = {}) {
  const chosen = opts && opts.mapping;
  const wb = await readWorkbook(filePath);
  if (!wb.names.length) throw new Error('The file has no readable sheet.');
  const warnings = [];

  // Every sheet that looks like a provider list is read, not just the first:
  // a therapy workbook keeps one sheet per line (IG, TPN, Asthma…), and a
  // provider on two lines must end up with both, not be dropped as a duplicate.
  // Sheets without the required columns — a read-me, a pivot — are skipped with
  // a note rather than failing the import.
  const sheets = [];
  const rejected = [];
  const unknownLines = new Set();
  for (const sheetName of wb.names) {
    const sheet = wb.grids[sheetName];
    if (!sheet) continue;
    const read = readSheet(sheet);
    const rows = read.rows;
    if (!rows.length) { rejected.push(`${sheetName}: no data rows`); continue; }

    const headers = read.headers;
    const mapping = applyChosen(mapHeaders(headers), headers, chosen);
    const missing = REQUIRED.filter((f) => !mapping[f]);
    if (missing.length) {
      rejected.push(`${sheetName}: no column for ${missing.join(', ')}`);
      continue;
    }
    if (!mapping.zip && !(mapping.lat && mapping.lng)) {
      rejected.push(`${sheetName}: no ZIP or lat/lng column`);
      continue;
    }

    const unmapped = headers.filter((h) => !Object.values(mapping).includes(h));
    if (unmapped.length) {
      warnings.push({
        kind: 'unmapped_columns',
        detail: (wb.names.length > 1 ? `${sheetName}: ` : '') + unmapped.slice(0, 20).join(', '),
      });
    }

    sheets.push({ name: sheetName, rows, mapping, therapy: therapyFromText(sheetName) });
  }

  if (!sheets.length) {
    // Report against the first sheet, which is what the person was looking at.
    const first = wb.names[0];
    const read = readSheet(wb.grids[first] || []);
    if (!read.rows.length) throw badFile('The first sheet has no data rows.');
    const mapping = applyChosen(mapHeaders(read.headers), read.headers, chosen);
    const missing = REQUIRED.filter((f) => !mapping[f]);
    if (missing.length) {
      // Name the column to add, not just the field we wanted. Some exports
      // leave Street Address off by default, so this is the error a real
      // export hits first, and "could not find address" sends
      // somebody hunting through a spreadsheet for a column that was never
      // exported.
      const EXPORT_COLUMN = {
        address: '"Street Address" (some exports leave it off by default — add it '
               + 'before exporting, or pick the column on the import screen)',
        name: '"Name"',
      };
      throw badFile(
        `This export is missing ${missing.length === 1 ? 'a column' : 'columns'} `
        + `the app needs: ${missing.map((f) => EXPORT_COLUMN[f] || f).join(', ')}. `
        + `The sheet has: ${read.headers.join(', ')}`
      );
    }
    throw badFile('Need either a ZIP column or lat/lng columns to place sites on the map.');
  }

  if (rejected.length) {
    warnings.push({ kind: 'skipped_sheet', detail: rejected.slice(0, 10).join('; ') });
  }
  const therapySheets = sheets.filter((s) => s.therapy);
  if (sheets.length > 1 && !therapySheets.length) {
    warnings.push({
      kind: 'no_therapy_sheets',
      detail: `${sheets.length} sheets read, none named after ${W().a_product} — ` +
              'relevance will be guessed from each provider\'s specialty',
    });
  }

  // ---- pass 1: rows -> providers keyed by normalized address --------------
  const siteRows = new Map();   // addrKey -> array of parsed rows
  const seenNpi = new Map();    // npi -> addrKey
  const recByNpi = new Map();   // npi -> the record, so later sheets add to it
  let skipped = 0;

  const eachRow = (sheet, fn) => sheet.rows.forEach((row, i) => fn(row, i, sheet));
  const allRows = [];
  for (const s of sheets) eachRow(s, (row, i, sheet) => allRows.push({ row, i, sheet }));

  allRows.forEach(({ row, i, sheet }) => {
    const mapping = sheet.mapping;
    const rawAddr = pick(row, mapping, 'address');
    const name = cleanText(pick(row, mapping, 'name'));
    const addrKey = normalizeAddress(rawAddr);
    const hasIdColumn = !!mapping.npi;
    const npi = hasIdColumn ? idOf(pick(row, mapping, 'npi'))
      : (name && addrKey ? madeId(name, addrKey) : '');

    if (!npi || !name || !addrKey) {
      skipped++;
      if (warnings.filter((w) => w.kind === 'skipped_row').length < 10) {
        warnings.push({
          kind: 'skipped_row',
          detail: `row ${i + 2}: missing ${!npi ? 'ID' : !name ? 'name' : 'address'}`,
        });
      }
      return;
    }
    // A ten-digit check only means something for an NPI column.
    if (hasIdColumn && /npi/i.test(mapping.npi) && /^\d+$/.test(npi) && npi.length !== 10) {
      warnings.push({ kind: 'odd_npi', detail: `row ${i + 2}: NPI "${npi}" is not 10 digits` });
    }
    const therapyRaw = cleanText(pick(row, mapping, 'therapy'));
    const therapyNamed = therapyFromText(therapyRaw) || sheet.therapy;
    if (therapyRaw && !therapyFromText(therapyRaw) && !unknownLines.has(therapyRaw)) {
      unknownLines.add(therapyRaw);
      warnings.push({
        kind: 'unknown_therapy',
        detail: `"${therapyRaw}" is not ${W().a_product} this app knows, so those rows `
          + `carry no line. Add it under Manage → Data → ${W().Products}, or tell me `
          + 'which of the existing lines it is.',
      });
    }
    const rowClaims = intOrNull(pick(row, mapping, 'claims'));
    const rowPatients = intOrNull(pick(row, mapping, 'patients'));
    const therapyHere = therapyNamed && therapyApplies(
      therapyNamed,
      cleanText(pick(row, mapping, 'specialty')),
      cleanText(pick(row, mapping, 'subspecialty')),
      rowClaims != null || rowPatients != null
    ) ? therapyNamed : null;
    const therapyRow = () => ({
      code: therapyHere,
      claims: rowClaims,
      patients: rowPatients,
      sendsTo: cleanText(pick(row, mapping, 'sendsTo')),
      sendShare: shareOf(pick(row, mapping, 'sendShare')),
      orgCategory: classifyOrg(cleanText(pick(row, mapping, 'sendsTo'))),
      source: sheet.name,
    });

    if (seenNpi.has(npi)) {
      const prior = recByNpi.get(npi);
      // The same prescriber on another therapy sheet is not a duplicate: add
      // that line to the record we already have. Most of the pulmonology list
      // is also on the asthma list, and dropping those rows loses a therapy.
      if (prior && therapyHere && !prior.therapies.some((t) => t.code === therapyHere)) {
        prior.therapies.push(therapyRow());
        return;
      }
      if (seenNpi.get(npi) !== addrKey
          && warnings.filter((w) => w.kind === 'duplicate_npi').length < 10) {
        warnings.push({
          kind: 'duplicate_npi',
          detail: `NPI ${npi} (${name}) appears at more than one address; kept ${seenNpi.get(npi)}`,
        });
      }
      return;
    }
    seenNpi.set(npi, addrKey);

    const specialty = cleanText(pick(row, mapping, 'specialty'));
    const subspecialty = cleanText(pick(row, mapping, 'subspecialty'));
    const sendsTo = cleanText(pick(row, mapping, 'sendsTo'));

    const rec = {
      npi,
      name,
      credential: cleanText(pick(row, mapping, 'credential')),
      specialty,
      subspecialty,
      isIg: isIgRelevant(specialty, subspecialty),
      // Which lines this provider is on. A therapy sheet says so outright; a
      // single mixed list falls back to guessing from the specialty, which is
      // what the IG-only flag used to do on its own.
      therapies: therapyHere ? [therapyRow()] : [],
      sendsTo,
      sendShare: shareOf(pick(row, mapping, 'sendShare')),
      orgCategory: classifyOrg(sendsTo),
      _account: cleanText(pick(row, mapping, 'account')),
      _facility: cleanText(pick(row, mapping, 'facility')),
      _city: cleanText(pick(row, mapping, 'city')),
      _state: cleanText(pick(row, mapping, 'state')),
      _zip: zip5(pick(row, mapping, 'zip')),
      _phone: digits(pick(row, mapping, 'phone')),
      _lat: Number(pick(row, mapping, 'lat')) || null,
      _lng: Number(pick(row, mapping, 'lng')) || null,
      _rawAddr: cleanText(rawAddr),
    };

    recByNpi.set(npi, rec);
    if (!siteRows.has(addrKey)) siteRows.set(addrKey, []);
    siteRows.get(addrKey).push(rec);
  });

  // ---- pass 2: roll each address up into a site ---------------------------
  const sites = [];
  const zipInfo = new Map();

  for (const [addrKey, group] of siteRows) {
    const account = mostCommon(group.map((g) => g._account));
    const facility = mostCommon(group.map((g) => g._facility));
    let name, nameSource;
    if (account) { name = account; nameSource = 'account'; }
    else if (facility) { name = facility; nameSource = 'facility'; }
    else { name = titleCase(addrKey); nameSource = 'address'; }

    const zip = mostCommon(group.map((g) => g._zip));
    const city = mostCommon(group.map((g) => g._city));
    const state = mostCommon(group.map((g) => g._state)) || 'OH';
    const phone = mostCommon(group.map((g) => g._phone));

    // explicit coordinates win; otherwise fall back to the ZIP centroid
    let lat = null, lng = null, geoSource = 'zip_centroid';
    const withCoords = group.find((g) => g._lat && g._lng);
    if (withCoords) {
      lat = withCoords._lat; lng = withCoords._lng; geoSource = 'geocoded';
    } else if (zip && ZIP_CENTROIDS[zip]) {
      [lat, lng] = ZIP_CENTROIDS[zip];
    } else {
      warnings.push({ kind: 'no_location', detail: `${addrKey}: no usable ZIP or coordinates` });
    }

    const igProviders = group.filter((g) => g.isIg);
    const relevant = igProviders.length ? igProviders : group;
    const nSplit = relevant.filter((g) => g.sendShare !== null && g.sendShare < 1).length;

    const catCounts = new Map();
    for (const g of relevant) catCounts.set(g.orgCategory, (catCounts.get(g.orgCategory) || 0) + 1);
    const domCategory = catCounts.size
      ? [...catCounts.entries()].sort((a, b) => b[1] - a[1])[0][0]
      : 'unknown';

    const orgCounts = new Map();
    for (const g of relevant) {
      if (g.sendsTo) orgCounts.set(g.sendsTo, (orgCounts.get(g.sendsTo) || 0) + 1);
    }
    const topOrgs = [...orgCounts.entries()]
      .sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([org, n]) => ({ org, n }));

    const specCounts = new Map();
    for (const g of group) {
      const s = g.subspecialty || g.specialty;
      if (s) specCounts.set(s, (specCounts.get(s) || 0) + 1);
    }
    const specialties = [...specCounts.entries()]
      .sort((a, b) => b[1] - a[1]).map(([s, n]) => ({ name: s, n }));

    // What this address is worth on each line: how many of its prescribers are
    // on it, the volume behind them, and how many already split that business.
    const therapyMix = {};
    for (const g of group) {
      for (const t of g.therapies) {
        if (!t.code) continue;
        const m = therapyMix[t.code] || (therapyMix[t.code] = {
          providers: 0, claims: null, patients: null, split: 0,
        });
        m.providers += 1;
        if (t.claims != null) m.claims = (m.claims || 0) + t.claims;
        if (t.patients != null) m.patients = (m.patients || 0) + t.patients;
        if (t.sendShare !== null && t.sendShare < 1) m.split += 1;
      }
    }
    // A list with no product line column still knows about the primary line
    // (the first active one), guessed from specialty — otherwise such an
    // import would have no line at all.
    if (!Object.keys(therapyMix).length && igProviders.length && lines.primary()) {
      therapyMix[lines.primary()] = {
        providers: igProviders.length, claims: null, patients: null, split: nSplit,
      };
    }

    // Tier is about how much there is to win here, so it counts prescribers on
    // every line we provide — not IG alone. With an IG-only list this is the
    // same number it always was.
    const relevantAcrossLines = Object.values(therapyMix)
      .reduce((n, m) => n + Number(m.providers || 0), 0);
    const tier = tierFor(relevantAcrossLines || igProviders.length);

    // cities labelled inconsistently for one building is a real data problem
    const cityVariants = [...new Set(group.map((g) => g._city).filter(Boolean))];
    if (cityVariants.length > 1) {
      warnings.push({
        kind: 'city_mismatch',
        detail: `${addrKey}: listed under ${cityVariants.join(' / ')} — using "${city}"`,
      });
    }

    if (zip) {
      if (!zipInfo.has(zip)) {
        const c = ZIP_CENTROIDS[zip];
        zipInfo.set(zip, {
          lat: c ? c[0] : lat, lng: c ? c[1] : lng,
          city: city ? titleCase(city) : 'Zone', count: 0,
        });
      }
      zipInfo.get(zip).count += 1;
    }

    sites.push({
      addrKey,
      name,
      nameSource,
      nameVerified: nameSource === 'account',
      addr: titleCase(addrKey),
      city: city ? titleCase(city) : null,
      state,
      zip,
      phone,
      lat, lng, geoSource,
      tier,
      cadenceDays: CADENCE[tier],
      nProviders: group.length,
      nIg: igProviders.length,
      nSplit,
      domCategory,
      topOrgs,
      specialties,
      therapyMix,
      providers: group.map((g) => ({
        npi: g.npi, name: g.name, credential: g.credential,
        specialty: g.specialty, subspecialty: g.subspecialty,
        isIg: g.isIg, sendsTo: g.sendsTo, sendShare: g.sendShare,
        orgCategory: g.orgCategory,
        therapies: g.therapies,
      })),
    });
  }

  const zoneOfZip = assignZones(zipInfo);
  for (const s of sites) s.zone = (s.zip && zoneOfZip.get(s.zip)) || 'Unzoned';

  // near-duplicate street names usually mean a typo in the source, e.g.
  // "3333 BURNETT AVE" alongside "3333 BURNET AVE". Flag, never auto-merge:
  // a wrong merge silently sends the rep to the wrong building.
  const byNum = new Map();
  for (const s of sites) {
    const num = s.addrKey.split(' ')[0];
    if (!byNum.has(num)) byNum.set(num, []);
    byNum.get(num).push(s.addrKey);
  }
  for (const [num, keys] of byNum) {
    if (keys.length < 2) continue;
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        if (nearIdentical(keys[i], keys[j])) {
          warnings.push({
            kind: 'possible_duplicate',
            detail: `"${keys[i]}" and "${keys[j]}" differ by one character — likely the same building, kept separate`,
          });
        }
      }
    }
    void num;
  }

  const therapiesSeen = [...new Set(
    sites.flatMap((s) => Object.keys(s.therapyMix))
  )].sort();

  // Last, because it appends to `warnings`: a column that is present but empty
  // is reported alongside the duplicate-address and city-mismatch notes the
  // import screen already shows.
  const audit = buildAudit(sheets, allRows, sites, warnings);

  return {
    audit,
    filename: originalName || path.basename(filePath),
    // the first readable sheet, for the single-sheet case people still expect
    sheetName: sheets[0].name,
    sheets: sheets.map((s) => ({
      name: s.name, therapy: s.therapy, rows: s.rows.length,
    })),
    therapies: therapiesSeen,
    mapping: sheets[0].mapping,
    rowCount: sheets.reduce((t, s) => t + s.rows.length, 0),
    skipped,
    sites: sites.sort((a, b) => b.nIg - a.nIg || a.name.localeCompare(b.name)),
    warnings,
  };
}

/**
 * What was actually in the file, as opposed to how many rows went in.
 *
 * The row count is a reassuring number that says nothing about whether the
 * import is any good. This answers the questions somebody would otherwise have
 * to go and work out by hand, weeks later, with a SQL client:
 *
 *   - which columns did the file have, and which of them did the app use
 *   - which columns were ignored, and are any of them obviously meant to be
 *     one we wanted under a name we do not recognise
 *   - for each column that matters, how many rows actually carried a value
 *
 * The third is the one that earns its keep. A missing column is at least
 * visible in the matched list; a column that is present and entirely empty is
 * invisible, and silently switches off whatever depends on it.
 */
function buildAudit(sheets, allRows, sites, warnings) {
  const watched = Object.keys(FIELDS_WATCHED);

  // Non-empty counts per field, over every row of every sheet that was read.
  const filled = Object.fromEntries(watched.map((f) => [f, 0]));
  for (const { row, sheet } of allRows) {
    for (const f of watched) {
      if (!sheet.mapping[f]) continue;
      const v = pick(row, sheet.mapping, f);
      if (v === null || v === undefined) continue;
      if (typeof v === 'string' && !v.trim()) continue;
      filled[f] += 1;
    }
  }

  const totalRows = allRows.length;
  const anyMapping = (f) => sheets.some((s) => s.mapping[f]);
  const columnFor = (f) => {
    const hit = sheets.find((s) => s.mapping[f]);
    return hit ? hit.mapping[f] : null;
  };

  const fields = {};
  for (const f of watched) {
    const mapped = anyMapping(f);
    fields[f] = {
      mapped,
      column: columnFor(f),
      filled: filled[f],
      pct: totalRows ? Math.round((filled[f] / totalRows) * 100) : 0,
      matters: FIELDS_WATCHED[f],
    };
  }

  // Columns the file had that nothing claimed. Worth seeing in full: a column
  // we wanted under a name not in the alias list shows up here, and that is
  // the fix — add the alias — rather than a mystery.
  const ignored = [];
  for (const s of sheets) {
    const used = new Set(Object.values(s.mapping));
    for (const h of Object.keys(s.rows[0] || {})) if (!used.has(h)) ignored.push(h);
  }

  // What each practice ended up being called, by where the name came from.
  // All-of-one-kind is a signal: 785 practices named after a prescriber means
  // the file had no practice-name column, whatever the row count said.
  const nameSources = {};
  for (const s of sites) nameSources[s.nameSource] = (nameSources[s.nameSource] || 0) + 1;

  // --- and now say so, loudly, where it changes the result -----------------
  // These go into the same warnings list the import screen already shows, so
  // the manager sees them before committing rather than after.
  const volume = fields.claims.filled + fields.patients.filled;
  if (!fields.claims.mapped && !fields.patients.mapped) {
    warnings.push({
      kind: 'no_volume_column',
      detail: `No claim or patient counts in this file. Every ${W().contact} will `
            + 'import with no volume, which leaves the opportunity score at zero '
            + 'for all of them — the list will rank on tier and staleness only. '
            + 'Add a claim or volume column to the export and import again.',
    });
  } else if (!volume) {
    warnings.push({
      kind: 'empty_volume_column',
      detail: `A volume column was found (${fields.claims.column || fields.patients.column}) `
            + 'but not one row has a number in it. The opportunity score will be '
            + `zero for every ${W().contact} in this file.`,
    });
  }

  if (!fields.sendsTo.mapped) {
    warnings.push({
      kind: 'no_destination_column',
      detail: `No column saying who currently gets the ${W().referral}. Nothing in this `
            + 'file can be judged winnable or not — add a column naming where '
            + 'each one currently goes.',
    });
  // Half, not a token few per cent: the Anti-Infectives book names a current
  // supplier on 32% of its rows, and two thirds of a file importing as
  // "unknown" is the thing worth saying out loud.
  } else if (totalRows && fields.sendsTo.pct < 50) {
    warnings.push({
      kind: 'sparse_destination_column',
      detail: `Only ${fields.sendsTo.filled} of ${totalRows} rows name who currently `
            + `gets the ${W().referral} (${fields.sendsTo.pct}%). The rest import as `
            + `"unknown", which scores lower than ${W().a_office} we know is winnable.`,
    });
  }

  if (!fields.account.mapped) {
    warnings.push({
      kind: 'no_practice_name_column',
      detail: `No ${W().office} or group name column, so every site is named after one `
            + `of its ${W().contacts}. The rep will see a doctor's name where the `
            + 'name of the building should be.',
    });
  }

  return {
    rows: totalRows,
    sites: sites.length,
    sheets: sheets.map((s) => ({
      name: s.name,
      therapy: s.therapy,
      rows: s.rows.length,
      // Every column this sheet had, in the order the file had them.
      headers: Object.keys(s.rows[0] || {}),
      mapped: s.mapping,
    })),
    fields,
    ignored_columns: [...new Set(ignored)],
    name_sources: nameSources,
  };
}

// edit distance <= 1 on the street portion
function nearIdentical(a, b) {
  if (a === b) return false;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length === b.length) { i++; j++; }
    else if (a.length > b.length) i++;
    else j++;
  }
  if (i < a.length || j < b.length) edits++;
  return edits <= 1;
}

module.exports = {
  parseWorkbook, mapHeaders, applyChosen, readWorkbook, readSheet, FIELD_ALIASES, FIELDS_WATCHED, ZIP_CENTROIDS,
  nearIdentical, buildAudit,
};

const request = require('supertest');
const app = require('../src/app');
const emailIngestionService = require('../src/services/emailIngestionService');
const geminiService = require('../src/services/geminiService');
const rfqIngestionService = require('../src/services/rfqIngestionService');
const {
  EMAIL_INGESTION_STATUS,
  EMAIL_INGESTION_MESSAGES,
  EXTRACTION_REASON_MESSAGES,
} = require('../src/config/constants');
const { authHeader } = require('./testHelpers');
const fixtures = require('./fixtures/sampleRequisitionEmail');
const taxonomyFixture = require('./fixtures/categoryTaxonomy');

// ==============================================================================
// EMAIL-TO-RFQ INGESTION
// ==============================================================================
// Exercised against real RFC822 text rather than a hand-built object graph, so the
// wire format an exported `.eml` actually contains is what gets parsed: folded
// headers, encoded-words, quoted-printable bodies, multipart boundaries and base64
// attachment parts.
//
// The pipeline's job is to produce the same extractor input a web-portal upload
// would, and to record provenance read from the message rather than from the
// request body.
// ==============================================================================

const b64 = fixtures.toBase64;

describe('emailIngestionService file recognition', () => {
  test.each([
    ['requisition.eml', true],
    ['REQUISITION.EML', true],
    ['  spaced.eml  ', true],
    ['requisition.msg', false],
    ['boq.xlsx', false],
    ['drawing.pdf', false],
    ['', false],
    [undefined, false],
  ])('isEmailFileName(%p) is %p', (name, expected) => {
    expect(emailIngestionService.isEmailFileName(name)).toBe(expected);
  });

  test.each([
    ['message.msg', true],
    ['MESSAGE.MSG', true],
    ['message.eml', false],
    [undefined, false],
  ])('isOutlookMsgFileName(%p) is %p', (name, expected) => {
    expect(emailIngestionService.isOutlookMsgFileName(name)).toBe(expected);
  });
});

describe('emailIngestionService.stripQuotedReplies', () => {
  // A forwarded requisition carries the whole thread beneath it. Extracting from
  // that pulls items out of superseded revisions of the same enquiry.
  test.each([
    ['-----Original Message-----', 'Original Message separator'],
    ['-----Forwarded message-----', 'Forwarded message separator'],
    ['______________', 'Outlook horizontal rule'],
    ['On Tue, 2 Sep 2026 at 10:04, Site Eng wrote:', 'inline attribution line'],
    ['> quoted line', 'angle-bracket quoting'],
  ])('cuts the body at a %s', (marker) => {
    const body = ['Please quote item A - 4 Nos', marker, 'Superseded item B - 99 Nos'].join('\n');
    const result = emailIngestionService.stripQuotedReplies(body);
    expect(result).toContain('item A');
    expect(result).not.toContain('Superseded');
  });

  test('leaves a body with no quoted chain intact', () => {
    expect(emailIngestionService.stripQuotedReplies('Item A - 1 No')).toBe('Item A - 1 No');
  });

  test('tolerates an absent body', () => {
    expect(emailIngestionService.stripQuotedReplies(undefined)).toBe('');
  });
});

describe('emailIngestionService.flattenHtmlBody', () => {
  // Cell boundaries are the point: a BOQ arrives as a table and the quantity is
  // what gets lost when the cells run together.
  test('keeps table cells separated and rows on their own lines', () => {
    const flattened = emailIngestionService.flattenHtmlBody(
      '<table><tr><td>ACB 630A</td><td>3 Nos</td></tr><tr><td>MCCB 250A</td><td>10 Nos</td></tr></table>'
    );
    expect(flattened).toContain('ACB 630A | 3 Nos');
    expect(flattened).toContain('MCCB 250A | 10 Nos');
  });

  test('decodes entities and drops script and style blocks', () => {
    const flattened = emailIngestionService.flattenHtmlBody(
      '<style>td{color:red}</style><script>alert(1)</script><p>Steel &amp; Pipes &lt;spec&gt; &quot;A&quot; &#39;B&#39;&nbsp;end</p>'
    );
    expect(flattened).toBe('Steel & Pipes <spec> "A" \'B\' end');
    expect(flattened).not.toContain('alert');
    expect(flattened).not.toContain('color:red');
  });

  test('tolerates an absent body', () => {
    expect(emailIngestionService.flattenHtmlBody(undefined)).toBe('');
  });

  test('preserves all 5 rows, literal < 1% operator, and trailing Remarks block below table', () => {
    const html = [
      '<p>Dear Procurement Team,</p>',
      '<table>',
      '<tr><th>S.No</th><th>Item Description</th><th>Division / Category</th><th>Specification</th><th>Quantity</th><th>Unit</th></tr>',
      '<tr><td>1</td><td>Grinding Materials</td><td>Engineering Spares - Mechanical</td><td>Aluminum oxide grinding discs</td><td>25</td><td>Nos</td></tr>',
      '<tr><td>2</td><td>Powder Coating Machines</td><td>CAPEX - Equipment &amp; Machinery</td><td>Portable electrostatic powder coating machine</td><td>50</td><td>Nos</td></tr>',
      '<tr><td>3</td><td>Appliances Services</td><td>New Category-Service</td><td>Preventive maintenance and servicing</td><td>100</td><td>Units</td></tr>',
      '<tr><td>4</td><td>Ash</td><td>Raw Material</td><td>Industrial processed fly ash, Class F, fine mesh, moisture content &lt; 1%, bulk packed</td><td>200</td><td>Kg</td></tr>',
      '<tr><td>5</td><td>Back filing</td><td>Civil Works</td><td>Backfilling work with compacted murrum</td><td>500</td><td>Nos</td></tr>',
      '</table>',
      '<p><b>Remarks:</b> All five items must be supplied on or before 2027-01-21, payment terms Net 30 Days.</p>',
      '<p>Regards,</p>',
    ].join('\n');

    const flattened = emailIngestionService.flattenHtmlBody(html);
    expect(flattened).toContain('1 | Grinding Materials | Engineering Spares - Mechanical | Aluminum oxide grinding discs | 25 | Nos');
    expect(flattened).toContain('2 | Powder Coating Machines | CAPEX - Equipment & Machinery | Portable electrostatic powder coating machine | 50 | Nos');
    expect(flattened).toContain('3 | Appliances Services | New Category-Service | Preventive maintenance and servicing | 100 | Units');
    expect(flattened).toContain('4 | Ash | Raw Material | Industrial processed fly ash, Class F, fine mesh, moisture content < 1%, bulk packed | 200 | Kg');
    expect(flattened).toContain('5 | Back filing | Civil Works | Backfilling work with compacted murrum | 500 | Nos');
    expect(flattened).toMatch(/\n\s*Remarks:\s*All five items must be supplied on or before 2027-01-21, payment terms Net 30 Days\./);
  });

  test('preserves &lt;, literal < operators in non-table text, and $& / $100 in table cells', () => {
    const html = [
      '<table><tr><td>Price Note</td><td>$&amp; literal $100 USD $$</td></tr></table>',
      '<p><b>Remarks:</b> Lead time &lt; 30 days and moisture < 1% required.</p>',
    ].join('');

    const flattened = emailIngestionService.flattenHtmlBody(html);
    expect(flattened).toContain('Price Note | $& literal $100 USD $$');
    expect(flattened).toContain('Remarks: Lead time < 30 days and moisture < 1% required.');
  });
});

describe('emailIngestionService.resolveBodyText', () => {
  test('prefers the authored text part when the HTML holds no table', () => {
    expect(
      emailIngestionService.resolveBodyText({ text: 'authored text', html: '<p>markup</p>' })
    ).toBe('authored text');
  });

  // mailparser synthesises `text` from HTML when there is no text part, but its
  // conversion collapses table cells — so a table in the HTML has to win.
  test('prefers the HTML when it contains a table', () => {
    const resolved = emailIngestionService.resolveBodyText({
      text: 'ACB 630A3 Nos',
      html: '<table><tr><td>ACB 630A</td><td>3 Nos</td></tr></table>',
    });
    expect(resolved).toContain('ACB 630A | 3 Nos');
  });

  test('falls back to the HTML when there is no text part', () => {
    expect(emailIngestionService.resolveBodyText({ html: '<p>only markup</p>' })).toBe('only markup');
  });

  test('returns an empty string when the message has neither part', () => {
    expect(emailIngestionService.resolveBodyText({})).toBe('');
  });
});

describe('emailIngestionService.classifyAttachment', () => {
  test.each([
    ['text/csv', 'text'],
    ['text/plain', 'text'],
    ['TEXT/CSV', 'text'],
    ['application/pdf', 'inline'],
    ['image/png', 'inline'],
    ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'manual'],
    ['application/zip', 'manual'],
    [undefined, 'manual'],
  ])('classifies %p as %p', (contentType, expected) => {
    expect(emailIngestionService.classifyAttachment({ contentType })).toBe(expected);
  });
});

describe('emailIngestionService.parseEmailMessage', () => {
  test('reads headers, decodes the encoded-word display name and strips the thread', async () => {
    const message = await emailIngestionService.parseEmailMessage(
      Buffer.from(fixtures.PLAIN_REQUISITION_EML, 'utf8')
    );

    expect(message.messageId).toBe('<REQ-2026-0914.project.procurement@lt-heavy.com>');
    expect(message.fromAddress).toBe('project.procurement@lt-heavy.com');
    expect(message.fromName).toBe('Rajesh Iyer');
    expect(message.toAddress).toBe('rfq@procucev.com');
    expect(message.subject).toContain('Centrifugal Pumps');
    expect(message.sentAt).toBe('2026-09-07T03:44:22.000Z');
    expect(message.bodyText).toContain('Centrifugal Pump, 150 m3/hr');
    expect(message.bodyText).not.toContain('DO NOT QUOTE');
  });

  test('describes each attachment with the role it can play in extraction', async () => {
    const message = await emailIngestionService.parseEmailMessage(
      Buffer.from(fixtures.multipartWithAttachments({ includeCsv: true }), 'utf8')
    );

    expect(message.attachments.map((a) => [a.fileName, a.role])).toEqual([
      ['requisition.pdf', 'inline'],
      ['items.csv', 'text'],
      ['boq.xlsx', 'manual'],
    ]);
    expect(message.attachments[0].size).toBeGreaterThan(0);
  });

  test('falls back to the address local part when no display name is given', async () => {
    const message = await emailIngestionService.parseEmailMessage(
      Buffer.from(fixtures.HTML_TABLE_EML, 'utf8')
    );
    expect(message.fromName).toBe('Procurement Desk');

    const bare = await emailIngestionService.parseEmailMessage(
      Buffer.from(fixtures.EMPTY_BODY_EML, 'utf8')
    );
    expect(bare.fromName).toBe('someone');
    expect(bare.sentAt).toBeNull();
  });
});

describe('emailIngestionService.prepareEmailForExtraction', () => {
  test('produces document text carrying the subject, sender and body', async () => {
    const prepared = await emailIngestionService.prepareEmailForExtraction({
      fileName: 'requisition.eml',
      content: b64(fixtures.PLAIN_REQUISITION_EML),
    });

    expect(prepared.status).toBe(EMAIL_INGESTION_STATUS.READY);
    expect(prepared.extractionInput.fileName).toBe('requisition.eml');
    expect(prepared.extractionInput.documentText).toContain('SUBJECT: Urgent Requisition');
    expect(prepared.extractionInput.documentText).toContain('FROM: Rajesh Iyer');
    expect(prepared.extractionInput.documentText).toContain('Gate Valve, 200mm');
    expect(prepared.extractionInput.inlineData).toBeUndefined();
    expect(prepared.unreadableAttachments).toEqual([]);
  });

  test('passes the first natively readable attachment through as inline data', async () => {
    const prepared = await emailIngestionService.prepareEmailForExtraction({
      fileName: 'note.eml',
      content: b64(fixtures.multipartWithAttachments({ includeCsv: true })),
    });

    expect(prepared.status).toBe(EMAIL_INGESTION_STATUS.READY);
    expect(prepared.extractionInput.mimeType).toBe('application/pdf');
    expect(Buffer.from(prepared.extractionInput.inlineData, 'base64').toString('utf8')).toContain(
      '%PDF-1.4'
    );
    // A CSV is decoded and appended rather than sent as inline data.
    expect(prepared.extractionInput.documentText).toContain('TMT Bar 12mm');
  });

  // Reported rather than silently dropped, so the buyer is not left wondering why
  // the line-item list is short.
  test('names a workbook attachment it will not parse', async () => {
    const prepared = await emailIngestionService.prepareEmailForExtraction({
      fileName: 'note.eml',
      content: b64(fixtures.multipartWithAttachments({})),
    });
    expect(prepared.unreadableAttachments).toEqual(['boq.xlsx']);
  });

  test.each([
    ['an Outlook .msg', 'message.msg', 'AAAA', EMAIL_INGESTION_STATUS.OUTLOOK_MSG_UNSUPPORTED],
    ['a non-email file', 'boq.xlsx', 'AAAA', EMAIL_INGESTION_STATUS.NOT_AN_EMAIL],
    ['an empty upload', 'requisition.eml', '', EMAIL_INGESTION_STATUS.NO_CONTENT],
  ])('refuses %s', async (_label, fileName, content, expected) => {
    const prepared = await emailIngestionService.prepareEmailForExtraction({ fileName, content });
    expect(prepared.status).toBe(expected);
  });

  // Headers alone cannot yield line items, and documentText always carries the
  // subject and sender, so emptiness of that string is not the right test.
  test('refuses a message with no body and no usable attachment', async () => {
    const prepared = await emailIngestionService.prepareEmailForExtraction({
      fileName: 'requisition.eml',
      content: b64(fixtures.EMPTY_BODY_EML),
    });
    expect(prepared.status).toBe(EMAIL_INGESTION_STATUS.NO_CONTENT);
  });

  test('refuses a message beyond the size ceiling', async () => {
    const oversized = `${fixtures.PLAIN_REQUISITION_EML}\r\n${'x'.repeat(16 * 1024 * 1024)}`;
    const prepared = await emailIngestionService.prepareEmailForExtraction({
      fileName: 'requisition.eml',
      content: b64(oversized),
    });
    expect(prepared.status).toBe(EMAIL_INGESTION_STATUS.TOO_LARGE);
  });

  test('reports an unparseable message rather than throwing', async () => {
    jest
      .spyOn(emailIngestionService, 'parseEmailMessage')
      .mockRejectedValueOnce(new Error('boundary not closed'));

    const prepared = await emailIngestionService.prepareEmailForExtraction({
      fileName: 'requisition.eml',
      content: b64(fixtures.PLAIN_REQUISITION_EML),
    });

    expect(prepared.status).toBe(EMAIL_INGESTION_STATUS.UNREADABLE);
    jest.restoreAllMocks();
  });

  // Content can come from an attachment alone: a bare covering note with a CSV
  // still has line items to extract even though the body itself carries none.
  test('accepts a message whose only content is a text attachment', async () => {
    jest.spyOn(emailIngestionService, 'parseEmailMessage').mockResolvedValueOnce({
      messageId: '<csv-only@buyer.example.com>',
      subject: 'BOQ attached',
      fromAddress: 'buyer@example.com',
      fromName: 'Buyer',
      toAddress: 'client@procucev.com',
      sentAt: null,
      bodyText: '',
      attachments: [
        {
          fileName: 'items.csv',
          contentType: 'text/csv',
          size: 20,
          role: 'text',
          content: Buffer.from('Item,Qty\nAngle 50x50,10\n'),
        },
      ],
    });

    const prepared = await emailIngestionService.prepareEmailForExtraction({
      fileName: 'note.eml',
      content: b64(fixtures.PLAIN_REQUISITION_EML),
    });

    expect(prepared.status).toBe(EMAIL_INGESTION_STATUS.READY);
    expect(prepared.extractionInput.documentText).toContain('Angle 50x50');
    expect(prepared.extractionInput.inlineData).toBeUndefined();
    jest.restoreAllMocks();
  });

  // A malformed base64 body decodes to bytes that are not a message at all.
  test('refuses content that does not decode to a message', async () => {
    const prepared = await emailIngestionService.prepareEmailForExtraction({
      fileName: 'requisition.eml',
      content: '!!!!not base64 at all!!!!',
    });
    expect([EMAIL_INGESTION_STATUS.NO_CONTENT, EMAIL_INGESTION_STATUS.UNREADABLE]).toContain(
      prepared.status
    );
  });

  test('drops an empty text attachment rather than adding a blank section', async () => {
    jest.spyOn(emailIngestionService, 'parseEmailMessage').mockResolvedValueOnce({
      messageId: '',
      subject: 'Req',
      fromAddress: 'buyer@example.com',
      fromName: '',
      toAddress: '',
      sentAt: null,
      bodyText: 'Please quote the attached.',
      attachments: [
        { fileName: 'blank.csv', contentType: 'text/csv', size: 0, role: 'text', content: Buffer.from('   ') },
      ],
    });

    const prepared = await emailIngestionService.prepareEmailForExtraction({
      fileName: 'note.eml',
      content: b64(fixtures.PLAIN_REQUISITION_EML),
    });

    expect(prepared.status).toBe(EMAIL_INGESTION_STATUS.READY);
    expect(prepared.extractionInput.documentText).not.toContain('ATTACHMENT: blank.csv');
    jest.restoreAllMocks();
  });
});

describe('emailIngestionService.buildDocumentText', () => {
  // A message with no From header at all still has to produce usable text.
  test('omits header lines the message does not carry', () => {
    const text = emailIngestionService.buildDocumentText({
      subject: '',
      fromAddress: '',
      fromName: '',
      sentAt: null,
      bodyText: 'Pump - 4 Nos',
      attachments: [],
    });
    expect(text).toBe('BODY:\nPump - 4 Nos');
  });

  test('uses the bare address when no display name was parsed', () => {
    const text = emailIngestionService.buildDocumentText({
      subject: 'Req',
      fromAddress: 'buyer@example.com',
      fromName: '',
      sentAt: '2026-09-07T03:44:22.000Z',
      bodyText: 'Pump - 4 Nos',
      attachments: [],
    });
    expect(text).toContain('FROM: buyer@example.com');
    expect(text).not.toContain('<');
  });
});

describe('emailIngestionService.extractCcAddresses and resolveBodyText edge cases', () => {
  test('extractCcAddresses handles null, value array with edge cases, text fallback and empty objects', () => {
    expect(emailIngestionService.extractCcAddresses(null)).toEqual([]);
    expect(emailIngestionService.extractCcAddresses(undefined)).toEqual([]);
    expect(emailIngestionService.extractCcAddresses({})).toEqual([]);
    expect(
      emailIngestionService.extractCcAddresses({
        value: [
          { address: ' Buyer@example.com ' },
          { address: null },
          null,
          { address: '' },
          { address: 'cc2@example.com' },
        ],
      })
    ).toEqual(['buyer@example.com', 'cc2@example.com']);
    expect(
      emailIngestionService.extractCcAddresses({
        text: 'Buyer@Example.com, Manager@example.com, ,',
      })
    ).toEqual(['buyer@example.com', 'manager@example.com']);

    expect(
      emailIngestionService.extractCcAddresses([
        ' Direct@Example.com ',
        { address: 'ObjAddr@example.com ' },
        { value: 'ObjVal@example.com' },
        null,
        123,
      ])
    ).toEqual(['direct@example.com', 'objaddr@example.com', 'objval@example.com']);

    expect(
      emailIngestionService.extractCcAddresses('single@example.com, another@example.com, ,')
    ).toEqual(['single@example.com', 'another@example.com']);
  });

  test('decodeAndNormalizeEmailSubject covers latin1 charsets and unhandled encoding token', () => {
    expect(
      emailIngestionService.decodeAndNormalizeEmailSubject('=?iso-8859-1?Q?CAF=C9?=')
    ).toBe('CAFÉ');
    expect(
      emailIngestionService.decodeAndNormalizeEmailSubject('=?iso-8859-1?B?Q0FGw4k=?=')
    ).toBeTruthy();
    expect(
      emailIngestionService.decodeAndNormalizeEmailSubject('=?utf-8?X?raw?=')
    ).toBe('=?utf-8?X?raw?=');
  });

  test('resolveBodyText returns empty string when text is not a string and html is missing', () => {
    expect(emailIngestionService.resolveBodyText({})).toBe('');
    expect(emailIngestionService.resolveBodyText({ text: null })).toBe('');
  });

  test('covers headerText, referencesText, and detectAutomatedMessage branches', () => {
    // Subject truncation > 200 chars and resolveEmailRfqTitle
    const longSubj = 'A'.repeat(250);
    const norm = emailIngestionService.decodeAndNormalizeEmailSubject(longSubj);
    expect(norm.length).toBe(200);
    expect(norm.endsWith('…')).toBe(true);
    expect(emailIngestionService.decodeAndNormalizeEmailSubject(null)).toBe('');
    expect(emailIngestionService.decodeAndNormalizeEmailSubject(undefined)).toBe('');
    expect(emailIngestionService.resolveEmailRfqTitle('', 'Fallback Title')).toBe('Fallback Title');
    expect(emailIngestionService.resolveEmailRfqTitle('Custom Subject', 'Fallback')).toBe('Custom Subject');

    // decodeHtmlEntities with hex and dec entities
    expect(emailIngestionService.decodeHtmlEntities(null)).toBe('');
    expect(emailIngestionService.decodeHtmlEntities('&#65;&#x42;&apos;')).toBe("AB'");

    // decodeRfc2047 edge cases
    expect(emailIngestionService.decodeRfc2047(null)).toBe('');
    expect(emailIngestionService.decodeRfc2047('=?utf-8?Z?unsupported?=')).toContain('=?utf-8?Z?unsupported?=');

    // decodeQuotedPrintable and decodeBase64 charsets
    expect(emailIngestionService.decodeQuotedPrintable('item_one', 'iso-8859-1')).toBe('item one');
    expect(emailIngestionService.decodeBase64('aGVsbG8=', 'windows-1252')).toBe('hello');

    // detectAutomatedMessage headers
    const makeHeaders = (map) => ({
      get: (k) => map[k.toLowerCase()],
    });

    expect(emailIngestionService.detectAutomatedMessage(makeHeaders({ 'auto-submitted': 'auto-generated' }))).toContain('auto-submitted');
    expect(emailIngestionService.detectAutomatedMessage(makeHeaders({ 'auto-submitted': 'no' }))).toBeNull();
    expect(emailIngestionService.detectAutomatedMessage(makeHeaders({ precedence: 'bulk' }))).toContain('precedence');
    expect(emailIngestionService.detectAutomatedMessage(makeHeaders({ list: ['item1', 'item2'] }))).toBe('mailing list');
    expect(emailIngestionService.detectAutomatedMessage(makeHeaders({ 'list-unsubscribe': '<mailto:unsub@test.com>' }))).toBe('mailing list');
    expect(emailIngestionService.detectAutomatedMessage(makeHeaders({ 'list-id': 'list-123' }))).toBe('mailing list');
    expect(emailIngestionService.detectAutomatedMessage(makeHeaders({ 'x-auto-response-suppress': 'all' }))).toContain('x-auto-response-suppress');
    expect(emailIngestionService.detectAutomatedMessage(makeHeaders({ 'x-autoreply': { value: 'yes' } }))).toBe('auto-responder');
    expect(emailIngestionService.detectAutomatedMessage(makeHeaders({ 'x-autorespond': 123 }))).toBe('auto-responder');
    expect(emailIngestionService.detectAutomatedMessage(makeHeaders({}))).toBeNull();
    expect(emailIngestionService.detectAutomatedMessage(null)).toBeNull();

    // Additional attachment classification branches
    expect(emailIngestionService.classifyAttachment({ contentType: 'text/tab-separated-values' })).toBe('text');
    expect(emailIngestionService.classifyAttachment({ contentType: 'image/webp', size: 100000 })).toBe('inline');
    expect(emailIngestionService.classifyAttachment({ contentType: 'image/jpeg', size: 100000 })).toBe('inline');

    // Additional signature attachment edge branches
    expect(emailIngestionService.isSignatureAttachment({
      contentType: 'image/png',
      fileName: 'banner.png',
      content: Buffer.from('small bytes'),
    })).toBe(true);
    expect(emailIngestionService.isSignatureAttachment({
      contentType: 'image/gif',
      filename: 'footer.gif',
      size: 500,
    })).toBe(true);
  });

  describe('email signature filtering and table flattening fidelity', () => {
    test('flattenHtmlBody preserves table rows and cells across nested divs, breaks and unclosed tags', () => {
      const htmlTable = `
        <div dir="ltr">Dear Sir,</div>
        <div>Please find the requisition items below:</div>
        <table border="1">
          <thead>
            <tr>
              <th><div dir="ltr">SR No.</div></th>
              <th><div dir="ltr">Material Description</div></th>
              <th><div dir="ltr">Quantity</div></th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><div dir="ltr">1</div></td>
              <td><div dir="ltr">DELL: Intel Core i3 Processor, 12th Gen</div><div>(DESKTOP COMPUTER)</div></td>
              <td><div dir="ltr">1</div></td>
            </tr>
            <tr>
              <td><div dir="ltr">4</div></td>
              <td><div dir="ltr">4 MP IP CAMERA (MAKE UNV)</div></td>
              <td><div dir="ltr">2</div></td>
            </tr>
            <tr>
              <td><div dir="ltr">11</div></td>
              <td><div dir="ltr">THERMAL PRINTER PAPER ROLL</div></td>
              <td><div dir="ltr">100</div></td>
            </tr>
          </tbody>
        </table>
        <div>MATERIAL DELIVERY ADDRESS: CHENNAI PORT TRUST</div>
      `;

      const flattened = emailIngestionService.flattenHtmlBody(htmlTable);
      expect(flattened).toContain('SR No. | Material Description | Quantity');
      expect(flattened).toContain('1 | DELL: Intel Core i3 Processor, 12th Gen (DESKTOP COMPUTER) | 1');
      expect(flattened).toContain('4 | 4 MP IP CAMERA (MAKE UNV) | 2');
      expect(flattened).toContain('11 | THERMAL PRINTER PAPER ROLL | 100');
      expect(flattened).toContain('CHENNAI PORT TRUST');
    });

    test('flattenHtmlBody handles malformed and unclosed table rows without throwing or losing columns', () => {
      const unclosedHtml = '<table><tr><td>SR No.<td>Item Description<td>Qty<tr><td>1<td>Ball Valve<td>10';
      const flattened = emailIngestionService.flattenHtmlBody(unclosedHtml);
      expect(flattened).toContain('SR No. | Item Description | Qty');
      expect(flattened).toContain('1 | Ball Valve | 10');
    });

    test('isSignatureAttachment correctly identifies inline and footer signature images', () => {
      expect(emailIngestionService.isSignatureAttachment(null)).toBe(false);
      expect(emailIngestionService.isSignatureAttachment({ contentType: 'application/pdf' })).toBe(false);

      // Explicit inline disposition or CID
      expect(emailIngestionService.isSignatureAttachment({
        contentType: 'image/png',
        contentDisposition: 'inline',
        filename: 'drawing.png',
        size: 50000,
      })).toBe(true);

      expect(emailIngestionService.isSignatureAttachment({
        contentType: 'image/jpeg',
        cid: 'logo123@domain',
        filename: 'custom_header.jpg',
        size: 80000,
      })).toBe(true);

      expect(emailIngestionService.isSignatureAttachment({
        contentType: 'image/png',
        related: true,
        filename: 'inline_badge.png',
        size: 20000,
      })).toBe(true);

      // Small logo/signature matching signature filename pattern
      expect(emailIngestionService.isSignatureAttachment({
        contentType: 'image/png',
        contentDisposition: 'attachment',
        filename: 'logo.png',
        size: 15000,
      })).toBe(true);

      expect(emailIngestionService.isSignatureAttachment({
        contentType: 'image/jpeg',
        filename: 'image001.jpg',
        size: 12000,
      })).toBe(true);

      // Real procurement attachments must NOT be classified as signatures
      expect(emailIngestionService.isSignatureAttachment({
        contentType: 'image/png',
        contentDisposition: 'attachment',
        filename: 'valve_dimension_drawing.png',
        size: 250000,
      })).toBe(false);

      expect(emailIngestionService.isSignatureAttachment({
        contentType: 'application/pdf',
        contentDisposition: 'inline',
        filename: 'Requisition.pdf',
        size: 100000,
      })).toBe(false);
    });

    test('classifyAttachment marks signature attachments with role "signature"', () => {
      expect(emailIngestionService.classifyAttachment({
        contentType: 'image/png',
        contentDisposition: 'inline',
        filename: 'logo.png',
        size: 5000,
      })).toBe('signature');

      expect(emailIngestionService.classifyAttachment({
        contentType: 'image/png',
        contentDisposition: 'attachment',
        filename: 'spare_part_drawing.png',
        size: 300000,
      })).toBe('inline');
    });

    test('prepareEmailForExtraction skips signature images and chooses valid document attachment', async () => {
      const sampleEml = [
        'From: buyer@test.com',
        'To: rfq@qua.ai',
        'Subject: Requisition with Signature Image',
        'MIME-Version: 1.0',
        'Content-Type: multipart/related; boundary="testboundary"',
        '',
        '--testboundary',
        'Content-Type: text/plain; charset="utf-8"',
        '',
        'Please quote on attached spec.',
        '',
        '--testboundary',
        'Content-Type: image/png',
        'Content-Disposition: inline; filename="signature_logo.png"',
        'Content-ID: <logo@signature>',
        'Content-Transfer-Encoding: base64',
        '',
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        '',
        '--testboundary',
        'Content-Type: application/pdf',
        'Content-Disposition: attachment; filename="TechnicalSpec.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        'JVBERi0xLjQKJcTl8uXrp/Og0MTGCjEgMCBvYmoKPDwK...==',
        '--testboundary--',
      ].join('\r\n');

      const prepared = await emailIngestionService.prepareEmailForExtraction({
        fileName: 'enquiry.eml',
        content: Buffer.from(sampleEml).toString('base64'),
      });

      expect(prepared.status).toBe('READY');
      expect(prepared.extractionInput).toBeDefined();
      // The inlineData sent to Gemini must be the PDF, NOT the signature logo!
      expect(prepared.extractionInput.mimeType).toBe('application/pdf');
    });

    test('isBodyImageAttachment distinguishes meaningful inline body images from tiny pixels/icons', () => {
      expect(emailIngestionService.isBodyImageAttachment(null)).toBe(false);
      expect(emailIngestionService.isBodyImageAttachment({ contentType: 'application/pdf' })).toBe(false);
      // Tiny 1x1 tracking pixel (< 2KB) -> false
      expect(emailIngestionService.isBodyImageAttachment({
        contentType: 'image/png',
        contentDisposition: 'inline',
        filename: 'pixel.png',
        size: 120,
      })).toBe(false);
      // Small explicit footer logo -> false
      expect(emailIngestionService.isBodyImageAttachment({
        contentType: 'image/png',
        contentDisposition: 'inline',
        filename: 'logo.png',
        size: 10000,
      })).toBe(false);
      // Meaningful inline body image (e.g. Outlook/Gmail pasted screenshot image001.png >= 2KB) -> true
      expect(emailIngestionService.isBodyImageAttachment({
        contentType: 'image/png',
        contentDisposition: 'inline',
        cid: 'ii_body_shot',
        filename: 'image001.png',
        size: 12000,
      })).toBe(true);
    });

    test('prepareEmailForExtraction preserves meaningful body images and passes them in additionalInlineParts', async () => {
      const largePngBuffer = Buffer.alloc(3500, 0x41);
      const sampleEml = [
        'From: buyer@test.com',
        'To: rfq@qua.ai',
        'Subject: Requisition with Body Screenshot and Diagram',
        'MIME-Version: 1.0',
        'Content-Type: multipart/related; boundary="bodyimgboundary"',
        '',
        '--bodyimgboundary',
        'Content-Type: text/plain; charset="utf-8"',
        '',
        'Please quote based on attached spec and body image.',
        '',
        '--bodyimgboundary',
        'Content-Type: image/png',
        'Content-Disposition: inline; filename="image001.png"',
        'Content-ID: <bodyimg@cid>',
        'Content-Transfer-Encoding: base64',
        '',
        largePngBuffer.toString('base64'),
        '',
        '--bodyimgboundary',
        'Content-Type: application/pdf',
        'Content-Disposition: attachment; filename="TechnicalSpec.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        'JVBERi0xLjQKJcTl8uXrp/Og0MTGCjEgMCBvYmoKPDwK...==',
        '--bodyimgboundary--',
      ].join('\r\n');

      const prepared = await emailIngestionService.prepareEmailForExtraction({
        fileName: 'enquiry_body_img.eml',
        content: Buffer.from(sampleEml).toString('base64'),
      });

      expect(prepared.status).toBe('READY');
      expect(prepared.extractionInput.mimeType).toBe('application/pdf');
      expect(prepared.extractionInput.additionalInlineParts).toEqual([
        expect.objectContaining({
          fileName: 'image001.png',
          mimeType: 'image/png',
        }),
      ]);
      const bodyAtt = prepared.message.attachments.find((a) => a.fileName === 'image001.png');
      expect(bodyAtt).toBeDefined();
      expect(bodyAtt.isBodyImage).toBe(true);
      expect(bodyAtt.role).toBe('inline');
    });

    test('prepareEmailForExtraction extracts embedded base64 data-URI body images and skips tiny tracking pixels', async () => {
      const largePngBase64 = Buffer.alloc(3200, 0x42).toString('base64');
      const tinyPngBase64 = Buffer.alloc(64, 0x01).toString('base64');
      const sampleEml = [
        'From: buyer@test.com',
        'To: rfq@procucev.com',
        'Subject: Cable Tray Screenshot via Data URI',
        'MIME-Version: 1.0',
        'Content-Type: text/html; charset="utf-8"',
        '',
        `<p>Please quote:</p><img src="data:image/png;base64,${tinyPngBase64}"><img src="data:image/jpg;base64,${largePngBase64}">`,
      ].join('\r\n');

      const prepared = await emailIngestionService.prepareEmailForExtraction({
        fileName: 'data_uri_img.eml',
        content: Buffer.from(sampleEml).toString('base64'),
      });

      expect(prepared.status).toBe('READY');
      expect(prepared.extractionInput.mimeType).toBe('image/jpeg');
      expect(prepared.message.attachments).toHaveLength(1);
      expect(prepared.message.attachments[0]).toEqual(
        expect.objectContaining({
          fileName: 'body-image-1.jpeg',
          contentType: 'image/jpeg',
          isBodyImage: true,
          role: 'inline',
        })
      );
    });
  });
});


// Fallback copy for a status the message table does not name, so a new refusal
// reason can never surface as an empty error string.

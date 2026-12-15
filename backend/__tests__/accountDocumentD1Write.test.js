let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  // node:sqlite requires Node 22+
}

const describeWithSqlite = DatabaseSync ? describe : describe.skip;
const { createD1SqliteDatabase, installD1Binding } = require('./fixtures/d1SqliteDatabase');
const accountDocumentQueries = require('../src/db/accountDocumentQueries');
const { queryCache } = require('../src/db/queryCache');

describeWithSqlite('accountDocumentQueries D1 SQLite execution', () => {
  let db;
  let statements;

  beforeEach(() => {
    db = createD1SqliteDatabase();
    statements = [];
    installD1Binding(db, statements);
    queryCache.clear();
  });

  afterEach(() => {
    delete globalThis.__CF_ENV__;
    if (db) db.close();
  });

  test('createAccountDocument, listAccountDocuments, and deleteAccountDocument bind D1-compatible primitives', async () => {
    const created = await accountDocumentQueries.createAccountDocument(
      {
        accountType: 'buyer',
        accountId: 'buyer-supply-zone',
        documentName: 'Dec 2026 Subscription (Gold Plan, 1 Month), payment Screenshot',
        fileName: 'Supply Zone Payment December.jpeg',
        fileSize: 58265,
        mimeType: 'image/jpeg',
        category: 'Other',
        description: '',
      },
      { fullName: 'Category Manager', email: 'cm@procucev.com' }
    );

    expect(created).toMatchObject({
      accountType: 'buyer',
      accountId: 'buyer-supply-zone',
      documentName: 'Dec 2026 Subscription (Gold Plan, 1 Month), payment Screenshot',
      fileName: 'Supply Zone Payment December.jpeg',
      fileSize: 58265,
      mimeType: 'image/jpeg',
      category: 'Other',
      fileUrl: null,
      uploadedBy: 'Category Manager',
      isActive: true,
    });
    expect(typeof created.createdAt).toBe('string');

    const listed = await accountDocumentQueries.listAccountDocuments({
      accountType: 'buyer',
      accountId: 'buyer-supply-zone',
    });
    expect(listed.some((doc) => doc.id === created.id)).toBe(true);

    const listPlan = statements.find((s) => /FROM account_documents/i.test(s.sql))?.plan || [];
    expect(listPlan.some((detail) => /SEARCH account_documents USING INDEX/i.test(detail))).toBe(true);

    const deleted = await accountDocumentQueries.deleteAccountDocument(created.id, 'buyer', 'buyer-supply-zone');
    expect(deleted).toBe(true);

    const afterDelete = await accountDocumentQueries.listAccountDocuments({
      accountType: 'buyer',
      accountId: 'buyer-supply-zone',
    });
    expect(afterDelete.some((doc) => doc.id === created.id)).toBe(false);
  });
});

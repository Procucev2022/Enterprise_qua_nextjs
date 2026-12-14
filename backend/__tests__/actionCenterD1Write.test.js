let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  // node:sqlite requires Node 22+
}

const describeWithSqlite = DatabaseSync ? describe : describe.skip;
const { createD1SqliteDatabase, installD1Binding } = require('./fixtures/d1SqliteDatabase');
const documentVaultQueries = require('../src/db/documentVaultQueries');
const paymentDuesQueries = require('../src/db/paymentDuesQueries');
const { queryCache } = require('../src/db/queryCache');

describeWithSqlite('Action Center Document Vault & Payment Dues D1 SQLite execution', () => {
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

  test('documentVaultQueries CRUD and summary execute cleanly on D1', async () => {
    const created = await documentVaultQueries.createDocument(
      {
        documentName: 'Enterprise Pitch Deck',
        fileName: 'pitch-deck.pdf',
        fileSize: 102400,
        mimeType: 'application/pdf',
        category: 'Sales Pitch',
        description: 'Q4 deck',
      },
      { fullName: 'Category Manager', email: 'cm@procucev.com' }
    );
    expect(created).toMatchObject({
      documentName: 'Enterprise Pitch Deck',
      fileName: 'pitch-deck.pdf',
      category: 'Sales Pitch',
      isActive: true,
    });

    const fetched = await documentVaultQueries.getDocumentById(created.id);
    expect(fetched.id).toBe(created.id);

    const updated = await documentVaultQueries.updateDocument(created.id, {
      documentName: 'Enterprise Pitch Deck v2',
      description: 'Updated Q4 deck',
    });
    expect(updated.documentName).toBe('Enterprise Pitch Deck v2');
    expect(typeof updated.updatedAt).toBe('string');

    const listed = await documentVaultQueries.listDocuments({ source: 'all', search: 'Pitch Deck' });
    expect(listed.some((d) => d.id === created.id)).toBe(true);

    const summary = await documentVaultQueries.getDocumentVaultSummary();
    expect(summary.totalDocuments).toBeGreaterThanOrEqual(1);

    const deleted = await documentVaultQueries.deleteDocument(created.id);
    expect(deleted).toBe(true);
  });

  test('paymentDuesQueries summary, communication insert, status updates, and history execute cleanly on D1', async () => {
    const summary = await paymentDuesQueries.getPaymentDuesSummary();
    expect(summary).toHaveProperty('totalLowCreditAccounts');
    const accountsRes = await paymentDuesQueries.getLowCreditAccounts({ page: 1, limit: 10 });
    expect(Array.isArray(accountsRes.accounts)).toBe(true);

    const comm = await paymentDuesQueries.recordCommunication({
      accountId: 'buyer-1',
      accountType: 'buyer',
      channel: 'Email',
      recipient: 'buyer@example.com',
      subject: 'Payment Reminder',
      message: 'Please settle your subscription due.',
      communicatedBy: 'Category Manager',
      metadata: { source: 'action_center' },
    });
    expect(comm.id).toMatch(/^pdc_/);

    const delivered = await paymentDuesQueries.updateCommunicationDeliveryStatus({
      communicationId: comm.id,
      notificationStatus: 'Sent',
      deliveryStatus: 'Delivered',
      acknowledgementStatus: 'Acknowledgement Pending',
      metadataPatch: { providerId: 'msg-123' },
    });
    expect(delivered.deliveryStatus).toBe('Delivered');
    expect(delivered.metadata).toMatchObject({ source: 'action_center', providerId: 'msg-123' });

    const acked = await paymentDuesQueries.updateAcknowledgementStatus({
      communicationId: comm.id,
      acknowledgementStatus: 'Acknowledged',
      notes: 'Confirmed by buyer',
      updatedBy: 'Category Manager',
    });
    expect(acked.acknowledgementStatus).toBe('Acknowledged');

    const listRes = await paymentDuesQueries.queryCommunications({ accountId: 'buyer-1', limit: 10, offset: 0 });
    expect(listRes.items.some((r) => r.id === comm.id)).toBe(true);

    const history = await paymentDuesQueries.getCommunicationHistory('buyer-1', {
      emails: ['buyer@example.com'],
      phones: ['+919999999999'],
    });
    expect(history.some((h) => h.id === comm.id)).toBe(true);
  });
});

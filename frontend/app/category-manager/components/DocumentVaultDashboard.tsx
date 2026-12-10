'use client';

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  FolderOpen,
  FileText,
  Upload,
  Search,
  CheckCircle2,
  XCircle,
  Edit2,
  Trash2,
  Download,
  AlertCircle,
  HardDrive,
  Layers,
  FileCheck,
  Settings,
  RefreshCw,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  GripVertical,
  X,
} from 'lucide-react';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { useDebouncedValue } from '@/lib/useDebouncedValue';
import {
  DOCUMENT_VAULT_CATEGORIES,
  DOCUMENT_VAULT_SOURCES,
  DOCUMENT_VAULT_CONFIG,
  LOADING_INDICATOR_SIZES,
  USER_PREFERENCE_KEYS,
} from '@/lib/constants';
import { deleteUserPreference, getUserPreference, saveUserPreference } from '@/lib/userPreferencesClient';
import type { DocumentVaultItem, DocumentVaultSummary } from '@/lib/types';
import { LoadingValue } from '@/app/components/LoadingIndicators';
import ColumnSettingsPopup, { type ColumnDef } from './ColumnSettingsPopup';
import {
  fetchDocuments,
  fetchDocumentVaultSummary,
  createDocument,
  updateDocument,
  deleteDocument,
} from '@/lib/documentVaultClient';

const DOC_VAULT_DEFAULT_COLUMNS: ColumnDef[] = [
  { key: 'name', label: 'Document Name', visible: true, required: true },
  { key: 'category', label: 'Category', visible: true },
  { key: 'source', label: 'Source', visible: true },
  { key: 'fileSize', label: 'File Size', visible: true },
  { key: 'uploadedBy', label: 'Uploaded By', visible: true },
  { key: 'uploadedAt', label: 'Upload Date', visible: true },
  { key: 'status', label: 'Status', visible: true },
  { key: 'actions', label: 'Actions', visible: true, required: true },
];
const DOC_VAULT_COL_PREF_KEY = USER_PREFERENCE_KEYS.DOC_VAULT_COLUMNS;

export default function DocumentVaultDashboard() {
  const strings = UI_STRINGS.actionCenter.documentVault;

  const [documents, setDocuments] = useState<DocumentVaultItem[]>([]);
  // Null until the summary loads, and when it fails. The cards show a dash, never a zero.
  const [summary, setSummary] = useState<DocumentVaultSummary | null>(null);
  // Set when the document list or its summary could not be loaded. The table shows it instead of "no documents".
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [selectedSource, setSelectedSource] = useState<string>('all');
  const [activeFilter, setActiveFilter] = useState<'all' | 'active' | 'inactive'>('all');

  // Modal states
  const [isModalOpen, setIsModalOpen] = useState<boolean>(false);
  const [editingDoc, setEditingDoc] = useState<DocumentVaultItem | null>(null);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Form states
  const [formDocName, setFormDocName] = useState<string>('');
  const [formCategory, setFormCategory] = useState<string>('marketing_overview');
  const [formDescription, setFormDescription] = useState<string>('');
  const [formIsActive, setFormIsActive] = useState<boolean>(true);
  const [formFile, setFormFile] = useState<File | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<{ text: string; type: 'success' | 'error' } | null>(null);

  // Column settings & sort states
  const [docColumns, setDocColumns] = useState<ColumnDef[]>(DOC_VAULT_DEFAULT_COLUMNS);
  const [showDocColumnSettings, setShowDocColumnSettings] = useState<boolean>(false);
  const [docSortField, setDocSortField] = useState<string>('uploadedAt');
  const [docSortOrder, setDocSortOrder] = useState<'asc' | 'desc'>('desc');

  // Hydrate doc column preferences from backend user preferences API
  useEffect(() => {
    let cancelled = false;
    void getUserPreference<ColumnDef[]>(DOC_VAULT_COL_PREF_KEY).then((saved) => {
      if (!cancelled && Array.isArray(saved) && saved.length > 0) {
        setDocColumns(saved);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Close modals on Escape key
  useEffect(() => {
    if (!isModalOpen && !showDocColumnSettings) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (isModalOpen) setIsModalOpen(false);
        if (showDocColumnSettings) setShowDocColumnSettings(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isModalOpen, showDocColumnSettings]);

  const showToast = useCallback((text: string, type: 'success' | 'error' = 'success') => {
    setToastMessage({ text, type });
    const timer = setTimeout(() => {
      setToastMessage(null);
    }, 4000);
    return () => clearTimeout(timer);
  }, []);

  const debouncedSearchQuery = useDebouncedValue(searchQuery);

  const loadData = useCallback(async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const [docsData, summaryData] = await Promise.all([
        fetchDocuments({
          category: selectedCategory === 'all' ? undefined : selectedCategory,
          source: selectedSource === 'all' ? undefined : selectedSource,
          search: debouncedSearchQuery.trim() || undefined,
        }),
        fetchDocumentVaultSummary(),
      ]);
      setDocuments(docsData);
      setSummary(summaryData);
    } catch (err: unknown) {
      // The list and the counts are unavailable. Results from an earlier load are not kept on screen.
      setDocuments([]);
      setSummary(null);
      setLoadError(
        err instanceof Error && err.message
          ? err.message
          : formatString(UI_STRINGS.dataLoad.networkFailed, { resource: UI_STRINGS.dataLoad.resources.documentVault })
      );
    } finally {
      setIsLoading(false);
    }
  }, [selectedCategory, selectedSource, debouncedSearchQuery]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleOpenUploadModal = () => {
    setEditingDoc(null);
    setFormDocName('');
    setFormCategory('marketing_overview');
    setFormDescription('');
    setFormIsActive(true);
    setFormFile(null);
    setErrorMessage(null);
    setIsModalOpen(true);
  };

  const handleOpenEditModal = (doc: DocumentVaultItem) => {
    setEditingDoc(doc);
    setFormDocName(doc.documentName);
    setFormCategory(doc.category);
    setFormDescription(doc.description || '');
    setFormIsActive(doc.isActive);
    setFormFile(null);
    setErrorMessage(null);
    setIsModalOpen(true);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > DOCUMENT_VAULT_CONFIG.MAX_UPLOAD_SIZE_BYTES) {
      setErrorMessage(`File exceeds maximum size of 25MB.`);
      return;
    }

    setFormFile(file);
    if (!formDocName.trim()) {
      const cleanName = file.name.replace(/\.[^/.]+$/, '').replace(/[-_]/g, ' ');
      setFormDocName(cleanName);
    }
    setErrorMessage(null);
  };

  const handleSaveDocument = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formDocName.trim()) {
      setErrorMessage('Please provide a document display name.');
      return;
    }

    if (!editingDoc && !formFile) {
      setErrorMessage('Please select a file to upload.');
      return;
    }

    setIsSaving(true);
    setErrorMessage(null);

    try {
      if (editingDoc) {
        const res = await updateDocument(editingDoc.id, {
          documentName: formDocName.trim(),
          category: formCategory,
          description: formDescription.trim(),
          isActive: formIsActive,
        });

        if (res.success && res.document) {
          showToast('Document updated successfully.');
          setIsModalOpen(false);
          loadData();
        } else {
          setErrorMessage(res.error || 'Failed to update document.');
        }
      } else if (formFile) {
        const res = await createDocument({
          documentName: formDocName.trim(),
          fileName: formFile.name,
          category: formCategory,
          fileSize: formFile.size,
          mimeType: formFile.type || 'application/pdf',
          description: formDescription.trim(),
          isActive: formIsActive,
        });

        if (res.success && res.document) {
          showToast('Document uploaded to vault successfully.');
          setIsModalOpen(false);
          loadData();
        } else {
          setErrorMessage(res.error || 'Failed to upload document.');
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Operation failed';
      setErrorMessage(msg);
    } finally {
      setIsSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (!window.confirm('Are you sure you want to delete this document from the vault?')) {
      return;
    }
    setDeletingId(id);
    try {
      const res = await deleteDocument(id);
      if (res.success) {
        showToast('Document deleted from vault.');
        loadData();
      } else {
        showToast(res.error || 'Failed to delete document.', 'error');
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Delete failed';
      showToast(msg, 'error');
    } finally {
      setDeletingId(null);
    }
  };

  const handleToggleActive = async (doc: DocumentVaultItem) => {
    try {
      const res = await updateDocument(doc.id, { isActive: !doc.isActive });
      if (res.success) {
        showToast(`Document ${doc.isActive ? 'deactivated' : 'activated'}.`);
        loadData();
      } else {
        showToast(res.error || 'Failed to toggle status.', 'error');
      }
    } catch {
      showToast('Error toggling document status.', 'error');
    }
  };

  const handleDocSort = (field: string) => {
    if (docSortField === field) {
      setDocSortOrder((o) => (o === 'asc' ? 'desc' : 'asc'));
    } else {
      setDocSortField(field);
      setDocSortOrder('asc');
    }
  };

  const DocSortIcon = ({ field }: { field: string }) => {
    if (docSortField !== field) return <ArrowUpDown size={12} className="text-slate-300 ml-1 inline" />;
    return docSortOrder === 'asc'
      ? <ArrowUp size={12} className="text-indigo-500 ml-1 inline" />
      : <ArrowDown size={12} className="text-indigo-500 ml-1 inline" />;
  };

  const filteredDocuments = useMemo(() => {
    const filtered = documents.filter((doc) => {
      if (activeFilter === 'active' && !doc.isActive) return false;
      if (activeFilter === 'inactive' && doc.isActive) return false;
      return true;
    });

    return [...filtered].sort((a, b) => {
      let aVal: string | number = '';
      let bVal: string | number = '';
      if (docSortField === 'name') {
        aVal = a.documentName?.toLowerCase() ?? '';
        bVal = b.documentName?.toLowerCase() ?? '';
      } else if (docSortField === 'category') {
        aVal = a.category?.toLowerCase() ?? '';
        bVal = b.category?.toLowerCase() ?? '';
      } else if (docSortField === 'source') {
        aVal = (a.accountType || a.category)?.toLowerCase() ?? '';
        bVal = (b.accountType || b.category)?.toLowerCase() ?? '';
      } else if (docSortField === 'fileSize') {
        aVal = a.fileSize ?? 0;
        bVal = b.fileSize ?? 0;
      } else if (docSortField === 'uploadedBy') {
        aVal = a.uploadedBy?.toLowerCase() ?? '';
        bVal = b.uploadedBy?.toLowerCase() ?? '';
      } else if (docSortField === 'uploadedAt') {
        aVal = a.createdAt ? new Date(a.createdAt).getTime() : 0;
        bVal = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      } else if (docSortField === 'status') {
        aVal = a.isActive ? 1 : 0;
        bVal = b.isActive ? 1 : 0;
      }
      if (aVal < bVal) return docSortOrder === 'asc' ? -1 : 1;
      if (aVal > bVal) return docSortOrder === 'asc' ? 1 : -1;
      return 0;
    });
  }, [documents, activeFilter, docSortField, docSortOrder]);

  const isColVisible = (key: string) =>
    docColumns.find((c) => c.key === key)?.visible !== false;

  const formatFileSize = (bytes?: number) => {
    if (!bytes || bytes <= 0) return '0 KB';
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${Math.round(bytes / 1024)} KB`;
  };

  // Suppress unused import lint warning for GripVertical (used by ColumnSettingsPopup internally)
  void GripVertical;

  // The counts show a spinner until the first summary arrives. A refresh keeps the figures on screen.
  const isSummaryFirstLoad = isLoading && !summary;

  return (
    <div className="space-y-3.5 w-full min-w-0 max-w-full overflow-x-hidden" data-testid="document-vault-dashboard">
      {/* Toast Notification */}
      {toastMessage && (
        <div
          role="status"
          aria-live="polite"
          className={`fixed bottom-4 right-4 z-50 px-4 py-3 rounded-lg shadow-xl text-sm font-medium flex items-center gap-2 transition-all ${
            toastMessage.type === 'success'
              ? 'bg-emerald-600 text-white'
              : 'bg-rose-600 text-white'
          }`}
        >
          {toastMessage.type === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
          <span>{toastMessage.text}</span>
        </div>
      )}

      {/* KPI Stats Grid */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 text-xs font-medium mb-1">
            <span>{strings.stats.totalDocuments}</span>
            <FileText size={14} className="text-indigo-500" />
          </div>
          <div className="text-xl font-bold text-slate-900 dark:text-white" data-testid="stat-total-documents">
            <LoadingValue loading={isSummaryFirstLoad} size={LOADING_INDICATOR_SIZES.compact}>
              {summary ? summary.totalDocuments : UI_STRINGS.dataLoad.emptyCell}
            </LoadingValue>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 text-xs font-medium mb-1">
            <span>{strings.stats.activeCollateral}</span>
            <FileCheck size={14} className="text-emerald-500" />
          </div>
          <div className="text-xl font-bold text-emerald-600 dark:text-emerald-400" data-testid="stat-active-documents">
            <LoadingValue loading={isSummaryFirstLoad} size={LOADING_INDICATOR_SIZES.compact}>
              {summary ? summary.activeDocuments : UI_STRINGS.dataLoad.emptyCell}
            </LoadingValue>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 text-xs font-medium mb-1">
            <span>{strings.stats.totalStorage}</span>
            <HardDrive size={14} className="text-amber-500" />
          </div>
          <div className="text-xl font-bold text-slate-900 dark:text-white" data-testid="stat-total-storage">
            <LoadingValue loading={isSummaryFirstLoad} size={LOADING_INDICATOR_SIZES.compact}>
              {summary ? formatFileSize(summary.totalSizeBytes) : UI_STRINGS.dataLoad.emptyCell}
            </LoadingValue>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 text-xs font-medium mb-1">
            <span>{strings.stats.categories}</span>
            <Layers size={14} className="text-sky-500" />
          </div>
          <div className="text-xl font-bold text-slate-900 dark:text-white" data-testid="stat-categories-count">
            <LoadingValue loading={isSummaryFirstLoad} size={LOADING_INDICATOR_SIZES.compact}>
              {summary ? summary.categoriesCount : UI_STRINGS.dataLoad.emptyCell}
            </LoadingValue>
          </div>
        </div>
      </div>

      {/* Filters & Search Toolbar — single row */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-2.5 py-1.5 shadow-xs flex flex-row items-center gap-1.5 xl:gap-2 w-full min-w-0 max-w-full box-border">
        {/* Search */}
        <div className="flex-1 min-w-[140px] relative">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={strings.actions.searchPlaceholder}
            data-testid="vault-search-input"
            className="w-full has-leading-icon has-trailing-icon pr-8 py-1.5 h-8 text-xs bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:ring-1 focus:ring-indigo-500"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
              aria-label="Clear search"
            >
              <X size={14} />
            </button>
          )}
        </div>

        {/* Source Dropdown */}
        <select
          value={selectedSource}
          onChange={(e) => setSelectedSource(e.target.value)}
          data-testid="vault-source-filter"
          aria-label={strings.actions.filterSource}
          className="shrink-0 h-8 w-[115px] xl:w-[125px] px-2 text-xs bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-700 dark:text-slate-300 font-medium focus:outline-none focus:ring-1 focus:ring-indigo-500 cursor-pointer truncate"
        >
          {DOCUMENT_VAULT_SOURCES.map((src) => (
            <option key={src.id} value={src.id}>
              {src.label}
            </option>
          ))}
        </select>

        {/* Category Dropdown */}
        <select
          value={selectedCategory}
          onChange={(e) => setSelectedCategory(e.target.value)}
          data-testid="vault-category-filter"
          aria-label={strings.actions.filterCategory}
          className="shrink-0 h-8 w-[140px] xl:w-[155px] px-2 text-xs bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-700 dark:text-slate-300 font-medium focus:outline-none focus:ring-1 focus:ring-indigo-500 cursor-pointer truncate"
        >
          {DOCUMENT_VAULT_CATEGORIES.map((cat) => (
            <option key={cat.id} value={cat.id}>
              {cat.label}
            </option>
          ))}
        </select>

        {/* Status Dropdown */}
        <select
          value={activeFilter}
          onChange={(e) => setActiveFilter(e.target.value as 'all' | 'active' | 'inactive')}
          data-testid="vault-status-filter"
          aria-label="Filter by status"
          className="shrink-0 h-8 w-[100px] xl:w-[110px] px-2 text-xs bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-700 dark:text-slate-300 font-medium focus:outline-none focus:ring-1 focus:ring-indigo-500 cursor-pointer truncate"
        >
          <option value="all">All Status</option>
          <option value="active">Active Only</option>
          <option value="inactive">Inactive Only</option>
        </select>

        {/* Upload Button */}
        <button
          type="button"
          onClick={handleOpenUploadModal}
          data-testid="upload-document-btn"
          className="shrink-0 h-8 inline-flex items-center gap-1.5 px-3 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold rounded-lg shadow-xs transition-colors cursor-pointer whitespace-nowrap"
        >
          <Upload size={13} />
          <span>{strings.actions.uploadDocument}</span>
        </button>

        {/* Refresh */}
        <button
          type="button"
          onClick={loadData}
          className="shrink-0 inline-flex items-center justify-center w-8 h-8 border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 rounded-lg text-slate-500 hover:text-slate-700 dark:hover:text-slate-300 transition-colors cursor-pointer"
          title="Refresh"
        >
          <RefreshCw size={14} />
        </button>

        {/* Gear - Column Settings */}
        <button
          type="button"
          onClick={() => setShowDocColumnSettings(true)}
          className="shrink-0 inline-flex items-center justify-center w-8 h-8 border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 rounded-lg text-slate-500 hover:text-indigo-600 hover:border-indigo-300 dark:hover:text-indigo-400 transition-colors cursor-pointer"
          title="Column Settings"
        >
          <Settings size={14} />
        </button>
      </div>

      {/* Documents Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-sm">
        {isLoading ? (
          <div className="py-16 text-center text-xs text-slate-500" data-testid="vault-loading">
            Loading collateral documents...
          </div>
        ) : loadError ? (
          <div role="alert" className="py-16 px-4 text-center text-xs font-medium text-rose-700 dark:text-rose-300" data-testid="vault-load-error">
            {loadError}
          </div>
        ) : filteredDocuments.length === 0 ? (
          <div className="py-16 text-center" data-testid="vault-empty">
            <FolderOpen size={36} className="mx-auto text-slate-300 dark:text-slate-600 mb-2" />
            <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">
              {searchQuery || selectedCategory !== 'all'
                ? strings.table.emptyFiltered
                : strings.table.empty}
            </p>
            <button
              type="button"
              onClick={handleOpenUploadModal}
              className="mt-3 text-xs text-indigo-600 dark:text-indigo-400 font-semibold hover:underline"
            >
              + {strings.actions.uploadDocument}
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse" data-testid="vault-table">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/30 text-[11px] font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                  {isColVisible('name') && (
                    <th
                      className="py-3 px-4 cursor-pointer select-none hover:text-slate-700 dark:hover:text-slate-200"
                      onClick={() => handleDocSort('name')}
                    >
                      {strings.table.documentName}
                      <DocSortIcon field="name" />
                    </th>
                  )}
                  {isColVisible('category') && (
                    <th
                      className="py-3 px-3 cursor-pointer select-none hover:text-slate-700 dark:hover:text-slate-200"
                      onClick={() => handleDocSort('category')}
                    >
                      {strings.table.category ?? 'Category'}
                      <DocSortIcon field="category" />
                    </th>
                  )}
                  {isColVisible('source') && (
                    <th
                      className="py-3 px-3 cursor-pointer select-none hover:text-slate-700 dark:hover:text-slate-200"
                      onClick={() => handleDocSort('source')}
                    >
                      {strings.table.source}
                      <DocSortIcon field="source" />
                    </th>
                  )}
                  {isColVisible('fileSize') && (
                    <th
                      className="py-3 px-3 cursor-pointer select-none hover:text-slate-700 dark:hover:text-slate-200"
                      onClick={() => handleDocSort('fileSize')}
                    >
                      {strings.table.fileDetails}
                      <DocSortIcon field="fileSize" />
                    </th>
                  )}
                  {isColVisible('uploadedBy') && (
                    <th
                      className="py-3 px-3 cursor-pointer select-none hover:text-slate-700 dark:hover:text-slate-200"
                      onClick={() => handleDocSort('uploadedBy')}
                    >
                      {strings.table.uploadedBy}
                      <DocSortIcon field="uploadedBy" />
                    </th>
                  )}
                  {isColVisible('uploadedAt') && (
                    <th
                      className="py-3 px-3 cursor-pointer select-none hover:text-slate-700 dark:hover:text-slate-200"
                      onClick={() => handleDocSort('uploadedAt')}
                    >
                      Upload Date
                      <DocSortIcon field="uploadedAt" />
                    </th>
                  )}
                  {isColVisible('status') && (
                    <th
                      className="py-3 px-3 text-center cursor-pointer select-none hover:text-slate-700 dark:hover:text-slate-200"
                      onClick={() => handleDocSort('status')}
                    >
                      {strings.table.status}
                      <DocSortIcon field="status" />
                    </th>
                  )}
                  {isColVisible('actions') && (
                    <th className="py-3 px-4 text-right">{strings.table.actions}</th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60 text-xs">
                {filteredDocuments.map((doc) => {
                  const catLabel =
                    DOCUMENT_VAULT_CATEGORIES.find((c) => c.id === doc.category)?.label ||
                    doc.category;

                  return (
                    <tr
                      key={doc.id}
                      data-testid={`doc-row-${doc.id}`}
                      className="hover:bg-slate-50/50 dark:hover:bg-slate-800/30 transition-colors"
                    >
                      {isColVisible('name') && (
                        <td className="py-3 px-4">
                          <div className="flex items-start gap-2.5">
                            <div className="p-1.5 bg-indigo-50 dark:bg-indigo-950/40 text-indigo-600 dark:text-indigo-400 rounded-md shrink-0 mt-0.5">
                              <FileText size={16} />
                            </div>
                            <div>
                              <div className="font-semibold text-slate-900 dark:text-white">
                                {doc.documentName}
                              </div>
                              {doc.description && (
                                <p className="text-[11px] text-slate-500 dark:text-slate-400 line-clamp-1 mt-0.5">
                                  {doc.description}
                                </p>
                              )}
                            </div>
                          </div>
                        </td>
                      )}

                      {isColVisible('category') && (
                        <td className="py-3 px-3 whitespace-nowrap">
                          <span className="inline-block px-2 py-0.5 text-[10px] font-medium rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                            {catLabel}
                          </span>
                        </td>
                      )}

                      {isColVisible('source') && (
                        <td className="py-3 px-3 whitespace-nowrap text-slate-600 dark:text-slate-400 text-[11px]">
                          {doc.accountType ?? 'System'}
                        </td>
                      )}

                      {isColVisible('fileSize') && (
                        <td className="py-3 px-3 whitespace-nowrap">
                          <div className="font-mono text-[11px] text-slate-700 dark:text-slate-300">
                            {doc.fileName}
                          </div>
                          <div className="text-[10px] text-slate-400">
                            {formatFileSize(doc.fileSize)}
                          </div>
                        </td>
                      )}

                      {isColVisible('uploadedBy') && (
                        <td className="py-3 px-3 whitespace-nowrap text-slate-600 dark:text-slate-400 text-[11px]">
                          {doc.uploadedBy ?? 'Category Desk'}
                        </td>
                      )}

                      {isColVisible('uploadedAt') && (
                        <td className="py-3 px-3 whitespace-nowrap text-slate-600 dark:text-slate-400 text-[11px]">
                          {doc.createdAt ? new Date(doc.createdAt).toLocaleDateString() : '—'}
                        </td>
                      )}

                      {isColVisible('status') && (
                        <td className="py-3 px-3 text-center whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => handleToggleActive(doc)}
                            data-testid={`toggle-active-${doc.id}`}
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold cursor-pointer transition-colors ${
                              doc.isActive
                                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800'
                                : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400 border border-slate-200 dark:border-slate-700'
                            }`}
                          >
                            {doc.isActive ? <CheckCircle2 size={10} /> : <XCircle size={10} />}
                            <span>{doc.isActive ? 'Active' : 'Inactive'}</span>
                          </button>
                        </td>
                      )}

                      {isColVisible('actions') && (
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            {doc.fileUrl && (
                              <a
                                href={doc.fileUrl}
                                download={doc.fileName}
                                target="_blank"
                                rel="noreferrer"
                                title={strings.actions.download}
                                data-testid={`download-doc-${doc.id}`}
                                className="p-1.5 text-slate-400 hover:text-indigo-600 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md transition-colors"
                              >
                                <Download size={13} />
                              </a>
                            )}

                            <button
                              type="button"
                              onClick={() => handleOpenEditModal(doc)}
                              title={strings.actions.edit}
                              data-testid={`edit-doc-${doc.id}`}
                              className="p-1.5 text-slate-400 hover:text-indigo-600 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md transition-colors cursor-pointer"
                            >
                              <Edit2 size={13} />
                            </button>

                            <button
                              type="button"
                              onClick={() => handleDelete(doc.id)}
                              disabled={deletingId === doc.id}
                              title={strings.actions.delete}
                              data-testid={`delete-doc-${doc.id}`}
                              className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md transition-colors cursor-pointer disabled:opacity-50"
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Upload / Edit Modal */}
      {isModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsModalOpen(false);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl w-full max-w-lg p-6 shadow-2xl relative"
          >
            <h2 className="text-base font-bold text-slate-900 dark:text-white mb-1">
              {editingDoc ? strings.modal.editTitle : strings.modal.uploadTitle}
            </h2>
            <p className="text-xs text-slate-500 mb-4">
              Add corporate collateral for one-click attachment during customer conversion emails.
            </p>

            {errorMessage && (
              <div
                role="alert"
                className="mb-4 p-3 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 rounded-lg text-xs text-rose-700 dark:text-rose-400 flex items-center gap-2"
              >
                <AlertCircle size={14} className="shrink-0" />
                <span>{errorMessage}</span>
              </div>
            )}

            <form onSubmit={handleSaveDocument} className="space-y-4">
              {/* Document Name */}
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  {strings.modal.documentNameLabel} *
                </label>
                <input
                  type="text"
                  value={formDocName}
                  onChange={(e) => setFormDocName(e.target.value)}
                  placeholder={strings.modal.documentNamePlaceholder}
                  required
                  data-testid="modal-doc-name-input"
                  className="w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                />
              </div>

              {/* Category */}
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  {strings.modal.categoryLabel} *
                </label>
                <select
                  value={formCategory}
                  onChange={(e) => setFormCategory(e.target.value)}
                  data-testid="modal-category-select"
                  className="w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-indigo-500"
                >
                  {DOCUMENT_VAULT_CATEGORIES.filter((c) => c.id !== 'all').map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.label}
                    </option>
                  ))}
                </select>
              </div>

              {/* Description */}
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  {strings.modal.descriptionLabel}
                </label>
                <textarea
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  placeholder={strings.modal.descriptionPlaceholder}
                  rows={2}
                  data-testid="modal-description-input"
                  className="w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                />
              </div>

              {/* File upload input (for new document) */}
              {!editingDoc && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    {strings.modal.fileUploadLabel} *
                  </label>
                  <input
                    type="file"
                    onChange={handleFileChange}
                    accept={DOCUMENT_VAULT_CONFIG.ALLOWED_EXTENSIONS.join(',')}
                    data-testid="modal-file-input"
                    className="w-full text-xs text-slate-500 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border-0 file:text-xs file:font-semibold file:bg-indigo-50 file:text-indigo-700 hover:file:bg-indigo-100 cursor-pointer"
                  />
                  {formFile && (
                    <p className="text-[11px] text-emerald-600 dark:text-emerald-400 mt-1 font-mono">
                      Selected: {formFile.name} ({formatFileSize(formFile.size)})
                    </p>
                  )}
                </div>
              )}

              {/* Active Toggle */}
              <div className="flex items-center gap-2 pt-1">
                <input
                  type="checkbox"
                  id="formIsActive"
                  checked={formIsActive}
                  onChange={(e) => setFormIsActive(e.target.checked)}
                  data-testid="modal-active-checkbox"
                  className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 cursor-pointer"
                />
                <label
                  htmlFor="formIsActive"
                  className="text-xs text-slate-700 dark:text-slate-300 font-medium cursor-pointer"
                >
                  Active &amp; Available for Email Collateral Selection
                </label>
              </div>

              {/* Modal Buttons */}
              <div className="flex items-center justify-end gap-2 pt-4 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  data-testid="modal-cancel-btn"
                  className="px-3.5 py-2 text-xs font-semibold text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer transition-colors"
                >
                  {strings.actions.cancel}
                </button>
                <button
                  type="submit"
                  disabled={isSaving}
                  data-testid="modal-save-btn"
                  className="px-4 py-2 text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg shadow-sm cursor-pointer disabled:opacity-50 transition-colors"
                >
                  {isSaving ? strings.actions.uploading : strings.actions.save}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Column Settings Popup */}
      <ColumnSettingsPopup
        isOpen={showDocColumnSettings}
        onClose={() => setShowDocColumnSettings(false)}
        columns={docColumns}
        onSave={(newCols) => {
          setDocColumns(newCols);
          void saveUserPreference(DOC_VAULT_COL_PREF_KEY, newCols);
        }}
        onReset={() => {
          setDocColumns(DOC_VAULT_DEFAULT_COLUMNS);
          void deleteUserPreference(DOC_VAULT_COL_PREF_KEY);
        }}
        title="Document Vault Columns"
      />
    </div>
  );
}

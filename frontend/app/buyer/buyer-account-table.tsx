'use client';

import React, { useState } from 'react';
import { useApp } from '@/lib/store';
import { BuyerAccount, SourcingMode } from '@/lib/types';
import { UI_STRINGS } from '@/lib/uiStrings';
import ColumnSettingsPopup from '@/app/category-manager/components/ColumnSettingsPopup';
import { LoadingState, LoadingTableRow, LoadingValue } from '@/app/components/LoadingIndicators';
import {
  BUYER_ACCOUNTS_TABLE_COLUMNS,
  SOURCING_MODES,
  createBackdropClickHandler,
  createBooleanSetterHandler,
  createColumnResetHandler,
  createColumnSortClickHandler,
  formatCurrency,
  getSortIndicatorSymbol,
  getTableAriaSort,
  getTableColumnClass,
  sortTableRows,
  type TableColumnOption,
  type TableSortState,
} from '@/lib/constants';
import {
  Building2,
  Plus,
  Download,
  Search,
  Layers,
  MapPin,
  Database,
  Globe,
  ShieldCheck,
  Edit3,
  Trash2,
  X,
  Save,
  Link2,
  Check,
  Settings,
} from 'lucide-react';

export default function BuyerAccountTable() {
  const {
    buyerAccounts,
    activeBuyerAccount,
    addBuyerAccount,
    updateBuyerAccount,
    deleteBuyerAccount,
    alignActiveBuyerAccount,
    showToast,
    // The category master, read from the database. Empty until it loads, and
    // empty for good if the read failed — there is no bundled copy to fall back
    // to, because a major category selected here becomes this buyer's procurement
    // scope and is used to route RFQs.
    categoryTaxonomy,
    categoryTaxonomyError,
    isLoadingDB,
    isLoadingActiveBuyerAccount,
    isLoadingCategoryTaxonomy,
  } = useApp();

  // The directory comes with the reference data load. That flag is also set during a re-fetch, so only an
  // empty directory counts as still loading: accounts already listed stay on screen while it refreshes.
  const isDirectoryLoading = Boolean(isLoadingDB) && buyerAccounts.length === 0;
  // The division picker lists the category master. An empty master is not "no divisions" until it has loaded.
  const isTaxonomyLoading = Boolean(isLoadingCategoryTaxonomy) && categoryTaxonomy.length === 0;

  const [searchTerm, setSearchTerm] = useState('');
  const [sourceFilter, setSourceFilter] = useState<'ALL' | 'public_system' | 'web_registration' | 'enterprise_sso'>('ALL');
  const [statusFilter] = useState<'ALL' | 'ACTIVE_VERIFIED' | 'SYNCED_LEGACY' | 'PENDING_ALIGNMENT'>('ALL');

  // Modal States
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [selectedBuyerForEdit, setSelectedBuyerForEdit] = useState<BuyerAccount | null>(null);

  // Form state for Add / Edit. Every field starts empty: nothing is pre-filled,
  // and only what the user types or selects is sent to the server.
  const [orgName, setOrgName] = useState('');
  const [brandName, setBrandName] = useState('');
  const [corpEmail, setCorpEmail] = useState('');
  const [contactName, setContactName] = useState('');
  const [contactDesig, setContactDesig] = useState('');
  const [phone, setPhone] = useState('');
  const [gstin, setGstin] = useState('');
  const [pan, setPan] = useState('');
  const [cin, setCin] = useState('');
  const [industry, setIndustry] = useState('');
  const [plantLocation, setPlantLocation] = useState('');
  const [sourcingMode, setSourcingMode] = useState<SourcingMode | ''>('');
  const [plan, setPlan] = useState<BuyerAccount['subscriptionPlan'] | ''>('');
  const [freeRfqs, setFreeRfqs] = useState('');
  const [accountSource, setAccountSource] = useState<BuyerAccount['accountSource'] | ''>('');
  const [selectedMajors, setSelectedMajors] = useState<string[]>([]);
  const [accountTableSort, setAccountTableSort] = useState<TableSortState>({ key: null, dir: 'asc' });
  const [accountColumns, setAccountColumns] = useState<TableColumnOption[]>(() =>
    BUYER_ACCOUNTS_TABLE_COLUMNS.map((col) => ({ ...col }))
  );
  const [showAccountColumnSettings, setShowAccountColumnSettings] = useState(false);

  const resetForm = () => {
    setOrgName('');
    setBrandName('');
    setCorpEmail('');
    setContactName('');
    setContactDesig('');
    setPhone('');
    setGstin('');
    setPan('');
    setCin('');
    setIndustry('');
    setPlantLocation('');
    setSourcingMode('');
    setPlan('');
    setFreeRfqs('');
    setAccountSource('');
    setSelectedMajors([]);
  };

  const handleOpenAddModal = () => {
    resetForm();
    setAddModalOpen(true);
  };

  // The edit dialog only exposes these four fields, so only these are loaded and
  // saved. Other account fields (plan, RFQ balance, categories) are not edited here.
  const handleOpenEditModal = (buyer: BuyerAccount) => {
    setSelectedBuyerForEdit(buyer);
    setOrgName(buyer.organizationName);
    setBrandName(buyer.brandName || '');
    setCorpEmail(buyer.corporateEmail);
    setPhone(buyer.mobileNumber);
    setEditModalOpen(true);
  };

  const toggleMajorCategory = (catName: string) => {
    if (selectedMajors.includes(catName)) {
      setSelectedMajors(selectedMajors.filter((c) => c !== catName));
    } else {
      setSelectedMajors([...selectedMajors, catName]);
    }
  };

  // Minor categories are the minors of the majors the user selected, read from the
  // category master. Nothing is preset.
  const minorCategoriesForSelection = (majors: string[]): string[] => {
    const minors = categoryTaxonomy
      .filter((entry) => majors.includes(entry.majorCategory))
      .flatMap((entry) => entry.minorCategories);
    return Array.from(new Set(minors));
  };

  const getMissingAddFields = (): string[] => {
    const missing: string[] = [];
    if (!orgName.trim()) missing.push('Organization legal name');
    if (!corpEmail.trim()) missing.push('Corporate email');
    if (!phone.trim()) missing.push('Mobile number');
    if (!contactName.trim()) missing.push('Contact person name');
    if (!gstin.trim()) missing.push('GSTIN');
    if (!sourcingMode) missing.push('Sourcing mode');
    if (!plan) missing.push('Subscription tier');
    if (!accountSource) missing.push('Account source');
    const remaining = Number(freeRfqs);
    if (freeRfqs.trim() === '' || !Number.isInteger(remaining) || remaining < 0) {
      missing.push('Free RFQs remaining (a whole number, 0 or more)');
    }
    if (selectedMajors.length === 0) missing.push('At least one division');
    return missing;
  };

  const handleAddBuyerSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const missing = getMissingAddFields();
    if (missing.length > 0 || sourcingMode === '' || plan === '' || accountSource === '') {
      showToast('Validation Error', `Complete the required fields: ${missing.join(', ')}.`, 'warning');
      return;
    }

    addBuyerAccount({
      organizationName: orgName.trim(),
      ...(brandName.trim() ? { brandName: brandName.trim() } : {}),
      corporateEmail: corpEmail.trim().toLowerCase(),
      contactPerson: contactName.trim(),
      ...(contactDesig.trim() ? { contactDesignation: contactDesig.trim() } : {}),
      mobileNumber: phone.trim(),
      gstin: gstin.trim().toUpperCase(),
      ...(pan.trim() ? { panNumber: pan.trim().toUpperCase() } : {}),
      ...(cin.trim() ? { cinNumber: cin.trim().toUpperCase() } : {}),
      industrySector: industry,
      sourcingMode,
      subscriptionPlan: plan,
      remainingFreeRFQs: Number(freeRfqs),
      accountSource,
      status: accountSource === 'public_system' ? 'SYNCED_LEGACY' : 'ACTIVE_VERIFIED',
      primaryPlantLocation: plantLocation.trim(),
      supportedMajorCategories: selectedMajors,
      supportedMinorCategories: minorCategoriesForSelection(selectedMajors),
      totalRFQsCreated: 0,
      totalSpend: formatCurrency(0),
    });

    setAddModalOpen(false);
    resetForm();
  };

  const handleEditBuyerSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedBuyerForEdit) return;

    const missing: string[] = [];
    if (!orgName.trim()) missing.push('Organization legal name');
    if (!corpEmail.trim()) missing.push('Corporate email');
    if (!phone.trim()) missing.push('Mobile number');
    if (missing.length > 0) {
      showToast('Validation Error', `Complete the required fields: ${missing.join(', ')}.`, 'warning');
      return;
    }

    updateBuyerAccount(selectedBuyerForEdit.id, {
      organizationName: orgName.trim(),
      brandName: brandName.trim(),
      corporateEmail: corpEmail.trim().toLowerCase(),
      mobileNumber: phone.trim(),
    });

    setEditModalOpen(false);
    setSelectedBuyerForEdit(null);
  };

  const handleExportCSV = () => {
    const headers = 'ID,Organization Name,Brand Name,Email,Contact Person,Phone,GSTIN,PAN,Industry,Sourcing Mode,Plan,Source,Status,Location\n';
    const rows = buyerAccounts
      .map(
        (b) =>
          `"${b.id}","${b.organizationName}","${b.brandName || ''}","${b.corporateEmail}","${b.contactPerson}","${b.mobileNumber}","${b.gstin}","${b.panNumber || ''}","${b.industrySector}","${b.sourcingMode}","${b.subscriptionPlan}","${b.accountSource}","${b.status}","${b.primaryPlantLocation}"`
      )
      .join('\n');

    const blob = new Blob([headers + rows], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `Public_Buyer_Database_Master_${new Date().toISOString().substring(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast('Export Complete', 'Buyer master directory exported to CSV.', 'info');
  };

  // Filtered Accounts
  const filteredAccounts = buyerAccounts.filter((b) => {
    const q = searchTerm.toLowerCase();
    const matchesSearch =
      searchTerm === '' ||
      b.organizationName.toLowerCase().includes(q) ||
      (b.brandName || '').toLowerCase().includes(q) ||
      b.contactPerson.toLowerCase().includes(q) ||
      b.corporateEmail.toLowerCase().includes(q) ||
      b.gstin.toLowerCase().includes(q) ||
      b.industrySector.toLowerCase().includes(q) ||
      b.primaryPlantLocation.toLowerCase().includes(q);

    const matchesSource = sourceFilter === 'ALL' || b.accountSource === sourceFilter;
    const matchesStatus = statusFilter === 'ALL' || b.status === statusFilter;

    return matchesSearch && matchesSource && matchesStatus;
  });

  const getSourceBadge = (source: BuyerAccount['accountSource']) => {
    switch (source) {
      case 'public_system':
        return (
          <span className="px-2 py-0.5 rounded-full text-[9px] font-bold bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800 flex items-center gap-1 shrink-0">
            <Database size={10} className="text-amber-600 dark:text-amber-400" />
            <span>Public System (Legacy)</span>
          </span>
        );
      case 'web_registration':
        return (
          <span className="px-2 py-0.5 rounded-full text-[9px] font-bold bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 flex items-center gap-1 shrink-0">
            <Globe size={10} className="text-indigo-600 dark:text-indigo-400" />
            <span>Web Registration</span>
          </span>
        );
      case 'enterprise_sso':
        return (
          <span className="px-2 py-0.5 rounded-full text-[9px] font-bold bg-purple-50 dark:bg-purple-950/60 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-800 flex items-center gap-1 shrink-0">
            <ShieldCheck size={10} className="text-purple-600 dark:text-purple-400" />
            <span>Enterprise SSO</span>
          </span>
        );
    }
  };

  const getStatusBadge = (status: BuyerAccount['status']) => {
    switch (status) {
      case 'ACTIVE_VERIFIED':
        return <span className="badge badge-emerald">Active &amp; Verified</span>;
      case 'SYNCED_LEGACY':
        return <span className="badge badge-amber">Legacy Public Record</span>;
      case 'PENDING_ALIGNMENT':
        return <span className="badge badge-blue">Pending Alignment</span>;
      default:
        return <span className="badge badge-blue">{status}</span>;
    }
  };

  return (
    <div className="space-y-3.5 animate-fade-in pb-6">
      {/* ── Top Header ── */}
      <div className="flex items-center justify-end gap-2 flex-wrap">
        <button onClick={handleOpenAddModal} className="btn btn-primary btn-sm font-bold shadow-sm flex items-center gap-1.5">
          <Plus size={14} /> Add Existing Public Buyer
        </button>
        <button onClick={handleExportCSV} className="btn btn-secondary btn-sm flex items-center gap-1">
          <Download size={13} /> Export Master
        </button>
      </div>

      {/* ── Current Session Buyer ── */}
      <div className="glass-panel p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 flex items-center gap-3 shadow-xs">
        <div className="w-10 h-10 rounded-xl bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
          <Database size={20} />
        </div>
        <div>
          <div className="text-[10px] uppercase font-bold text-slate-400">Current Session Buyer</div>
          <div className="text-xs font-bold text-indigo-600 dark:text-indigo-400 mono">
            <LoadingValue
              loading={isLoadingActiveBuyerAccount}
              size={12}
              label={UI_STRINGS.loadingStates.messages.buyerAccount}
            >
              {activeBuyerAccount?.organizationName || '—'}
            </LoadingValue>
          </div>
        </div>
      </div>

      {/* ── KPI Cards: Master Database Breakdown ── */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {/* Total Integrated Buyers */}
        <div className="rounded-2xl p-4 bg-white dark:bg-gray-900/80 border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col justify-between min-h-[110px] min-w-0 relative overflow-hidden">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Integrated Buyers</span>
            <Building2 size={16} className="text-indigo-600 dark:text-indigo-400" />
          </div>
          <div className="flex items-baseline gap-2 mt-2">
            <span className="text-3xl font-black text-slate-900 dark:text-white mono">
              <LoadingValue loading={isDirectoryLoading} size={24}>{buyerAccounts.length}</LoadingValue>
            </span>
            <span className="text-[10px] text-emerald-600 dark:text-emerald-400 font-bold bg-emerald-50 dark:bg-emerald-950/60 px-1.5 py-0.5 rounded">
              <LoadingValue loading={isDirectoryLoading} size={10}>
                {buyerAccounts.filter((b) => b.status === 'ACTIVE_VERIFIED').length}
              </LoadingValue>{' '}
              Verified
            </span>
          </div>
          <span className="text-[10px] text-slate-400">Master enterprise client directory</span>
          <div className="absolute bottom-0 left-0 right-0 h-1 bg-gradient-to-r from-indigo-500 to-cyan-500" />
        </div>

        {/* Aligned from Public System */}
        <div className="rounded-2xl p-4 bg-white dark:bg-gray-900/80 border border-amber-200 dark:border-amber-900/50 shadow-xs flex flex-col justify-between min-h-[110px] min-w-0 relative overflow-hidden">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-amber-700 dark:text-amber-400">Public System Accounts</span>
            <Database size={16} className="text-amber-600 dark:text-amber-400" />
          </div>
          <div className="flex items-baseline gap-2 mt-2">
            <span className="text-3xl font-black text-amber-700 dark:text-amber-300 mono">
              <LoadingValue loading={isDirectoryLoading} size={24}>
                {buyerAccounts.filter((b) => b.accountSource === 'public_system').length}
              </LoadingValue>
            </span>
            <span className="text-[10px] text-amber-700 dark:text-amber-300 font-bold bg-amber-50 dark:bg-amber-950/60 px-1.5 py-0.5 rounded">
              <LoadingValue loading={isDirectoryLoading} size={10}>
                {Math.round((buyerAccounts.filter((b) => b.accountSource === 'public_system').length / (buyerAccounts.length || 1)) * 100)}%
              </LoadingValue>{' '}
              Legacy
            </span>
          </div>
          <span className="text-[10px] text-slate-400">Accounts added from the public system</span>
          <div className="absolute bottom-0 left-0 right-0 h-1 bg-gradient-to-r from-amber-500 to-orange-500" />
        </div>

        {/* Web Registrations */}
        <div className="rounded-2xl p-4 bg-white dark:bg-gray-900/80 border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col justify-between min-h-[110px] min-w-0 relative overflow-hidden">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Web Signups / SSO</span>
            <Globe size={16} className="text-sky-600 dark:text-cyan-400" />
          </div>
          <div className="flex items-baseline gap-2 mt-2">
            <span className="text-3xl font-black text-slate-900 dark:text-white mono">
              <LoadingValue loading={isDirectoryLoading} size={24}>
                {buyerAccounts.filter((b) => b.accountSource !== 'public_system').length}
              </LoadingValue>
            </span>
            <span className="text-[10px] text-sky-600 dark:text-cyan-400 font-bold bg-sky-50 dark:bg-cyan-950/60 px-1.5 py-0.5 rounded">
              Portal Onboarded
            </span>
          </div>
          <span className="text-[10px] text-slate-400">New self-registered enterprise buyers</span>
          <div className="absolute bottom-0 left-0 right-0 h-1 bg-gradient-to-r from-sky-500 to-blue-500" />
        </div>

        {/* Active Sourcing Modes */}
        <div className="rounded-2xl p-4 bg-white dark:bg-gray-900/80 border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col justify-between min-h-[110px] min-w-0 relative overflow-hidden">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Sourcing Mode Split</span>
            <Layers size={16} className="text-purple-600 dark:text-purple-400" />
          </div>
          <div className="flex items-center gap-1.5 mt-2 flex-wrap">
            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300">
              V1:{' '}
              <LoadingValue loading={isDirectoryLoading} size={10}>
                {buyerAccounts.filter((b) => b.sourcingMode === 'mode_1').length}
              </LoadingValue>
            </span>
            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-sky-50 dark:bg-cyan-950 text-sky-700 dark:text-cyan-300">
              V2:{' '}
              <LoadingValue loading={isDirectoryLoading} size={10}>
                {buyerAccounts.filter((b) => b.sourcingMode === 'mode_2').length}
              </LoadingValue>
            </span>
            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300">
              V3:{' '}
              <LoadingValue loading={isDirectoryLoading} size={10}>
                {buyerAccounts.filter((b) => b.sourcingMode === 'mode_3').length}
              </LoadingValue>
            </span>
          </div>
          <span className="text-[10px] text-slate-400">Mode 1 Roster / Mode 2 Hybrid / Mode 3 AI</span>
          <div className="absolute bottom-0 left-0 right-0 h-1 bg-gradient-to-r from-purple-500 to-indigo-500" />
        </div>
      </div>

      {/* ── Table Controls & Search Filter Toolbar ── */}
      <div className="glass-panel p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 space-y-3">
        <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">
          {/* Search Input */}
          <div className="relative flex-1">
            <Search className="absolute left-3 top-2.5 text-slate-400" size={15} />
            <input
              type="text"
              placeholder="Search by Company Name, Contact Person, Corporate Email, GSTIN, Industry..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="has-leading-icon text-xs w-full"
            />
            {searchTerm && (
              <button aria-label="Clear Search" onClick={() => setSearchTerm('')} className="absolute right-3 top-2.5 text-slate-400 hover:text-slate-600">
                <X size={14} />
              </button>
            )}
          </div>

          {/* Filter Group: Source */}
          <div className="flex items-center gap-1 text-xs bg-slate-100 dark:bg-gray-800 p-1 rounded-xl shrink-0 overflow-x-auto">
            <button
              onClick={() => setSourceFilter('ALL')}
              className={`px-2.5 py-1 rounded-lg font-semibold transition-all ${
                sourceFilter === 'ALL'
                  ? 'bg-white dark:bg-gray-900 text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-600 dark:text-gray-400'
              }`}
            >
              All Sources (<LoadingValue loading={isDirectoryLoading} size={11}>{buyerAccounts.length}</LoadingValue>)
            </button>
            <button
              onClick={() => setSourceFilter('public_system')}
              className={`px-2.5 py-1 rounded-lg font-semibold transition-all flex items-center gap-1 ${
                sourceFilter === 'public_system'
                  ? 'bg-amber-600 text-white shadow-xs'
                  : 'text-amber-700 dark:text-amber-400'
              }`}
            >
              <Database size={11} /> Public DB (
              <LoadingValue loading={isDirectoryLoading} size={11}>
                {buyerAccounts.filter((b) => b.accountSource === 'public_system').length}
              </LoadingValue>
              )
            </button>
            <button
              onClick={() => setSourceFilter('web_registration')}
              className={`px-2.5 py-1 rounded-lg font-semibold transition-all flex items-center gap-1 ${
                sourceFilter === 'web_registration'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-slate-600 dark:text-gray-400'
              }`}
            >
              <Globe size={11} /> Web (
              <LoadingValue loading={isDirectoryLoading} size={11}>
                {buyerAccounts.filter((b) => b.accountSource === 'web_registration').length}
              </LoadingValue>
              )
            </button>
          </div>
          <button
            type="button"
            onClick={createBooleanSetterHandler(setShowAccountColumnSettings, true)}
            data-testid="buyer-accounts-column-settings-btn"
            aria-label="Column Settings"
            title="Column Settings"
            className="btn btn-secondary btn-xs inline-flex items-center gap-1 font-semibold shrink-0"
          >
            <Settings size={12} />
            <span>Column Settings</span>
          </button>
        </div>
      </div>

      <ColumnSettingsPopup
        isOpen={showAccountColumnSettings}
        onClose={createBooleanSetterHandler(setShowAccountColumnSettings, false)}
        columns={accountColumns}
        onSave={setAccountColumns}
        onReset={createColumnResetHandler(BUYER_ACCOUNTS_TABLE_COLUMNS, setAccountColumns)}
        title="Column Settings"
      />

      {/* ── Main Data Table ── */}
      <div className="rounded-2xl bg-white dark:bg-gray-900/80 border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse min-w-[1400px]">
            <thead>
              <tr className="bg-slate-50 dark:bg-gray-800/60 border-b border-slate-200 dark:border-gray-800 text-slate-500 dark:text-gray-400 font-bold uppercase tracking-wider text-[10px]">
                <th
                  onClick={createColumnSortClickHandler('organizationName', setAccountTableSort)}
                  aria-sort={getTableAriaSort(accountTableSort, 'organizationName')}
                  className={getTableColumnClass(accountColumns, 'organizationName', 'py-2 px-3 cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center gap-1">Organization <span aria-hidden="true">{getSortIndicatorSymbol(accountTableSort, 'organizationName')}</span></span>
                </th>
                <th
                  onClick={createColumnSortClickHandler('brandName', setAccountTableSort)}
                  aria-sort={getTableAriaSort(accountTableSort, 'brandName')}
                  className={getTableColumnClass(accountColumns, 'brandName', 'py-2 px-3 cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center gap-1">Brand <span aria-hidden="true">{getSortIndicatorSymbol(accountTableSort, 'brandName')}</span></span>
                </th>
                <th
                  onClick={createColumnSortClickHandler('accountSource', setAccountTableSort)}
                  aria-sort={getTableAriaSort(accountTableSort, 'accountSource')}
                  className={getTableColumnClass(accountColumns, 'accountSource', 'py-2 px-3 cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center gap-1">Source <span aria-hidden="true">{getSortIndicatorSymbol(accountTableSort, 'accountSource')}</span></span>
                </th>
                <th
                  onClick={createColumnSortClickHandler('contactPerson', setAccountTableSort)}
                  aria-sort={getTableAriaSort(accountTableSort, 'contactPerson')}
                  className={getTableColumnClass(accountColumns, 'contactPerson', 'py-2 px-3 cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center gap-1">Contact Person <span aria-hidden="true">{getSortIndicatorSymbol(accountTableSort, 'contactPerson')}</span></span>
                </th>
                <th
                  onClick={createColumnSortClickHandler('corporateEmail', setAccountTableSort)}
                  aria-sort={getTableAriaSort(accountTableSort, 'corporateEmail')}
                  className={getTableColumnClass(accountColumns, 'corporateEmail', 'py-2 px-3 cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center gap-1">Corporate Email <span aria-hidden="true">{getSortIndicatorSymbol(accountTableSort, 'corporateEmail')}</span></span>
                </th>
                <th
                  onClick={createColumnSortClickHandler('mobileNumber', setAccountTableSort)}
                  aria-sort={getTableAriaSort(accountTableSort, 'mobileNumber')}
                  className={getTableColumnClass(accountColumns, 'mobileNumber', 'py-2 px-3 cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center gap-1">Mobile <span aria-hidden="true">{getSortIndicatorSymbol(accountTableSort, 'mobileNumber')}</span></span>
                </th>
                <th
                  onClick={createColumnSortClickHandler('gstin', setAccountTableSort)}
                  aria-sort={getTableAriaSort(accountTableSort, 'gstin')}
                  className={getTableColumnClass(accountColumns, 'gstin', 'py-2 px-3 cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center gap-1">GSTIN <span aria-hidden="true">{getSortIndicatorSymbol(accountTableSort, 'gstin')}</span></span>
                </th>
                <th
                  onClick={createColumnSortClickHandler('panNumber', setAccountTableSort)}
                  aria-sort={getTableAriaSort(accountTableSort, 'panNumber')}
                  className={getTableColumnClass(accountColumns, 'panNumber', 'py-2 px-3 cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center gap-1">PAN <span aria-hidden="true">{getSortIndicatorSymbol(accountTableSort, 'panNumber')}</span></span>
                </th>
                <th
                  onClick={createColumnSortClickHandler('sourcingMode', setAccountTableSort)}
                  aria-sort={getTableAriaSort(accountTableSort, 'sourcingMode')}
                  className={getTableColumnClass(accountColumns, 'sourcingMode', 'py-2 px-3 cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center gap-1">Sourcing Mode <span aria-hidden="true">{getSortIndicatorSymbol(accountTableSort, 'sourcingMode')}</span></span>
                </th>
                <th
                  onClick={createColumnSortClickHandler('subscriptionPlan', setAccountTableSort)}
                  aria-sort={getTableAriaSort(accountTableSort, 'subscriptionPlan')}
                  className={getTableColumnClass(accountColumns, 'subscriptionPlan', 'py-2 px-3 cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center gap-1">Plan <span aria-hidden="true">{getSortIndicatorSymbol(accountTableSort, 'subscriptionPlan')}</span></span>
                </th>
                <th
                  onClick={createColumnSortClickHandler('primaryPlantLocation', setAccountTableSort)}
                  aria-sort={getTableAriaSort(accountTableSort, 'primaryPlantLocation')}
                  className={getTableColumnClass(accountColumns, 'primaryPlantLocation', 'py-2 px-3 cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center gap-1">Plant Location <span aria-hidden="true">{getSortIndicatorSymbol(accountTableSort, 'primaryPlantLocation')}</span></span>
                </th>
                <th
                  onClick={createColumnSortClickHandler('industrySector', setAccountTableSort)}
                  aria-sort={getTableAriaSort(accountTableSort, 'industrySector')}
                  className={getTableColumnClass(accountColumns, 'industrySector', 'py-2 px-3 cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center gap-1">Industry <span aria-hidden="true">{getSortIndicatorSymbol(accountTableSort, 'industrySector')}</span></span>
                </th>
                <th
                  onClick={createColumnSortClickHandler('supportedMajorCategories', setAccountTableSort)}
                  aria-sort={getTableAriaSort(accountTableSort, 'supportedMajorCategories')}
                  className={getTableColumnClass(accountColumns, 'supportedMajorCategories', 'py-2 px-3 cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center gap-1">Divisions <span aria-hidden="true">{getSortIndicatorSymbol(accountTableSort, 'supportedMajorCategories')}</span></span>
                </th>
                <th
                  onClick={createColumnSortClickHandler('status', setAccountTableSort)}
                  aria-sort={getTableAriaSort(accountTableSort, 'status')}
                  className={getTableColumnClass(accountColumns, 'status', 'py-2 px-3 cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center gap-1">Record Status <span aria-hidden="true">{getSortIndicatorSymbol(accountTableSort, 'status')}</span></span>
                </th>
                <th
                  onClick={createColumnSortClickHandler('totalRFQsCreated', setAccountTableSort)}
                  aria-sort={getTableAriaSort(accountTableSort, 'totalRFQsCreated')}
                  className={getTableColumnClass(accountColumns, 'totalRFQsCreated', 'py-2 px-3 cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center gap-1">Total RFQs <span aria-hidden="true">{getSortIndicatorSymbol(accountTableSort, 'totalRFQsCreated')}</span></span>
                </th>
                <th
                  onClick={createColumnSortClickHandler('totalSpend', setAccountTableSort)}
                  aria-sort={getTableAriaSort(accountTableSort, 'totalSpend')}
                  className={getTableColumnClass(accountColumns, 'totalSpend', 'py-2 px-3 cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center gap-1">Total Spend <span aria-hidden="true">{getSortIndicatorSymbol(accountTableSort, 'totalSpend')}</span></span>
                </th>
                <th className={getTableColumnClass(accountColumns, 'actions', 'py-2 px-3 text-right whitespace-nowrap')}>Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-gray-800/60">
              {isDirectoryLoading ? (
                <LoadingTableRow colSpan={17} message={UI_STRINGS.loadingStates.messages.buyers} />
              ) : filteredAccounts.length === 0 ? (
                <tr>
                  <td colSpan={17} className="py-12 text-center text-slate-400">
                    <Building2 size={32} className="mx-auto text-slate-300 dark:text-gray-600 mb-2" />
                    <p className="font-bold text-sm">No buyer accounts matching your query.</p>
                    <p className="text-xs mt-1">Try resetting the search filter or click &quot;Add Existing Public Buyer&quot;.</p>
                  </td>
                </tr>
              ) : (
                sortTableRows(filteredAccounts, accountTableSort).map((buyer) => {
                  const isActiveSession = activeBuyerAccount?.id === buyer.id;
                  const modeObj = SOURCING_MODES.find((m) => m.id === buyer.sourcingMode);

                  return (
                    <tr
                      key={buyer.id}
                      className={`hover:bg-slate-50/80 dark:hover:bg-gray-800/30 transition-colors ${
                        isActiveSession ? 'bg-indigo-50/40 dark:bg-indigo-950/20' : ''
                      }`}
                    >
                      {/* Col 1: Organization */}
                      <td className={getTableColumnClass(accountColumns, 'organizationName', 'py-2 px-3 align-middle whitespace-nowrap')}>
                        <div className="flex items-center gap-2">
                          <span className="font-bold text-slate-900 dark:text-white text-xs truncate max-w-[180px]" title={buyer.organizationName}>{buyer.organizationName}</span>
                          {isActiveSession && (
                            <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-indigo-600 text-white">
                              Active Session
                            </span>
                          )}
                          <span className="sr-only">{buyer.id}</span>
                        </div>
                      </td>

                      {/* Col 2: Brand */}
                      <td className={getTableColumnClass(accountColumns, 'brandName', 'py-2 px-3 align-middle whitespace-nowrap text-[11px] text-slate-500 dark:text-gray-400')}>
                        {buyer.brandName && (
                          <span className="truncate block max-w-[140px]" title={buyer.brandName}>{buyer.brandName}</span>
                        )}
                      </td>

                      {/* Col 3: Source */}
                      <td className={getTableColumnClass(accountColumns, 'accountSource', 'py-2 px-3 align-middle whitespace-nowrap')}>
                        {getSourceBadge(buyer.accountSource)}
                      </td>

                      {/* Col 4: Contact Person */}
                      <td className={getTableColumnClass(accountColumns, 'contactPerson', 'py-2 px-3 align-middle whitespace-nowrap')}>
                        <div className="font-semibold text-slate-800 dark:text-gray-200 truncate max-w-[140px]" title={buyer.contactPerson}>{buyer.contactPerson}</div>
                        {buyer.contactDesignation && (
                          <span className="sr-only">{buyer.contactDesignation}</span>
                        )}
                      </td>

                      {/* Col 5: Corporate Email */}
                      <td className={getTableColumnClass(accountColumns, 'corporateEmail', 'py-2 px-3 align-middle whitespace-nowrap')}>
                        <div className="text-[10px] text-indigo-600 dark:text-indigo-400 font-mono truncate max-w-[170px]" title={buyer.corporateEmail}>{buyer.corporateEmail}</div>
                      </td>

                      {/* Col 6: Mobile */}
                      <td className={getTableColumnClass(accountColumns, 'mobileNumber', 'py-2 px-3 align-middle whitespace-nowrap')}>
                        <div className="text-[10px] text-slate-500 font-mono">{buyer.mobileNumber}</div>
                      </td>

                      {/* Col 7: GSTIN */}
                      <td className={getTableColumnClass(accountColumns, 'gstin', 'py-2 px-3 align-middle whitespace-nowrap text-[11px]')}>
                        <span className="mono font-bold text-slate-700 dark:text-gray-300">{buyer.gstin}</span>
                      </td>

                      {/* Col 8: PAN */}
                      <td className={getTableColumnClass(accountColumns, 'panNumber', 'py-2 px-3 align-middle whitespace-nowrap text-[11px]')}>
                        {buyer.panNumber && (
                          <span className="mono text-slate-600 dark:text-gray-400">{buyer.panNumber}</span>
                        )}
                      </td>

                      {/* Col 9: Sourcing Mode */}
                      <td className={getTableColumnClass(accountColumns, 'sourcingMode', 'py-2 px-3 align-middle whitespace-nowrap')}>
                        <span
                          className="px-2 py-0.5 rounded text-[10px] font-bold tracking-wide inline-block"
                          style={{
                            backgroundColor: `${modeObj?.badgeColor}15`,
                            color: modeObj?.badgeColor,
                            border: `1px solid ${modeObj?.badgeColor}35`,
                          }}
                        >
                          {modeObj?.code}: {modeObj?.shortLabel}
                        </span>
                      </td>

                      {/* Col 10: Plan */}
                      <td className={getTableColumnClass(accountColumns, 'subscriptionPlan', 'py-2 px-3 align-middle whitespace-nowrap')}>
                        <div className="text-[10px] text-slate-500 dark:text-gray-400 capitalize">
                          Plan: <strong className="text-slate-700 dark:text-gray-300">{buyer.subscriptionPlan.replace('_', ' ')}</strong>
                        </div>
                        {buyer.subscriptionPlan === 'free_trial' && (
                          <div className="text-[9px] text-amber-700 dark:text-amber-300 font-semibold">
                            {buyer.remainingFreeRFQs} free RFQs remaining
                          </div>
                        )}
                      </td>

                      {/* Col 11: Plant Location */}
                      <td className={getTableColumnClass(accountColumns, 'primaryPlantLocation', 'py-2 px-3 align-middle whitespace-nowrap')}>
                        <div className="flex items-center gap-1 text-[11px] text-slate-700 dark:text-gray-300 font-medium max-w-[160px]">
                          <MapPin size={11} className="text-slate-400 shrink-0" />
                          <span className="truncate" title={buyer.primaryPlantLocation}>
                            {buyer.primaryPlantLocation || '—'}
                          </span>
                        </div>
                      </td>

                      {/* Col 12: Industry */}
                      <td className={getTableColumnClass(accountColumns, 'industrySector', 'py-2 px-3 align-middle whitespace-nowrap text-[10px] text-slate-400')}>
                        Industry: <strong className="text-slate-600 dark:text-gray-300">{buyer.industrySector || '—'}</strong>
                      </td>

                      {/* Col 13: Divisions */}
                      <td className={getTableColumnClass(accountColumns, 'supportedMajorCategories', 'py-2 px-3 align-middle')}>
                        <div className="flex items-center gap-1 flex-wrap max-w-[180px]">
                          {(buyer.supportedMajorCategories || []).slice(0, 2).map((cat, idx) => (
                            <span key={idx} className="px-1.5 py-0.2 rounded text-[9px] bg-slate-100 dark:bg-gray-800 text-slate-600 dark:text-gray-300 truncate max-w-[100px]" title={cat}>
                              {cat.replace('Engineering Spares - ', '')}
                            </span>
                          ))}
                          {(buyer.supportedMajorCategories || []).length > 2 && (
                            <span className="text-[9px] text-slate-400 font-bold">
                              +{(buyer.supportedMajorCategories || []).length - 2}
                            </span>
                          )}
                        </div>
                      </td>

                      {/* Col 14: Record Status */}
                      <td className={getTableColumnClass(accountColumns, 'status', 'py-2 px-3 align-middle whitespace-nowrap')}>
                        {getStatusBadge(buyer.status)}
                        <span className="sr-only">Last saved: {buyer.syncTimestamp || '—'}</span>
                      </td>

                      {/* Col 15: Total RFQs */}
                      <td className={getTableColumnClass(accountColumns, 'totalRFQsCreated', 'py-2 px-3 align-middle whitespace-nowrap text-[10px] text-slate-600 dark:text-gray-400')}>
                        {buyer.totalRFQsCreated} RFQs
                      </td>

                      {/* Col 16: Total Spend */}
                      <td className={getTableColumnClass(accountColumns, 'totalSpend', 'py-2 px-3 align-middle whitespace-nowrap text-[10px]')}>
                        <strong className="text-emerald-600 dark:text-emerald-400">{buyer.totalSpend}</strong>
                      </td>

                      {/* Col 17: Actions */}
                      <td className={getTableColumnClass(accountColumns, 'actions', 'py-2 px-3 text-right align-middle whitespace-nowrap')}>
                        <div className="flex items-center justify-end gap-1.5">
                          {!isActiveSession ? (
                            <button
                              onClick={() => alignActiveBuyerAccount(buyer.id)}
                              className="btn btn-secondary btn-xs font-bold text-indigo-600 dark:text-indigo-400 border-indigo-200 dark:border-indigo-800/60 hover:bg-indigo-50 flex items-center gap-1"
                              title="Align current workspace session to this buyer account"
                            >
                              <Link2 size={11} /> Align Session
                            </button>
                          ) : (
                            <span className="px-2 py-1 rounded text-[10px] font-bold text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800 flex items-center gap-1">
                              <Check size={11} /> Aligned
                            </span>
                          )}

                          <button
                            onClick={() => handleOpenEditModal(buyer)}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-gray-200 hover:bg-slate-100 dark:hover:bg-gray-800 transition-colors"
                            title="Edit Account Specifications"
                          >
                            <Edit3 size={13} />
                          </button>

                          <button
                            onClick={() => deleteBuyerAccount(buyer.id)}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors"
                            title="Delete Record"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* ═══════════════════════════════════════════════════════════════ */}
      {/* MODAL 1: ADD EXISTING PUBLIC BUYER ACCOUNT */}
      {/* ═══════════════════════════════════════════════════════════════ */}
      {addModalOpen && (
        <div
          onClick={createBackdropClickHandler(setAddModalOpen, false)}
          className="fixed inset-0 bg-slate-950/70 backdrop-blur-sm z-50 flex items-center justify-center p-4"
        >
          <div className="w-full max-w-2xl bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-3xl p-6 shadow-2xl space-y-4 max-h-[90vh] overflow-y-auto animate-scale-in">
            <div className="flex items-center justify-between border-b border-slate-100 dark:border-gray-800 pb-3">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-indigo-100 dark:bg-indigo-950 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
                  <Building2 size={18} />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                    Add / Align Existing Public Buyer Account
                  </h3>
                  <p className="text-[10px] text-slate-400">
                    Enter the organization details and assign its sourcing scope. Fields marked * are required.
                  </p>
                </div>
              </div>
              <button aria-label="Close Add Modal" onClick={() => setAddModalOpen(false)} className="text-slate-400 hover:text-slate-600">
                <X size={18} />
              </button>
            </div>

            <form noValidate onSubmit={handleAddBuyerSubmit} className="space-y-4 text-xs">
              {/* Row 1: Org Name & Brand */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                    Organization / Company Legal Name *
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="Legal name of the organization"
                    value={orgName}
                    onChange={(e) => setOrgName(e.target.value)}
                    className="w-full text-xs font-semibold"
                  />
                </div>
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                    Brand / Division Name
                  </label>
                  <input
                    type="text"
                    placeholder="Brand or division, if different"
                    value={brandName}
                    onChange={(e) => setBrandName(e.target.value)}
                    className="w-full text-xs"
                  />
                </div>
              </div>

              {/* Row 2: Corporate Email & Phone */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                    Corporate Email ID *
                  </label>
                  <input
                    type="email"
                    required
                    placeholder="procurement@company.com"
                    value={corpEmail}
                    onChange={(e) => setCorpEmail(e.target.value)}
                    className="w-full text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                    Mobile Number (WhatsApp Enabled) *
                  </label>
                  <input
                    type="tel"
                    required
                    placeholder="+91 XXXXX XXXXX"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    className="w-full text-xs font-mono"
                  />
                </div>
              </div>

              {/* Row 3: Contact Person & Designation */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                    Contact Person Name *
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="Full name"
                    value={contactName}
                    onChange={(e) => setContactName(e.target.value)}
                    className="w-full text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                    Designation / Title
                  </label>
                  <input
                    type="text"
                    placeholder="Chief Procurement Officer (CPO)"
                    value={contactDesig}
                    onChange={(e) => setContactDesig(e.target.value)}
                    className="w-full text-xs"
                  />
                </div>
              </div>

              {/* Row 4: Statutory GSTIN, PAN, Industry */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                    GSTIN Tax Number *
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="15-character GSTIN"
                    value={gstin}
                    onChange={(e) => setGstin(e.target.value)}
                    className="w-full text-xs font-mono font-bold"
                  />
                </div>
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                    PAN Number
                  </label>
                  <input
                    type="text"
                    placeholder="10-character PAN"
                    value={pan}
                    onChange={(e) => setPan(e.target.value)}
                    className="w-full text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                    Industry Sector
                  </label>
                  <select
                    value={industry}
                    onChange={(e) => setIndustry(e.target.value)}
                    className="w-full text-xs"
                  >
                    <option value="">Select industry sector</option>
                    <option value="Heavy Engineering & Manufacturing">Heavy Engineering</option>
                    <option value="EPC & Infrastructure Projects">EPC & Infrastructure</option>
                    <option value="Steel & Metallurgy Manufacturing">Steel & Metallurgy</option>
                    <option value="Automotive & Precision Forging">Automotive & Forging</option>
                    <option value="Power Distribution & Transmission">Power & Energy</option>
                    <option value="Chemical & Petrochemicals">Chemical & Process</option>
                  </select>
                </div>
              </div>

              {/* Row 5: Plant location, sourcing mode, tier, account source & free RFQs */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                    Primary Plant Location
                  </label>
                  <input
                    type="text"
                    placeholder="City or plant, state"
                    value={plantLocation}
                    onChange={(e) => setPlantLocation(e.target.value)}
                    className="w-full text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                    Free RFQs Remaining *
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    placeholder="0 or more"
                    value={freeRfqs}
                    onChange={(e) => setFreeRfqs(e.target.value)}
                    className="w-full text-xs font-mono"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-3 rounded-xl bg-slate-50 dark:bg-gray-800/40 border border-slate-200 dark:border-gray-800">
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                    Sourcing Mode *
                  </label>
                  <select
                    value={sourcingMode}
                    onChange={(e) => setSourcingMode(e.target.value as SourcingMode | '')}
                    className="w-full text-xs"
                  >
                    <option value="">Select sourcing mode</option>
                    <option value="mode_1">Mode 1: Client Roster Only</option>
                    <option value="mode_2">Mode 2: Hybrid Sourcing</option>
                    <option value="mode_3">Mode 3: AI Autonomous Sourcing</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                    Subscription Tier *
                  </label>
                  <select
                    value={plan}
                    onChange={(e) => setPlan(e.target.value as BuyerAccount['subscriptionPlan'] | '')}
                    className="w-full text-xs"
                  >
                    <option value="">Select subscription tier</option>
                    <option value="free_trial">Free Trial</option>
                    <option value="version_1">Mode 1</option>
                    <option value="version_2">Mode 2</option>
                    <option value="version_3">Mode 3</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                    Account Source *
                  </label>
                  <select
                    value={accountSource}
                    onChange={(e) => setAccountSource(e.target.value as BuyerAccount['accountSource'] | '')}
                    className="w-full text-xs"
                  >
                    <option value="">Select account source</option>
                    <option value="public_system">Public System Integration</option>
                    <option value="web_registration">Web Direct Signup</option>
                    <option value="enterprise_sso">Enterprise SSO Gateway</option>
                  </select>
                </div>
              </div>

              {/* Major Category Scope Selector */}
              <div>
                <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1.5">
                  Supported Procurement Divisions: *
                </label>
                <div className="flex flex-wrap gap-1.5 max-h-[140px] overflow-y-auto p-2 bg-slate-50 dark:bg-gray-800/40 rounded-xl border border-slate-200 dark:border-gray-800">
                  {isTaxonomyLoading ? (
                    <LoadingState compact className="w-full" message={UI_STRINGS.loadingStates.messages.categories} />
                  ) : categoryTaxonomy.length === 0 ? (
                    <p className="text-[10px] font-semibold text-amber-700 dark:text-amber-400">
                      {categoryTaxonomyError || UI_STRINGS.buyerProfile.taxonomyEmpty}
                    </p>
                  ) : null}
                  {categoryTaxonomy.map((cat) => {
                    const isSelected = selectedMajors.includes(cat.majorCategory);
                    return (
                      <button
                        type="button"
                        key={cat.majorCategory}
                        onClick={() => toggleMajorCategory(cat.majorCategory)}
                        className={`px-2 py-1 rounded-md text-[10px] font-semibold transition-all flex items-center gap-1 ${
                          isSelected
                            ? 'bg-indigo-600 text-white shadow-xs'
                            : 'bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-700 text-slate-600 dark:text-gray-300'
                        }`}
                      >
                        {isSelected && <Check size={10} />}
                        <span>{cat.majorCategory}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Modal Actions */}
              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100 dark:border-gray-800">
                <button
                  type="button"
                  onClick={() => setAddModalOpen(false)}
                  className="btn btn-secondary text-xs"
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary font-bold text-xs flex items-center gap-1.5">
                  <Save size={14} /> Add Buyer to Database
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ═══════════════════════════════════════════════════════════════ */}
      {/* MODAL 2: EDIT BUYER ACCOUNT SPECIFICATIONS */}
      {/* ═══════════════════════════════════════════════════════════════ */}
      {editModalOpen && (
        <div
          onClick={createBackdropClickHandler(setEditModalOpen, false)}
          className="fixed inset-0 bg-slate-950/70 backdrop-blur-sm z-50 flex items-center justify-center p-4"
        >
          <div className="w-full max-w-2xl bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-3xl p-6 shadow-2xl space-y-4 max-h-[90vh] overflow-y-auto animate-scale-in">
            <div className="flex items-center justify-between border-b border-slate-100 dark:border-gray-800 pb-3">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-indigo-100 dark:bg-indigo-950 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
                  <Edit3 size={18} />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                    Edit Buyer Account Specifications
                  </h3>
                  <p className="text-[10px] text-slate-400">
                    Update the organization name, brand, corporate email, and mobile number.
                  </p>
                </div>
              </div>
              <button
                aria-label="Close Edit Modal"
                onClick={() => {
                  setEditModalOpen(false);
                  setSelectedBuyerForEdit(null);
                }}
                className="text-slate-400 hover:text-slate-600"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleEditBuyerSubmit} className="space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                    Organization Legal Name *
                  </label>
                  <input
                    type="text"
                    required
                    value={orgName}
                    onChange={(e) => setOrgName(e.target.value)}
                    className="w-full text-xs font-semibold"
                  />
                </div>
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                    Brand / Division Name
                  </label>
                  <input
                    type="text"
                    value={brandName}
                    onChange={(e) => setBrandName(e.target.value)}
                    className="w-full text-xs"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                    Corporate Email ID *
                  </label>
                  <input
                    type="email"
                    required
                    value={corpEmail}
                    onChange={(e) => setCorpEmail(e.target.value)}
                    className="w-full text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                    Mobile Number *
                  </label>
                  <input
                    type="tel"
                    required
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    className="w-full text-xs font-mono"
                  />
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100 dark:border-gray-800">
                <button
                  type="button"
                  onClick={() => {
                    setEditModalOpen(false);
                    setSelectedBuyerForEdit(null);
                  }}
                  className="btn btn-secondary text-xs"
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary font-bold text-xs flex items-center gap-1.5">
                  <Save size={14} /> Update Specifications
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

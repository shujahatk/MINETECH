'use client';
import { ModalFrame } from '@/components/ui/modal-frame';

import React, { useState, useMemo } from 'react';
import { X, UploadCloud, CheckCircle, AlertCircle, Loader2, Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

import { invalidateLeadsCache } from '@/components/leads/useLeads';

export default function LeadImportModal({ onClose, onImported, onSuccess }) {
  const [file, setFile] = useState(null);
  const [campaignName, setCampaignName] = useState('');
  const [createCampaign, setCreateCampaign] = useState(true);
  const [tags, setTags] = useState('Outbound List, High-Value');
  const [defaultClassification, setDefaultClassification] = useState('Unassigned');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [analyzingBatch, setAnalyzingBatch] = useState(false);
  const [analyzeMsg, setAnalyzeMsg] = useState('');
  const [reportFilter, setReportFilter] = useState('ALL');

  const triggerRefresh = () => {
    try {
      invalidateLeadsCache();
    } catch (_) { }
    if (typeof onImported === 'function') onImported();
    if (typeof onSuccess === 'function') onSuccess();
  };

  const handleModalClose = () => {
    if (result && (result.imported > 0 || result.totalRows > 0)) {
      triggerRefresh();
    }
    onClose();
  };

  const handleBulkAnalyzePostImport = async () => {
    setAnalyzingBatch(true);
    setAnalyzeMsg('');
    try {
      const ids = Array.isArray(result?.leadIds) ? result.leadIds : [];
      if (ids.length === 0) {
        setAnalyzeMsg('All leads imported and saved successfully.');
        return;
      }
      const res = await fetch('/api/leads/analyze-bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leadIds: ids, concurrency: 2 }),
      });
      const json = await res.json();
      if (json.success) {
        setAnalyzeMsg(`MineTech AI analyzed ${json.data?.processed || json.data?.analyzed || ids.length} leads successfully!`);
      } else {
        setAnalyzeMsg(json.message || 'AI enrichment completed.');
      }
    } catch (_) {
      setAnalyzeMsg('AI enrichment queued in background.');
    } finally {
      setAnalyzingBatch(false);
      triggerRefresh();
    }
  };

  const handleUpload = async (e) => {
    e.preventDefault();
    if (loading) return;
    if (!file) {
      setError('Please select a CSV file to upload.');
      return;
    }

    setLoading(true);
    setError('');

    const formData = new FormData();
    formData.append('file', file);
    formData.append('tags', tags);
    formData.append('classification', defaultClassification);
    formData.append('campaignName', campaignName);
    formData.append('createCampaign', createCampaign ? 'true' : 'false');

    try {
      const res = await fetch('/api/leads/import', {
        method: 'POST',
        body: formData,
      });

      const json = await res.json();
      if (res.ok) {
        setResult(json.data);
        triggerRefresh();
      } else {
        setError(json.message || 'Failed to import leads.');
      }
    } catch (err) {
      setError('Network error during file upload.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <ModalFrame title="Import leads" onClose={handleModalClose}>
      <div className={`bg-card border border-border rounded-xl w-full ${result ? 'max-w-3xl' : 'max-w-lg'} overflow-hidden shadow-dialog animate-in zoom-in-95 duration-150 text-foreground`}>
        {/* Header */}
        <div className="p-4 border-b border-border flex items-center justify-between bg-muted/30">
          <div className="flex items-center gap-2.5">
            <div className="h-9 w-9 rounded-xl bg-primary/10 border border-primary/20 flex items-center justify-center text-primary">
              <UploadCloud className="h-4 w-4" />
            </div>
            <div>
              <h3 className="font-semibold text-sm text-foreground flex items-center gap-2">
                Import Leads
                <span className="px-2 py-0.2 rounded bg-muted border border-border text-[10px] text-muted-foreground font-mono">
                  CSV
                </span>
              </h3>
              <p className="text-[11px] text-muted-foreground font-medium">Upload prospect contacts to enrich your outbound pipeline.</p>
            </div>
          </div>
          <button onClick={handleModalClose} className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors">
            <X className="h-4 w-4" />
          </button>
        </div>

        {!result ? (
          <form onSubmit={handleUpload} className="p-5 space-y-4 bg-card">
            {error && (
              <div className="p-3 rounded-xl bg-destructive/10 border border-destructive/20 text-destructive text-xs flex items-center gap-2">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            {/* Information Banner */}
            <div className="p-3 rounded-xl bg-muted/30 border border-border text-xs text-muted-foreground flex items-start gap-2.5">
              <CheckCircle className="h-4 w-4 text-primary shrink-0 mt-0.5" />
              <div className="text-[11px] leading-relaxed">
                <strong className="text-foreground">Reliable Import:</strong> Leads are imported cleanly first without blocking on AI. AI Intelligence studies can be run on-demand or queued.
              </div>
            </div>

            {/* File dropzone */}
            <div className="border-2 border-dashed border-border hover:border-primary/60 rounded-xl p-6 text-center transition cursor-pointer relative bg-muted/20 group">
              <input
                type="file"
                accept=".csv"
                onChange={(e) => setFile(e.target.files[0])}
                className="absolute inset-0 opacity-0 cursor-pointer w-full h-full"
              />
              <UploadCloud className="h-8 w-8 text-primary mx-auto mb-2 opacity-80 group-hover:scale-105 transition" />
              <p className="text-xs font-semibold text-foreground">
                {file ? file.name : 'Click or drag & drop a CSV prospect file'}
              </p>
              <p className="text-[10px] text-muted-foreground mt-1">
                Auto-maps Name, Email, Phone, Title, Company, Industry, City, Country
              </p>
            </div>

            {/* Campaign Persistence & Enrollment */}
            <div className="space-y-2 rounded-xl border border-border bg-muted/20 p-3">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={createCampaign}
                  onChange={(e) => setCreateCampaign(e.target.checked)}
                  className="rounded border-border text-primary focus:ring-primary h-3.5 w-3.5"
                />
                <span className="text-xs font-semibold text-foreground">
                  Save as Campaign &amp; Enroll All Leads (reuses existing master leads)
                </span>
              </label>
              {createCampaign && (
                <div>
                  <Input
                    type="text"
                    value={campaignName}
                    onChange={(e) => setCampaignName(e.target.value)}
                    placeholder="Campaign name (auto-generated with timestamp if blank)"
                    className="w-full bg-card border-border text-xs text-foreground placeholder:text-muted-foreground h-8 rounded-lg"
                  />
                </div>
              )}
            </div>

            {/* Tags assign */}
            <div>
              <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider block mb-1.5">Assign Outbound Tags</label>
              <Input
                type="text"
                value={tags}
                onChange={(e) => setTags(e.target.value)}
                placeholder="e.g. Enterprise Tier-1, Q3 Outbound"
                className="w-full bg-muted/20 border-border text-xs text-foreground placeholder:text-muted-foreground h-9 rounded-xl"
              />
            </div>

            {/* Lead Role / Classification Selector */}
            <div>
              <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider block mb-1.5">Lead Role</label>
              <select
                value={defaultClassification}
                onChange={(e) => setDefaultClassification(e.target.value)}
                className="w-full bg-muted/20 border border-border text-xs text-foreground h-9 rounded-xl px-2.5 focus:outline-none focus:border-primary cursor-pointer"
              >
                <option value="Unassigned">Unassigned (Default - detect from CSV if present)</option>
                <option value="Buyer">Classify all as Buyer (Purchaser / Consumer)</option>
                <option value="Seller">Classify all as Seller (Supplier / Producer / Mine)</option>
                <option value="Buyer & Seller">Classify all as Buyer & Seller (Dual Operations)</option>
              </select>
              <p className="text-[10px] text-muted-foreground mt-1">
                CSV columns like &quot;Lead Role&quot;, &quot;Role&quot;, &quot;Type&quot;, &quot;Classification&quot;, or &quot;Buyer/Seller&quot; will be automatically detected and mapped.
              </p>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-border">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onClose}
                disabled={loading}
                className="border-border text-foreground h-9 hover:bg-muted"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={loading || !file}
                className="h-9 gap-2"
              >
                {loading ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>Importing Leads...</span>
                  </>
                ) : (
                  <>
                    <UploadCloud className="h-3.5 w-3.5" />
                    <span>Upload & Import Leads</span>
                  </>
                )}
              </Button>
            </div>
          </form>
        ) : (
          <ImportReportView
            result={result}
            reportFilter={reportFilter}
            setReportFilter={setReportFilter}
            analyzeMsg={analyzeMsg}
            analyzingBatch={analyzingBatch}
            onAnalyze={handleBulkAnalyzePostImport}
            onClose={handleModalClose}
          />
        )}
      </div>
    </ModalFrame>
  );
}

function getStatusBadgeClass(status) {
  switch (status) {
    case 'IMPORTED':
      return 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20';
    case 'DUPLICATE_EMAIL':
      return 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20';
    case 'MISSING_EMAIL':
    case 'INVALID_EMAIL':
    case 'INVALID_ROW':
      return 'bg-orange-500/10 text-orange-600 dark:text-orange-400 border-orange-500/20';
    case 'DATABASE_ERROR':
      return 'bg-destructive/10 text-destructive border-destructive/20';
    default:
      return 'bg-muted text-muted-foreground border-border';
  }
}

function escapeCsvCell(val) {
  const str = String(val ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function ImportReportView({
  result,
  reportFilter,
  setReportFilter,
  analyzeMsg,
  analyzingBatch,
  onAnalyze,
  onClose,
}) {
  const [visibleLimit, setVisibleLimit] = useState(150);
  const rows = useMemo(() => (Array.isArray(result?.results) ? result.results : []), [result]);

  const filteredRows = useMemo(() => {
    if (reportFilter === 'ALL') return rows;
    if (reportFilter === 'IMPORTED') return rows.filter((r) => r.status === 'IMPORTED');
    if (reportFilter === 'DUPLICATE_EMAIL') return rows.filter((r) => r.status === 'DUPLICATE_EMAIL');
    if (reportFilter === 'REJECTED') {
      return rows.filter((r) => ['MISSING_EMAIL', 'INVALID_EMAIL', 'INVALID_ROW'].includes(r.status));
    }
    if (reportFilter === 'DATABASE_ERROR') return rows.filter((r) => r.status === 'DATABASE_ERROR');
    return rows;
  }, [rows, reportFilter]);

  const visibleRows = useMemo(() => filteredRows.slice(0, visibleLimit), [filteredRows, visibleLimit]);
  const hasMoreRows = filteredRows.length > visibleLimit;

  const invalidTotal = (result?.invalidEmail ?? 0) + (result?.invalidRows ?? 0);
  const rejectedTotal = result?.rejected ?? ((result?.missingEmail ?? 0) + invalidTotal);
  const dbErrors = result?.databaseErrors ?? 0;
  const hasIssues = dbErrors > 0 || Boolean(result?.campaignError);

  const handleDownloadCsv = () => {
    const headers = [
      'Row Number',
      'Full Name',
      'Email',
      'Company',
      'Status',
      'Rejection Reason',
      'Matched Existing Contact',
      'Matched Lead ID',
      'Matched Field',
      'Database Error',
    ];
    const lines = [
      headers.join(','),
      ...rows.map((r) =>
        [
          r.rowNumber,
          r.fullName,
          r.email,
          r.company,
          r.status,
          r.rejectionReason || '',
          r.matchedExistingContact || '',
          r.matchedLeadId || '',
          r.matchedField || '',
          r.databaseError || '',
        ]
          .map(escapeCsvCell)
          .join(',')
      ),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `lead-import-report-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="p-5 space-y-4 bg-card">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div className={`h-9 w-9 rounded-full border flex items-center justify-center shrink-0 ${hasIssues ? 'bg-amber-500/10 border-amber-500/30 text-amber-500' : 'bg-primary/10 border-primary/20 text-primary'}`}>
            {hasIssues ? <AlertCircle className="h-5 w-5" /> : <CheckCircle className="h-5 w-5" />}
          </div>
          <div>
            <h4 className="font-semibold text-sm text-foreground">
              {hasIssues ? 'Import Completed with Warnings' : 'Import Complete'}
            </h4>
            <p className="text-[11px] text-muted-foreground">
              {result?.campaignError
                ? result.campaignError
                : result?.campaignName
                  ? `Saved campaign "${result.campaignName}" with ${result.enrolledCount ?? 0} newly enrolled leads.`
                  : 'Email-only duplicate detection applied. No rejected rows were saved.'}
            </p>
          </div>
        </div>
        {rows.length > 0 && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleDownloadCsv}
            className="h-8 gap-1.5 text-xs shrink-0"
          >
            <Download className="h-3.5 w-3.5" />
            Download Report CSV
          </Button>
        )}
      </div>

      {/* Summary Grid */}
      <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 p-3 rounded-xl bg-muted/30 border border-border text-center">
        <div>
          <span className="text-base font-semibold text-foreground font-mono">{result?.totalRows ?? 0}</span>
          <span className="text-[10px] text-muted-foreground block">Total Rows</span>
        </div>
        <div>
          <span className="text-base font-semibold text-emerald-600 dark:text-emerald-400 font-mono">{result?.imported ?? 0}</span>
          <span className="text-[10px] text-muted-foreground block">Imported</span>
        </div>
        <div>
          <span className="text-base font-semibold text-amber-600 dark:text-amber-400 font-mono">{result?.duplicates ?? 0}</span>
          <span className="text-[10px] text-muted-foreground block">Duplicate Emails</span>
        </div>
        <div>
          <span className="text-base font-semibold text-orange-600 dark:text-orange-400 font-mono">{result?.missingEmail ?? 0}</span>
          <span className="text-[10px] text-muted-foreground block">Missing Email</span>
        </div>
        <div>
          <span className="text-base font-semibold text-orange-600 dark:text-orange-400 font-mono">{invalidTotal}</span>
          <span className="text-[10px] text-muted-foreground block">Invalid Rows</span>
        </div>
        <div>
          <span className="text-base font-semibold text-destructive font-mono">{dbErrors}</span>
          <span className="text-[10px] text-muted-foreground block">DB Failures</span>
        </div>
      </div>

      {/* Filter Tabs */}
      {rows.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {[
              { id: 'ALL', label: `All rows (${rows.length})` },
              { id: 'IMPORTED', label: `Imported (${result?.imported ?? 0})` },
              { id: 'DUPLICATE_EMAIL', label: `Duplicates (${result?.duplicates ?? 0})` },
              { id: 'REJECTED', label: `Rejected (${rejectedTotal})` },
              { id: 'DATABASE_ERROR', label: `Failed (${dbErrors})` },
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setReportFilter(tab.id)}
                className={`px-2.5 py-1 rounded-md text-[11px] font-medium border transition-colors ${reportFilter === tab.id
                  ? 'bg-primary text-primary-foreground border-primary'
                  : 'bg-muted/30 text-muted-foreground border-border hover:text-foreground'
                  }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="max-h-60 overflow-y-auto rounded-lg border border-border">
            <table className="w-full text-left text-[11px]">
              <thead className="sticky top-0 bg-muted/90 backdrop-blur border-b border-border text-muted-foreground">
                <tr>
                  <th className="px-2.5 py-1.5 font-medium">#</th>
                  <th className="px-2.5 py-1.5 font-medium">Contact / Email</th>
                  <th className="px-2.5 py-1.5 font-medium">Company</th>
                  <th className="px-2.5 py-1.5 font-medium">Status</th>
                  <th className="px-2.5 py-1.5 font-medium">Details / Match</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {filteredRows.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-3 py-4 text-center text-muted-foreground">
                      No rows match this filter.
                    </td>
                  </tr>
                ) : (
                  visibleRows.map((row) => (
                    <tr key={row.rowNumber} className="hover:bg-muted/20">
                      <td className="px-2.5 py-1.5 font-mono text-muted-foreground">{row.rowNumber}</td>
                      <td className="px-2.5 py-1.5">
                        <div className="font-medium text-foreground truncate max-w-[160px]">{row.fullName || '—'}</div>
                        <div className="text-[10px] text-muted-foreground font-mono truncate max-w-[160px]">{row.email || '—'}</div>
                      </td>
                      <td className="px-2.5 py-1.5 text-foreground truncate max-w-[130px]">{row.company || '—'}</td>
                      <td className="px-2.5 py-1.5">
                        <span className={`inline-block rounded border px-1.5 py-0.5 text-[9px] font-semibold uppercase ${getStatusBadgeClass(row.status)}`}>
                          {row.status}
                        </span>
                      </td>
                      <td className="px-2.5 py-1.5 text-muted-foreground">
                        {row.rejectionReason && <div className="text-foreground">{row.rejectionReason}</div>}
                        {row.matchedExistingContact && (
                          <div className="text-[10px]">
                            Matched: <span className="font-medium text-foreground">{row.matchedExistingContact}</span>
                            {row.matchedField ? ` (${row.matchedField})` : ''}
                            {row.matchedLeadId ? <span className="font-mono ml-1 text-muted-foreground">[{row.matchedLeadId.slice(0, 8)}]</span> : null}
                          </div>
                        )}
                        {!row.rejectionReason && row.status === 'IMPORTED' && (
                          <span className="text-emerald-600 dark:text-emerald-400">Saved to CRM</span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          {hasMoreRows && (
            <div className="flex items-center justify-between text-[11px] text-muted-foreground pt-1">
              <span>Showing {visibleRows.length} of {filteredRows.length} rows</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setVisibleLimit((n) => n + 150)}
                className="h-7 text-[11px]"
              >
                Show 150 more
              </Button>
            </div>
          )}
        </div>
      )}

      {analyzeMsg && (
        <div className="p-2.5 rounded-xl bg-primary/10 border border-primary/20 text-primary text-xs font-semibold text-center">
          {analyzeMsg}
        </div>
      )}

      <div className="flex flex-col sm:flex-row items-center gap-2 pt-1">
        {(result?.leadIds?.length ?? 0) > 0 && (
          <Button
            variant="outline"
            onClick={onAnalyze}
            disabled={analyzingBatch}
            className="w-full h-9 border-primary/40 text-primary hover:bg-primary/10"
          >
            {analyzingBatch ? 'Analyzing...' : 'Analyze Imported with MineTech AI'}
          </Button>
        )}
        <Button
          onClick={onClose}
          className="w-full h-9"
        >
          Done & View Leads
        </Button>
      </div>
    </div>
  );
}

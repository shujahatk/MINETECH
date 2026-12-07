import { supabaseAdmin } from '../supabase.js';
import { mapCsvHeaders } from './leadService.js';
import { scoreBatchWithClaude } from './leadScoringService.js';
import { generateDefaultCampaignName } from './campaignService.js';
import { invalidateFilterOptionsCache } from './leadListService.js';

export const IMPORT_ROW_STATUS = {
  IMPORTED: 'IMPORTED',
  DUPLICATE_EMAIL: 'DUPLICATE_EMAIL',
  MISSING_EMAIL: 'MISSING_EMAIL',
  INVALID_EMAIL: 'INVALID_EMAIL',
  INVALID_ROW: 'INVALID_ROW',
  DATABASE_ERROR: 'DATABASE_ERROR',
};

const EMAIL_FORMAT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function normalizeImportEmail(raw) {
  if (raw === null || raw === undefined) return '';
  return String(raw).trim().toLowerCase();
}

export function isValidEmailFormat(email) {
  if (!email || typeof email !== 'string') return false;
  return EMAIL_FORMAT_RE.test(email.trim());
}

function formatMatchedContactLabel(lead) {
  if (!lead) return null;
  const name = (lead.full_name || '').trim();
  const company = (lead.company || '').trim();
  if (name && company) return `${name} (${company})`;
  return name || company || lead.email || null;
}

function sanitizeDbErrorMessage(err) {
  const msg = String(err?.message || '').toLowerCase();
  if (msg.includes('duplicate key') || msg.includes('unique')) {
    return 'Concurrent import conflict on email address';
  }
  return 'Failed to save lead to database';
}

function resolveRowClassification(row, defaultClassification) {
  const rawRole = String(
    row.classification ||
    row.Classification ||
    row.lead_role ||
    row['Lead Role'] ||
    row.leadRole ||
    row.role ||
    row.Role ||
    row['Buyer/Seller'] ||
    row['Buyer / Seller'] ||
    row.buyer_or_seller ||
    ''
  ).toLowerCase().trim();

  if (
    (rawRole.includes('buyer') && (rawRole.includes('seller') || rawRole.includes('supplier') || rawRole.includes('exporter'))) ||
    rawRole === 'buyer_and_seller' ||
    rawRole.includes('both') ||
    rawRole.includes('buyer & seller') ||
    rawRole.includes('buyer and seller')
  ) {
    return 'Buyer & Seller';
  }
  if (rawRole === 'buyer' || rawRole === 'buyers' || rawRole === 'purchaser' || rawRole === 'importer') {
    return 'Buyer';
  }
  if (rawRole === 'seller' || rawRole === 'sellers' || rawRole === 'supplier' || rawRole === 'exporter') {
    return 'Seller';
  }
  if (['Buyer', 'Seller', 'Buyer & Seller'].includes(defaultClassification)) {
    return defaultClassification;
  }
  return 'Unassigned';
}

function buildLeadPayload(row, columnMap, { defaultTags, defaultClassification, assignedUserId }) {
  const company = String(
    row[columnMap.company] ||
    row.company_name ||
    row['Company Name'] ||
    row.Supplier ||
    row['Supplier name'] ||
    row.Company ||
    row.company ||
    ''
  ).trim();
  const firstName = String(row[columnMap.first_name] || row.first_name || row['First Name'] || '').trim();
  const lastName = String(row[columnMap.last_name] || row.last_name || row['Last Name'] || '').trim();
  const contactRoute = String(row[columnMap.public_contact_route] || row['Public contact route'] || row.Contact || '').trim();
  let fullName = String(row[columnMap.name] || row.full_name || row['Full Name'] || row.Name || row.name || `${firstName} ${lastName}`).trim();
  if (!fullName && contactRoute) {
    fullName = contactRoute.split(/[,;\n]/)[0].trim();
  }
  if (!fullName && company) {
    fullName = `${company} Commercial Desk`;
  }

  const rawEmail = row[columnMap.email] ?? row.email ?? row.Email ?? '';
  const email = normalizeImportEmail(rawEmail);
  const phone = String(row[columnMap.phone] || row.phone || row.Phone || '').trim();
  const jobTitle = String(row[columnMap.job_title] || row.Title || row.title || row.Position || row.role || row.job_title || 'Commercial / Sourcing Lead').trim();
  const website = String(row[columnMap.website] || row.Website || row.website || '').trim();
  const supplierType = String(row[columnMap.supplier_type] || row['Supplier type'] || row.lead_type || row['Lead Type'] || '').trim();
  const industry = String(row[columnMap.niche] || row[columnMap.industry] || row.Industry || row.industry || supplierType || 'Industrial Minerals').trim();

  const locationNote = String(row[columnMap.location_note] || row['Location / origin note'] || row.Location || '').trim();
  let city = String(row[columnMap.city] || row.city || row.City || '').trim();
  const state = String(row[columnMap.state] || row.state || row.State || '').trim();
  let country = String(row[columnMap.country] || row.country || row.Country || '').trim();
  const timezone = String(row.timezone || row.Timezone || 'UTC').trim() || 'UTC';

  if (locationNote && (!country || !city)) {
    const parts = locationNote.split(/[\/,;-]/).map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2) {
      city = city || parts[0];
      country = country || parts[1];
    } else if (parts.length === 1) {
      country = country || parts[0];
    }
  }

  const priority = String(row[columnMap.priority] || row.Priority || row.priority || 'A').trim().toUpperCase();
  const rank = String(row[columnMap.rank] || row.Rank || row.lead_id || row.id || '').trim();
  const materials = String(
    row[columnMap.materials] ||
    row.Materials ||
    row.materials ||
    row.product ||
    row.Product ||
    row.mineral ||
    row.Mineral ||
    ''
  ).trim();
  const productFit = String(
    row[columnMap.product_fit] ||
    row['Product / application fit'] ||
    row.Application ||
    row.application ||
    row.applications ||
    row.Applications ||
    ''
  ).trim();
  const publicEvidence = String(row[columnMap.evidence] || row['Public service evidence'] || row['Evidence basis'] || '').trim();
  const confirmBeforeBuying = String(row[columnMap.confirm_before_buying] || row['Confirm before buying'] || '').trim();
  const sourceLinks = String(
    row[columnMap.source_links] ||
    row['Source links'] ||
    [row.product_source_url, row.contact_source_url].filter(Boolean).join(', ') ||
    ''
  ).trim();
  const notes = String(row[columnMap.notes] || row.notes || row.Notes || '').trim();
  const rowTags = row[columnMap.tags] ? String(row[columnMap.tags]).split(',').map((t) => t.trim()).filter(Boolean) : [];

  const detectedCategory =
    materials ||
    (row['Bleaching earth'] ? 'Bleaching Earth' : null) ||
    (row.Bentonite ? 'Bentonite' : null) ||
    (row.Kaolin ? 'Kaolin' : null) ||
    (row['Calcium carbonate'] ? 'Calcium Carbonate' : null) ||
    'Industrial Minerals';

  const generatedTags = Array.from(
    new Set([
      ...defaultTags,
      ...rowTags,
      priority ? `Priority-${priority}` : null,
      materials ? materials.split(/[,;\/]/).map((m) => m.trim()) : null,
      row['Bleaching earth'] ? 'Bleaching Earth' : null,
      row.Bentonite ? 'Bentonite' : null,
      row.Kaolin ? 'Kaolin' : null,
      row['Calcium carbonate'] ? 'Calcium Carbonate' : null,
    ].flat().filter(Boolean))
  );

  const rowClassification = resolveRowClassification(row, defaultClassification);

  const hasAnyContent = Boolean(company || fullName || email || phone || firstName || lastName);

  return {
    hasAnyContent,
    email,
    fullName: fullName || '',
    company: company || '',
    leadObject: {
      first_name: firstName || (fullName ? fullName.split(' ')[0] : 'Commercial'),
      last_name: lastName || (fullName && fullName.split(' ').length > 1 ? fullName.split(' ').slice(1).join(' ') : 'Lead'),
      full_name: fullName || email,
      email,
      phone,
      company: company || fullName || email,
      job_title: jobTitle,
      website,
      industry,
      niche: industry,
      classification: rowClassification,
      location: { city, state, country, timezone },
      tags: generatedTags,
      status: 'NEW',
      pipeline_stage: 'NEW',
      assigned_to: assignedUserId,
      custom_fields: {
        classification: rowClassification,
        lead_role: rowClassification,
        leadRole: rowClassification,
        priority,
        rank,
        supplier_type: supplierType,
        company_type: supplierType,
        materials: materials || detectedCategory,
        product_category: detectedCategory,
        application: productFit,
        product_fit: productFit,
        required_specifications: confirmBeforeBuying,
        confirm_before_buying: confirmBeforeBuying,
        public_contact_route: contactRoute,
        source_links: sourceLinks,
        evidence_basis: publicEvidence,
        country,
        state,
        city,
        notes,
        mineral_flags: {
          bentonite: row.Bentonite || row.bentonite || (detectedCategory.toLowerCase().includes('bentonite') ? 'Bentonite' : ''),
          kaolin: row.Kaolin || row.kaolin || (detectedCategory.toLowerCase().includes('kaolin') ? 'Kaolin' : ''),
          bleaching_earth: row['Bleaching earth'] || row.bleaching_earth || (detectedCategory.toLowerCase().includes('bleaching') ? 'Bleaching Earth' : ''),
          calcium_carbonate: row['Calcium carbonate'] || row.calcium_carbonate || (detectedCategory.toLowerCase().includes('calcium') ? 'Calcium Carbonate' : ''),
        },
        original_imported_data: row,
      },
      enrich_data: {
        rawEvidence: [publicEvidence, sourceLinks ? `Sources: ${sourceLinks}` : ''].filter(Boolean).join('\n'),
      },
      notes,
    },
  };
}

/**
 * Fetch existing leads by normalized email ONLY.
 * Selects minimal columns (id, email, full_name, company) to avoid loading heavy JSON/phone blobs.
 */
async function fetchExistingByNormalizedEmail(db, candidateEmails) {
  const existingByEmail = new Map();
  if (!candidateEmails || candidateEmails.length === 0) {
    return existingByEmail;
  }

  const { data: existingLeads, error } = await db
    .from('leads')
    .select('id, email, full_name, company')
    .not('email', 'is', null)
    .neq('email', '');

  if (error) {
    throw new Error(`Failed to check existing lead emails: ${error.message}`);
  }

  const candidateSet = new Set(candidateEmails);
  for (const lead of existingLeads || []) {
    const norm = normalizeImportEmail(lead.email);
    if (norm && candidateSet.has(norm) && !existingByEmail.has(norm)) {
      existingByEmail.set(norm, lead);
    }
  }
  return existingByEmail;
}

/**
 * Process a CSV/Excel lead import with strict email-only duplicate detection,
 * zero persistence/enrollment of rejected rows, per-row reporting, and safe
 * concurrent/partial-failure recovery.
 */
export async function processLeadImport({
  rows = [],
  fileName = '',
  defaultTags = [],
  submittedCampaignName = '',
  shouldCreateCampaign = true,
  defaultClassification = 'Unassigned',
  assignedUserId = null,
  isPreview = false,
  db = supabaseAdmin,
  scoreBatch = scoreBatchWithClaude,
}) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      success: false,
      statusCode: 400,
      message: 'Uploaded file or text contains no rows',
    };
  }

  const columnMap = mapCsvHeaders(Object.keys(rows[0] || {}));

  // Parse all rows first so we only query DB for candidate emails present in this batch
  const parsedRows = rows.map((row, index) => ({
    rowNumber: index + 1,
    ...buildLeadPayload(row, columnMap, {
      defaultTags,
      defaultClassification,
      assignedUserId,
    }),
  }));

  const candidateEmails = Array.from(
    new Set(
      parsedRows
        .map((r) => r.email)
        .filter((e) => e && isValidEmailFormat(e))
    )
  );

  const existingByEmail = await fetchExistingByNormalizedEmail(db, candidateEmails);
  const seenInBatch = new Map();

  const rowReports = new Array(parsedRows.length);
  const candidatesToInsert = [];

  for (let i = 0; i < parsedRows.length; i++) {
    const item = parsedRows[i];
    const baseReport = {
      rowNumber: item.rowNumber,
      fullName: item.fullName || '',
      email: item.email || '',
      company: item.company || '',
      status: null,
      rejectionReason: null,
      matchedExistingContact: null,
      matchedLeadId: null,
      matchedField: null,
      databaseError: null,
    };

    if (!item.hasAnyContent) {
      rowReports[i] = {
        ...baseReport,
        status: IMPORT_ROW_STATUS.INVALID_ROW,
        rejectionReason: 'Empty or invalid row',
      };
      continue;
    }

    if (!item.email) {
      rowReports[i] = {
        ...baseReport,
        status: IMPORT_ROW_STATUS.MISSING_EMAIL,
        rejectionReason: 'Missing email',
      };
      continue;
    }

    if (!isValidEmailFormat(item.email)) {
      rowReports[i] = {
        ...baseReport,
        status: IMPORT_ROW_STATUS.INVALID_EMAIL,
        rejectionReason: 'Invalid email format',
      };
      continue;
    }

    const dbMatch = existingByEmail.get(item.email);
    if (dbMatch) {
      rowReports[i] = {
        ...baseReport,
        status: IMPORT_ROW_STATUS.DUPLICATE_EMAIL,
        rejectionReason: 'Email already exists in CRM',
        matchedExistingContact: formatMatchedContactLabel(dbMatch),
        matchedLeadId: dbMatch.id,
        matchedField: 'email',
      };
      continue;
    }

    const batchMatch = seenInBatch.get(item.email);
    if (batchMatch) {
      rowReports[i] = {
        ...baseReport,
        status: IMPORT_ROW_STATUS.DUPLICATE_EMAIL,
        rejectionReason: `Duplicate email in uploaded CSV (row ${batchMatch.rowNumber})`,
        matchedExistingContact: formatMatchedContactLabel(batchMatch),
        matchedLeadId: null,
        matchedField: 'email',
      };
      continue;
    }

    seenInBatch.set(item.email, {
      rowNumber: item.rowNumber,
      full_name: item.fullName,
      company: item.company,
      email: item.email,
    });

    candidatesToInsert.push({ reportIndex: i, leadObject: item.leadObject });
  }

  // Score valid candidate leads (non-rejected only)
  const scoredLeads = candidatesToInsert.length > 0
    ? await scoreBatch(candidatesToInsert.map((c) => c.leadObject))
    : [];

  if (isPreview) {
    const previewReports = rowReports.map((r, idx) => {
      if (r) return r;
      const item = parsedRows[idx];
      return {
        rowNumber: item.rowNumber,
        fullName: item.fullName,
        email: item.email,
        company: item.company,
        status: 'READY_TO_IMPORT',
        rejectionReason: null,
        matchedExistingContact: null,
        matchedLeadId: null,
        matchedField: null,
        databaseError: null,
      };
    });
    const summary = buildImportSummary(previewReports, rows.length);
    return {
      success: true,
      preview: true,
      summary: {
        ...summary,
        validRows: candidatesToInsert.length,
        duplicateRows: summary.duplicates,
      },
      results: previewReports,
      sample: scoredLeads.slice(0, 8),
    };
  }

  // Build insert payloads strictly for validated, non-duplicate rows
  const nowIso = new Date().toISOString();
  const recordsToInsert = scoredLeads.map((l) => ({
    first_name: l.first_name,
    last_name: l.last_name,
    full_name: l.full_name,
    email: l.email,
    phone: l.phone || '',
    company: l.company,
    job_title: l.job_title,
    website: l.website,
    industry: l.industry,
    niche: l.niche,
    location: l.location,
    tags: l.tags,
    status: 'NEW',
    pipeline_stage: 'NEW',
    assigned_to: l.assigned_to,
    score: l.score || l.scoring?.compositeScore || 75,
    custom_fields: {
      ...(l.custom_fields || {}),
      classification: l.classification || 'Unassigned',
      lead_role: l.classification || 'Unassigned',
      leadRole: l.classification || 'Unassigned',
      scoring: l.scoring || {
        fitScore: l.score || 80,
        intentScore: 75,
        engagementScore: 70,
        compositeScore: l.score || 78,
      },
    },
    enrich_data: l.enrich_data || {},
    notes: l.notes || '',
    created_at: nowIso,
    updated_at: nowIso,
  }));

  let insertedRowsFull = [];
  if (recordsToInsert.length > 0) {
    const { data: insertedData, error: batchErr } = await db
      .from('leads')
      .insert(recordsToInsert)
      .select('id, full_name, company, email, score, custom_fields');

    if (!batchErr && Array.isArray(insertedData)) {
      insertedRowsFull = insertedData;
      const insertedByEmail = new Map(
        insertedRowsFull.map((row) => [normalizeImportEmail(row.email), row])
      );
      for (const candidate of candidatesToInsert) {
        const idx = candidate.reportIndex;
        const item = parsedRows[idx];
        const saved = insertedByEmail.get(item.email);
        rowReports[idx] = {
          rowNumber: item.rowNumber,
          fullName: item.fullName,
          email: item.email,
          company: item.company,
          status: IMPORT_ROW_STATUS.IMPORTED,
          rejectionReason: null,
          matchedExistingContact: null,
          matchedLeadId: saved?.id || null,
          matchedField: null,
          databaseError: null,
        };
      }
    } else {
      // Batch failed (e.g., concurrent race condition or partial constraint/DB error).
      // Recover safely row-by-row so valid non-conflicting rows succeed and conflicts become DUPLICATE_EMAIL / DATABASE_ERROR.
      console.error('[CSV Import Batch Insert Error — Entering Safe Row Recovery]:', batchErr);

      const latestByEmail = await fetchExistingByNormalizedEmail(
        db,
        candidatesToInsert.map((c) => normalizeImportEmail(c.leadObject.email))
      );

      for (let cIdx = 0; cIdx < candidatesToInsert.length; cIdx++) {
        const candidate = candidatesToInsert[cIdx];
        const record = recordsToInsert[cIdx];
        const reportIdx = candidate.reportIndex;
        const item = parsedRows[reportIdx];

        const raceMatch = latestByEmail.get(item.email);
        if (raceMatch) {
          rowReports[reportIdx] = {
            rowNumber: item.rowNumber,
            fullName: item.fullName,
            email: item.email,
            company: item.company,
            status: IMPORT_ROW_STATUS.DUPLICATE_EMAIL,
            rejectionReason: 'Email already exists in CRM (concurrent import)',
            matchedExistingContact: formatMatchedContactLabel(raceMatch),
            matchedLeadId: raceMatch.id,
            matchedField: 'email',
            databaseError: null,
          };
          continue;
        }

        const { data: singleInserted, error: singleErr } = await db
          .from('leads')
          .insert([record])
          .select('id, full_name, company, email, score, custom_fields')
          .maybeSingle();

        if (!singleErr && singleInserted) {
          insertedRowsFull.push(singleInserted);
          latestByEmail.set(item.email, singleInserted);
          rowReports[reportIdx] = {
            rowNumber: item.rowNumber,
            fullName: item.fullName,
            email: item.email,
            company: item.company,
            status: IMPORT_ROW_STATUS.IMPORTED,
            rejectionReason: null,
            matchedExistingContact: null,
            matchedLeadId: singleInserted.id,
            matchedField: null,
            databaseError: null,
          };
        } else {
          const isUniqueErr =
            String(singleErr?.code || '') === '23505' ||
            /duplicate key|unique/i.test(String(singleErr?.message || ''));
          if (isUniqueErr) {
            const refreshed = await fetchExistingByNormalizedEmail(db, [item.email]);
            const winner = refreshed.get(item.email);
            rowReports[reportIdx] = {
              rowNumber: item.rowNumber,
              fullName: item.fullName,
              email: item.email,
              company: item.company,
              status: IMPORT_ROW_STATUS.DUPLICATE_EMAIL,
              rejectionReason: 'Email already exists in CRM (concurrent import)',
              matchedExistingContact: formatMatchedContactLabel(winner),
              matchedLeadId: winner?.id || null,
              matchedField: 'email',
              databaseError: null,
            };
          } else {
            console.error(`[CSV Import Row ${item.rowNumber} DB Error]:`, singleErr);
            rowReports[reportIdx] = {
              rowNumber: item.rowNumber,
              fullName: item.fullName,
              email: item.email,
              company: item.company,
              status: IMPORT_ROW_STATUS.DATABASE_ERROR,
              rejectionReason: sanitizeDbErrorMessage(singleErr),
              matchedExistingContact: null,
              matchedLeadId: null,
              matchedField: null,
              databaseError: sanitizeDbErrorMessage(singleErr),
            };
          }
        }
      }
    }
  }

  const summary = buildImportSummary(rowReports, rows.length);
  const importedLeadIds = insertedRowsFull.map((l) => l.id).filter(Boolean);

  // Campaign Creation & Enrollment: ONLY for newly imported leads (NEVER rejected/duplicate rows).
  let createdCampaign = null;
  let enrolledCount = 0;
  let campaignError = null;

  if (shouldCreateCampaign && insertedRowsFull.length > 0) {
    const fileBase = fileName ? fileName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() : 'CSV Import';
    const resolvedCampaignName = submittedCampaignName || generateDefaultCampaignName(fileBase || 'Outreach Campaign');
    const campNow = new Date().toISOString();

    const { data: campRow, error: campErr } = await db
      .from('email_campaigns')
      .insert({
        name: resolvedCampaignName,
        status: 'DRAFT',
        subject: `${resolvedCampaignName} — Outbound`,
        body_html: '<p>Campaign created via lead import.</p>',
        body_plain: 'Campaign created via lead import.',
        created_by: assignedUserId,
        stats: {
          campaign_type: 'csv_import',
          original_imported_count: rows.length,
          new_leads_count: insertedRowsFull.length,
          reused_master_leads_count: 0,
          enrolled_count: insertedRowsFull.length,
          duplicate_count: summary.duplicates,
          missing_email_count: summary.missingEmail,
          invalid_email_count: summary.invalidEmail,
          invalid_count: summary.invalidRows,
          database_error_count: summary.databaseErrors,
          total: insertedRowsFull.length,
          totalRecipients: insertedRowsFull.length,
          sent: 0,
          delivered: 0,
          opened: 0,
          clicked: 0,
          replied: 0,
          bounced: 0,
          failed: 0,
        },
        created_at: campNow,
        updated_at: campNow,
      })
      .select('*')
      .single();

    if (campErr) {
      console.error('[CSV Import Campaign Creation Error]:', campErr);
      campaignError = 'Leads were imported, but campaign creation failed.';
    } else if (campRow) {
      const enrollmentDocs = insertedRowsFull
        .filter((l) => l.id && l.email)
        .map((l) => ({
          campaign_id: campRow.id,
          lead_id: l.id,
          email: normalizeImportEmail(l.email),
          status: 'PENDING',
          scheduled_at: campNow,
          tokens: {
            company: l.company || '',
            fullName: l.full_name || '',
            campaign_classification: l.custom_fields?.classification || 'Unassigned',
          },
          created_at: campNow,
          updated_at: campNow,
        }));

      if (enrollmentDocs.length > 0) {
        const { error: enrollErr } = await db
          .from('email_recipients')
          .upsert(enrollmentDocs, { onConflict: 'campaign_id,lead_id', ignoreDuplicates: true });

        if (enrollErr) {
          console.error('[CSV Import Enrollment Error — Rolling back orphaned campaign]:', enrollErr);
          await db.from('email_campaigns').delete().eq('id', campRow.id);
          campaignError = 'Leads were imported, but campaign enrollment failed and the draft campaign was rolled back.';
        } else {
          createdCampaign = campRow;
          enrolledCount = enrollmentDocs.length;
          invalidateFilterOptionsCache();
        }
      }
    }
  }

  // Record Activity Log (non-blocking)
  if (insertedRowsFull.length > 0 || summary.duplicates > 0 || summary.rejected > 0) {
    try {
      await db.from('activity_logs').insert({
        user_id: assignedUserId,
        type: 'LEADS_CSV_IMPORTED',
        description: `Imported ${summary.imported} new leads (${summary.duplicates} duplicate emails, ${summary.missingEmail} missing emails, ${summary.invalidEmail + summary.invalidRows} invalid, ${summary.databaseErrors} failed)${createdCampaign ? ` and enrolled ${enrolledCount} in campaign "${createdCampaign.name}"` : ''}.`,
        metadata: {
          ...summary,
          campaignId: createdCampaign?.id || null,
          enrolledCount,
        },
      });
    } catch (logErr) {
      console.warn('[CSV Import Activity Log Non-fatal]:', logErr);
    }
  }

  return {
    success: true,
    statusCode: 200,
    message: campaignError
      ? campaignError
      : createdCampaign
        ? `Saved campaign "${createdCampaign.name}" with ${enrolledCount} enrolled leads (${summary.imported} imported, ${summary.duplicates} duplicates, ${summary.missingEmail} missing email).`
        : `Import complete: ${summary.imported} imported, ${summary.duplicates} duplicates, ${summary.missingEmail} missing email.`,
    data: {
      ...summary,
      leadIds: importedLeadIds,
      campaignId: createdCampaign?.id || null,
      campaignName: createdCampaign?.name || null,
      campaignError,
      enrolledCount,
      reusedMasterLeadsCount: 0,
      results: rowReports,
    },
  };
}

export function buildImportSummary(rowReports = [], totalRows = rowReports.length) {
  let imported = 0;
  let duplicates = 0;
  let missingEmail = 0;
  let invalidEmail = 0;
  let invalidRows = 0;
  let databaseErrors = 0;

  for (const r of rowReports) {
    if (!r) continue;
    switch (r.status) {
      case IMPORT_ROW_STATUS.IMPORTED:
        imported++;
        break;
      case IMPORT_ROW_STATUS.DUPLICATE_EMAIL:
        duplicates++;
        break;
      case IMPORT_ROW_STATUS.MISSING_EMAIL:
        missingEmail++;
        break;
      case IMPORT_ROW_STATUS.INVALID_EMAIL:
        invalidEmail++;
        break;
      case IMPORT_ROW_STATUS.INVALID_ROW:
        invalidRows++;
        break;
      case IMPORT_ROW_STATUS.DATABASE_ERROR:
        databaseErrors++;
        break;
      default:
        break;
    }
  }

  return {
    totalRows,
    imported,
    duplicates,
    missingEmail,
    invalidEmail,
    invalidRows,
    rejected: missingEmail + invalidEmail + invalidRows,
    databaseErrors,
  };
}

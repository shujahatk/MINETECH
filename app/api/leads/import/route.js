import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/middleware/authGuard';
import { processLeadImport } from '@/lib/services/leadImportService';
import csv from 'csv-parser';
import { Readable } from 'stream';

export const dynamic = 'force-dynamic';

const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_IMPORT_ROWS = 5000;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const MAX_IMPORTS_PER_WINDOW = 10;
const importRateBuckets = new Map();

function checkImportRateLimit(userKey) {
  const now = Date.now();
  const timestamps = (importRateBuckets.get(userKey) || []).filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
  if (timestamps.length >= MAX_IMPORTS_PER_WINDOW) {
    importRateBuckets.set(userKey, timestamps);
    return false;
  }
  timestamps.push(now);
  importRateBuckets.set(userKey, timestamps);
  return true;
}

export async function POST(request) {
  const auth = await requireAuth(request);
  if (!auth.authenticated) {
    return auth.response;
  }

  const rateKey = String(auth.user?.id || auth.user?._id || auth.user?.email || 'authenticated');
  if (!checkImportRateLimit(rateKey)) {
    return NextResponse.json(
      { success: false, message: 'Too many import requests. Please wait a minute before trying again.' },
      { status: 429 }
    );
  }

  try {
    const { searchParams } = new URL(request.url);
    const isPreview = searchParams.get('preview') === 'true';

    const formData = await request.formData();
    const file = formData.get('file');
    const pastedText = formData.get('pastedText') || formData.get('text');

    if (!file && !pastedText) {
      return NextResponse.json({ success: false, message: 'No file or pasted text provided' }, { status: 400 });
    }

    const defaultTags = formData.get('tags') ? formData.get('tags').split(',').map((t) => t.trim()).filter(Boolean) : [];
    const submittedCampaignName = String(formData.get('campaignName') || '').trim();
    const shouldCreateCampaign = String(formData.get('createCampaign') ?? 'true').toLowerCase() !== 'false';
    const defaultClassification = (
      formData.get('defaultClassification') ||
      formData.get('classification') ||
      formData.get('leadRole') ||
      formData.get('role') ||
      'Unassigned'
    ).trim();

    const rows = [];

    if (pastedText && typeof pastedText === 'string') {
      const cleanText = pastedText.trim();
      const lines = cleanText.split('\n').map((l) => l.trim()).filter(Boolean);
      if (lines.length > 0) {
        const delimiter = cleanText.includes('\t') ? '\t' : (cleanText.includes(',') ? ',' : ';');
        const headers = lines[0].split(delimiter).map((h) => h.trim().replace(/^["']|["']$/g, ''));
        const hasHeader = headers.some((h) => /company|email|name|phone/i.test(h));

        const dataStart = hasHeader ? 1 : 0;
        const colNames = hasHeader ? headers : ['company_name', 'email', 'phone'];

        for (let i = dataStart; i < lines.length; i++) {
          const cells = lines[i].split(delimiter).map((c) => c.trim().replace(/^["']|["']$/g, ''));
          const rowObj = {};
          colNames.forEach((col, idx) => {
            rowObj[col] = cells[idx] || '';
          });
          rows.push(rowObj);
        }
      }
    } else if (file) {
      if (typeof file.size === 'number' && file.size > MAX_FILE_BYTES) {
        return NextResponse.json(
          { success: false, message: 'Uploaded file exceeds the 10 MB size limit.' },
          { status: 413 }
        );
      }
      const buffer = Buffer.from(await file.arrayBuffer());
      if (buffer.length > MAX_FILE_BYTES) {
        return NextResponse.json(
          { success: false, message: 'Uploaded file exceeds the 10 MB size limit.' },
          { status: 413 }
        );
      }
      const fileName = file.name || '';
      const isExcel = /\.xlsx?$|\.xls$/i.test(fileName);

      if (isExcel) {
        const XLSX = await import('xlsx');
        const workbook = XLSX.read(buffer, { type: 'buffer' });
        const sheetName = workbook.SheetNames[0];
        const sheet = workbook.Sheets[sheetName];
        const sheetRows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
        rows.push(...sheetRows);
      } else {
        await new Promise((resolve, reject) => {
          const stream = Readable.from(buffer.toString('utf-8'));
          stream
            .pipe(csv())
            .on('data', (row) => rows.push(row))
            .on('end', resolve)
            .on('error', reject);
        });
      }
    }

    if (rows.length === 0) {
      return NextResponse.json({ success: false, message: 'Uploaded file or text contains no rows' }, { status: 400 });
    }
    if (rows.length > MAX_IMPORT_ROWS) {
      return NextResponse.json(
        { success: false, message: `CSV exceeds maximum of ${MAX_IMPORT_ROWS} rows per import.` },
        { status: 413 }
      );
    }

    // Resolve a valid Supabase UUID for assigned_to and activity_logs
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let assignedUserId = null;
    const rawUserId = auth.user?.id || auth.user?._id;
    if (rawUserId && UUID_RE.test(String(rawUserId))) {
      assignedUserId = rawUserId;
    } else {
      const { data: dbUser } = await supabaseAdmin
        .from('users')
        .select('id')
        .limit(1)
        .maybeSingle();
      if (dbUser?.id && UUID_RE.test(dbUser.id)) {
        assignedUserId = dbUser.id;
      }
    }

    const result = await processLeadImport({
      rows,
      fileName: file?.name || '',
      defaultTags,
      submittedCampaignName,
      shouldCreateCampaign,
      defaultClassification,
      assignedUserId,
      isPreview,
      db: supabaseAdmin,
    });

    if (!result.success) {
      return NextResponse.json(
        { success: false, message: result.message },
        { status: result.statusCode || 400 }
      );
    }

    return NextResponse.json(result);
  } catch (err) {
    console.error('[CSV Import] Error:', err);
    return NextResponse.json({ success: false, message: 'Lead import failed. Please verify the CSV file and try again.' }, { status: 500 });
  }
}

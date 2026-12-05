import { NextResponse } from 'next/server';
import { makeOutboundCall } from '@/lib/services/twilioService';
import { supabaseAdmin } from '@/lib/supabase';
import { isLeadSuppressed, checkContactHours } from '@/lib/services/leadService';
import { requireAuth } from '@/lib/middleware/authGuard';

export const dynamic = 'force-dynamic';

export async function POST(request) {
  const auth = await requireAuth(request);
  if (!auth.authenticated) return auth.response;

  try {
    const { leadId, to, forceOutsideHours = false } = await request.json();
    if (!to) {
      return NextResponse.json({ success: false, error: 'Phone number is required' }, { status: 400 });
    }

    if (leadId) {
      const { data: lead } = await supabaseAdmin
        .from('leads')
        .select('*')
        .eq('id', leadId)
        .maybeSingle();

      if (lead) {
        if (isLeadSuppressed(lead, 'phone')) {
          return NextResponse.json(
            { success: false, error: 'Cannot place call: Lead phone channel is suppressed by DNC policy.' },
            { status: 403 }
          );
        }

        const hours = checkContactHours(lead);
        if (!hours.canContact && !forceOutsideHours) {
          return NextResponse.json(
            {
              success: false,
              error: `Blocked by Contact Hours Policy: ${hours.reason}`,
              requiresOverride: true,
              contactHours: hours,
            },
            { status: 400 }
          );
        }
      }
    }

    const userId = auth.user?.id || auth.user?._id || null;
    const callRecord = await makeOutboundCall({ leadId, to, userId });
    return NextResponse.json({ success: true, data: callRecord }, { status: 201 });
  } catch (err) {
    console.error('[Twilio Call Error]:', err.message);
    return NextResponse.json({ success: false, error: err.message }, { status: 400 });
  }
}

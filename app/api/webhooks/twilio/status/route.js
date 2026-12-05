import { NextResponse } from 'next/server.js';
import { supabaseAdmin } from '../../../../../lib/supabase.js';
import { verifyTwilioWebhookSignature } from '../../../../../lib/services/twilioService.js';

export const dynamic = 'force-dynamic';

const TWILIO_STATUS_EVENT_MAP = {
  queued: { type: 'CALL_INITIATED', label: 'Outbound call queued/initiated' },
  initiated: { type: 'CALL_INITIATED', label: 'Outbound call initiated' },
  ringing: { type: 'CALL_RINGING', label: 'Call ringing' },
  'in-progress': { type: 'CALL_ANSWERED', label: 'Call answered' },
  answered: { type: 'CALL_ANSWERED', label: 'Call answered' },
  'no-answer': { type: 'CALL_UNANSWERED', label: 'Call unanswered (no answer)' },
  busy: { type: 'CALL_UNANSWERED', label: 'Call unanswered (busy)' },
  canceled: { type: 'CALL_UNANSWERED', label: 'Call canceled' },
  failed: { type: 'CALL_FAILED', label: 'Call failed' },
};

export async function POST(request) {
  try {
    const url = request.url;
    const signature = request.headers.get('x-twilio-signature') || '';

    const formData = await request.formData();
    const params = {};
    for (const [key, value] of formData.entries()) {
      params[key] = value;
    }

    const isValid = verifyTwilioWebhookSignature(url, params, signature);
    if (!isValid) {
      return NextResponse.json({ success: false, error: 'Unauthorized: Invalid Twilio signature' }, { status: 401 });
    }

    const callSid = params.CallSid;
    const callStatus = String(params.CallStatus || '').toLowerCase().trim();
    const callDuration = params.CallDuration ? parseInt(params.CallDuration, 10) : 0;
    const recordingUrl = params.RecordingUrl || '';
    const recordingSid = params.RecordingSid || '';
    const recordingDuration = params.RecordingDuration ? parseInt(params.RecordingDuration, 10) : 0;

    if (!callSid) {
      return new Response('Missing CallSid', { status: 400 });
    }

    const nowIso = new Date().toISOString();
    const updateData = {
      updated_at: nowIso,
    };

    if (callStatus) updateData.status = callStatus;
    if (callDuration > 0) updateData.duration = callDuration;
    if (recordingUrl) updateData.recording_url = recordingUrl;

    const { data: updatedCall, error: updateErr } = await supabaseAdmin
      .from('calls')
      .update(updateData)
      .eq('call_sid', callSid)
      .select()
      .maybeSingle();

    if (updateErr) {
      console.error('[Twilio Status Webhook] Database update error:', updateErr.message);
    }

    if (updatedCall && updatedCall.lead_id && callStatus) {
      let eventType = TWILIO_STATUS_EVENT_MAP[callStatus]?.type;
      let eventDesc = TWILIO_STATUS_EVENT_MAP[callStatus]?.label;

      if (callStatus === 'completed') {
        if (callDuration > 0) {
          eventType = 'CALL_COMPLETED';
          eventDesc = `Call completed (${callDuration}s)${recordingUrl ? ' with recording' : ''}`;
        } else {
          eventType = 'CALL_UNANSWERED';
          eventDesc = 'Call ended without answer (0s)';
        }
      }

      if (eventType) {
        await supabaseAdmin.from('activity_logs').insert({
          lead_id: updatedCall.lead_id,
          user_id: updatedCall.user_id || null,
          type: eventType,
          description: eventDesc,
          metadata: {
            callSid,
            callStatus,
            duration: callDuration,
            recordingUrl,
            recordingSid,
            recordingDuration,
          },
          created_at: nowIso,
        });
      }
    }

    return new Response('<Response></Response>', {
      headers: { 'Content-Type': 'text/xml' },
      status: 200,
    });
  } catch (err) {
    console.error('[Twilio Status Webhook] Error:', err);
    return new Response('Internal Server Error', { status: 500 });
  }
}

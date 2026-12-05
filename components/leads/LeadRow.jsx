'use client';
import React, { memo } from 'react';
import { ChevronRight, ChevronDown } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import StatusBadge from '@/components/ui/StatusBadge';
import TemperatureBadge from '@/components/leads/TemperatureBadge';
import { dayDiff, formatShortDate, initials, statusLabel, timeAgo } from '@/lib/leads/format';

const MUTED_DASH = <span className="text-muted-foreground/50">—</span>;

export function LeadRoleBadge({ role = 'Unassigned', onChange, disabled = false, size = 'sm' }) {
  const normalized = ['Buyer', 'Seller', 'Buyer & Seller'].includes(role)
    ? role
    : 'Unassigned';

  const colorStyles = {
    Buyer: 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/30 hover:border-blue-500/50',
    Seller: 'bg-purple-500/10 text-purple-600 dark:text-purple-400 border-purple-500/30 hover:border-purple-500/50',
    'Buyer & Seller': 'bg-teal-500/10 text-teal-600 dark:text-teal-400 border-teal-500/30 hover:border-teal-500/50',
    Unassigned: 'bg-muted/70 text-muted-foreground border-border hover:border-muted-foreground/30',
  };

  if (!onChange) {
    return (
      <span className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold border ${colorStyles[normalized]}`}>
        {normalized}
      </span>
    );
  }

  return (
    <div className="relative inline-flex items-center" onClick={(e) => e.stopPropagation()}>
      <select
        value={normalized}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className={`appearance-none cursor-pointer rounded px-2 py-0.5 pr-5 text-[11px] font-semibold border outline-none transition-colors ${colorStyles[normalized]} bg-transparent focus:ring-1 focus:ring-primary/50`}
        aria-label="Change Lead Role"
      >
        <option value="Buyer" className="bg-popover text-foreground">Buyer</option>
        <option value="Seller" className="bg-popover text-foreground">Seller</option>
        <option value="Buyer & Seller" className="bg-popover text-foreground">Buyer & Seller</option>
        <option value="Unassigned" className="bg-popover text-foreground">Unassigned</option>
      </select>
      <ChevronDown className="pointer-events-none absolute right-1 h-3 w-3 text-current opacity-60" />
    </div>
  );
}

function NextAction({ lead, today }) {
  const diff = dayDiff(lead.nextActionDate, today);
  const text = lead.nextAction;

  if (!text && diff === null) return MUTED_DASH;

  let tone = 'text-muted-foreground';
  let when = diff === null ? '' : formatShortDate(lead.nextActionDate);
  if (diff !== null && diff < 0) {
    tone = 'text-rose-600 dark:text-rose-400 font-medium';
    when = `Overdue · ${when}`;
  } else if (diff === 0) {
    tone = 'text-amber-700 dark:text-amber-400 font-medium';
    when = 'Today';
  }

  return (
    <div className="min-w-0 leading-tight">
      {text && <div className="truncate text-xs text-foreground">{text}</div>}
      {when && <div className={`truncate text-[11px] ${tone}`}>{when}</div>}
    </div>
  );
}

const CONTACT_BADGE_MAP = {
  EMAIL_REPLIED: { label: 'Replied', cls: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/25' },
  SUCCESSFULLY_REACHED: { label: 'Reached', cls: 'bg-primary/10 text-primary border-primary/25' },
  EMAIL_SENT: { label: 'Email Sent', cls: 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/25' },
  NO_ANSWER: { label: 'No Answer', cls: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/25' },
  EMAIL_BOUNCED: { label: 'Bounced', cls: 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/25' },
  CONTACTED: { label: 'Contacted', cls: 'bg-muted text-foreground border-border' },
  NEVER_CONTACTED: { label: 'Never', cls: 'bg-muted/50 text-muted-foreground border-border/60' },
};

function ContactStatusBadge({ status = 'NEVER_CONTACTED', totalEmails = 0, totalCalls = 0 }) {
  const cfg = CONTACT_BADGE_MAP[status] || CONTACT_BADGE_MAP.NEVER_CONTACTED;
  const touches = [];
  if (totalEmails > 0) touches.push(`${totalEmails}e`);
  if (totalCalls > 0) touches.push(`${totalCalls}c`);
  return (
    <div className="inline-flex items-center gap-1.5">
      <span className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-semibold border ${cfg.cls}`}>
        {cfg.label}
      </span>
      {touches.length > 0 && (
        <span className="text-[10px] font-mono text-muted-foreground" title={`${totalEmails} emails, ${totalCalls} calls`}>
          {touches.join(' · ')}
        </span>
      )}
    </div>
  );
}

function LeadRowImpl({ lead, selected, isActive = false, today, onToggle, onOpen, onRoleChange }) {
  const id = lead.id;

  // Row states: open-in-drawer (strongest) > checked > hover. Both get a 2px leading accent so the
  // state is readable without relying on colour tint alone.
  const stateClass = isActive
    ? 'bg-primary/10'
    : selected
      ? 'bg-primary/5'
      : 'hover:bg-muted/50';
  const accent = isActive || selected ? 'shadow-[inset_2px_0_0_hsl(var(--primary))]' : '';

  return (
    <tr
      tabIndex={0}
      onClick={() => onOpen(lead)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.target === e.currentTarget) onOpen(lead);
      }}
      data-selected={selected ? 'true' : undefined}
      aria-selected={isActive || selected || undefined}
      className={`group cursor-pointer outline-none transition-colors duration-100 focus-visible:bg-muted/60 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/50 ${stateClass}`}
    >
      <td
        className={`w-10 border-b border-border/60 px-3 py-2 text-center ${accent}`}
        onClick={(e) => e.stopPropagation()}
      >
        <Checkbox
          checked={selected}
          onCheckedChange={() => onToggle(id)}
          aria-label={`Select ${lead.name}`}
        />
      </td>

      <td className="min-w-[200px] max-w-[260px] border-b border-border/60 px-3 py-2">
        <div className="flex items-center gap-2.5">
          <div
            aria-hidden="true"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-border bg-muted/60 text-[10px] font-semibold text-muted-foreground"
          >
            {initials(lead.name)}
          </div>
          <div className="min-w-0 leading-tight">
            <div className="truncate text-[13px] font-medium text-foreground">{lead.name}</div>
            {lead.jobTitle && <div className="truncate text-[11px] text-muted-foreground">{lead.jobTitle}</div>}
          </div>
        </div>
      </td>

      <td className="max-w-[200px] border-b border-border/60 px-3 py-2">
        <div className="truncate text-[13px] text-foreground font-medium">{lead.company || MUTED_DASH}</div>
      </td>

      <td className="whitespace-nowrap border-b border-border/60 px-3 py-2" onClick={(e) => e.stopPropagation()}>
        <LeadRoleBadge
          role={lead.classification || lead.leadRole}
          onChange={(newRole) => onRoleChange?.(lead.id, newRole)}
        />
      </td>

      <td className="hidden max-w-[200px] border-b border-border/60 px-3 py-2 md:table-cell">
        <div className="truncate text-xs text-muted-foreground">{lead.email || '—'}</div>
      </td>

      <td className="hidden max-w-[170px] border-b border-border/60 px-3 py-2 xl:table-cell">
        {Array.isArray(lead.campaigns) && lead.campaigns.length > 0 ? (
          <div className="flex items-center gap-1 min-w-0">
            <span
              className="truncate rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[10px] font-medium text-foreground max-w-[130px]"
              title={lead.campaigns.map((c) => `${c.name} (${c.enrollmentStatus})`).join(', ')}
            >
              {(lead.campaignEnrollment || lead.campaigns[0]).name}
            </span>
            {lead.campaigns.length > 1 && (
              <span className="shrink-0 text-[10px] font-mono text-muted-foreground">+{lead.campaigns.length - 1}</span>
            )}
          </div>
        ) : (
          <span className="text-xs text-muted-foreground/50">—</span>
        )}
      </td>

      <td className="whitespace-nowrap border-b border-border/60 px-3 py-2">
        <StatusBadge status={lead.status} label={statusLabel(lead.status)} size="sm" />
        {lead.isDnc && (
          <span className="ml-1.5 rounded border border-rose-500/25 bg-rose-500/10 px-1 py-px text-[10px] font-semibold uppercase text-rose-700 dark:text-rose-400">
            DNC
          </span>
        )}
      </td>

      <td className="whitespace-nowrap border-b border-border/60 px-3 py-2">
        <TemperatureBadge temperature={lead.temperature} score={lead.score} showScore />
      </td>

      <td className="hidden max-w-[150px] border-b border-border/60 px-3 py-2 xl:table-cell">
        {lead.ownerName ? (
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              aria-hidden="true"
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[9px] font-semibold text-primary"
            >
              {initials(lead.ownerName)}
            </span>
            <span className="truncate text-xs text-foreground">{lead.ownerName}</span>
          </div>
        ) : (
          <span className="text-xs text-muted-foreground/60">Unassigned</span>
        )}
      </td>

      <td className="hidden whitespace-nowrap border-b border-border/60 px-3 py-2 md:table-cell">
        <ContactStatusBadge
          status={lead.contactStatus}
          totalEmails={lead.totalEmails || 0}
          totalCalls={lead.totalCalls || 0}
        />
      </td>

      <td className="hidden whitespace-nowrap border-b border-border/60 px-3 py-2 lg:table-cell">
        {lead.lastContactedAt ? (
          <div className="leading-tight" title={new Date(lead.lastContactedAt).toLocaleString()}>
            <div className="text-xs text-foreground">{timeAgo(lead.lastContactedAt)}</div>
            {(lead.lastContactChannel || lead.lastContactOutcome) && (
              <div className="text-[10px] text-muted-foreground capitalize">
                {[lead.lastContactChannel, lead.lastContactOutcome].filter(Boolean).join(' · ')}
              </div>
            )}
          </div>
        ) : (
          <span className="text-xs text-muted-foreground/60">Never</span>
        )}
      </td>

      <td className="hidden max-w-[190px] border-b border-border/60 px-3 py-2 lg:table-cell">
        <NextAction lead={lead} today={today} />
      </td>

      <td className="w-8 border-b border-border/60 pr-3 text-right">
        <ChevronRight
          aria-hidden="true"
          className={`h-4 w-4 transition-all duration-100 group-hover:translate-x-0.5 group-hover:text-foreground ${isActive ? 'text-primary' : 'text-muted-foreground/30'
            }`}
        />
      </td>
    </tr>
  );
}

const LeadRow = memo(LeadRowImpl);
export default LeadRow;

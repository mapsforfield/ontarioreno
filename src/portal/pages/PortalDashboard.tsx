import {
  BadgeDollarSign,
  Building2,
  CalendarClock,
  CalendarDays,
  Check,
  HandCoins,
  Inbox,
  ListTodo,
  Plus,
  Trophy,
  TrendingUp,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { usePortalAuth } from '../auth';
import { formatCurrency } from '../data/selectors';
import { followUpSilenced, lostDealIds } from '../data/followUps';
import {
  balanceClock,
  balanceClockNeedsAttention,
  formatDateKey,
  pendingBalanceClocks,
  pendingBalanceClockTotal,
  settledPaymentUpdates,
} from '../data/balanceClock';
import { needsAttention } from '../data/needsAttention';
import { onSmsInbound, usePortalData } from '../data/store';
import { countUnworkedSubmissions } from '../data/submissions';
import { ConsultationStage } from '../data/types';
import { torontoToday } from '../lib/time';
import { payDayMessage } from '../../../lib/payday';
import EarningPotentialCard from '../components/EarningPotentialCard';
import { REPLY_LABEL } from '../components/RepliesBox';
import { OPEN_REPLY_STATUSES } from '../../../lib/sms-reply-resolution';

function formatDate(iso: string) {
  return new Intl.DateTimeFormat('en-CA', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  }).format(new Date(`${iso}T00:00:00`));
}

function formatConsultationStage(stage: ConsultationStage) {
  return stage
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

/** "Oct 11" — the year is noise in a row this small, and the full date is on
 *  the row's tooltip. */
function shortDueDate(dateKey: string) {
  return formatDateKey(dateKey).replace(/,\s*\d{4}$/, '');
}

function getDaysSince(value: string) {
  if (!value) return 0;
  return Math.floor((Date.now() - new Date(value).getTime()) / 86400000);
}

export default function PortalDashboard() {
  const navigate = useNavigate();
  const { currentUser, isAdmin } = usePortalAuth();

  // Reps on mobile land on the appointments view — that's where their day starts.
  // Only once per session so they can still visit the dashboard deliberately.
  useEffect(() => {
    if (!currentUser || currentUser.role !== 'rep') return;
    if (window.innerWidth >= 768) return;
    if (sessionStorage.getItem('or-mobile-landed')) return;
    sessionStorage.setItem('or-mobile-landed', '1');
    navigate('/portal/appointments', { replace: true });
  }, [currentUser, navigate]);

  // Customer texts on the company numbers that nobody has answered yet — the
  // same threads as "Responses waiting" on the Messages page, which is
  // admin-only, so this is too. Done on that page is remembered in this
  // browser (responsesDoneMap, keyed on the last message's SID), so a thread
  // marked Done there drops off here and comes back when they text again.
  type WaitingText = { line: string; contact: string; name: string; body: string; at: string; sid: string };
  const [waitingTexts, setWaitingTexts] = useState<WaitingText[]>([]);
  useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    const load = async (fresh = false) => {
      try {
        const res = await fetch(`/api/twilio?twilioResource=waiting${fresh ? '&fresh=1' : ''}`, {
          credentials: 'include',
          cache: 'no-store',
        });
        if (!res.ok) return;
        const data = (await res.json()) as { threads?: WaitingText[] };
        if (!cancelled && Array.isArray(data.threads)) setWaitingTexts(data.threads);
      } catch {
        // A nicety on the dashboard; the Messages page is still the inbox.
      }
    };
    load();
    // Realtime ping when a text lands; a slow poll covers realtime being down.
    // Slow on purpose, and not at all while the window is hidden: at every 2
    // minutes, one dashboard left open kept the database awake around the clock
    // (lib/db-idle.ts). Coming back to the window checks straight away.
    const unsubscribe = onSmsInbound(() => load(true), () => {});
    const timer = window.setInterval(() => {
      if (!document.hidden) load();
    }, 15 * 60 * 1000);
    const onVisible = () => {
      if (!document.hidden) load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      unsubscribe();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [isAdmin]);
  const {
    calculateOpenDealsForUser,
    calculatePipelineValueForUser,
    calculateVisiblePendingCommission,
    calculateVisibleWonDeals,
    commissions,
    contractors,
    deals,
    getVisibleAppointmentsForUser,
    getVisibleDealsForUser,
    leads,
    tasks,
    addTask,
    updateCommission,
    updateTask,
    users,
  } = usePortalData();
  const [quickTask, setQuickTask] = useState('');
  const myOpenTasks = currentUser
    ? tasks
        .filter((t) => t.userId === currentUser.id && !t.done)
        .sort((a, b) => (a.dueAt ?? '9999').localeCompare(b.dueAt ?? '9999'))
    : [];
  const submitQuickTask = async () => {
    const v = quickTask.trim();
    if (!v) return;
    setQuickTask('');
    await addTask(v, null);
  };
  const activeContractors = contractors.filter(
    (contractor) => contractor.contractorStatus === 'active'
  ).length;
  const openDeals = currentUser ? calculateOpenDealsForUser(currentUser) : 0;
  const pendingCommission = currentUser
    ? calculateVisiblePendingCommission(currentUser)
    : 0;
  const pipelineValue = currentUser ? calculatePipelineValueForUser(currentUser) : 0;
  const wonDeals = currentUser ? calculateVisibleWonDeals(currentUser) : 0;
  // Consultation submissions still awaiting first contact. Costs no extra
  // request: admins are not rep-scoped, so `leads` already holds them.
  // Definition is shared with the log's own filter — see data/submissions.ts.
  const unworkedSubmissions = countUnworkedSubmissions(leads);
  const visibleDeals = currentUser ? getVisibleDealsForUser(currentUser) : [];
  const financingRequiredDeals = visibleDeals.filter(
    (deal) => deal.financingRequired
  );
  const financingPipeline = financingRequiredDeals.reduce(
    (total, deal) => total + deal.estimatedJobValue,
    0
  );
  const visibleAppointments = currentUser
    ? getVisibleAppointmentsForUser(currentUser)
    : [];
  const today = torontoToday();
  const todayAppointments = visibleAppointments.filter(
    (appointment) => appointment.appointmentDate === today
  );
  // A deal dragged to Lost stops asking to be followed up — see followUps.ts.
  const lostDeals = lostDealIds(deals);
  // Shared with the Consultations nav badge — see needsAttention.ts. Keeping
  // one copy is the point: these two used to disagree.
  const needsAttentionAppointments = visibleAppointments.filter((appointment) =>
    needsAttention(appointment, { lostDeals, today })
  );
  const upcomingAppointments = visibleAppointments
    .filter(
      (appointment) =>
        appointment.appointmentDate >= today &&
        ['confirmed', 'rescheduled', 'scheduled'].includes(appointment.status)
    )
    .sort((first, second) =>
      `${first.appointmentDate}T${first.appointmentTime}`.localeCompare(
        `${second.appointmentDate}T${second.appointmentTime}`
      )
    )
    .slice(0, 4);
  const [loadedAt] = useState(() =>
    new Intl.DateTimeFormat('en-CA', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).format(new Date())
  );

  const getDealLabel = (dealId: string) => {
    const deal = deals.find((candidate) => candidate.id === dealId);
    return deal ? `${deal.homeownerName} / ${deal.projectType}` : 'Consultation';
  };
  const getRepName = (repId: string) =>
    repId ? users.find((user) => user.id === repId)?.name ?? repId : 'Unassigned Rep';

  // ── Unified "Today / needs attention" list (tasks, consults, follow-ups, stale deals) ──
  const fmtTime12 = (t?: string) => {
    if (!t) return '';
    const [h, m] = t.split(':').map(Number);
    if (isNaN(h)) return t;
    const p = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 || 12;
    return m ? `${h12}:${String(m).padStart(2, '0')} ${p}` : `${h12} ${p}`;
  };
  type AgendaItem = { id: string; kind: 'task' | 'consult' | 'followup' | 'stale' | 'balance'; title: string; subtitle: string; href: string; state?: Record<string, unknown>; urgent: boolean; sort: string };
  const agendaItems: AgendaItem[] = (() => {
    const items: AgendaItem[] = [];
    myOpenTasks.forEach((t) => {
      const due = t.dueAt ? t.dueAt.slice(0, 10) : '';
      if (due && due <= today) {
        items.push({ id: `task-${t.id}`, kind: 'task', title: t.title, subtitle: due < today ? 'Task · overdue' : 'Task · due today', href: '/portal/tasks', urgent: due < today, sort: t.dueAt ?? '' });
      }
    });
    // A visit that is over with no outcome opens the 30-second outcome sheet
    // instead of the full panel. Own visits only — an outcome is the job of
    // whoever was in the house.
    const torontoNowMin = (() => {
      const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
      return (Number(p.find((x) => x.type === 'hour')?.value ?? 0) % 24) * 60 + Number(p.find((x) => x.type === 'minute')?.value ?? 0);
    })();
    const visitOver = (a: (typeof visibleAppointments)[number]) => {
      if (a.appointmentDate < today) return true;
      if (a.appointmentDate > today || !a.appointmentTime) return false;
      const [h, m] = a.appointmentTime.split(':').map(Number);
      return torontoNowMin >= h * 60 + m + (a.durationMinutes || 60);
    };
    const NON_VISITS = ['showroom_visit', 'supplier_meeting', 'site_check', 'custom_event'];
    const outcomeOwed = (a: (typeof visibleAppointments)[number]) =>
      a.assignedRepId === currentUser?.id &&
      !a.outcomeSubmitted &&
      !NON_VISITS.includes(a.appointmentType) &&
      !['cancelled', 'no_show', 'rescheduled'].includes(a.status) &&
      (a.status === 'completed' || visitOver(a));
    todayAppointments.forEach((a) => {
      if (outcomeOwed(a)) {
        items.push({ id: `consult-${a.id}`, kind: 'consult', title: a.customerName || a.title || 'Consultation', subtitle: 'Visit done · tap to log how it went', href: `/portal/appointments?outcome=${encodeURIComponent(a.id)}`, urgent: true, sort: a.appointmentTime ?? '00:00' });
        return;
      }
      items.push({ id: `consult-${a.id}`, kind: 'consult', title: a.customerName || a.title || 'Consultation', subtitle: [fmtTime12(a.appointmentTime), a.city || a.address].filter(Boolean).join(' · ') || 'Consultation today', href: '/portal/appointments', state: { openAppointmentId: a.id }, urgent: false, sort: a.appointmentTime ?? '00:00' });
    });
    // Homeowner texts a rep has to act on (wants to cancel, running late…).
    // Same scope as the Replies box: your own, or everyone's for an admin.
    visibleAppointments
      .filter((a) => OPEN_REPLY_STATUSES.has(a.smsReplyStatus ?? '') && (isAdmin || a.assignedRepId === currentUser?.id))
      .forEach((a) => {
        const label = REPLY_LABEL[a.smsReplyStatus ?? '']?.label ?? 'Texted back';
        const quote = (a.smsReplyBody ?? '').trim();
        items.push({
          id: `reply-${a.id}`,
          kind: 'consult',
          title: `${a.customerName || 'Homeowner'} — ${label}`,
          subtitle: quote ? `“${quote.length > 60 ? `${quote.slice(0, 57)}…` : quote}”` : 'Texted back',
          href: `/portal/appointments?reply=${encodeURIComponent(a.id)}`,
          urgent: true,
          // Ahead of everything else that is urgent.
          sort: '0',
        });
      });
    // Texts on the company numbers waiting on a reply (admin only, see above).
    // Skips anyone already listed as an appointment reply just above.
    const phoneKey = (p?: string | null) => String(p ?? '').replace(/\D/g, '').slice(-10);
    const alreadyListed = new Set(
      items.filter((i) => i.id.startsWith('reply-')).map((i) => phoneKey(visibleAppointments.find((a) => `reply-${a.id}` === i.id)?.phone))
    );
    let doneMap: Record<string, string> = {};
    try {
      doneMap = JSON.parse(localStorage.getItem('responsesDoneMap') || '{}');
    } catch {
      doneMap = {};
    }
    waitingTexts
      .filter((t) => doneMap[t.contact] !== t.sid && !alreadyListed.has(phoneKey(t.contact)))
      .forEach((t) => {
        const quote = t.body.trim();
        const d = phoneKey(t.contact);
        const number = d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : t.contact;
        items.push({
          id: `text-${t.sid}`,
          kind: 'consult',
          title: `${t.name || number} — Texted back`,
          subtitle: quote ? `“${quote.length > 60 ? `${quote.slice(0, 57)}…` : quote}”` : 'Sent a picture',
          href: `/portal/messages?line=${encodeURIComponent(t.line)}&contact=${encodeURIComponent(t.contact)}`,
          urgent: true,
          // Newest first, right after the appointment replies ('0'): the
          // inverted timestamp sorts the latest text to the top of the list.
          sort: `0${String(9_999_999_999_999 - new Date(t.at).getTime()).padStart(13, '0')}`,
        });
      });
    // Recent visits (last 14 days) still waiting on an outcome.
    const fortnightAgo = (() => {
      const d = new Date(`${today}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() - 14);
      return d.toISOString().slice(0, 10);
    })();
    visibleAppointments
      .filter((a) => a.appointmentDate < today && a.appointmentDate >= fortnightAgo && outcomeOwed(a))
      .sort((x, y) => y.appointmentDate.localeCompare(x.appointmentDate))
      .slice(0, 3)
      .forEach((a) => items.push({ id: `outcome-${a.id}`, kind: 'consult', title: a.customerName || a.title || 'Consultation', subtitle: `Visited ${a.appointmentDate} · log how it went`, href: `/portal/appointments?outcome=${encodeURIComponent(a.id)}`, urgent: true, sort: a.appointmentDate }));
    visibleAppointments.forEach((a) => {
      if (a.appointmentDate === today) return; // already shown above
      if (followUpSilenced(a, lostDeals)) return;
      if (a.followUpDate && a.followUpDate <= today && a.status !== 'cancelled' && !(a.status === 'completed' && a.outcomeSubmitted)) {
        items.push({ id: `fu-${a.id}`, kind: 'followup', title: a.customerName || a.title || 'Follow-up', subtitle: a.followUpDate < today ? 'Follow-up · overdue' : 'Follow-up · today', href: '/portal/appointments', state: { openAppointmentId: a.id }, urgent: a.followUpDate < today, sort: a.followUpDate });
      }
    });
    visibleDeals
      .filter((d) => !d.isHistorical && !['won', 'lost'].includes(d.status) && getDaysSince(d.updatedAt) > 14)
      .sort((x, y) => getDaysSince(y.updatedAt) - getDaysSince(x.updatedAt))
      .slice(0, 3)
      .forEach((d) => items.push({ id: `stale-${d.id}`, kind: 'stale', title: d.homeownerName || 'Deal', subtitle: `${getDaysSince(d.updatedAt)}d untouched · ${d.status.replace(/_/g, ' ')}`, href: '/portal/deals', state: { openDealId: d.id }, urgent: false, sort: 'zzz' }));
    // 45-day balance clocks that have come due. Scoped by visibleDeals, so an
    // admin sees every one and a rep sees only the deals assigned to them —
    // the rep whose sale it was should know the remainder is owed too. Quiet
    // until day 45 actually arrives; see data/balanceClock.ts.
    commissions.forEach((commission) => {
      const deal = visibleDeals.find((d) => d.id === commission.dealId);
      if (!deal) return;
      const clock = balanceClock(commission, today);
      if (!balanceClockNeedsAttention(clock)) return;
      items.push({
        id: `balance-${commission.id}`,
        kind: 'balance',
        title: `${deal.homeownerName || 'Deal'} — balance due`,
        subtitle:
          clock.status === 'overdue'
            ? `${Math.abs(clock.daysRemaining)}d overdue · was due ${formatDateKey(clock.dueOn)}`
            : `💰 Pay Day · day ${clock.days} reached`,
        href: '/portal/commissions',
        state: { focusCommissionId: commission.id },
        urgent: true,
        sort: clock.dueOn,
      });
    });
    // Capped at 8 so the card stays short, but customer texts are never cut:
    // they are the items most likely to go cold if nobody sees them.
    const sorted = items.sort((a, b) => (a.urgent === b.urgent ? a.sort.localeCompare(b.sort) : a.urgent ? -1 : 1));
    const texts = sorted.filter((i) => i.id.startsWith('text-'));
    const rest = sorted.filter((i) => !i.id.startsWith('text-'));
    // Everything else fills the rest of the 8, keeping at least 3 rows for it.
    // Appointment replies (sort '0') stay on top, then texts, then the rest.
    const others = rest.slice(0, Math.max(3, 8 - texts.length));
    return [...others.filter((i) => i.sort === '0'), ...texts, ...others.filter((i) => i.sort !== '0')];
  })();
  // ── Balance clocks: every deal still waiting on its second payment ────────
  // The agenda list above only speaks up on day 45. This is the standing
  // overview — what is outstanding and how far along each one is — so a glance
  // at the dashboard answers "what is PJ still into us for" without opening
  // Commissions. Same visibleDeals scoping, so a rep sees their own deals and
  // an admin sees all of them. Settled clocks drop off; they aren't pending.
  // Amounts are admin-only. The admin's net is the total commission less the
  // rep's 5%, so a rep shown it can add their own cut and recover the total
  // rate and the margin — see pendingBalanceClocks, where the rule and its
  // test live. A rep gets the deal, the date and the countdown, no money.
  const balanceClockRows = pendingBalanceClocks(commissions, visibleDeals, today, {
    canSeeAmounts: isAdmin,
  });
  const balanceClockTotal = pendingBalanceClockTotal(balanceClockRows);
  // ── Pay Day: clocks that reach their due date today ──────────────────────
  // The same rows as the panel below, narrowed to today. Each gets a banner at
  // the top of the dashboard — once per person per clock: dismissing it is
  // remembered in this browser, keyed on the due date so a re-started clock
  // would celebrate again. Wording comes from lib/payday.ts, shared with the
  // 9am phone push, and a rep's version carries no amount.
  const payDayRows = balanceClockRows.filter(({ clock }) => clock.status === 'due');
  const payDayKey = (commissionId: string, dueOn: string) => `or-payday-seen:${commissionId}:${dueOn}`;
  const [dismissedPayDays, setDismissedPayDays] = useState<string[]>([]);
  const visiblePayDays = payDayRows.filter(({ commission, clock }) => {
    const key = payDayKey(commission.id, clock.dueOn);
    if (dismissedPayDays.includes(key)) return false;
    try {
      return localStorage.getItem(key) !== '1';
    } catch {
      return true;
    }
  });
  const dismissPayDay = (key: string) => {
    try {
      localStorage.setItem(key, '1');
    } catch {
      // Storage blocked — it still hides for this visit.
    }
    setDismissedPayDays((prev) => [...prev, key]);
  };
  // Grey / amber / orange / red, matching the badge on the deal itself so the
  // two screens never disagree about how urgent something is.
  const balanceClockTone: Record<string, string> = {
    running: 'bg-slate-100 text-slate-600',
    due_soon: 'bg-amber-100 text-amber-700',
    due: 'bg-emerald-500 text-white shadow-[0_0_10px_rgba(16,185,129,0.55)]',
    overdue: 'bg-red-100 text-red-700',
  };

  const agendaDot: Record<AgendaItem['kind'], string> = {
    task: 'bg-amber-400',
    consult: 'bg-[#1B3C6C]',
    followup: 'bg-sky-400',
    stale: 'bg-orange-400',
    balance: 'bg-emerald-500',
  };

  const summaryCards = [
    // Admin-only, matching the page it links to. Amber whenever the backlog is
    // non-zero — this is a queue with people waiting in it, not a statistic.
    ...(currentUser?.role === 'admin'
      ? [
          {
            label: 'Needs First Contact',
            value: String(unworkedSubmissions),
            detail: unworkedSubmissions > 0 ? 'Consultation submissions' : 'All caught up',
            icon: Inbox,
            href: '/portal/submissions',
            alert: unworkedSubmissions > 0,
          },
        ]
      : []),
    {
      label: 'Active Contractors',
      value: String(activeContractors),
      detail: 'Approved network',
      icon: Building2,
      href: '/portal/contractors',
    },
    {
      label: 'Open Deals',
      value: String(openDeals),
      detail: 'Visible pipeline',
      icon: HandCoins,
      href: '/portal/deals',
    },
    {
      label: 'Pending Commission',
      value: formatCurrency(pendingCommission),
      detail:
        currentUser?.role === 'admin'
          ? 'Admin net pending'
          : 'Your 5% rep commission',
      icon: BadgeDollarSign,
      href: '/portal/commissions',
    },
    {
      label: 'Pipeline Value',
      value: formatCurrency(pipelineValue),
      detail: 'Open deal value',
      icon: TrendingUp,
      href: '/portal/deals',
    },
    {
      label: 'Won Deals',
      value: String(wonDeals),
      detail: currentUser?.role === 'admin' ? 'Team closed wins' : 'Your closed wins',
      icon: Trophy,
      href: '/portal/deals',
    },
  ];

  return (
    <div className="space-y-6">
      {visiblePayDays.map(({ commission, clock, deal, outstanding }) => {
        const key = payDayKey(commission.id, clock.dueOn);
        const msg = payDayMessage({
          homeownerName: deal.homeownerName,
          projectType: deal.projectType,
          days: clock.days,
          audience: isAdmin ? 'admin' : 'rep',
          outstanding,
        });
        return (
          <section
            key={key}
            role="status"
            className="flex items-center gap-4 rounded-[0.5rem] border border-emerald-300 bg-[linear-gradient(135deg,#ecfdf5_0%,#d1fae5_100%)] p-4 shadow-[0_8px_28px_rgba(16,185,129,0.25)] sm:p-5"
          >
            <span
              className="flex h-12 w-12 shrink-0 animate-bounce items-center justify-center rounded-full bg-emerald-500 text-2xl shadow-[0_0_18px_rgba(16,185,129,0.6)]"
              aria-hidden
            >
              💰
            </span>
            <button
              type="button"
              onClick={() => navigate('/portal/commissions', { state: { focusCommissionId: commission.id } })}
              className="min-w-0 flex-1 text-left"
            >
              {/* The bag is already the icon on the left; the push keeps it in the title. */}
              <p className="text-lg font-black text-emerald-900">{msg.title.replace(/^💰\s*/u, '')}</p>
              <p className="mt-0.5 text-sm font-bold text-emerald-800">{msg.body}</p>
            </button>
            <button
              type="button"
              onClick={() => dismissPayDay(key)}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-emerald-700 transition hover:bg-emerald-200/60"
              aria-label="Dismiss"
            >
              <X className="h-4 w-4" />
            </button>
          </section>
        );
      })}
      <section className="rounded-[0.5rem] border border-white bg-[linear-gradient(135deg,#ffffff_0%,#f7fbff_55%,#ecf4fd_100%)] p-5 shadow-md sm:p-7">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <p className="text-sm font-bold uppercase tracking-[0.16em] text-[#32639b]">
            Dashboard
          </p>
          <p className="text-xs font-semibold text-slate-400">
            Updated at {loadedAt}
          </p>
        </div>
        <h1 className="mt-3 text-3xl font-black tracking-[-0.02em] text-slate-950 sm:text-4xl">
          Welcome back, {currentUser?.name}.
        </h1>
        <p className="mt-3 max-w-2xl text-base leading-7 text-slate-600">
          Your pipeline at a glance — tap any card to dive deeper.
        </p>
        <div className="mt-5 flex flex-wrap gap-2">
          <Link
            to="/portal/appointments"
            className="inline-flex items-center gap-2 rounded-full bg-[#1B3C6C] px-4 py-2 text-sm font-black text-white shadow-sm transition hover:bg-[#153158]"
          >
            <CalendarDays className="h-3.5 w-3.5" />
            Schedule Consultation
          </Link>
        </div>
      </section>

      <EarningPotentialCard />

      <section className="rounded-[0.5rem] border border-white bg-white p-5 shadow-sm">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-black uppercase tracking-[0.16em] text-[#32639b]">Today · Needs attention</p>
          {agendaItems.length > 0 && (
            <span className="rounded-full bg-[#e8f1fb] px-2.5 py-0.5 text-xs font-black text-[#1B3C6C]">{agendaItems.length}</span>
          )}
        </div>
        {agendaItems.length === 0 ? (
          <p className="mt-3 text-sm font-semibold text-slate-400">You’re all caught up — nothing due today. 🎉</p>
        ) : (
          <div className="mt-3 space-y-2">
            {agendaItems.map((it) => (
              <button
                key={it.id}
                type="button"
                onClick={() => navigate(it.href, it.state ? { state: it.state } : undefined)}
                className="flex w-full items-center gap-3 rounded-[0.5rem] border border-slate-100 bg-[#fbfdff] px-3 py-2.5 text-left transition hover:bg-[#f6faff]"
              >
                <span className={`mt-0.5 h-2.5 w-2.5 shrink-0 rounded-full ${agendaDot[it.kind]}`} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-black text-slate-900">{it.title}</span>
                  <span className="block truncate text-xs font-semibold text-slate-400">{it.subtitle}</span>
                </span>
                {it.urgent && (
                  <span className="shrink-0 rounded-full bg-red-50 px-2 py-0.5 text-[0.6rem] font-black text-red-600">URGENT</span>
                )}
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Standing overview of every deal still owed its second payment.
          Renders nothing at all when no clock is running, which is the normal
          state — the dashboard doesn't grow an empty panel for a feature most
          deals never use. Scrolls past four rows so it can never push the rest
          of the page down. */}
      {balanceClockRows.length > 0 && (
        <section className="rounded-[0.5rem] border border-white bg-white p-4 shadow-sm sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <p className="text-xs font-black uppercase tracking-[0.16em] text-[#32639b]">
                45-Day Payouts
              </p>
              <span className="rounded-full bg-[#e8f1fb] px-2 py-0.5 text-[0.65rem] font-black text-[#1B3C6C]">
                {balanceClockRows.length}
              </span>
            </div>
            <p className="text-xs font-bold text-slate-500">
              {isAdmin ? (
                <>
                  <span className="font-black text-slate-900">
                    {formatCurrency(balanceClockTotal)}
                  </span>{' '}
                  outstanding
                </>
              ) : (
                'awaiting final payment'
              )}
            </p>
          </div>
          <div className="mt-3 max-h-56 space-y-1.5 overflow-y-auto pr-0.5">
            {balanceClockRows.map(({ clock, commission, deal, outstanding }) => {
              // How far through the term we are, as a bar. Clamped so an
              // overdue clock reads as full rather than overflowing.
              const elapsed = Math.min(Math.max(clock.days - clock.daysRemaining, 0), clock.days);
              const pct = clock.days > 0 ? Math.round((elapsed / clock.days) * 100) : 100;
              return (
                <div
                  key={commission.id}
                  className={`flex w-full items-center gap-2 rounded-[0.4rem] border pr-2 transition ${
                    clock.status === 'due'
                      ? 'border-emerald-200 bg-emerald-50 hover:bg-emerald-100/70'
                      : 'border-slate-100 bg-[#fbfdff] hover:bg-[#f6faff]'
                  }`}
                >
                <button
                  type="button"
                  onClick={() => navigate('/portal/commissions', { state: { focusCommissionId: commission.id } })}
                  title={`Paid ${formatDateKey(clock.startedOn)} → due ${formatDateKey(clock.dueOn)}`}
                  className="flex min-w-0 flex-1 items-center gap-2.5 py-2 pl-2.5 text-left"
                >
                  <span className="min-w-0 flex-1 truncate text-xs font-black text-slate-900">
                    {deal.homeownerName || 'Deal'}
                  </span>
                  <span className="hidden h-1 w-16 shrink-0 overflow-hidden rounded-full bg-slate-200 sm:block">
                    <span
                      className={`block h-full rounded-full ${
                        clock.status === 'overdue'
                          ? 'bg-red-400'
                          : clock.status === 'due'
                            ? 'bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.8)]'
                            : clock.status === 'due_soon'
                              ? 'bg-amber-400'
                              : 'bg-[#1B3C6C]'
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                  </span>
                  <span className="hidden shrink-0 text-[0.65rem] font-semibold text-slate-400 sm:block">
                    {shortDueDate(clock.dueOn)}
                  </span>
                  {outstanding !== null && (
                    <span className="w-16 shrink-0 text-right text-xs font-black text-slate-700">
                      {formatCurrency(outstanding)}
                    </span>
                  )}
                  <span
                    className={`${clock.status === 'due' ? 'w-20' : 'w-14'} shrink-0 rounded-full px-2 py-0.5 text-center text-[0.65rem] font-black ${balanceClockTone[clock.status]}`}
                  >
                    {clock.status === 'overdue'
                      ? `${Math.abs(clock.daysRemaining)}d late`
                      : clock.status === 'due'
                        ? '💰 Pay Day'
                        : `${clock.daysRemaining}d`}
                  </span>
                </button>
                {/* Same action as "Mark settled" on the Commissions page —
                    same store call, so that page updates with it. Admin only,
                    like the control it mirrors. */}
                {isAdmin && (
                  <button
                    type="button"
                    onClick={() =>
                      updateCommission(
                        commission.id,
                        { balanceSettledAt: today, ...settledPaymentUpdates(commission) },
                        currentUser ?? undefined
                      )
                    }
                    title="The remainder has been received: stops the countdown and marks the rep and you paid in full"
                    className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[0.65rem] font-black transition ${
                      clock.status === 'due' || clock.status === 'overdue'
                        ? 'border-emerald-500 bg-emerald-500 text-white hover:bg-emerald-600'
                        : 'border-slate-200 bg-white text-slate-500 hover:border-emerald-300 hover:text-emerald-700'
                    }`}
                  >
                    <Check className="h-3 w-3" />
                    Mark settled
                  </button>
                )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      <section className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5">
        {summaryCards.map((card) => (
          <Link
            key={card.label}
            to={card.href}
            className={`flex flex-col rounded-[0.5rem] border p-4 shadow-sm transition hover:shadow-md sm:p-5 ${
              'alert' in card && card.alert
                ? 'border-amber-200 bg-amber-50 hover:border-amber-300'
                : 'border-white bg-white hover:border-slate-200'
            }`}
          >
            {/* Label + icon share the top row; the value sits on its own line
                below so a large amount can never collide with the icon. */}
            <div className="flex items-start justify-between gap-2">
              <p className="min-h-[2rem] text-xs font-semibold leading-snug text-slate-500 sm:min-h-[2.5rem] sm:text-sm">
                {card.label}
              </p>
              <div
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-[0.5rem] sm:h-11 sm:w-11 ${
                  'alert' in card && card.alert
                    ? 'bg-amber-100 text-amber-700'
                    : 'bg-[#e8f1fb] text-[#1B3C6C]'
                }`}
              >
                <card.icon className="h-4 w-4 sm:h-5 sm:w-5" />
              </div>
            </div>
            <p
              className={`mt-1 text-2xl font-black tracking-[-0.02em] sm:text-3xl ${
                'alert' in card && card.alert ? 'text-amber-700' : ''
              }`}
            >
              {card.value}
            </p>
            <p className="mt-auto pt-3 text-xs font-medium text-slate-500 sm:pt-4 sm:text-sm">
              {card.detail}
            </p>
          </Link>
        ))}
      </section>

      {/* ── My Tasks widget ── */}
      <section className="rounded-[0.5rem] border border-white bg-white p-4 shadow-sm sm:p-5">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-[0.5rem] bg-[#e8f1fb] text-[#1B3C6C]">
              <ListTodo className="h-5 w-5" />
            </span>
            <div>
              <p className="text-xs font-bold uppercase tracking-[0.16em] text-[#32639b]">My To-Do</p>
              <h2 className="text-xl font-black tracking-[-0.02em]">
                {myOpenTasks.length} open task{myOpenTasks.length !== 1 ? 's' : ''}
              </h2>
            </div>
          </div>
          <Link to="/portal/tasks" className="text-sm font-bold text-[#1B3C6C] transition hover:underline">
            View all →
          </Link>
        </div>
        <div className="mt-3 flex gap-2">
          <input
            value={quickTask}
            onChange={(e) => setQuickTask(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') submitQuickTask(); }}
            placeholder="Quick add a task…"
            className="flex-1 rounded-[0.5rem] border border-slate-200 px-3 py-2 text-sm font-semibold text-slate-900 outline-none focus:border-[#1B3C6C]"
          />
          <button
            type="button"
            onClick={submitQuickTask}
            disabled={!quickTask.trim()}
            className="inline-flex items-center justify-center gap-1.5 rounded-[0.5rem] bg-[#1B3C6C] px-3.5 py-2 text-sm font-bold text-white transition hover:bg-[#153158] disabled:opacity-50"
          >
            <Plus className="h-4 w-4" /> Add
          </button>
        </div>
        {myOpenTasks.length > 0 && (
          <div className="mt-3 space-y-2">
            {myOpenTasks.slice(0, 5).map((task) => {
              const overdue = !!task.dueAt && new Date(task.dueAt.includes('T') ? task.dueAt : `${task.dueAt}T23:59:59`).getTime() < Date.now();
              return (
                <div key={task.id} className="flex items-center gap-3 rounded-[0.5rem] border border-slate-200 bg-[#fbfdff] px-3 py-2">
                  <button
                    type="button"
                    onClick={() => updateTask(task.id, { done: true })}
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md border-2 border-slate-300 transition hover:border-emerald-500 hover:bg-emerald-500 hover:text-white"
                    aria-label="Mark done"
                  >
                    <Check className="h-3 w-3 opacity-0 hover:opacity-100" />
                  </button>
                  <span className="min-w-0 flex-1 truncate text-sm font-bold text-slate-800">{task.title}</span>
                  {task.dueAt && (
                    <span className={`inline-flex shrink-0 items-center gap-1 text-xs font-bold ${overdue ? 'text-red-500' : 'text-slate-400'}`}>
                      <CalendarClock className="h-3 w-3" />
                      {new Date(task.dueAt.slice(0, 10) + 'T12:00:00').toLocaleDateString('en-CA', { month: 'short', day: 'numeric' })}
                    </span>
                  )}
                </div>
              );
            })}
            {myOpenTasks.length > 5 && (
              <Link to="/portal/tasks" className="block pt-1 text-center text-xs font-bold text-slate-400 hover:text-[#1B3C6C]">
                +{myOpenTasks.length - 5} more
              </Link>
            )}
          </div>
        )}
      </section>

      <section className="rounded-[0.5rem] border border-white bg-white p-4 shadow-sm sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-xs font-bold uppercase tracking-[0.16em] text-[#32639b]">
              Financing
            </p>
            <h2 className="mt-2 text-2xl font-black tracking-[-0.02em]">
              Financing pipeline
            </h2>
          </div>
          <div className="flex h-11 w-11 items-center justify-center rounded-[0.5rem] bg-[#e8f1fb] text-[#1B3C6C]">
            <BadgeDollarSign className="h-5 w-5" />
          </div>
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <Link to="/portal/deals" className="block rounded-[0.5rem] border border-slate-200 bg-[#fbfdff] p-4 transition hover:border-slate-300 hover:shadow-sm">
            <p className="text-xs font-bold uppercase tracking-[0.12em] text-slate-500">
              Financing Pipeline
            </p>
            <p className="mt-2 text-3xl font-black">
              {formatCurrency(financingPipeline)}
            </p>
          </Link>
          <Link to="/portal/deals" className="block rounded-[0.5rem] border border-slate-200 bg-[#fbfdff] p-4 transition hover:border-slate-300 hover:shadow-sm">
            <p className="text-xs font-bold uppercase tracking-[0.12em] text-slate-500">
              Financing Required Deals
            </p>
            <p className="mt-2 text-3xl font-black">
              {financingRequiredDeals.length}
            </p>
          </Link>
        </div>
      </section>

      <section className="rounded-[0.5rem] border border-white bg-white p-4 shadow-sm sm:p-5">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 pb-4">
          <div>
            <p className="text-xs font-bold uppercase tracking-[0.16em] text-[#32639b]">
              Consultations
            </p>
            <h2 className="mt-2 text-2xl font-black tracking-[-0.02em]">
              Consultation schedule
            </h2>
          </div>
          <div className="flex h-11 w-11 items-center justify-center rounded-[0.5rem] bg-[#e8f1fb] text-[#1B3C6C]">
            <CalendarDays className="h-5 w-5" />
          </div>
        </div>
        <div className="mt-4 grid gap-4 lg:grid-cols-[16rem_1fr]">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-1">
            <Link to="/portal/appointments" className="block rounded-[0.5rem] border border-slate-200 bg-[#fbfdff] p-4 transition hover:border-slate-300 hover:shadow-sm">
              <p className="text-xs font-bold uppercase tracking-[0.12em] text-slate-500">
                Today's Consultations
              </p>
              <p className="mt-2 text-3xl font-black">
                {todayAppointments.length}
              </p>
            </Link>
            <Link to="/portal/appointments" className="block rounded-[0.5rem] border border-slate-200 bg-[#fbfdff] p-4 transition hover:border-slate-300 hover:shadow-sm">
              <p className="text-xs font-bold uppercase tracking-[0.12em] text-slate-500">
                Upcoming Consultations
              </p>
              <p className="mt-2 text-3xl font-black">
                {upcomingAppointments.length}
              </p>
            </Link>
            <Link to="/portal/appointments" className="col-span-2 block rounded-[0.5rem] border border-amber-200 bg-amber-50 p-4 transition hover:border-amber-300 hover:shadow-sm lg:col-span-1">
              <p className="text-xs font-bold uppercase tracking-[0.12em] text-amber-800">
                Needs Attention
              </p>
              <p className="mt-2 text-3xl font-black">
                {needsAttentionAppointments.length}
              </p>
            </Link>
          </div>
          <div className="space-y-3">
            {upcomingAppointments.length > 0 ? (
              upcomingAppointments.map((appointment) => (
                <button
                  key={appointment.id}
                  type="button"
                  onClick={() => navigate('/portal/appointments', { state: { openAppointmentId: appointment.id } })}
                  className="w-full rounded-[0.5rem] border border-slate-200 bg-[#fbfdff] p-3 text-left transition hover:border-slate-300 hover:shadow-sm"
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                    <div>
                      <p className="text-sm font-black text-slate-950">
                        {appointment.customerName ||
                          appointment.title ||
                          getDealLabel(appointment.dealId)}
                      </p>
                      <p className="mt-1 text-xs font-semibold text-slate-500">
                        {formatDate(appointment.appointmentDate)} ·{' '}
                        {appointment.appointmentTime || 'Time not set'}
                      </p>
                      <p className="mt-1 text-xs font-black uppercase text-[#32639b]">
                        {formatConsultationStage(appointment.consultationStage)}
                      </p>
                    </div>
                    <span className="w-fit rounded-full bg-[#e8f1fb] px-3 py-1 text-xs font-black text-[#1B3C6C]">
                      {currentUser?.role === 'admin'
                        ? getRepName(appointment.assignedRepId)
                        : appointment.status}
                    </span>
                  </div>
                </button>
              ))
            ) : (
              <p className="rounded-[0.5rem] border border-dashed border-slate-300 bg-slate-50 p-4 text-sm font-semibold text-slate-500">
                No upcoming consultations yet.
              </p>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

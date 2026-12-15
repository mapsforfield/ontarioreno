import { Archive, CalendarClock, CalendarDays, ArrowRightLeft, Check, CircleDollarSign, Clock, Download, FileSignature, FileText, Image as ImageIcon, Mail, MessageSquare, Phone, Plus, RotateCcw, Search, Send, SlidersHorizontal, Trash2, Upload, X, XCircle } from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { upload } from '@vercel/blob/client';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { cn } from '../../lib/utils';
import { dealWonDate } from '../../../lib/deal-won-date';
import { type BoardPeriod, dayPeriod, isDealInPeriod, periodDay, periodLabel } from '../../../lib/deal-period';
import { lostReasonLabel, summarizeLostReasons, type LostReasonKey } from '../../../lib/lost-reasons';
import LostReasonDialog from '../components/LostReasonPicker';
import { celebrateWin } from '../lib/celebrate';
import { showToast } from '../lib/toast';
import { usePortalAuth } from '../auth';
import { usePortalCompact } from '../lib/compactMode';
import BalanceClockControl from '../components/BalanceClockControl';
import DealQuickSheet from '../components/DealQuickSheet';
import MobilePipeline from '../components/MobilePipeline';
import ChangeOrdersPanel, { InvoiceBadge } from '../components/ChangeOrdersPanel';
import {
  changeOrdersOf,
  countableJobs,
  isChangeOrder,
  isContractorInvoice,
  sameHomeowner,
  type InvoiceLedgerRow,
} from '../../../lib/change-orders';
import { type DealSort, getDealAttention, sortDeals } from '../data/dealPriority';
import { effectiveFollowUpDate, pendingVisitDate, type LinkedVisit } from '../../../lib/deal-follow-up';
import { getRecommendedContractors } from '../data/recommendations';
import {
  formatCurrency,
  formatDealStatus,
} from '../data/selectors';
import { usePortalData } from '../data/store';
import {
  Appointment,
  AppointmentStatus,
  AppointmentType,
  ConsultationStage,
  Contractor,
  ContractorDispatch,
  ContractorDispatchStatus,
  Deal,
  DealStatus,
} from '../data/types';

import AddressAutocomplete from '../components/AddressAutocomplete';

const CommissionInvoice = lazy(() => import('../components/CommissionInvoice'));

const columns: Array<{ label: string; status: DealStatus }> = [
  { label: 'New Lead', status: 'new_lead' },
  { label: 'Appointment Booked', status: 'appointment_booked' },
  { label: 'Quoted', status: 'quoted' },
  { label: 'Negotiating', status: 'negotiating' },
  { label: 'Won', status: 'won' },
  { label: 'Lost', status: 'lost' },
];

type DealFormState = {
  address: string;
  city: string;
  email: string;
  estimatedJobValue: string;
  financeFeePercent: string;
  financingRequired: boolean;
  homeownerName: string;
  nextFollowUpDate: string;
  notes: string;
  phone: string;
  postalCode: string;
  projectType: string;
  status: DealStatus;
};

type AppointmentFormState = {
  appointmentDate: string;
  appointmentTime: string;
  appointmentType: AppointmentType;
  assignedRepId: string;
  consultationStage: ConsultationStage;
  contractorId: string;
  customerNotes: string;
  internalNotes: string;
  location: string;
  notes: string;
  status: AppointmentStatus;
};

type DispatchFormState = {
  contractorIds: string[];
  desiredTimeline: string;
  estimatedProjectRange: string;
  financingRequired: boolean;
  safeSummary: string;
};

const dispatchStatusOptions: ContractorDispatchStatus[] = [
  'viewed',
  'interested',
  'accepted',
  'declined',
  'expired',
];

const emptyDealForm: DealFormState = {
  address: '',
  city: '',
  email: '',
  estimatedJobValue: '0',
  financeFeePercent: '',
  financingRequired: true,
  homeownerName: '',
  nextFollowUpDate: '',
  notes: '',
  phone: '',
  postalCode: '',
  projectType: '',
  status: 'new_lead',
};

const emptyAppointmentForm: AppointmentFormState = {
  appointmentDate: '',
  appointmentTime: '',
  appointmentType: 'home_visit',
  assignedRepId: '',
  consultationStage: 'consultation_scheduled',
  contractorId: '',
  customerNotes: '',
  internalNotes: '',
  location: '',
  notes: '',
  status: 'scheduled',
};

function dealToForm(deal: Deal): DealFormState {
  return {
    address: deal.address ?? '',
    city: deal.city,
    email: deal.email,
    estimatedJobValue: String(deal.estimatedJobValue),
    financeFeePercent: deal.financeFeePercent ? String(deal.financeFeePercent) : '',
    financingRequired: deal.financingRequired,
    homeownerName: deal.homeownerName,
    nextFollowUpDate: deal.nextFollowUpDate,
    notes: deal.notes,
    phone: deal.phone,
    postalCode: deal.postalCode ?? '',
    projectType: deal.projectType,
    status: deal.status,
  };
}

function formatTimelineTime(value: string) {
  return new Intl.DateTimeFormat('en-CA', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(value));
}

/** A dot color for the per-deal history timeline, keyed by activity type. */
function timelineDotColor(actionType: string): string {
  if (actionType === 'deal_status_changed') return 'bg-[#1B3C6C]';
  if (actionType === 'deal_contractor_assigned' || actionType === 'contractor_dispatch_assigned') return 'bg-amber-500';
  if (actionType === 'agreement_attached') return 'bg-emerald-500';
  if (actionType === 'deal_created' || actionType === 'deal_created_from_consultation') return 'bg-violet-500';
  if (actionType === 'deal_activity_note_added') return 'bg-slate-400';
  if (actionType.startsWith('consultation')) return 'bg-sky-500';
  if (actionType === 'proposal_sent' || actionType === 'contractor_dispatch_sent') return 'bg-sky-500';
  return 'bg-slate-300';
}

function appointmentToForm(appointment: Appointment): AppointmentFormState {
  return {
    appointmentDate: appointment.appointmentDate,
    appointmentTime: appointment.appointmentTime,
    appointmentType: appointment.appointmentType,
    assignedRepId: appointment.assignedRepId,
    consultationStage: appointment.consultationStage ?? 'consultation_scheduled',
    contractorId: appointment.contractorId ?? '',
    customerNotes: appointment.customerNotes ?? '',
    internalNotes: appointment.internalNotes ?? appointment.notes ?? '',
    location: appointment.location,
    notes: appointment.notes,
    status: appointment.status,
  };
}

function formatAppointmentType(type: AppointmentType) {
  if (type === 'home_visit') return 'Home Visit';
  if (type === 'phone_consultation') return 'Phone Consultation';

  return 'Video Consultation';
}

function formatAppointmentStatus(status: AppointmentStatus) {
  if (status === 'no_show') return 'No-show';

  return status.charAt(0).toUpperCase() + status.slice(1);
}

function formatDispatchStatus(status: ContractorDispatchStatus) {
  return status
    .split('_')
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ');
}

function getValueRange(value: number) {
  const lower = Math.max(Math.floor((value - 10000) / 10000) * 10000, 0);
  const upper = Math.ceil((value + 10000) / 10000) * 10000;
  const formatRangeValue = (rangeValue: number) =>
    `$${Math.round(rangeValue / 1000)}k`;

  return `${formatRangeValue(lower)}-${formatRangeValue(upper)}`;
}

const openDealStatuses: DealStatus[] = ['new_lead', 'appointment_booked', 'quoted', 'negotiating'];

function getDaysSinceUpdate(deal: Deal): number {
  return Math.floor((Date.now() - new Date(deal.updatedAt).getTime()) / 86_400_000);
}

function getDealRot(deal: Deal): { days: number; level: 'warn' | 'danger' } | null {
  if (!openDealStatuses.includes(deal.status)) return null;
  const days = getDaysSinceUpdate(deal);
  if (days >= 30) return { days, level: 'danger' };
  if (days >= 14) return { days, level: 'warn' };
  return null;
}

function formatShortDate(iso: string) {
  if (!iso) return '';
  try {
    return new Intl.DateTimeFormat('en-CA', { month: 'short', day: 'numeric' }).format(
      new Date(`${iso}T00:00:00`)
    );
  } catch {
    return iso;
  }
}

function todayIso() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/** Under the lg breakpoint — the same line the portal's bottom nav and
 *  pull-to-refresh use. Only for what CSS cannot do: a touch drag and a
 *  long-press menu are behaviour, not layout. */
function useCompactBoard() {
  const [compact, setCompact] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 1023px)').matches
  );
  useEffect(() => {
    const query = window.matchMedia('(max-width: 1023px)');
    const onChange = () => setCompact(query.matches);
    onChange();
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return compact;
}

type ValueFilter = 'all' | 'under50' | '50to100' | 'over100';
type RangeFilter = 'month' | 'quarter' | 'year' | 'all';

function isDealInRange(deal: Deal, range: RangeFilter): boolean {
  if (range === 'all') return true;
  // Pre-portal imports don't carry real win dates (updatedAt = import date),
  // so they only appear under "All" — Year/Quarter is for portal-era deals
  if (deal.isHistorical) return false;
  // For a won deal this is the date it was WON, not the last time anyone
  // touched it. Reading updatedAt meant editing a note on a deal closed in
  // March moved it into this month's column. Deals not yet won have no win
  // date and keep being placed by updatedAt — which is what "active this
  // month" genuinely means for a deal still in play.
  const placed = dealWonDate(deal) ?? new Date(deal.updatedAt);
  const now = new Date();
  if (range === 'year') {
    return placed.getFullYear() === now.getFullYear();
  }
  if (range === 'month') {
    return (
      placed.getFullYear() === now.getFullYear() &&
      placed.getMonth() === now.getMonth()
    );
  }
  // quarter
  const quarter = Math.floor(now.getMonth() / 3);
  return (
    placed.getFullYear() === now.getFullYear() &&
    Math.floor(placed.getMonth() / 3) === quarter
  );
}

export default function PortalDeals() {
  const navigate = useNavigate();
  const location = useLocation();
  const { currentUser, isAdmin } = usePortalAuth();
  // Admin compact window mode (stacked windows) — see lib/compactMode.ts.
  const compactWindow = usePortalCompact();
  // Fit-to-width pipeline: in compact window mode an admin sees all six
  // stages at once instead of scrolling sideways. Admin only — reps keep the
  // roomier board even if the device has compact mode on.
  const denseBoard = compactWindow && isAdmin;
  const {
    addContractorDispatch,
    addDealActivity,
    addDeal,
    addAppointment,
    addProposalHistory,
    assignDispatchContractor,
    assignContractorToDeal,
    clients,
    commissions,
    updateCommission,
    contractors,
    financePartners,
    deleteDeal,
    restoreDeal,
    purgeDeal,
    fetchTrashedDeals,
    getActivitiesForUser,
    getAppointmentsForDeal,
    appointments: allAppointments,
    getDispatchesForDeal,
    getVisibleDealsForUser,
    updateContractorDispatch,
    updateDeal,
    addChangeOrder,
    linkChangeOrder,
    listInvoices,
    recordInvoice,
    updateAppointment,
    users,
    calculateHistoricalSalesTotal,
    calculateHistoricalSalesCount,
    salesAgreements,
    dealDocuments,
    addDealDocument,
    deleteDealDocument,
    dealDocumentLink,
    addSalesAgreement,
    getAgreementLink,
    deleteSalesAgreement,
    isLoading,
  } = usePortalData();
  const visibleDeals = currentUser ? getVisibleDealsForUser(currentUser) : [];
  // Contractor invoice ledger, for the "Not invoiced" check on won deals.
  // Admin only — invoices to the contractor carry the total commission.
  // Null until loaded, so nothing is flagged on an empty list.
  const [invoiceLedger, setInvoiceLedger] = useState<InvoiceLedgerRow[] | null>(null);
  const refreshInvoiceLedger = () => {
    if (!isAdmin) return;
    listInvoices()
      .then((rows) => setInvoiceLedger(rows.filter(isContractorInvoice)))
      .catch(() => {});
  };
  useEffect(refreshInvoiceLedger, [isAdmin, listInvoices]); // eslint-disable-line react-hooks/exhaustive-deps
  const markBilledElsewhere = async (deal: Deal, invoiceNumber: number | null) => {
    await recordInvoice({
      invoiceNumber,
      dealId: deal.id,
      contractorId: deal.assignedContractorId ?? null,
      customerName: deal.parentDealId ? `${deal.homeownerName} — change order: ${deal.projectType}` : deal.homeownerName,
      contractorName: contractors.find((c) => c.id === deal.assignedContractorId)?.companyName ?? '',
      salesPrice: deal.estimatedJobValue,
      commissionRate: 0,
      baseAmount: 0,
      adjustmentsTotal: 0,
      netAmount: 0,
      sentTo: invoiceNumber ? `Billed on invoice #${invoiceNumber}` : 'Billed on another invoice',
    });
    refreshInvoiceLedger();
  };
  const visibleActivities = currentUser ? getActivitiesForUser(currentUser) : [];
  const selectableContractors = isAdmin
    ? contractors
    : contractors.filter(
        (contractor) => contractor.contractorStatus === 'active'
      );

  /** Lender names for a contractor, so financed deals go to someone who can
   *  actually fund them — FinanceIt and iFinance are not interchangeable. */
  const getPartnerNames = (contractor: Contractor) => {
    const byId = new Map(
      financePartners.map((partner) => [partner.id, partner])
    );

    return (contractor.financePartnerIds ?? [])
      .map((partnerId) => byId.get(partnerId)?.name)
      .filter(Boolean)
      .join(', ');
  };
  const [mobileStageFilter, setMobileStageFilter] = useState<DealStatus | null>(null);
  const columnsToRender = mobileStageFilter
    ? columns.filter((col) => col.status === mobileStageFilter)
    : columns;

  // ── Search + filters ──────────────────────────────────────────
  const [searchQuery, setSearchQuery] = useState('');
  const [repFilter, setRepFilter] = useState('all');
  const [contractorFilter, setContractorFilter] = useState('all');
  const [valueFilter, setValueFilter] = useState<ValueFilter>('all');
  const [staleOnly, setStaleOnly] = useState(false);
  // Phones only: the filter row and the admin period card fold behind one
  // button so the first deal is on the first screen. Desktop always shows both.
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  // Asked whenever a deal moves to Lost (drag, menu, bulk, or the edit panel).
  // Cancel leaves the deal where it was; Skip still marks it lost.
  const [lostPrompt, setLostPrompt] = useState<{
    name: string;
    apply: (reason: LostReasonKey | null, note: string) => void;
  } | null>(null);
  const [wonRange, setWonRange] = useState<RangeFilter>('year');
  const [lostRange, setLostRange] = useState<RangeFilter>('year');
  const [showOlderWon, setShowOlderWon] = useState(false);
  // Board-wide period ("everything from this month"). 'all' is the
  // board as it has always been; the Won/Lost column toggles only apply then.
  const [boardPeriodChoice, setBoardPeriodChoice] = useState<BoardPeriod>(() => {
    try {
      const saved = localStorage.getItem('deals.boardPeriod');
      if (saved === 'today' || saved === 'month' || saved === 'last_month' || saved === 'quarter' || saved === 'year') return saved;
    } catch { /* storage unavailable */ }
    return 'all';
  });
  const setBoardPeriod = (period: BoardPeriod) => {
    setBoardPeriodChoice(period);
    // A picked day is a one-off look, not a setting — remembering it would
    // open the board on last Tuesday next week.
    if (periodDay(period)) return;
    try { localStorage.setItem('deals.boardPeriod', period); } catch { /* ignore */ }
  };
  const pickedDay = periodDay(boardPeriodChoice);
  // Reps get the period view too (Oct 2026). Their board is already scoped to
  // their own deals, and the card shows values and counts only — no commission.
  const boardPeriod: BoardPeriod = boardPeriodChoice;
  const boardPeriodActive = boardPeriod !== 'all';

  // ── Drag-and-drop + context menu ──────────────────────────────
  const [draggingDealId, setDraggingDealId] = useState<string | null>(null);
  const [dragOverColumn, setDragOverColumn] = useState<DealStatus | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; deal: Deal } | null>(null);
  // Phones can't drag a card or right-click one, so "Move" on the card opens
  // this sheet. It goes through moveDealToStatus like every other route.
  const compactBoard = useCompactBoard();
  const [moveSheetDeal, setMoveSheetDeal] = useState<Deal | null>(null);
  // Won starts a commission, so it takes a second tap on a phone.
  const [confirmWonMove, setConfirmWonMove] = useState(false);
  // A tap on a card opens the quick sheet on phones. An id, not a Deal, so the
  // sheet shows a saved follow-up or note the moment it lands.
  const [quickDealId, setQuickDealId] = useState<string | null>(null);
  const [mobileSort, setMobileSortChoice] = useState<DealSort>(() => {
    try {
      const saved = localStorage.getItem('deals.mobileSort');
      if (saved === 'newest' || saved === 'value' || saved === 'name') return saved;
    } catch { /* storage unavailable */ }
    return 'attention';
  });
  const setMobileSort = (sort: DealSort) => {
    setMobileSortChoice(sort);
    try { localStorage.setItem('deals.mobileSort', sort); } catch { /* ignore */ }
  };

  // ── Bulk "Select mode" (admin) — quarantined so normal click/drag is untouched ──
  const [selectMode, setSelectMode] = useState(false);
  const [selectedDealIds, setSelectedDealIds] = useState<Set<string>>(new Set());
  const toggleSelect = (id: string) =>
    setSelectedDealIds((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  const exitSelectMode = () => { setSelectMode(false); setSelectedDealIds(new Set()); };
  const bulkReassign = (repId: string) => {
    if (!repId) return;
    const n = selectedDealIds.size;
    selectedDealIds.forEach((id) => updateDeal(id, { assignedRepId: repId }, currentUser ?? undefined));
    showToast({ variant: 'success', message: `Reassigned ${n} deal${n !== 1 ? 's' : ''}` });
    exitSelectMode();
  };
  const bulkSetStatus = (status: DealStatus) => {
    const n = selectedDealIds.size;
    if (status === 'lost') {
      const ids = [...selectedDealIds];
      setLostPrompt({
        name: `these ${n} homeowner${n !== 1 ? 's' : ''}`,
        apply: (lostReason, lostReasonNote) => {
          ids.forEach((id) => updateDeal(id, { status, nextFollowUpDate: '', lostReason, lostReasonNote }, currentUser ?? undefined));
          showToast({ variant: 'success', message: `Moved ${n} deal${n !== 1 ? 's' : ''} to lost` });
          exitSelectMode();
        },
      });
      return;
    }
    selectedDealIds.forEach((id) => updateDeal(id, { status, nextFollowUpDate: '' }, currentUser ?? undefined));
    showToast({ variant: 'success', message: `Moved ${n} deal${n !== 1 ? 's' : ''} to ${status.replace(/_/g, ' ')}` });
    exitSelectMode();
  };

  // ── Horizontal scroll: synced top scrollbar + click-and-drag panning ──
  const boardRef = useRef<HTMLDivElement>(null);
  const boardInnerRef = useRef<HTMLDivElement>(null);
  const topScrollRef = useRef<HTMLDivElement>(null);
  const [boardScrollW, setBoardScrollW] = useState(0);
  const panRef = useRef<{ x: number; left: number } | null>(null);
  const syncingRef = useRef(false);

  useEffect(() => {
    const board = boardRef.current;
    const inner = boardInnerRef.current;
    if (!board || !inner) return;
    const measure = () => setBoardScrollW(board.scrollWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(inner);
    ro.observe(board);
    window.addEventListener('resize', measure);
    return () => { ro.disconnect(); window.removeEventListener('resize', measure); };
  }, []);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!panRef.current || !boardRef.current) return;
      boardRef.current.scrollLeft = panRef.current.left - (e.pageX - panRef.current.x);
    };
    const onUp = () => {
      panRef.current = null;
      boardRef.current?.classList.remove('cursor-grabbing', 'select-none');
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp); };
  }, []);

  const onBoardMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    // Don't hijack card drags, buttons, links, or form controls.
    if ((e.target as HTMLElement).closest('[draggable="true"], button, a, input, textarea, select, video, [role="button"]')) return;
    const board = boardRef.current;
    if (!board) return;
    panRef.current = { x: e.pageX, left: board.scrollLeft };
    board.classList.add('cursor-grabbing', 'select-none');
  };
  const syncFromTop = () => {
    if (syncingRef.current || !boardRef.current || !topScrollRef.current) return;
    syncingRef.current = true;
    boardRef.current.scrollLeft = topScrollRef.current.scrollLeft;
    requestAnimationFrame(() => { syncingRef.current = false; });
  };
  const syncFromBoard = () => {
    if (syncingRef.current || !boardRef.current || !topScrollRef.current) return;
    syncingRef.current = true;
    topScrollRef.current.scrollLeft = boardRef.current.scrollLeft;
    requestAnimationFrame(() => { syncingRef.current = false; });
  };

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const hasActiveFilters =
    normalizedQuery !== '' ||
    repFilter !== 'all' ||
    contractorFilter !== 'all' ||
    valueFilter !== 'all' ||
    staleOnly;
  const filteredDeals = visibleDeals.filter((deal) => {
    if (normalizedQuery) {
      const haystack =
        `${deal.homeownerName} ${deal.city} ${deal.projectType} ${deal.address} ${deal.email} ${deal.phone}`.toLowerCase();
      if (!haystack.includes(normalizedQuery)) return false;
    }
    if (repFilter !== 'all' && deal.assignedRepId !== repFilter) return false;
    if (contractorFilter === 'unassigned') {
      if (deal.assignedContractorId) return false;
    } else if (contractorFilter !== 'all' && deal.assignedContractorId !== contractorFilter) {
      return false;
    }
    if (valueFilter === 'under50' && deal.estimatedJobValue >= 50_000) return false;
    if (valueFilter === '50to100' && (deal.estimatedJobValue < 50_000 || deal.estimatedJobValue > 100_000)) return false;
    if (valueFilter === 'over100' && deal.estimatedJobValue <= 100_000) return false;
    if (staleOnly && !getDealRot(deal)) return false;
    return true;
  });
  // What the board actually shows: the filters above, then the admin period.
  const boardDeals = boardPeriodActive
    ? filteredDeals.filter((deal) => isDealInPeriod(deal, boardPeriod))
    : filteredDeals;
  const today = todayIso();
  const nowMs = Date.now();
  // Each deal's latest consultation not yet reported. A follow-up dated on or
  // before it is the visit-date placeholder, not a plan (lib/deal-follow-up.ts).
  const pendingVisitByDeal = useMemo(() => {
    const byDeal = new Map<string, LinkedVisit[]>();
    for (const a of allAppointments) {
      if (!a.dealId) continue;
      const list = byDeal.get(a.dealId) ?? [];
      list.push(a);
      byDeal.set(a.dealId, list);
    }
    const out = new Map<string, string>();
    byDeal.forEach((visits, dealId) => {
      const date = pendingVisitDate(visits);
      if (date) out.set(dealId, date);
    });
    return out;
  }, [allAppointments]);
  const pendingVisitOf = (deal: Deal) => pendingVisitByDeal.get(deal.id) ?? null;
  const attentionOf = (deal: Deal) => getDealAttention(deal, today, nowMs, pendingVisitOf(deal));
  const attentionDeals = sortDeals(
    boardDeals.filter((deal) => attentionOf(deal)),
    'attention',
    today,
    nowMs,
    pendingVisitOf
  );
  // What a stage actually lists. Won and Lost carry their own range toggle, so a
  // raw count would promise deals the list below it doesn't show.
  const stageListDeals = (status: DealStatus) => {
    const inStage = boardDeals.filter((deal) => deal.status === status);
    if ((status !== 'won' && status !== 'lost') || boardPeriodActive) return inStage;
    const range = status === 'lost' ? lostRange : wonRange;
    return inStage.filter((deal) => isDealInRange(deal, range));
  };
  const periodSummary = (() => {
    const open = boardDeals.filter((d) => openDealStatuses.includes(d.status));
    const won = boardDeals.filter((d) => d.status === 'won');
    const lost = boardDeals.filter((d) => d.status === 'lost');
    const sum = (list: Deal[]) => list.reduce((total, d) => total + (d.estimatedJobValue || 0), 0);
    // Change orders are add-ons to a job already counted: in the value, not the count.
    const decided = countableJobs(won).length + countableJobs(lost).length;
    return {
      openCount: open.length,
      openValue: sum(open),
      wonCount: countableJobs(won).length,
      wonValue: sum(won),
      lostCount: lost.length,
      lostReasons: summarizeLostReasons(lost),
      winRate: decided > 0 ? Math.round((won.length / decided) * 100) : null,
    };
  })();

  const clearFilters = () => {
    setSearchQuery('');
    setRepFilter('all');
    setContractorFilter('all');
    setValueFilter('all');
    setStaleOnly(false);
  };

  const celebrateIfWon = (prevStatus: DealStatus, nextStatus: DealStatus, deal: Deal) => {
    if (nextStatus === 'won' && prevStatus !== 'won') {
      celebrateWin();
      showToast({
        variant: 'success',
        message: `🎉 Deal won — ${deal.homeownerName}!`,
        description: formatCurrency(deal.estimatedJobValue),
        duration: 6000,
      });
    }
  };

  const moveDealToStatus = (deal: Deal, status: DealStatus) => {
    setContextMenu(null);
    if (deal.status === status || !currentUser) return;
    celebrateIfWon(deal.status, status, deal);
    if (status === 'lost') {
      setLostPrompt({
        name: deal.homeownerName,
        apply: (lostReason, lostReasonNote) =>
          updateDeal(deal.id, { status, nextFollowUpDate: '', lostReason, lostReasonNote }, currentUser),
      });
      return;
    }
    // Moving stages implies the pending follow-up was completed — clear it
    updateDeal(deal.id, { status, nextFollowUpDate: '' }, currentUser);
  };

  // Phones only. A move between open stages can be undone; Won and Lost can't
  // here, because they have consequences a status flip wouldn't unwind.
  const moveDealFromPhone = (deal: Deal, status: DealStatus) => {
    if (deal.status === status || !currentUser) return;
    const previous = { status: deal.status, nextFollowUpDate: deal.nextFollowUpDate };
    moveDealToStatus(deal, status);
    try { navigator.vibrate?.(10); } catch { /* unsupported */ }
    if (openDealStatuses.includes(deal.status) && openDealStatuses.includes(status)) {
      showToast({
        message: `Moved to ${columns.find((col) => col.status === status)?.label ?? status}`,
        description: deal.homeownerName,
        duration: 6000,
        action: { label: 'Undo', onClick: () => updateDeal(deal.id, previous, currentUser) },
      });
    }
  };

  const loadTrash = async () => {
    setTrashLoading(true);
    const trashed = await fetchTrashedDeals();
    setTrashedDeals(trashed);
    setTrashLoading(false);
  };
  // Fetch trash once on mount so the header badge reflects the count.
  useEffect(() => {
    fetchTrashedDeals().then(setTrashedDeals).catch(() => {});
  }, [fetchTrashedDeals]);

  const handleRestoreDeal = async (deal: Deal) => {
    setTrashedDeals((current) => current.filter((d) => d.id !== deal.id));
    await restoreDeal(deal.id);
    showToast({ variant: 'success', message: 'Deal restored', description: deal.homeownerName });
  };

  const handlePurgeDeal = async (deal: Deal) => {
    if (!window.confirm(`Permanently delete "${deal.homeownerName}"? This cannot be undone.`)) return;
    setTrashedDeals((current) => current.filter((d) => d.id !== deal.id));
    await purgeDeal(deal.id);
    showToast({ variant: 'error', message: 'Deal permanently deleted', description: deal.homeownerName });
  };

  // Close the right-click context menu on outside click, Escape, or scroll
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', close, true);
    };
  }, [contextMenu]);
  const [selectedDealId, setSelectedDealId] = useState<string | null>(null);
  const [isAddingDeal, setIsAddingDeal] = useState(false);
  const [form, setForm] = useState<DealFormState>(emptyDealForm);
  const [activityNote, setActivityNote] = useState('');
  const [isEditingAppointment, setIsEditingAppointment] = useState(false);
  const [dealPendingDelete, setDealPendingDelete] = useState<Deal | null>(null);
  const [trashOpen, setTrashOpen] = useState(false);
  const [trashedDeals, setTrashedDeals] = useState<Deal[]>([]);
  const [trashLoading, setTrashLoading] = useState(false);
  const [invoiceOpen, setInvoiceOpen] = useState(false);
  const [agreementUploading, setAgreementUploading] = useState(false);
  const [agreementError, setAgreementError] = useState('');
  // Progress is a COUNT, not a boolean, because this section takes multiple
  // files at once. "Uploading 2 of 5" is the difference between a rep waiting
  // and a rep assuming it hung and clicking again.
  const [docProgress, setDocProgress] = useState<{ done: number; total: number } | null>(null);
  const [docError, setDocError] = useState('');
  const [viewingRecommendedContractorId, setViewingRecommendedContractorId] =
    useState<string | null>(null);
  const [isDispatchPanelOpen, setIsDispatchPanelOpen] = useState(false);
  const [dispatchActionMessage, setDispatchActionMessage] = useState('');
  const [dispatchForm, setDispatchForm] = useState<DispatchFormState>({
    contractorIds: [],
    desiredTimeline: '',
    estimatedProjectRange: '',
    financingRequired: false,
    safeSummary: '',
  });
  const [appointmentForm, setAppointmentForm] =
    useState<AppointmentFormState>(emptyAppointmentForm);
  const [clientSearch, setClientSearch] = useState('');
  const [clientSearchOpen, setClientSearchOpen] = useState(false);
  const handledNavState = useRef<string | null>(null);
  // Tracks the client an in-progress "Convert to Deal" came from, so the new
  // deal links back to that client record.
  const prefillClientIdRef = useRef<string | null>(null);
  const selectedDeal = visibleDeals.find((deal) => deal.id === selectedDealId);
  const quickDeal = visibleDeals.find((deal) => deal.id === quickDealId);
  // The commission row backing the drawer's balance clock. Won deals always
  // have one; anything earlier in the pipeline may not, and the panel simply
  // doesn't render rather than inventing a record.
  const selectedDealCommission = selectedDeal
    ? commissions.find((commission) => commission.dealId === selectedDeal.id)
    : undefined;
  const assignedContractor = selectedDeal?.assignedContractorId
    ? contractors.find(
        (contractor) => contractor.id === selectedDeal.assignedContractorId
      )
    : undefined;
  const selectedDealAppointments = selectedDeal
    ? getAppointmentsForDeal(selectedDeal.id)
    : [];
  const selectedAppointment = selectedDealAppointments[0];
  const canDeleteSelectedDeal = Boolean(
    currentUser &&
      selectedDeal &&
      (currentUser.role === 'admin' ||
        selectedDeal.assignedRepId === currentUser.id)
  );
  const recommendedContractors = selectedDeal
    ? getRecommendedContractors(selectedDeal, selectableContractors)
    : [];
  const selectedDealDispatches = selectedDeal
    ? getDispatchesForDeal(selectedDeal.id)
    : [];
  const dispatchContractorOptions = [...selectableContractors].sort(
    (first, second) => {
      if (!dispatchForm.financingRequired) {
        return second.priorityScore - first.priorityScore;
      }
      if (first.financingStatus === second.financingStatus) {
        return second.priorityScore - first.priorityScore;
      }
      if (first.financingStatus === 'financing_available') return -1;
      if (second.financingStatus === 'financing_available') return 1;
      return second.priorityScore - first.priorityScore;
    }
  );
  const selectedDispatchContractors = contractors.filter((contractor) =>
    dispatchForm.contractorIds.includes(contractor.id)
  );
  const dispatchPreviewMessage = selectedDeal
    ? [
        `Hi ${
          selectedDispatchContractors.length === 1
            ? selectedDispatchContractors[0].contactName
            : 'Contractor Team'
        },`,
        '',
        'OntarioReno has a renovation opportunity that may be a fit for your team.',
        '',
        'Opportunity overview:',
        `- Area: ${selectedDeal.city || 'General Ontario area'}`,
        `- Project type: ${selectedDeal.projectType || 'Renovation project'}`,
        `- Estimated project range: ${
          dispatchForm.estimatedProjectRange || 'To be confirmed'
        }`,
        `- Financing required: ${
          dispatchForm.financingRequired ? 'Yes' : 'No'
        }`,
        dispatchForm.desiredTimeline
          ? `- Desired timeline: ${dispatchForm.desiredTimeline}`
          : '',
        '',
        'Safe summary:',
        dispatchForm.safeSummary || 'Summary to be provided.',
        '',
        'Homeowner contact details and exact address are not shared until the opportunity is accepted and assigned.',
        '',
        'Please let us know if you are interested in reviewing this opportunity further.',
        '',
        'OntarioReno Broker Portal',
      ]
        .filter((line) => line !== '')
        .join('\n')
    : '';
  const viewingRecommendedContractor = contractors.find(
    (contractor) => contractor.id === viewingRecommendedContractorId
  );
  const reps = users.filter((user) => user.role === 'rep' && user.active);
  const isPanelOpen = Boolean(selectedDeal || isAddingDeal);
  const selectedDealTimeline = selectedDeal
    ? [
        ...visibleActivities
          .filter((activity) => activity.dealId === selectedDeal.id)
          .map((activity) => ({
            actor: `${activity.actorName} / ${activity.actorRole}`,
            actorName: activity.actorName,
            createdAt: activity.createdAt,
            id: activity.id,
            label: activity.actionLabel,
            type: activity.entityType,
            actionType: activity.actionType,
          })),
        ...(selectedDeal.activity ?? [])
          .filter(
            (dealActivity) =>
              !visibleActivities.some(
                (activity) =>
                  activity.dealId === selectedDeal.id &&
                  activity.actionLabel.includes(dealActivity.note)
              )
          )
          .map((dealActivity) => ({
            actor: 'Legacy note',
            actorName: 'Note',
            createdAt: dealActivity.createdAt,
            id: dealActivity.id,
            label: dealActivity.note,
            type: 'deal',
            actionType: 'deal_activity_note_added',
          })),
      ].sort(
        (first, second) =>
          new Date(second.createdAt).getTime() -
          new Date(first.createdAt).getTime()
      )
    : [];

  // Handle nav state: prefillClient (from Clients page) and openDealId (from Dashboard)
  useEffect(() => {
    const state = location.state as { prefillClient?: import('../data/types').Client; openDealId?: string } | null;
    const prefill = state?.prefillClient;
    if (prefill && handledNavState.current !== `prefill-${prefill.id}`) {
      handledNavState.current = `prefill-${prefill.id}`;
      prefillClientIdRef.current = prefill.id;
      setSelectedDealId(null);
      setIsAddingDeal(true);
      setForm({
        ...emptyDealForm,
        homeownerName: prefill.name,
        phone: prefill.phone ?? '',
        email: prefill.email ?? '',
        address: prefill.address ?? '',
        city: prefill.city ?? '',
        postalCode: prefill.postalCode ?? '',
        projectType: prefill.projectTypes?.[0] ?? '',
      });
    }
    const dealId = state?.openDealId;
    if (dealId && handledNavState.current !== dealId) {
      const dealToOpen = visibleDeals.find((d) => d.id === dealId);
      // Only count this link as handled once the deal is actually on hand.
      // It used to be marked handled immediately, so arriving before the deals
      // finished loading opened the panel over an empty form and then never
      // filled it in when the data landed — the rep had to back out and tap
      // again. Invisible on a fast desk connection, reliable on a phone.
      // `visibleDeals` is in the dependency list for the same reason: this
      // effect has to get a second chance when the deals arrive.
      if (!dealToOpen) return;
      handledNavState.current = dealId;
      setSelectedDealId(dealId);
      setIsAddingDeal(false);
      openDeal(dealToOpen);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.state, visibleDeals.length]);

  const openAddDeal = () => {
    prefillClientIdRef.current = null;
    setSelectedDealId(null);
    setIsAddingDeal(true);
    setForm(emptyDealForm);
    setActivityNote('');
    setIsEditingAppointment(false);
    setViewingRecommendedContractorId(null);
    setIsDispatchPanelOpen(false);
    setAppointmentForm(emptyAppointmentForm);
  };

  const openDeal = (deal: Deal) => {
    setIsAddingDeal(false);
    setSelectedDealId(deal.id);
    const appointment = getAppointmentsForDeal(deal.id)[0];
    // Fall back to linked appointment for address fields missing on the deal
    const baseForm = dealToForm(deal);
    setForm({
      ...baseForm,
      address: baseForm.address || appointment?.address || '',
      city: baseForm.city || appointment?.city || '',
      postalCode: baseForm.postalCode || appointment?.postalCode || '',
      phone: baseForm.phone || appointment?.phone || '',
      email: baseForm.email || appointment?.email || '',
    });
    setActivityNote('');
    setAppointmentForm(
      appointment
        ? appointmentToForm(appointment)
        : {
            ...emptyAppointmentForm,
            assignedRepId: deal.assignedRepId,
          }
    );
    setIsEditingAppointment(false);
    setViewingRecommendedContractorId(null);
    setIsDispatchPanelOpen(false);
  };

  const closePanel = () => {
    setSelectedDealId(null);
    setIsAddingDeal(false);
    setIsEditingAppointment(false);
    setViewingRecommendedContractorId(null);
    setIsDispatchPanelOpen(false);
  };

  const saveDeal = () => {
    if (!currentUser || !form.homeownerName.trim()) return;

    const dealPayload = {
      clientId: prefillClientIdRef.current ?? undefined,
      address: form.address.trim(),
      city: form.city.trim(),
      email: form.email.trim(),
      estimatedJobValue: Number(form.estimatedJobValue) || 0,
      financeFeePercent: Math.max(0, Math.min(Number(form.financeFeePercent) || 0, 100)),
      financingRequired: form.financingRequired,
      homeownerName: form.homeownerName.trim(),
      notes: form.notes.trim(),
      phone: form.phone.trim(),
      postalCode: form.postalCode.trim(),
      projectType: form.projectType.trim(),
      nextFollowUpDate: form.nextFollowUpDate,
    };

    if (isAddingDeal) {
      addDeal(dealPayload, currentUser.id, currentUser);
    } else if (selectedDeal) {
      // Stage changed without setting a new follow-up date → the old
      // follow-up belonged to the previous stage, assume it was completed
      const statusChanged = form.status !== selectedDeal.status;
      const followUpUntouched = form.nextFollowUpDate === selectedDeal.nextFollowUpDate;
      celebrateIfWon(selectedDeal.status, form.status, { ...selectedDeal, estimatedJobValue: Number(form.estimatedJobValue) || selectedDeal.estimatedJobValue });
      const edit = {
        ...dealPayload,
        status: form.status,
        nextFollowUpDate:
          statusChanged && followUpUntouched ? '' : form.nextFollowUpDate,
      };
      if (statusChanged && form.status === 'lost') {
        const dealId = selectedDeal.id;
        setLostPrompt({
          name: selectedDeal.homeownerName,
          apply: (lostReason, lostReasonNote) => {
            updateDeal(dealId, { ...edit, lostReason, lostReasonNote }, currentUser);
            closePanel();
          },
        });
        return;
      }
      updateDeal(selectedDeal.id, edit, currentUser);
    }

    closePanel();
  };

  const updateForm = <Field extends keyof DealFormState>(
    field: Field,
    value: DealFormState[Field]
  ) => {
    setForm((current) => ({ ...current, [field]: value }));
  };

  const saveActivityNote = () => {
    if (!selectedDeal || !activityNote.trim()) return;

    addDealActivity(selectedDeal.id, activityNote, currentUser ?? undefined);
    setActivityNote('');
  };

  const openAppointmentForm = () => {
    if (!selectedDeal) return;

    setAppointmentForm(
      selectedAppointment
        ? appointmentToForm(selectedAppointment)
        : {
            ...emptyAppointmentForm,
            assignedRepId: selectedDeal.assignedRepId,
            consultationStage: 'consultation_scheduled',
            contractorId: selectedDeal.assignedContractorId ?? '',
          }
    );
    setIsEditingAppointment(true);
  };

  const updateAppointmentForm = <Field extends keyof AppointmentFormState>(
    field: Field,
    value: AppointmentFormState[Field]
  ) => {
    setAppointmentForm((current) => ({ ...current, [field]: value }));
  };

  const saveAppointment = () => {
    if (!currentUser || !selectedDeal || !appointmentForm.appointmentDate) {
      return;
    }

    const payload = {
      address: appointmentForm.location.trim(),
      assignedRepId: appointmentForm.assignedRepId || selectedDeal.assignedRepId,
      appointmentDate: appointmentForm.appointmentDate,
      appointmentTime: appointmentForm.appointmentTime,
      appointmentType: appointmentForm.appointmentType,
      consultationStage: appointmentForm.consultationStage,
      contractorId:
        appointmentForm.contractorId || selectedDeal.assignedContractorId,
      city: selectedDeal.city,
      postalCode: selectedAppointment?.postalCode ?? '',
      createdByUserId: selectedAppointment?.createdByUserId ?? currentUser.id,
      closeProbability: selectedAppointment?.closeProbability ?? 0,
      customerNotes: appointmentForm.customerNotes.trim(),
      customerName: selectedDeal.homeownerName,
      dealId: selectedDeal.id,
      durationMinutes: selectedAppointment?.durationMinutes ?? 60,
      email: selectedDeal.email,
      estimatedProjectValue: selectedAppointment?.estimatedProjectValue ?? 0,
      financingNeeded: selectedAppointment?.financingNeeded ?? null,
      followUpDate: selectedAppointment?.followUpDate ?? '',
      homeownerInterestLevel: selectedAppointment?.homeownerInterestLevel ?? null,
      internalNotes: appointmentForm.internalNotes.trim(),
      location: appointmentForm.location.trim(),
      notes: appointmentForm.internalNotes.trim() || appointmentForm.notes.trim(),
      nextStep: selectedAppointment?.nextStep ?? 'no_action',
      objections: selectedAppointment?.objections ?? '',
      outcomeNotes: selectedAppointment?.outcomeNotes ?? '',
      outcomeSubmitted: selectedAppointment?.outcomeSubmitted ?? false,
      phone: selectedDeal.phone,
      projectType: selectedDeal.projectType,
      recommendedContractorId:
        selectedAppointment?.recommendedContractorId ?? null,
      reminderMinutes: selectedAppointment?.reminderMinutes ?? 30,
      status: appointmentForm.status,
    };

    if (selectedAppointment) {
      updateAppointment(selectedAppointment.id, payload, currentUser);
    } else {
      addAppointment(payload, currentUser);
    }

    setIsEditingAppointment(false);
  };

  const assignRecommendedContractor = (contractorId: string) => {
    if (!selectedDeal) return;

    assignContractorToDeal(
      selectedDeal.id,
      contractorId,
      currentUser ?? undefined
    );
    const contractor = contractors.find((candidate) => candidate.id === contractorId);
    if (contractor) {
      addDealActivity(
        selectedDeal.id,
        `Contractor assigned from recommendation: ${contractor.companyName}`,
        currentUser ?? undefined
      );
    }
  };

  const sendRecommendedProposal = (contractor: Contractor) => {
    if (!currentUser || !selectedDeal) return;

    const subject = `OntarioReno Opportunity - ${selectedDeal.projectType} in ${selectedDeal.city}`;
    const body = `Hi ${contractor.contactName},

We have a potential renovation opportunity that may be a fit for ${contractor.companyName}.

Project overview:
- Area: ${selectedDeal.city}
- Project type: ${selectedDeal.projectType}
- Estimated project range: ${getValueRange(selectedDeal.estimatedJobValue)}
- Financing required: ${selectedDeal.financingRequired ? 'Yes' : 'No'}

At this stage, homeowner contact details are not being shared until the opportunity is accepted and assigned.

OntarioReno Broker Portal`;

    addProposalHistory(
      {
        contractorId: contractor.id,
        dealId: selectedDeal.id,
        proposalBody: body,
        proposalSubject: subject,
        sentByUserId: currentUser.id,
        templateType: selectedDeal.financingRequired
          ? 'financing_required'
          : 'cash_job',
      },
      currentUser
    );
    addDealActivity(
      selectedDeal.id,
      `Proposal sent from recommendation to ${contractor.companyName}`,
      currentUser
    );
  };

  const openDispatchPanel = (contractorId?: string) => {
    if (!selectedDeal) return;

    setDispatchForm({
      contractorIds:
        contractorId ||
        selectedDeal.assignedContractorId ||
        recommendedContractors[0]?.contractor.id
          ? [
              contractorId ||
                selectedDeal.assignedContractorId ||
                recommendedContractors[0]?.contractor.id,
            ].filter(Boolean) as string[]
          : [],
      desiredTimeline: selectedDeal.nextFollowUpDate
        ? `Follow up around ${selectedDeal.nextFollowUpDate}`
        : '',
      estimatedProjectRange: getValueRange(selectedDeal.estimatedJobValue),
      financingRequired: selectedDeal.financingRequired,
      safeSummary: `${selectedDeal.projectType || 'Renovation'} opportunity in ${
        selectedDeal.city || 'Ontario'
      }.`,
    });
    setDispatchActionMessage('');
    setIsDispatchPanelOpen(true);
  };

  const toggleDispatchContractor = (contractorId: string) => {
    setDispatchForm((current) => ({
      ...current,
      contractorIds: current.contractorIds.includes(contractorId)
        ? current.contractorIds.filter((id) => id !== contractorId)
        : [...current.contractorIds, contractorId],
    }));
  };

  const copyDispatchMessage = async () => {
    await navigator.clipboard.writeText(dispatchPreviewMessage);
    setDispatchActionMessage('Dispatch message copied.');
  };

  const openDispatchEmailClient = () => {
    if (!selectedDeal || selectedDispatchContractors.length !== 1) return;
    const contractor = selectedDispatchContractors[0];
    if (!contractor.email) return;

    window.location.href = `mailto:${encodeURIComponent(
      contractor.email
    )}?subject=${encodeURIComponent(
      `OntarioReno Opportunity - ${selectedDeal.projectType} in ${selectedDeal.city}`
    )}&body=${encodeURIComponent(dispatchPreviewMessage)}`;
    setDispatchActionMessage(`Email client opened for ${contractor.companyName}.`);
  };

  const markDispatchesSent = () => {
    if (!currentUser || !selectedDeal || dispatchForm.contractorIds.length === 0) {
      setDispatchActionMessage('Select at least one contractor first.');
      return;
    }

    dispatchForm.contractorIds.forEach((contractorId) => {
      addContractorDispatch(
        {
          consultationId: selectedAppointment?.id,
          contractorId,
          contractorResponseNote: '',
          dealId: selectedDeal.id,
          estimatedProjectRange: dispatchForm.estimatedProjectRange,
          financingRequired: dispatchForm.financingRequired,
          safeSummary: dispatchForm.safeSummary,
          sentAt: new Date().toISOString(),
          sentByUserId: currentUser.id,
          status: 'sent',
        },
        currentUser
      );
    });
    setDispatchActionMessage('Dispatch marked as sent.');
    setIsDispatchPanelOpen(false);
  };

  const updateDispatchStatus = (
    dispatch: ContractorDispatch,
    status: ContractorDispatchStatus
  ) => {
    if (!currentUser) return;
    if (
      status === 'accepted' &&
      window.confirm('Assign this contractor to the opportunity now?')
    ) {
      assignDispatchContractor(dispatch.id, currentUser);
      return;
    }

    updateContractorDispatch(dispatch.id, { status }, currentUser);
  };

  const updateDispatchResponseNote = (dispatch: ContractorDispatch) => {
    if (!currentUser) return;
    const nextNote = window.prompt(
      'Contractor response note',
      dispatch.contractorResponseNote
    );
    if (nextNote === null) return;

    updateContractorDispatch(
      dispatch.id,
      { contractorResponseNote: nextNote.trim() },
      currentUser
    );
  };

  const confirmDeleteDeal = () => {
    if (!currentUser || !dealPendingDelete) return;
    if (
      currentUser.role !== 'admin' &&
      dealPendingDelete.assignedRepId !== currentUser.id
    ) {
      setDealPendingDelete(null);
      return;
    }

    deleteDeal(dealPendingDelete.id, currentUser);
    setDealPendingDelete(null);
    closePanel();
  };

  return (
    <div className={cn('max-lg:space-y-4 max-lg:overflow-x-clip', compactWindow ? 'space-y-3' : 'space-y-5')}>
      {lostPrompt && (
        <LostReasonDialog
          dealName={lostPrompt.name}
          onCancel={() => setLostPrompt(null)}
          onConfirm={(reason, note) => {
            const { apply } = lostPrompt;
            setLostPrompt(null);
            apply(reason, note);
          }}
        />
      )}
      <header className="flex flex-col gap-3 max-sm:flex-row max-sm:items-center max-sm:justify-between sm:flex-row sm:items-end sm:justify-between sm:gap-4">
        <div className="min-w-0">
          <p className={cn('text-xs font-bold uppercase tracking-[0.16em] text-[#32639b] max-lg:hidden sm:text-sm', compactWindow && 'lg:hidden')}>
            Deal CRM
          </p>
          <h1 className={cn('font-black tracking-[-0.02em] max-lg:mt-0', compactWindow ? 'text-2xl' : 'mt-1 text-2xl sm:mt-2 sm:text-3xl')}>
            Pipeline<span className="max-sm:hidden"> workspace</span>
          </h1>
          <p className="mt-0.5 text-sm font-bold text-slate-500 lg:hidden">
            <span className="text-[#1B3C6C]">{formatCurrency(periodSummary.openValue)}</span>
            {boardPeriodActive ? ' new' : ' open'} · {periodSummary.openCount} deal{periodSummary.openCount !== 1 ? 's' : ''}
          </p>
        </div>
        {currentUser && (
          <div className="flex items-center gap-2">
            {isAdmin && (
              <button
                type="button"
                onClick={() => (selectMode ? exitSelectMode() : setSelectMode(true))}
                className={cn(
                  'inline-flex items-center justify-center gap-2 rounded-[0.5rem] border px-3.5 py-3 text-sm font-bold shadow-sm transition max-lg:min-h-11 max-lg:py-2',
                  selectMode
                    ? 'border-[#1B3C6C] bg-[#1B3C6C] text-white hover:bg-[#153158]'
                    : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:text-slate-900'
                )}
                title="Select multiple deals for bulk actions"
              >
                {selectMode ? 'Done' : 'Select'}
              </button>
            )}
            <button
              type="button"
              onClick={() => { setTrashOpen(true); loadTrash(); }}
              className="relative inline-flex items-center justify-center gap-2 rounded-[0.5rem] border border-slate-200 bg-white px-3.5 py-3 text-sm font-bold text-slate-600 shadow-sm transition hover:border-slate-300 hover:text-slate-900 max-lg:min-h-11 max-lg:py-2"
              title="Trash bin"
            >
              <Trash2 className="h-4 w-4" />
              <span className="hidden sm:inline">Trash</span>
              {trashedDeals.length > 0 && (
                <span className="flex h-5 min-w-[1.25rem] items-center justify-center rounded-full bg-slate-200 px-1 text-[0.65rem] font-black text-slate-600">
                  {trashedDeals.length}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={openAddDeal}
              className="inline-flex items-center justify-center gap-2 rounded-[0.5rem] bg-[#1B3C6C] px-4 py-3 text-sm font-bold text-white shadow-sm transition hover:bg-[#153158] max-lg:hidden"
            >
              <Plus className="h-4 w-4" />
              Add Deal
            </button>
          </div>
        )}
      </header>

      {/* ── Historical Sales Banner (only shown if rep has historical deals) ── */}
      {currentUser && (() => {
        const repId = isAdmin ? null : currentUser.id;
        if (!repId) return null;
        const histCount = calculateHistoricalSalesCount(repId);
        const histTotal = calculateHistoricalSalesTotal(repId);
        if (histCount === 0) return null;
        return (
          <section className="rounded-[0.5rem] border border-[#c9d9eb] bg-gradient-to-r from-[#e8f1fb] to-[#f6faff] p-4 max-lg:px-3 max-lg:py-2.5">
            <div className="flex flex-col gap-3 max-sm:flex-row max-sm:items-center max-sm:justify-between sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[#1B3C6C]/10 max-lg:hidden">
                  <Archive className="h-5 w-5 text-[#1B3C6C]" />
                </div>
                <div>
                  <p className="text-xs font-black uppercase tracking-[0.14em] text-[#32639b]">
                    Pre-Portal Career Sales
                  </p>
                  <p className="mt-0.5 text-sm font-semibold text-slate-600 max-lg:hidden">
                    {histCount} historical deal{histCount !== 1 ? 's' : ''} imported from before the portal — not counted on the leaderboard.
                  </p>
                </div>
              </div>
              <div className="text-right">
                <p className="text-2xl font-black text-[#1B3C6C] max-lg:text-lg">{formatCurrency(histTotal)}</p>
                <p className="text-xs font-semibold text-slate-500 max-lg:hidden">total career sales volume</p>
              </div>
            </div>
          </section>
        );
      })()}

      <div className={cn('grid max-lg:grid-cols-1 max-lg:gap-3 xl:grid-cols-2', compactWindow ? 'gap-3 lg:grid-cols-2' : 'gap-4')}>
      <section className={cn('rounded-[0.5rem] border border-white bg-white shadow-sm max-lg:p-3', compactWindow ? 'p-3' : 'p-4')}>
        <div className="flex items-center gap-3 rounded-[0.5rem] border border-slate-200 bg-slate-50 px-3 py-2.5 transition focus-within:border-[#1B3C6C] focus-within:bg-white">
          <Search className="h-4 w-4 shrink-0 text-slate-400" />
          <input
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder={compactBoard ? 'Search deals' : 'Search by name, city, project type, address…'}
            className="w-full rounded-none border-0 bg-transparent p-0 text-sm shadow-none focus:ring-0 font-semibold text-slate-900 outline-none placeholder:text-slate-400 max-lg:text-base"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-slate-400 transition hover:bg-slate-200 hover:text-slate-600"
              aria-label="Clear search"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          {(() => {
            const activeCount =
              (repFilter !== 'all' ? 1 : 0) +
              (contractorFilter !== 'all' ? 1 : 0) +
              (valueFilter !== 'all' ? 1 : 0) +
              (staleOnly ? 1 : 0) +
              (boardPeriodActive ? 1 : 0);
            return (
              <button
                type="button"
                onClick={() => setMobileFiltersOpen((open) => !open)}
                aria-expanded={mobileFiltersOpen}
                className={cn(
                  'inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-bold transition lg:hidden',
                  mobileFiltersOpen || activeCount > 0
                    ? 'border-[#1B3C6C] bg-[#e8f1fb] text-[#1B3C6C]'
                    : 'border-slate-200 bg-white text-slate-600'
                )}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                Filters{activeCount > 0 ? ` (${activeCount})` : ''}
              </button>
            );
          })()}
        </div>
        <div className={cn('mt-3 flex-wrap items-center gap-2 max-lg:grid-flow-dense max-lg:grid-cols-2 lg:flex', mobileFiltersOpen ? 'flex max-lg:grid' : 'hidden')}>
          {isAdmin && (
            <select
              value={repFilter}
              onChange={(event) => setRepFilter(event.target.value)}
              className={cn(
                'w-auto rounded-full border px-3 py-1.5 text-xs font-bold outline-none transition max-lg:w-full max-lg:py-2.5 max-lg:text-base',
                repFilter !== 'all'
                  ? 'border-[#1B3C6C] bg-[#e8f1fb] text-[#1B3C6C]'
                  : 'border-slate-200 bg-white text-slate-600'
              )}
            >
              <option value="all">All Reps</option>
              {reps.map((rep) => (
                <option key={rep.id} value={rep.id}>
                  {rep.name}
                </option>
              ))}
            </select>
          )}
          <select
            value={contractorFilter}
            onChange={(event) => setContractorFilter(event.target.value)}
            className={cn(
              'w-auto max-w-[11rem] rounded-full border px-3 py-1.5 text-xs font-bold outline-none transition max-lg:col-span-full max-lg:w-full max-lg:max-w-full max-lg:py-2.5 max-lg:text-base',
              contractorFilter !== 'all'
                ? 'border-[#1B3C6C] bg-[#e8f1fb] text-[#1B3C6C]'
                : 'border-slate-200 bg-white text-slate-600'
            )}
          >
            <option value="all">All Contractors</option>
            <option value="unassigned">Unassigned</option>
            {contractors.map((contractor) => (
              <option key={contractor.id} value={contractor.id}>
                {contractor.companyName}
              </option>
            ))}
          </select>
          <select
            value={valueFilter}
            onChange={(event) => setValueFilter(event.target.value as ValueFilter)}
            className={cn(
              'w-auto rounded-full border px-3 py-1.5 text-xs font-bold outline-none transition max-lg:w-full max-lg:py-2.5 max-lg:text-base',
              valueFilter !== 'all'
                ? 'border-[#1B3C6C] bg-[#e8f1fb] text-[#1B3C6C]'
                : 'border-slate-200 bg-white text-slate-600'
            )}
          >
            <option value="all">Any Value</option>
            <option value="under50">Under $50k</option>
            <option value="50to100">$50k – $100k</option>
            <option value="over100">Over $100k</option>
          </select>
          <button
            type="button"
            onClick={() => setStaleOnly((current) => !current)}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-bold transition max-lg:min-h-11 max-lg:justify-center max-lg:text-sm',
              isAdmin && 'max-lg:col-span-full',
              staleOnly
                ? 'border-amber-400 bg-amber-50 text-amber-700'
                : 'border-slate-200 bg-white text-slate-600 hover:border-amber-300'
            )}
          >
            <Clock className="h-3 w-3" />
            Stale only
          </button>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={clearFilters}
              className="inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-xs font-bold text-slate-400 transition hover:text-slate-600 max-lg:col-span-full max-lg:min-h-11 max-lg:justify-center"
            >
              <X className="h-3 w-3" />
              Clear ({boardDeals.length} of {visibleDeals.length} shown)
            </button>
          )}
        </div>
      </section>

      {/* ── Board-wide period + what happened in it (admin and reps) ── */}
      {currentUser && (
        <section className={cn('rounded-[0.5rem] border border-white bg-white shadow-sm lg:block', compactWindow ? 'p-3' : 'p-4', mobileFiltersOpen ? 'block' : 'hidden')}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <CalendarDays className="h-4 w-4 text-[#32639b]" />
              <p className="text-xs font-black uppercase tracking-[0.14em] text-slate-500">
                Period
              </p>
              <span className="text-sm font-black text-slate-900">{periodLabel(boardPeriod)}</span>
            </div>
            <div className="flex rounded-full border border-slate-200 bg-slate-50 p-0.5 max-lg:grid max-lg:w-full max-lg:grid-cols-4 max-lg:gap-0.5 max-lg:rounded-[0.75rem]">
              {([
                { label: 'All time', value: 'all' },
                { label: 'Today', value: 'today' },
                { label: 'This month', value: 'month' },
                { label: 'Last month', value: 'last_month' },
                { label: 'Quarter', value: 'quarter' },
                { label: 'Year', value: 'year' },
              ] as Array<{ label: string; value: BoardPeriod }>).map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setBoardPeriod(option.value)}
                  className={cn(
                    'whitespace-nowrap rounded-full px-2.5 py-1 text-[0.68rem] font-black transition max-lg:min-h-10 max-lg:rounded-[0.6rem] max-lg:px-1',
                    boardPeriod === option.value
                      ? 'bg-[#1B3C6C] text-white shadow-sm'
                      : 'text-slate-500 hover:text-slate-800'
                  )}
                >
                  {option.label}
                </button>
              ))}
              {/* Any single day — yesterday, last Friday — without a button each. */}
              <label
                className={cn(
                  'relative inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-[0.68rem] font-black transition max-lg:col-span-2 max-lg:min-h-10 max-lg:justify-center max-lg:rounded-[0.6rem]',
                  pickedDay ? 'bg-[#1B3C6C] text-white shadow-sm' : 'text-slate-500 hover:text-slate-800'
                )}
                title="Pick a day"
              >
                <CalendarDays className="h-3 w-3" />
                {pickedDay
                  ? new Intl.DateTimeFormat('en-CA', { month: 'short', day: 'numeric' }).format(new Date(`${pickedDay}T12:00:00`))
                  : 'Pick day'}
                <input
                  type="date"
                  value={pickedDay ?? ''}
                  max={todayIso()}
                  onChange={(event) => {
                    if (event.target.value) setBoardPeriod(dayPeriod(event.target.value));
                  }}
                  onClick={(event) => {
                    // Open the calendar on a tap anywhere on the pill.
                    try { (event.currentTarget as HTMLInputElement).showPicker?.(); } catch { /* older browsers */ }
                  }}
                  className="absolute inset-0 cursor-pointer opacity-0"
                  aria-label="Pick a day"
                />
              </label>
            </div>
          </div>
          <div className={cn('grid grid-cols-2 gap-2 sm:grid-cols-4', compactWindow ? 'mt-2' : 'mt-3')}>
            {[
              {
                label: boardPeriodActive ? 'New in pipeline' : 'Open pipeline',
                value: formatCurrency(periodSummary.openValue),
                sub: `${periodSummary.openCount} deal${periodSummary.openCount !== 1 ? 's' : ''}`,
                tone: 'text-[#1B3C6C]',
              },
              {
                label: 'Won',
                value: formatCurrency(periodSummary.wonValue),
                sub: `${periodSummary.wonCount} deal${periodSummary.wonCount !== 1 ? 's' : ''}`,
                tone: 'text-emerald-700',
              },
              {
                label: 'Lost',
                value: String(periodSummary.lostCount),
                sub: `deal${periodSummary.lostCount !== 1 ? 's' : ''}`,
                tone: 'text-slate-700',
              },
              {
                label: 'Win rate',
                value: periodSummary.winRate === null ? '—' : `${periodSummary.winRate}%`,
                sub: 'won ÷ (won + lost)',
                tone: 'text-slate-900',
              },
            ].map((stat) => (
              <div key={stat.label} className={cn('rounded-[0.5rem] border border-slate-100 bg-slate-50 px-3', compactWindow ? 'py-1.5' : 'py-2')}>
                <p className="truncate text-[0.62rem] font-black uppercase tracking-[0.12em] text-slate-400">{stat.label}</p>
                <p className={cn('mt-0.5 text-lg font-black leading-tight', stat.tone)}>{stat.value}</p>
                <p className={cn('text-[0.68rem] font-semibold text-slate-400', compactWindow && 'lg:hidden')}>{stat.sub}</p>
              </div>
            ))}
          </div>
          {/* Why we lose — only reasons captured since this was added; older
              losses are counted as "No reason given" rather than hidden. */}
          {periodSummary.lostCount > 0 && (
            <div className="mt-3 rounded-[0.5rem] border border-slate-100 bg-slate-50 px-3 py-2">
              <p className="text-[0.62rem] font-black uppercase tracking-[0.12em] text-slate-400">Why deals were lost</p>
              <div className="mt-1.5 space-y-1">
                {periodSummary.lostReasons.map((r) => (
                  <div key={r.key ?? 'none'} className="flex items-center gap-2 text-xs font-bold">
                    <span className={cn('w-40 shrink-0 truncate', r.key ? 'text-slate-700' : 'text-slate-400')}>{r.label}</span>
                    <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-slate-200">
                      <span
                        className={cn('block h-full rounded-full', r.key ? 'bg-slate-600' : 'bg-slate-300')}
                        style={{ width: `${Math.round((r.count / periodSummary.lostCount) * 100)}%` }}
                      />
                    </span>
                    <span className="w-6 shrink-0 text-right tabular-nums text-slate-500">{r.count}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
          {boardPeriodActive && (
            <p className={cn('mt-2 text-[0.68rem] font-semibold text-slate-400', compactWindow && 'lg:hidden')}>
              Open deals by date created · Won by win date · Lost by last update
            </p>
          )}
        </section>
      )}
      </div>

      {/* ── Mobile pipeline stages ─────────────────────────────────
          Every stage on screen at once, so nothing here scrolls sideways: the
          four open stages across the top, the outcomes underneath. Tap a stage
          to list it, tap it again (or All) to go back. */}
      <section className={cn('space-y-2 lg:hidden', !selectMode && 'hidden')}>
        <div className="grid grid-cols-12 gap-1.5 rounded-[0.5rem] border border-white bg-white p-2 shadow-sm">
          {columns.filter((col) => openDealStatuses.includes(col.status)).map((col) => {
            const isActive = mobileStageFilter === col.status;
            return (
              <button
                key={col.status}
                type="button"
                aria-pressed={isActive}
                onClick={() => setMobileStageFilter(isActive ? null : col.status)}
                className={cn(
                  'col-span-3 flex min-h-[3.5rem] min-w-0 flex-col items-center justify-center rounded-[0.4rem] px-0.5 py-1.5 transition',
                  isActive ? 'bg-[#1B3C6C] text-white' : 'bg-slate-50 text-slate-600'
                )}
              >
                <span className={cn('text-lg font-black leading-none tabular-nums', !isActive && 'text-slate-900')}>
                  {stageListDeals(col.status).length}
                </span>
                <span className="mt-0.5 max-w-full truncate text-[0.68rem] font-bold leading-tight max-[350px]:text-[0.62rem]">
                  {col.label.replace('Appointment ', '')}
                </span>
              </button>
            );
          })}
          {([
            { label: 'All', status: null, activeTone: 'bg-[#1B3C6C] text-white', tone: 'bg-slate-50 text-slate-600' },
            { label: 'Won', status: 'won', activeTone: 'bg-emerald-600 text-white', tone: 'bg-emerald-50 text-emerald-700' },
            { label: 'Lost', status: 'lost', activeTone: 'bg-slate-600 text-white', tone: 'bg-slate-100 text-slate-500' },
          ] as Array<{ label: string; status: DealStatus | null; activeTone: string; tone: string }>).map((tile) => {
            const isActive = mobileStageFilter === tile.status;
            const count = tile.status
              ? stageListDeals(tile.status).length
              : columns.reduce((total, col) => total + stageListDeals(col.status).length, 0);
            return (
              <button
                key={tile.label}
                type="button"
                aria-pressed={isActive}
                onClick={() => setMobileStageFilter(isActive ? null : tile.status)}
                className={cn(
                  'col-span-4 flex min-h-11 items-center justify-center gap-1.5 rounded-[0.4rem] px-1 text-xs font-bold transition',
                  isActive ? tile.activeTone : tile.tone
                )}
              >
                {tile.label}
                <span className="font-black tabular-nums">{count}</span>
              </button>
            );
          })}
        </div>

        {/* What's listed, and in what order. */}
        {(() => {
          const stageDeals = mobileStageFilter ? stageListDeals(mobileStageFilter) : [];
          const stageValue = stageDeals.reduce((sum, d) => sum + d.estimatedJobValue, 0);
          const stageLabel = columns.find((c) => c.status === mobileStageFilter)?.label ?? '';
          return (
            <div className="flex items-center justify-between gap-2 px-1">
              <p className="min-w-0 text-xs font-bold text-slate-600">
                {mobileStageFilter ? (
                  <>
                    <span className="font-black text-slate-900">{stageLabel}</span>
                    {' · '}{stageDeals.length} deal{stageDeals.length !== 1 ? 's' : ''}
                    {' · '}<span className="text-[#1B3C6C]">{formatCurrency(stageValue)}</span>
                  </>
                ) : (
                  <span className="font-black text-slate-900">All stages</span>
                )}
              </p>
              <select
                  value={mobileSort}
                  onChange={(event) => setMobileSort(event.target.value as DealSort)}
                  aria-label="Sort deals"
                  className="!w-auto shrink-0 !rounded-full !border-0 !bg-transparent !py-1 !pl-2 !pr-1 text-right !text-base font-bold text-[#1B3C6C] !shadow-none"
                >
                  <option value="attention">Most urgent</option>
                  <option value="newest">Newest</option>
                  <option value="value">Highest value</option>
                  <option value="name">Name</option>
                </select>
            </div>
          );
        })()}
      </section>

      {/* Phones: first load, and a search that finds nothing. Six empty stage
          boxes say neither of those things. */}
      {isLoading && visibleDeals.length === 0 && (
        <div className="space-y-3 lg:hidden" aria-label="Loading deals">
          {[0, 1, 2].map((row) => (
            <div key={row} className="animate-pulse rounded-[0.5rem] bg-white p-3 shadow-sm">
              <div className="h-4 w-1/2 rounded bg-slate-200" />
              <div className="mt-2 h-3 w-3/4 rounded bg-slate-100" />
              <div className="mt-4 h-4 w-1/4 rounded bg-slate-200" />
            </div>
          ))}
        </div>
      )}
      {!isLoading && hasActiveFilters && boardDeals.length === 0 && (
        <div className="rounded-[0.5rem] bg-white px-4 py-10 text-center shadow-sm lg:hidden">
          <Search className="mx-auto h-7 w-7 text-slate-300" />
          <p className="mt-3 text-sm font-bold text-slate-700">No deals match</p>
          <button
            type="button"
            onClick={clearFilters}
            className="mt-3 min-h-11 rounded-full bg-[#1B3C6C] px-5 text-sm font-bold text-white"
          >
            Clear search and filters
          </button>
        </div>
      )}

      {/* ── Phones: the pipeline as one picture. Bulk Select needs every card
          on the page, so it keeps the list below. ── */}
      {!selectMode && !(isLoading && visibleDeals.length === 0) && !(!isLoading && hasActiveFilters && boardDeals.length === 0) && (
        <div className="pb-16 lg:hidden">
          <MobilePipeline
            stages={columns.map((col) => ({
              ...col,
              deals: sortDeals(stageListDeals(col.status), 'attention', today, nowMs, pendingVisitOf),
            }))}
            attentionDeals={attentionDeals}
            attentionOf={attentionOf}
            searchResults={normalizedQuery ? sortDeals(boardDeals, 'attention', today, nowMs, pendingVisitOf) : null}
            ranges={boardPeriodActive ? null : {
              won: { value: wonRange, onChange: setWonRange },
              lost: { value: lostRange, onChange: setLostRange },
            }}
            onOpenDeal={(deal) => setQuickDealId(deal.id)}
          />
        </div>
      )}

      {/* Top horizontal scrollbar — mirrors the board so you don't have to scroll
          to the bottom to reach the right-hand columns. */}
      <div
        ref={topScrollRef}
        onScroll={syncFromTop}
        className="hidden w-full overflow-x-auto overscroll-x-contain lg:block"
        aria-hidden="true"
      >
        <div style={{ width: boardScrollW, height: 1 }} />
      </div>

      <section
        ref={boardRef}
        onScroll={syncFromBoard}
        onMouseDown={onBoardMouseDown}
        className={cn(
          'w-full cursor-grab overflow-x-auto overscroll-x-contain pb-3 [scrollbar-gutter:stable] max-lg:cursor-auto max-lg:overflow-x-visible max-lg:pb-0 max-lg:[scrollbar-gutter:auto]',
          selectMode ? 'max-lg:pb-20' : 'max-lg:pb-16',
          (!selectMode || (isLoading && visibleDeals.length === 0) || (!isLoading && hasActiveFilters && boardDeals.length === 0)) && 'max-lg:hidden'
        )}
      >
        {/* Columns stretch to fill the width on wide screens (flush with the panels
            above); below 300px each, the board scrolls sideways instead. */}
        <div
          ref={boardInnerRef}
          style={{ '--deal-cols': columnsToRender.length } as React.CSSProperties}
          className={cn(
            'grid min-w-full max-lg:grid-cols-1 max-lg:gap-5 lg:grid-flow-col lg:grid-cols-none',
            denseBoard
              ? 'gap-2 lg:min-w-[calc(var(--deal-cols)*170px+(var(--deal-cols)-1)*0.5rem)] lg:auto-cols-[minmax(170px,1fr)]'
              : 'gap-4 lg:min-w-[calc(var(--deal-cols)*300px+(var(--deal-cols)-1)*1rem)] lg:auto-cols-[minmax(300px,1fr)]'
          )}
        >
          {columnsToRender.map((column) => {
            const isWonColumn = column.status === 'won';
            const isLostColumn = column.status === 'lost';
            const isRangeColumn = isWonColumn || isLostColumn;
            const columnRange = isLostColumn ? lostRange : wonRange;
            const setColumnRange = isLostColumn ? setLostRange : setWonRange;
            const allColumnDeals = boardDeals.filter(
              (deal) => deal.status === column.status
            );
            // Won/Lost columns get a Month/Quarter/Year/All toggle; the Won column also
            // collapses deals older than 90 days under "All".
            // A board-wide period replaces the per-column toggles while it's set.
            const rangeFiltered = isRangeColumn && !boardPeriodActive
              ? allColumnDeals.filter((deal) => isDealInRange(deal, columnRange))
              : allColumnDeals;
            const recentDeals =
              isWonColumn && !boardPeriodActive && wonRange === 'all' && !showOlderWon
                ? rangeFiltered.filter((deal) => getDaysSinceUpdate(deal) < 90)
                : rangeFiltered;
            const hiddenOlderCount = rangeFiltered.length - recentDeals.length;
            const columnDeals = compactBoard ? sortDeals(recentDeals, mobileSort, today, nowMs, pendingVisitOf) : recentDeals;
            const columnTotal = rangeFiltered.reduce((sum, d) => sum + (d.estimatedJobValue || 0), 0);
            const columnTotalLabel = columnTotal > 0
              ? new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD', maximumFractionDigits: 0 }).format(columnTotal)
              : null;
            const isDropTarget = dragOverColumn === column.status && draggingDealId !== null;

            return (
              <article
                key={column.status}
                onDragOver={(event) => {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  if (dragOverColumn !== column.status) setDragOverColumn(column.status);
                }}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node)) {
                    setDragOverColumn(null);
                  }
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragOverColumn(null);
                  const dealId = event.dataTransfer.getData('text/deal-id') || draggingDealId;
                  setDraggingDealId(null);
                  const deal = visibleDeals.find((d) => d.id === dealId);
                  if (deal) moveDealToStatus(deal, column.status);
                }}
                className={cn(
                  'min-w-0 rounded-[0.5rem] border bg-white shadow-sm transition max-lg:min-h-0',
                  denseBoard ? 'min-h-[10rem] p-2.5' : 'min-h-[16rem] p-4',
                  'max-lg:min-h-0 max-lg:border-0 max-lg:bg-transparent max-lg:p-0 max-lg:shadow-none',
                  // "All" on a phone is a list of what exists, not six empty boxes.
                  !mobileStageFilter && boardDeals.length > 0 && rangeFiltered.length === 0 && 'max-lg:hidden',
                  isDropTarget
                    ? 'border-[#1B3C6C] ring-2 ring-[#1B3C6C]/25'
                    : 'border-white'
                )}
              >
                <div
                  className={cn(
                    'flex items-center justify-between border-b border-slate-200',
                    denseBoard ? 'gap-1.5 pb-2' : 'gap-3 pb-3',
                    // The sticky header keeps "which stage am I in" on screen
                    // through a long list; a picked stage is already named above.
                    'max-lg:sticky max-lg:top-[calc(env(safe-area-inset-top,0px)+3.3rem)] max-lg:z-10 max-lg:rounded-[0.4rem] max-lg:border-b-0 max-lg:bg-[#eef3f8]/95 max-lg:py-2 max-lg:backdrop-blur',
                    mobileStageFilter && 'max-lg:hidden'
                  )}
                >
                  <div className="min-w-0">
                    <h2
                      title={column.label}
                      className={cn(
                        'whitespace-nowrap font-black uppercase leading-snug text-slate-700',
                        denseBoard ? 'truncate text-[0.7rem] tracking-[0.06em]' : 'text-sm tracking-[0.12em]'
                      )}
                    >
                      {column.label}
                    </h2>
                    {isAdmin && columnTotalLabel && (
                      <p className="mt-0.5 text-xs font-bold text-slate-400">{columnTotalLabel}</p>
                    )}
                  </div>
                  <span className="shrink-0 rounded-full bg-slate-100 px-2.5 py-1 text-xs font-black text-slate-500">
                    {rangeFiltered.length}
                  </span>
                </div>
                {isRangeColumn && !boardPeriodActive && allColumnDeals.length > 0 && (
                  <div className="mt-3 flex rounded-full border border-slate-200 bg-slate-50 p-0.5 max-lg:bg-white">
                    {([
                      { label: 'Month', value: 'month' },
                      { label: 'Quarter', value: 'quarter' },
                      { label: 'Year', value: 'year' },
                      { label: 'All', value: 'all' },
                    ] as Array<{ label: string; value: RangeFilter }>).map((option) => (
                      <button
                        key={option.value}
                        type="button"
                        onClick={() => setColumnRange(option.value)}
                        className={cn(
                          'flex-1 rounded-full px-2 py-1 text-[0.65rem] font-black transition max-lg:min-h-9 max-lg:text-xs',
                          columnRange === option.value
                            ? 'bg-emerald-600 text-white shadow-sm'
                            : 'text-slate-500 hover:text-slate-700'
                        )}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                )}
                {columnDeals.length > 0 ? (
                  <div className={cn(denseBoard ? 'mt-2 space-y-2' : 'mt-4 space-y-3', 'max-lg:mt-2 md:max-lg:grid md:max-lg:grid-cols-2 md:max-lg:gap-3 md:max-lg:space-y-0')}>
                    {columnDeals.map((deal) => {
                      const contractor = contractors.find(
                        (candidate) =>
                          candidate.id === deal.assignedContractorId
                      );
                      const rep = deal.assignedRepId
                        ? users.find((u) => u.id === deal.assignedRepId)
                        : undefined;
                      const rot = getDealRot(deal);

                      const daysInStage = getDaysSinceUpdate(deal);
                      const isOpenDeal = openDealStatuses.includes(deal.status);
                      // The visit-date placeholder is not shown as a follow-up
                      // until the visit has been reported.
                      const followUpDate = effectiveFollowUpDate(deal.nextFollowUpDate, pendingVisitOf(deal));
                      const followUpOverdue =
                        isOpenDeal && followUpDate !== '' && followUpDate < todayIso();

                      return (
                        <div
                          key={deal.id}
                          role="button"
                          tabIndex={0}
                          draggable={!selectMode && !compactBoard}
                          onDragStart={(event) => {
                            if (selectMode) { event.preventDefault(); return; }
                            event.dataTransfer.setData('text/deal-id', deal.id);
                            event.dataTransfer.effectAllowed = 'move';
                            setDraggingDealId(deal.id);
                          }}
                          onDragEnd={() => {
                            setDraggingDealId(null);
                            setDragOverColumn(null);
                          }}
                          onContextMenu={(event) => {
                            if (selectMode) return;
                            event.preventDefault();
                            event.stopPropagation();
                            if (compactBoard) { setMoveSheetDeal(deal); return; }
                            setContextMenu({
                              x: Math.min(event.clientX, window.innerWidth - 230),
                              y: Math.min(event.clientY, window.innerHeight - 300),
                              deal,
                            });
                          }}
                          onClick={() => {
                            if (selectMode) toggleSelect(deal.id);
                            else if (compactBoard) setQuickDealId(deal.id);
                            else openDeal(deal);
                          }}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              if (selectMode) toggleSelect(deal.id);
                              else if (compactBoard) setQuickDealId(deal.id);
                              else openDeal(deal);
                            }
                          }}
                          className={cn(
                            'w-full rounded-[0.5rem] border text-left transition max-lg:min-w-0',
                            denseBoard ? 'min-w-0 p-2' : 'p-3',
                            ' max-lg:select-none max-lg:shadow-sm',
                            selectMode ? 'cursor-pointer' : 'cursor-grab hover:bg-white active:cursor-grabbing max-lg:cursor-pointer',
                            draggingDealId === deal.id && 'opacity-40',
                            selectMode && selectedDealIds.has(deal.id)
                              ? 'border-[#1B3C6C] bg-[#e8f1fb] ring-2 ring-[#1B3C6C]'
                              : rot?.level === 'danger'
                                ? 'border-red-200 bg-red-50 hover:border-red-300'
                                : rot?.level === 'warn'
                                  ? 'border-amber-200 bg-amber-50 hover:border-amber-300'
                                  : 'border-slate-200 bg-[#fbfdff] hover:border-[#b8c9dd] max-lg:border-white max-lg:bg-white'
                          )}
                        >
                          <div className={cn('flex items-start justify-between max-lg:flex-wrap', denseBoard ? 'flex-wrap gap-1' : 'gap-2')}>
                            <p className="min-w-0 break-words text-sm font-black leading-snug text-slate-950 max-lg:min-w-0 max-lg:break-words max-lg:text-base max-lg:leading-snug">
                              {deal.homeownerName}
                            </p>
                            <div className="flex shrink-0 items-center gap-1.5 max-lg:max-w-full max-lg:shrink max-lg:flex-wrap">
                              {rot && (
                                <span className={`flex items-center gap-1 rounded-full px-2 py-0.5 text-[0.6rem] font-black ${
                                  rot.level === 'danger'
                                    ? 'bg-red-100 text-red-600'
                                    : 'bg-amber-100 text-amber-600'
                                }`}>
                                  <Clock className="h-2.5 w-2.5" />
                                  {rot.days}d idle
                                </span>
                              )}
                              {deal.isHistorical && (
                                <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[0.6rem] font-black uppercase tracking-wide text-slate-400">
                                  Pre-portal
                                </span>
                              )}
                              {isChangeOrder(deal) && (
                                <span className="rounded-full bg-violet-100 px-2 py-0.5 text-[0.6rem] font-black uppercase tracking-wide text-violet-700">
                                  Change order
                                </span>
                              )}
                              {isAdmin && <InvoiceBadge deal={deal} invoices={invoiceLedger} />}
                            </div>
                          </div>
                          <p className="mt-1 text-xs font-semibold text-slate-500 max-lg:break-words max-lg:text-[0.8rem]">
                            {deal.city} - {deal.projectType}
                          </p>
                          {(() => {
                            // Overdue and idle already show on the card; a waiting lead doesn't.
                            const attention = compactBoard ? attentionOf(deal) : null;
                            if (!attention?.reason.startsWith('New lead')) return null;
                            return (
                              <p className={cn('mt-1 text-xs font-bold lg:hidden', attention.level === 'urgent' ? 'text-red-600' : 'text-amber-700')}>
                                {attention.reason}
                              </p>
                            );
                          })()}
                          {(() => {
                            const addOns = changeOrdersOf(visibleDeals, deal.id);
                            if (addOns.length === 0) return null;
                            const extra = addOns.reduce((sum, d) => sum + d.estimatedJobValue, 0);
                            return (
                              <p className="mt-1 text-[0.68rem] font-bold text-violet-700">
                                + {formatCurrency(extra)} in {addOns.length} change order{addOns.length !== 1 ? 's' : ''} · job total {formatCurrency(deal.estimatedJobValue + extra)}
                              </p>
                            );
                          })()}
                          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.65rem] font-bold text-slate-400 max-lg:text-xs max-lg:text-slate-500">
                            <span className="inline-flex items-center gap-1">
                              <Clock className="h-2.5 w-2.5" />
                              {daysInStage === 0 ? 'Updated today' : `${daysInStage}d in stage`}
                            </span>
                            {deal.status === 'lost' && (
                              <span className="inline-flex items-center gap-1 text-slate-500">
                                <XCircle className="h-2.5 w-2.5" />
                                {lostReasonLabel(deal.lostReason)}
                              </span>
                            )}
                            {isOpenDeal && followUpDate && (
                              <span
                                className={cn(
                                  'inline-flex items-center gap-1',
                                  followUpOverdue ? 'text-red-500' : 'text-slate-400'
                                )}
                              >
                                <CalendarClock className="h-2.5 w-2.5" />
                                Follow-up {formatShortDate(followUpDate)}
                                {followUpOverdue && ' (overdue)'}
                              </span>
                            )}
                          </div>
                          <div className={cn('flex flex-wrap items-center justify-between', denseBoard ? 'mt-2 gap-1' : 'mt-3 gap-2')}>
                            <div className={cn('flex items-center', denseBoard ? 'gap-0.5' : 'gap-1.5')}>
                              <span className="text-sm font-black text-[#1B3C6C] max-lg:text-base">
                                {formatCurrency(deal.estimatedJobValue)}
                              </span>
                              {deal.phone && (
                                <a
                                  href={`tel:${deal.phone.replace(/[^+\d]/g, '')}`}
                                  onClick={(event) => event.stopPropagation()}
                                  draggable={false}
                                  className="flex h-9 w-9 items-center justify-center rounded-full text-slate-400 transition hover:bg-[#e8f1fb] hover:text-[#1B3C6C] max-lg:hidden sm:h-7 sm:w-7"
                                  aria-label={`Call ${deal.homeownerName}`}
                                >
                                  <Phone className="h-3.5 w-3.5" />
                                </a>
                              )}
                              {deal.email && (
                                <a
                                  href={`mailto:${deal.email}`}
                                  onClick={(event) => event.stopPropagation()}
                                  draggable={false}
                                  className="flex h-9 w-9 items-center justify-center rounded-full text-slate-400 transition hover:bg-[#e8f1fb] hover:text-[#1B3C6C] max-lg:hidden sm:h-7 sm:w-7"
                                  aria-label={`Email ${deal.homeownerName}`}
                                >
                                  <Mail className="h-3.5 w-3.5" />
                                </a>
                              )}
                            </div>
                            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                              {isAdmin && rep && (
                                <span className="rounded-full bg-[#e8f1fb] px-2 py-1 text-[0.65rem] font-bold text-[#1B3C6C]">
                                  {rep.name.split(' ')[0]}
                                </span>
                              )}
                              <span className={cn('max-w-full rounded-full bg-slate-100 px-2 py-1 text-[0.65rem] font-bold text-slate-500 max-lg:truncate', denseBoard && 'truncate')}>
                                {contractor?.companyName ?? 'Unassigned'}
                              </span>
                            </div>
                          </div>
                          {/* Phones: thumb-sized actions. Hidden while selecting,
                              where a tap anywhere on the card must only select. */}
                          {!selectMode && (
                            <div className="-mx-1 -mb-1 mt-2.5 flex gap-1 border-t border-slate-200/70 pt-1.5 lg:hidden">
                              {deal.phone && (
                                <a
                                  href={`tel:${deal.phone.replace(/[^+\d]/g, '')}`}
                                  onClick={(event) => event.stopPropagation()}
                                  draggable={false}
                                  className="flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-[0.4rem] text-[0.8rem] font-bold text-[#1B3C6C]"
                                  aria-label={`Call ${deal.homeownerName}`}
                                >
                                  <Phone className="h-4 w-4" />
                                  Call
                                </a>
                              )}
                              {deal.phone && (
                                <a
                                  href={`sms:${deal.phone.replace(/[^+\d]/g, '')}`}
                                  onClick={(event) => event.stopPropagation()}
                                  draggable={false}
                                  className="flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-[0.4rem] text-[0.8rem] font-bold text-[#1B3C6C]"
                                  aria-label={`Text ${deal.homeownerName}`}
                                >
                                  <MessageSquare className="h-4 w-4" />
                                  Text
                                </a>
                              )}
                              {deal.email && (
                                <a
                                  href={`mailto:${deal.email}`}
                                  onClick={(event) => event.stopPropagation()}
                                  draggable={false}
                                  className="flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-[0.4rem] text-[0.8rem] font-bold text-[#1B3C6C]"
                                  aria-label={`Email ${deal.homeownerName}`}
                                >
                                  <Mail className="h-4 w-4" />
                                  Email
                                </a>
                              )}
                              <button
                                type="button"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setMoveSheetDeal(deal);
                                }}
                                className="flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-[0.4rem] text-[0.8rem] font-bold text-[#1B3C6C]"
                                aria-label={`Move ${deal.homeownerName} to another stage`}
                              >
                                <ArrowRightLeft className="h-4 w-4" />
                                Move
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {isWonColumn && hiddenOlderCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowOlderWon(true)}
                        className="w-full rounded-[0.5rem] border border-dashed border-slate-300 bg-slate-50 px-3 py-2.5 text-xs font-bold text-slate-500 transition hover:border-slate-400 hover:text-slate-700 max-lg:col-span-full"
                      >
                        Show {hiddenOlderCount} older deal{hiddenOlderCount !== 1 ? 's' : ''} (90+ days)
                      </button>
                    )}
                    {isWonColumn && showOlderWon && wonRange === 'all' && (
                      <button
                        type="button"
                        onClick={() => setShowOlderWon(false)}
                        className="w-full rounded-[0.5rem] px-3 py-2 text-xs font-bold text-slate-400 transition hover:text-slate-600 max-lg:col-span-full"
                      >
                        Hide older deals
                      </button>
                    )}
                  </div>
                ) : (
                  <div className={cn('flex flex-col items-center justify-center rounded-[0.5rem] border border-dashed border-slate-300 bg-slate-50 px-3 text-center max-lg:mt-2 max-lg:bg-white/60', denseBoard ? 'mt-2 min-h-24 py-3' : 'mt-6 min-h-36')}>
                    {column.status === 'new_lead' ? (
                      <>
                        <CalendarDays className="h-7 w-7 text-slate-300" />
                        <p className="mt-3 text-sm font-semibold text-slate-500">
                          No deals yet
                        </p>
                        <p className={cn('mt-1 text-xs text-slate-400', denseBoard && 'lg:hidden')}>
                          Deals are created from consultations.
                        </p>
                        <Link
                          to="/portal/appointments"
                          className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-[#1B3C6C] px-3 py-1.5 text-xs font-bold text-white transition hover:bg-[#153158]"
                        >
                          <CalendarDays className="h-3 w-3" />
                          Schedule Consultation
                        </Link>
                      </>
                    ) : (
                      <>
                        <CircleDollarSign className="h-7 w-7 text-slate-300" />
                        <p className="mt-3 text-sm font-semibold text-slate-500">
                          No deals yet
                        </p>
                      </>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </section>

      {/* ── Bulk-action bar (Select mode) ── */}
      {selectMode && (
        <div className="fixed inset-x-0 bottom-0 z-[110] border-t border-slate-200 bg-white/95 px-4 py-3 shadow-[0_-10px_28px_rgba(15,23,42,0.12)] backdrop-blur-xl">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-2 sm:gap-3">
            <span className="text-sm font-black text-slate-900">
              {selectedDealIds.size} selected
            </span>
            <select
              value=""
              onChange={(e) => { if (e.target.value) bulkReassign(e.target.value); }}
              disabled={selectedDealIds.size === 0}
              className="rounded-[0.5rem] border border-slate-200 px-3 py-2 text-sm font-bold text-slate-700 disabled:opacity-50 max-lg:w-auto max-lg:flex-1 max-lg:text-base"
            >
              <option value="">Reassign rep…</option>
              {users.filter((u) => u.role === 'rep').map((r) => (
                <option key={r.id} value={r.id}>{r.name}</option>
              ))}
            </select>
            <select
              value=""
              onChange={(e) => { if (e.target.value) bulkSetStatus(e.target.value as DealStatus); }}
              disabled={selectedDealIds.size === 0}
              className="rounded-[0.5rem] border border-slate-200 px-3 py-2 text-sm font-bold text-slate-700 disabled:opacity-50 max-lg:w-auto max-lg:flex-1 max-lg:text-base"
            >
              <option value="">Set status…</option>
              {columns.map((c) => (
                <option key={c.status} value={c.status}>{c.label}</option>
              ))}
            </select>
            <button
              type="button"
              onClick={exitSelectMode}
              className="ml-auto rounded-[0.5rem] border border-slate-300 px-4 py-2 text-sm font-bold text-slate-700 transition hover:bg-slate-50"
            >
              Done
            </button>
          </div>
        </div>
      )}

      {/* ── Right-click context menu: quick status move ── */}
      {contextMenu && (
        <div
          className="fixed z-[120] w-52 overflow-hidden rounded-[0.5rem] border border-slate-200 bg-white py-1 shadow-[0_12px_40px_rgba(15,23,42,0.18)]"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.preventDefault()}
        >
          <p className="truncate border-b border-slate-100 px-3 py-2 text-xs font-black text-slate-900">
            {contextMenu.deal.homeownerName}
          </p>
          <button
            type="button"
            onClick={() => {
              setContextMenu(null);
              openDeal(contextMenu.deal);
            }}
            className="block w-full px-3 py-2 text-left text-xs font-bold text-slate-700 transition hover:bg-slate-50"
          >
            Open deal
          </button>
          <p className="px-3 pb-1 pt-2 text-[0.6rem] font-black uppercase tracking-[0.12em] text-slate-400">
            Move to
          </p>
          {columns
            .filter((column) => column.status !== contextMenu.deal.status)
            .map((column) => (
              <button
                key={column.status}
                type="button"
                onClick={() => moveDealToStatus(contextMenu.deal, column.status)}
                className={cn(
                  'block w-full px-3 py-2 text-left text-xs font-bold transition hover:bg-slate-50',
                  column.status === 'won'
                    ? 'text-emerald-700'
                    : column.status === 'lost'
                      ? 'text-red-600'
                      : 'text-slate-700'
                )}
              >
                {column.label}
              </button>
            ))}
        </div>
      )}

      {/* ── Phones: add a deal, within thumb reach ── */}
      {currentUser && !selectMode && (
        <button
          type="button"
          onClick={openAddDeal}
          aria-label="Add Deal"
          className="fixed right-4 z-30 flex h-14 w-14 items-center justify-center rounded-full bg-[#1B3C6C] text-white shadow-[0_10px_28px_rgba(27,60,108,0.4)] lg:hidden"
          style={{ bottom: 'calc(env(safe-area-inset-bottom, 0px) + 5.5rem)' }}
        >
          <Plus className="h-6 w-6" />
        </button>
      )}

      {/* ── Phones: the quick view a tap on a card opens ── */}
      {quickDeal && compactBoard && (
        <DealQuickSheet
          key={quickDeal.id}
          deal={quickDeal}
          stages={columns}
          attention={attentionOf(quickDeal)}
          contractorName={contractors.find((c) => c.id === quickDeal.assignedContractorId)?.companyName ?? null}
          repName={isAdmin ? users.find((u) => u.id === quickDeal.assignedRepId)?.name ?? null : null}
          appointment={getAppointmentsForDeal(quickDeal.id).find(
            (appointment) => appointment.appointmentDate >= today && (appointment.status === 'scheduled' || appointment.status === 'confirmed')
          )}
          today={today}
          onClose={() => setQuickDealId(null)}
          onMove={(status) => {
            if (status === 'won' || status === 'lost') setQuickDealId(null);
            moveDealFromPhone(quickDeal, status);
          }}
          onSetFollowUp={(date) => {
            if (currentUser) updateDeal(quickDeal.id, { nextFollowUpDate: date }, currentUser);
          }}
          onAddNote={(text) => addDealActivity(quickDeal.id, text, currentUser ?? undefined)}
          onOpenFull={() => {
            setQuickDealId(null);
            openDeal(quickDeal);
          }}
        />
      )}

      {/* ── Phones: move a deal between stages ── */}
      {moveSheetDeal && (
        <div
          className="fixed inset-0 z-[120] flex items-end bg-slate-950/45 backdrop-blur-sm lg:hidden"
          onClick={() => { setMoveSheetDeal(null); setConfirmWonMove(false); }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Move ${moveSheetDeal.homeownerName}`}
            className="portal-sheet max-h-[85dvh] w-full overflow-y-auto rounded-t-[1rem] bg-white px-4 pt-4 shadow-[0_-24px_80px_rgba(15,23,42,0.25)]"
            style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 1rem)' }}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-bold uppercase tracking-[0.16em] text-[#32639b]">Move to</p>
                <p className="mt-1 break-words text-lg font-black text-slate-950">{moveSheetDeal.homeownerName}</p>
              </div>
              <button
                type="button"
                onClick={() => { setMoveSheetDeal(null); setConfirmWonMove(false); }}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-slate-200 text-slate-500"
                aria-label="Close"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-3 divide-y divide-slate-100">
              {columns.map((column) => {
                const isCurrent = column.status === moveSheetDeal.status;
                return (
                  <button
                    key={column.status}
                    type="button"
                    disabled={isCurrent}
                    onClick={() => {
                      if (column.status === 'won' && !confirmWonMove) { setConfirmWonMove(true); return; }
                      const deal = moveSheetDeal;
                      setMoveSheetDeal(null);
                      setConfirmWonMove(false);
                      moveDealFromPhone(deal, column.status);
                    }}
                    className={cn(
                      'flex min-h-[3.25rem] w-full items-center justify-between gap-3 text-left text-base font-bold',
                      isCurrent
                        ? 'text-slate-400'
                        : column.status === 'won'
                          ? 'text-emerald-700'
                          : column.status === 'lost'
                            ? 'text-red-600'
                            : 'text-slate-800'
                    )}
                  >
                    {column.status === 'won' && confirmWonMove ? 'Tap again to confirm Won' : column.label}
                    {isCurrent && (
                      <span className="inline-flex items-center gap-1 text-xs font-bold text-slate-400">
                        <Check className="h-3.5 w-3.5" />
                        Current
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {isPanelOpen && (
        <div className="fixed inset-0 z-[90] bg-slate-950/45 p-0 backdrop-blur-sm sm:p-5">
          <div className="portal-sheet ml-auto flex h-full w-full max-w-2xl flex-col overflow-hidden bg-white shadow-[0_24px_80px_rgba(15,23,42,0.25)] sm:rounded-[0.5rem]">
            <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-5 pb-5" style={{ paddingTop: 'max(1.25rem, calc(1.25rem + env(safe-area-inset-top, 0px)))' }}>
              <div>
                <p className="text-xs font-bold uppercase tracking-[0.16em] text-[#32639b]">
                  Deal details
                </p>
                <h2 className="mt-2 text-2xl font-black tracking-[-0.02em]">
                  {isAddingDeal
                    ? 'Add Deal'
                    : selectedDeal?.homeownerName ?? 'Deal'}
                </h2>
                {!isAddingDeal && selectedDeal?.clientId && (() => {
                  const linkedClient = clients.find((c) => c.id === selectedDeal.clientId);
                  if (!linkedClient) return null;
                  return (
                    <button
                      type="button"
                      onClick={() => navigate('/portal/clients', { state: { openClientId: linkedClient.id } })}
                      className="mt-1.5 text-xs font-bold text-[#1B3C6C] hover:underline"
                    >
                      → View client profile
                    </button>
                  );
                })()}
              </div>
              <button
                type="button"
                onClick={closePanel}
                className="flex h-10 w-10 items-center justify-center rounded-full border border-slate-200 text-slate-500 transition hover:bg-slate-50"
                aria-label="Close deal details"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-5">
              <div className="grid gap-4 sm:grid-cols-2">
                {/* ── Client autofill search (new deals only) ── */}
                {isAddingDeal && (
                  <div className="sm:col-span-2 relative">
                    <label className="block text-sm font-bold text-slate-700 mb-1.5">
                      Pull from existing client
                    </label>
                    <input
                      type="text"
                      placeholder="Search by name, email, or phone…"
                      value={clientSearch}
                      onChange={(e) => { setClientSearch(e.target.value); setClientSearchOpen(true); }}
                      onFocus={() => setClientSearchOpen(true)}
                      className="w-full rounded-[0.5rem] border border-[#b8c9dd] bg-[#f6faff] px-3 py-2 text-sm font-semibold text-slate-800 placeholder:text-slate-400 focus:border-[#1B3C6C] focus:outline-none focus:ring-0"
                    />
                    {clientSearchOpen && clientSearch.trim().length > 0 && (() => {
                      const q = clientSearch.toLowerCase();
                      const matches = clients.filter((c) =>
                        c.name.toLowerCase().includes(q) ||
                        (c.email ?? '').toLowerCase().includes(q) ||
                        (c.phone ?? '').toLowerCase().includes(q)
                      ).slice(0, 6);
                      if (matches.length === 0) return (
                        <div className="absolute z-10 mt-1 w-full rounded-[0.5rem] border border-slate-200 bg-white p-3 shadow-lg">
                          <p className="text-sm font-semibold text-slate-400">No clients found</p>
                        </div>
                      );
                      return (
                        <div className="absolute z-10 mt-1 w-full rounded-[0.5rem] border border-slate-200 bg-white shadow-lg divide-y divide-slate-100">
                          {matches.map((c) => (
                            <button
                              key={c.id}
                              type="button"
                              onMouseDown={() => {
                                updateForm('homeownerName', c.name);
                                updateForm('phone', c.phone ?? '');
                                updateForm('email', c.email ?? '');
                                updateForm('address', c.address ?? '');
                                updateForm('city', c.city ?? '');
                                updateForm('postalCode', c.postalCode ?? '');
                                if (c.projectTypes?.[0]) updateForm('projectType', c.projectTypes[0]);
                                setClientSearch('');
                                setClientSearchOpen(false);
                              }}
                              className="flex w-full flex-col px-3 py-2.5 text-left hover:bg-[#f6faff]"
                            >
                              <span className="text-sm font-black text-slate-900">{c.name}</span>
                              <span className="text-xs font-semibold text-slate-400">{[c.email, c.phone, c.city].filter(Boolean).join(' · ')}</span>
                            </button>
                          ))}
                        </div>
                      );
                    })()}
                  </div>
                )}
                {isAddingDeal && (() => {
                  // Same homeowner already has a won job? Most likely this is
                  // an add-on. Asked, never assumed: the Melos have two real
                  // jobs under one phone number.
                  const existing = visibleDeals.find(
                    (d) =>
                      d.status === 'won' &&
                      !isChangeOrder(d) &&
                      (form.homeownerName.trim() || form.phone.trim() || form.email.trim()) &&
                      sameHomeowner(d, {
                        homeownerName: form.homeownerName,
                        phone: form.phone,
                        email: form.email,
                      })
                  );
                  if (!existing) return null;
                  return (
                    <div className="sm:col-span-2 rounded-[0.5rem] border border-violet-200 bg-violet-50 p-3">
                      <p className="text-sm font-black text-violet-900">
                        {existing.homeownerName} already has a won job: {existing.projectType} ({formatCurrency(existing.estimatedJobValue)})
                      </p>
                      <p className="mt-1 text-xs font-semibold text-violet-800">
                        If this is an extra or a price change on that job, add it as a change order there so it gets invoiced. If it's a separate job, carry on here.
                      </p>
                      <button
                        type="button"
                        onClick={() => openDeal(existing)}
                        className="mt-2 rounded-[0.5rem] bg-violet-700 px-3 py-1.5 text-xs font-black text-white transition hover:bg-violet-800"
                      >
                        Open that job to add a change order
                      </button>
                    </div>
                  );
                })()}
                <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                  Homeowner Name
                  <input
                    value={form.homeownerName}
                    onChange={(event) =>
                      updateForm('homeownerName', event.target.value)
                    }
                  />
                </label>
                <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                  Phone
                  <input
                    value={form.phone}
                    onChange={(event) => updateForm('phone', event.target.value)}
                  />
                </label>
                <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                  Email
                  <input
                    value={form.email}
                    onChange={(event) => updateForm('email', event.target.value)}
                  />
                </label>
                <label className="col-span-full grid gap-1.5 text-sm font-bold text-slate-700">
                  Address
                  <AddressAutocomplete
                    value={form.address}
                    onChange={(v) => updateForm('address', v)}
                    onSelect={({ address, city, postalCode }) => {
                      updateForm('address', address);
                      if (city) updateForm('city', city);
                      if (postalCode) updateForm('postalCode', postalCode);
                    }}
                  />
                </label>
                <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                  City
                  <input
                    value={form.city}
                    onChange={(event) => updateForm('city', event.target.value)}
                  />
                </label>
                <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                  Postal Code
                  <input
                    value={form.postalCode}
                    onChange={(event) => updateForm('postalCode', event.target.value)}
                  />
                </label>
                <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                  Project Type
                  <input
                    value={form.projectType}
                    onChange={(event) =>
                      updateForm('projectType', event.target.value)
                    }
                  />
                </label>
                <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                  Estimated Job Value
                  <input
                    min={0}
                    type="number"
                    value={form.estimatedJobValue}
                    onChange={(event) =>
                      updateForm('estimatedJobValue', event.target.value)
                    }
                  />
                </label>
                <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                  Financing Required
                  <select
                    value={form.financingRequired ? 'yes' : 'no'}
                    onChange={(event) =>
                      updateForm(
                        'financingRequired',
                        event.target.value === 'yes'
                      )
                    }
                  >
                    <option value="yes">Yes</option>
                    <option value="no">No</option>
                  </select>
                </label>
                <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                  Finance Fee %
                  <input
                    min={0}
                    max={100}
                    step={0.1}
                    type="number"
                    placeholder="0"
                    value={form.financeFeePercent}
                    onChange={(event) =>
                      updateForm('financeFeePercent', event.target.value)
                    }
                  />
                  {(() => {
                    const fee = Math.max(0, Math.min(Number(form.financeFeePercent) || 0, 100));
                    if (fee <= 0) return null;
                    const jv = Number(form.estimatedJobValue) || 0;
                    const feeAmt = Math.round(jv * (fee / 100));
                    return (
                      <span className="text-xs font-medium text-slate-500">
                        −{formatCurrency(feeAmt)} deducted → commission on {formatCurrency(jv - feeAmt)}
                      </span>
                    );
                  })()}
                </label>
                {!isAddingDeal && (
                  <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                    Status
                    <select
                      value={form.status}
                      onChange={(event) =>
                        updateForm('status', event.target.value as DealStatus)
                      }
                    >
                      {columns.map((column) => (
                        <option key={column.status} value={column.status}>
                          {column.label}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                  Next Follow-Up Date
                  <input
                    type="date"
                    value={form.nextFollowUpDate}
                    onChange={(event) =>
                      updateForm('nextFollowUpDate', event.target.value)
                    }
                  />
                </label>
                {/* 45-day balance clock. Some deals are paid in two parts —
                    part of the commission up front, the rest a fixed term
                    later. Reps see the countdown; admins start and settle it.
                    Absent entirely on deals with no commission record yet. */}
                {!isAddingDeal && selectedDeal && selectedDealCommission && (
                  <div className="col-span-full rounded-[0.5rem] border border-slate-100 bg-[#fbfdff] p-3">
                    <p className="text-[0.6rem] font-black uppercase tracking-[0.14em] text-[#32639b]">
                      Balance Clock
                    </p>
                    <div className="mt-2">
                      <BalanceClockControl
                        variant="panel"
                        commission={selectedDealCommission}
                        canEdit={isAdmin}
                        onChange={(updates) =>
                          updateCommission(selectedDealCommission.id, updates, currentUser)
                        }
                      />
                    </div>
                  </div>
                )}
                {!isAddingDeal && selectedDeal && (
                  <ChangeOrdersPanel
                    deal={selectedDeal}
                    deals={visibleDeals}
                    isAdmin={isAdmin}
                    invoices={invoiceLedger}
                    onMarkBilledElsewhere={markBilledElsewhere}
                    currentUser={currentUser ?? undefined}
                    onOpenDeal={openDeal}
                    addChangeOrder={addChangeOrder}
                    linkChangeOrder={linkChangeOrder}
                  />
                )}
                {/* Hand a deal to another rep — admin only, same call as the
                    bulk "Reassign rep…" action. The server ignores a rep
                    change from anyone but an admin. */}
                {isAdmin && !isAddingDeal && selectedDeal && (
                  <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                    Assigned Rep
                    <select
                      value={selectedDeal.assignedRepId}
                      onChange={(event) => {
                        const repId = event.target.value;
                        if (!repId || repId === selectedDeal.assignedRepId) return;
                        updateDeal(selectedDeal.id, { assignedRepId: repId }, currentUser ?? undefined);
                        showToast({
                          variant: 'success',
                          message: `Deal reassigned to ${users.find((u) => u.id === repId)?.name ?? 'rep'}`,
                        });
                      }}
                    >
                      {!users.some((u) => u.id === selectedDeal.assignedRepId && u.role === 'rep' && u.active) && (
                        <option disabled value={selectedDeal.assignedRepId}>
                          {users.find((u) => u.id === selectedDeal.assignedRepId)?.name ?? 'Unassigned'}
                        </option>
                      )}
                      {reps.map((rep) => (
                        <option key={rep.id} value={rep.id}>
                          {rep.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {!isAddingDeal && selectedDeal && (
                  <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                    Assigned Contractor
                    <select
                      value={selectedDeal.assignedContractorId ?? ''}
                      onChange={(event) =>
                        assignContractorToDeal(
                          selectedDeal.id,
                          event.target.value || null,
                          currentUser ?? undefined
                        )
                      }
                    >
                      <option value="">Unassigned</option>
                      {selectedDeal.assignedContractorId &&
                        !selectableContractors.some(
                          (contractor) =>
                            contractor.id === selectedDeal.assignedContractorId
                        ) && (
                          <option
                            disabled
                            value={selectedDeal.assignedContractorId}
                          >
                            {contractors.find(
                              (contractor) =>
                                contractor.id ===
                                selectedDeal.assignedContractorId
                            )?.companyName ?? 'Inactive contractor'}{' '}
                            (Unavailable)
                          </option>
                        )}
                      {selectableContractors.map((contractor) => {
                        const partnerNames = getPartnerNames(contractor);

                        return (
                          <option key={contractor.id} value={contractor.id}>
                            {contractor.companyName}
                            {partnerNames ? ` — ${partnerNames}` : ''}
                          </option>
                        );
                      })}
                    </select>
                    {assignedContractor &&
                      assignedContractor.financingStatus !== 'cash_only' && (
                        <span className="text-xs font-medium text-slate-500">
                          {getPartnerNames(assignedContractor)
                            ? `Finances through ${getPartnerNames(assignedContractor)}.`
                            : 'No financing partner on file for this contractor.'}
                        </span>
                      )}
                  </label>
                )}
                {!isAddingDeal && selectedDeal && (
                  <div className="rounded-[0.5rem] border border-slate-200 bg-slate-50 p-3">
                    <p className="text-xs font-bold uppercase tracking-[0.12em] text-slate-500">
                      Current Status
                    </p>
                    <p className="mt-2 text-sm font-black text-slate-900">
                      {formatDealStatus(selectedDeal.status)}
                    </p>
                  </div>
                )}
                <label className="grid gap-1.5 text-sm font-bold text-slate-700 sm:col-span-2">
                  Notes
                  <textarea
                    rows={4}
                    value={form.notes}
                    onChange={(event) => updateForm('notes', event.target.value)}
                  />
                </label>
              </div>

              {!isAddingDeal && selectedDeal && (
                <section className="mt-6 rounded-[0.5rem] border border-[#c9d9eb] bg-[#f6faff] p-4">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <p className="text-xs font-black uppercase tracking-[0.14em] text-[#32639b]">
                        Contractor Dispatch
                      </p>
                      <h3 className="mt-1 text-lg font-black text-slate-950">
                        Send this opportunity only after the summary is safe.
                      </h3>
                    </div>
                    <button
                      type="button"
                      onClick={() => openDispatchPanel()}
                      className="inline-flex w-fit items-center gap-2 rounded-[0.5rem] bg-[#1B3C6C] px-4 py-3 text-sm font-bold text-white transition hover:bg-[#153158]"
                    >
                      <Send className="h-4 w-4" />
                      Dispatch to Contractor
                    </button>
                  </div>
                </section>
              )}

              {!isAddingDeal && selectedDeal && (
                <section className="mt-6 rounded-[0.5rem] border border-slate-200 bg-slate-50 p-4">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div>
                      <p className="text-xs font-bold uppercase tracking-[0.12em] text-slate-500">
                        Contractor Dispatch History
                      </p>
                      <h3 className="mt-1 text-lg font-black text-slate-950">
                        Responses and assignment
                      </h3>
                    </div>
                    <button
                      type="button"
                      onClick={() => openDispatchPanel()}
                      className="inline-flex w-fit items-center gap-2 rounded-[0.5rem] border border-[#b8c9dd] bg-white px-3 py-2 text-sm font-bold text-[#1B3C6C] transition hover:bg-[#e8f1fb]"
                    >
                      <Send className="h-4 w-4" />
                      Dispatch
                    </button>
                  </div>
                  <div className="mt-4 space-y-3">
                    {selectedDealDispatches.length > 0 ? (
                      selectedDealDispatches.map((dispatch) => {
                        const contractor = contractors.find(
                          (candidate) => candidate.id === dispatch.contractorId
                        );
                        const sender = users.find(
                          (user) => user.id === dispatch.sentByUserId
                        );

                        return (
                          <article
                            key={dispatch.id}
                            className="rounded-[0.5rem] border border-slate-200 bg-white p-3"
                          >
                            <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                              <div>
                                <p className="text-sm font-black text-slate-950">
                                  {contractor?.companyName ?? 'Deleted contractor'}
                                </p>
                                <p className="mt-1 text-xs font-semibold text-slate-500">
                                  Sent by {sender?.name ?? 'Unknown'} on{' '}
                                  {new Date(dispatch.sentAt).toLocaleDateString()}
                                </p>
                              </div>
                              <span className="w-fit rounded-full bg-[#e8f1fb] px-3 py-1 text-xs font-black text-[#1B3C6C]">
                                {formatDispatchStatus(dispatch.status)}
                              </span>
                            </div>
                            <p className="mt-3 text-sm font-semibold text-slate-600">
                              {dispatch.contractorResponseNote ||
                                'No contractor response note yet.'}
                            </p>
                            <div className="mt-3 flex flex-wrap gap-2">
                              {dispatchStatusOptions.map((status) => (
                                <button
                                  key={status}
                                  type="button"
                                  onClick={() => updateDispatchStatus(dispatch, status)}
                                  className="rounded-[0.5rem] border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700 transition hover:bg-slate-50"
                                >
                                  Mark {formatDispatchStatus(status)}
                                </button>
                              ))}
                              <button
                                type="button"
                                onClick={() =>
                                  currentUser &&
                                  assignDispatchContractor(dispatch.id, currentUser)
                                }
                                className="rounded-[0.5rem] border border-[#b8c9dd] bg-[#f6faff] px-3 py-2 text-xs font-bold text-[#1B3C6C] transition hover:bg-[#e8f1fb]"
                              >
                                Assign Contractor
                              </button>
                              <button
                                type="button"
                                onClick={() => updateDispatchResponseNote(dispatch)}
                                className="rounded-[0.5rem] border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700 transition hover:bg-slate-50"
                              >
                                Response Note
                              </button>
                            </div>
                          </article>
                        );
                      })
                    ) : (
                      <p className="rounded-[0.5rem] border border-dashed border-slate-300 bg-white p-4 text-sm font-semibold text-slate-500">
                        No contractor dispatches yet.
                      </p>
                    )}
                  </div>
                </section>
              )}

              {!isAddingDeal && selectedDeal && (
                <section className="mt-6 rounded-[0.5rem] border border-slate-200 bg-slate-50 p-4">
                  <div>
                    <p className="text-xs font-bold uppercase tracking-[0.12em] text-slate-500">
                      Recommended Contractors
                    </p>
                    <h3 className="mt-1 text-lg font-black text-slate-950">
                      Rule-based contractor fits
                    </h3>
                  </div>
                  <div className="mt-4 space-y-3">
                    {recommendedContractors.length > 0 ? (
                      recommendedContractors.map((recommendation) => (
                        <article
                          key={recommendation.contractor.id}
                          className="rounded-[0.5rem] border border-slate-200 bg-white p-3"
                        >
                          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                            <div>
                              <div className="flex flex-wrap items-center gap-2">
                                <h4 className="text-base font-black text-slate-950">
                                  {recommendation.contractor.companyName}
                                </h4>
                                <span className="rounded-full bg-[#e8f1fb] px-2.5 py-1 text-[0.65rem] font-black text-[#1B3C6C]">
                                  {recommendation.label}
                                </span>
                              </div>
                              <p className="mt-1 text-xs font-semibold text-slate-500">
                                {recommendation.contractor.contactName} / Score{' '}
                                {recommendation.contractor.priorityScore}
                              </p>
                            </div>
                            <div className="flex flex-wrap gap-2">
                              <button
                                type="button"
                                onClick={() =>
                                  setViewingRecommendedContractorId(
                                    recommendation.contractor.id
                                  )
                                }
                                className="rounded-[0.5rem] border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-600 transition hover:border-[#b8c9dd] hover:text-[#1B3C6C]"
                              >
                                View Details
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  sendRecommendedProposal(
                                    recommendation.contractor
                                  )
                                }
                                className="inline-flex items-center gap-1.5 rounded-[0.5rem] border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-600 transition hover:border-[#b8c9dd] hover:text-[#1B3C6C]"
                              >
                                <Mail className="h-3.5 w-3.5" />
                                Send Proposal
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  openDispatchPanel(
                                    recommendation.contractor.id
                                  )
                                }
                                className="inline-flex items-center gap-1.5 rounded-[0.5rem] border border-[#b8c9dd] bg-[#f6faff] px-3 py-2 text-xs font-bold text-[#1B3C6C] transition hover:bg-[#e8f1fb]"
                              >
                                <Send className="h-3.5 w-3.5" />
                                Dispatch
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  assignRecommendedContractor(
                                    recommendation.contractor.id
                                  )
                                }
                                className="rounded-[0.5rem] bg-[#1B3C6C] px-3 py-2 text-xs font-bold text-white transition hover:bg-[#153158]"
                              >
                                Assign Contractor
                              </button>
                            </div>
                          </div>
                          <div className="mt-3 flex flex-wrap gap-2">
                            {recommendation.reasons.map((reason) => (
                              <span
                                key={reason}
                                className="rounded-full bg-slate-100 px-2.5 py-1 text-[0.65rem] font-bold text-slate-600"
                              >
                                {reason}
                              </span>
                            ))}
                          </div>
                        </article>
                      ))
                    ) : (
                      <p className="rounded-[0.5rem] border border-dashed border-slate-300 bg-white p-4 text-sm font-semibold text-slate-500">
                        No active contractor recommendations are available for
                        this deal yet.
                      </p>
                    )}
                  </div>
                  {viewingRecommendedContractor && (
                    <div className="mt-4 rounded-[0.5rem] border border-slate-200 bg-white p-4">
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <h4 className="text-lg font-black text-slate-950">
                            {viewingRecommendedContractor.companyName}
                          </h4>
                          <p className="mt-1 text-sm font-semibold text-slate-500">
                            {viewingRecommendedContractor.contactName} /{' '}
                            {viewingRecommendedContractor.email || 'No email'}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => setViewingRecommendedContractorId(null)}
                          className="text-sm font-bold text-slate-500 transition hover:text-[#1B3C6C]"
                        >
                          Close
                        </button>
                      </div>
                      <div className="mt-4 grid gap-3 sm:grid-cols-2">
                        <div>
                          <p className="text-xs font-bold uppercase tracking-[0.12em] text-slate-500">
                            Service Areas
                          </p>
                          <p className="mt-1 text-sm font-bold">
                            {viewingRecommendedContractor.serviceAreas.join(
                              ', '
                            ) || 'Ontario'}
                          </p>
                        </div>
                        <div>
                          <p className="text-xs font-bold uppercase tracking-[0.12em] text-slate-500">
                            Project Types
                          </p>
                          <p className="mt-1 text-sm font-bold">
                            {viewingRecommendedContractor.projectTypes.join(
                              ', '
                            ) || 'Renovation'}
                          </p>
                        </div>
                        <div>
                          <p className="text-xs font-bold uppercase tracking-[0.12em] text-slate-500">
                            Financing
                          </p>
                          <p className="mt-1 text-sm font-bold">
                            {viewingRecommendedContractor.financingStatus}
                          </p>
                        </div>
                        <div>
                          <p className="text-xs font-bold uppercase tracking-[0.12em] text-slate-500">
                            Notes
                          </p>
                          <p className="mt-1 text-sm font-bold">
                            {viewingRecommendedContractor.notes || 'No notes'}
                          </p>
                        </div>
                      </div>
                    </div>
                  )}
                </section>
              )}

              {!isAddingDeal && selectedDeal && (
                <section className="mt-6 rounded-[0.5rem] border border-slate-200 bg-slate-50 p-4">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div>
                      <p className="text-xs font-bold uppercase tracking-[0.12em] text-slate-500">
                        Consultation
                      </p>
                      <h3 className="mt-1 text-lg font-black text-slate-950">
                        Linked consultation
                      </h3>
                    </div>
                    <button
                      type="button"
                      onClick={openAppointmentForm}
                      className="rounded-[0.5rem] border border-[#b8c9dd] bg-white px-3 py-2 text-sm font-bold text-[#1B3C6C] transition hover:bg-[#e8f1fb]"
                    >
                      {selectedAppointment
                        ? 'Edit Consultation'
                        : 'Schedule Consultation'}
                    </button>
                  </div>

                  {isEditingAppointment ? (
                    <div className="mt-4 grid gap-4 sm:grid-cols-2">
                      <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                        Assigned Rep
                        <select
                          value={appointmentForm.assignedRepId}
                          disabled={!isAdmin}
                          onChange={(event) =>
                            updateAppointmentForm(
                              'assignedRepId',
                              event.target.value
                            )
                          }
                        >
                          {reps.map((rep) => (
                            <option key={rep.id} value={rep.id}>
                              {rep.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                        Assigned Contractor
                        <select
                          value={appointmentForm.contractorId}
                          disabled={!isAdmin}
                          onChange={(event) =>
                            updateAppointmentForm(
                              'contractorId',
                              event.target.value
                            )
                          }
                        >
                          <option value="">Unassigned Contractor</option>
                          {contractors
                            .filter(
                              (contractor) =>
                                contractor.contractorStatus === 'active' ||
                                isAdmin
                            )
                            .map((contractor) => (
                              <option key={contractor.id} value={contractor.id}>
                                {contractor.companyName}
                              </option>
                            ))}
                        </select>
                      </label>
                      <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                        Consultation Type
                        <select
                          value={appointmentForm.appointmentType}
                          disabled={!isAdmin}
                          onChange={(event) =>
                            updateAppointmentForm(
                              'appointmentType',
                              event.target.value as AppointmentType
                            )
                          }
                        >
                          <option value="home_visit">Home Visit</option>
                          <option value="phone_consultation">
                            Phone Consultation
                          </option>
                          <option value="video_consultation">
                            Video Consultation
                          </option>
                        </select>
                      </label>
                      <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                        Date
                        <input
                          type="date"
                          value={appointmentForm.appointmentDate}
                          readOnly={!isAdmin}
                          onChange={(event) =>
                            updateAppointmentForm(
                              'appointmentDate',
                              event.target.value
                            )
                          }
                        />
                      </label>
                      <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                        Time
                        <input
                          type="time"
                          value={appointmentForm.appointmentTime}
                          readOnly={!isAdmin}
                          onChange={(event) =>
                            updateAppointmentForm(
                              'appointmentTime',
                              event.target.value
                            )
                          }
                        />
                      </label>
                      <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                        Status
                        <select
                          value={appointmentForm.status}
                          onChange={(event) =>
                            updateAppointmentForm(
                              'status',
                              event.target.value as AppointmentStatus
                            )
                          }
                        >
                          {Array.from(
                            new Map(
                              (isAdmin
                                ? [
                                    ['scheduled', 'Scheduled'],
                                    ['confirmed', 'Confirmed'],
                                    ['completed', 'Completed'],
                                    ['rescheduled', 'Rescheduled'],
                                    ['cancelled', 'Cancelled'],
                                    ['no_show', 'No-show'],
                                  ]
                                : [
                                    [
                                      appointmentForm.status,
                                      formatAppointmentStatus(
                                        appointmentForm.status
                                      ),
                                    ],
                                    ['completed', 'Completed'],
                                    ['no_show', 'No-show'],
                                  ]) as Array<[AppointmentStatus, string]>
                            )
                          ).map(([value, label]) => (
                            <option key={value} value={value}>
                              {label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                        Location
                        <input
                          value={appointmentForm.location}
                          readOnly={!isAdmin}
                          onChange={(event) =>
                            updateAppointmentForm('location', event.target.value)
                          }
                        />
                      </label>
                      <label className="grid gap-1.5 text-sm font-bold text-slate-700 sm:col-span-2">
                        Customer Notes
                        <textarea
                          rows={3}
                          value={appointmentForm.customerNotes}
                          readOnly={!isAdmin}
                          onChange={(event) =>
                            updateAppointmentForm('customerNotes', event.target.value)
                          }
                        />
                      </label>
                      <label className="grid gap-1.5 rounded-[0.5rem] border border-amber-200 bg-amber-50 p-3 text-sm font-bold text-slate-700 sm:col-span-2">
                        Internal Notes - Not visible to customer
                        <textarea
                          rows={3}
                          value={appointmentForm.internalNotes}
                          onChange={(event) =>
                            updateAppointmentForm('internalNotes', event.target.value)
                          }
                        />
                      </label>
                      <div className="flex flex-col gap-2 sm:col-span-2 sm:flex-row sm:justify-end">
                        <button
                          type="button"
                          onClick={() => setIsEditingAppointment(false)}
                          className="rounded-[0.5rem] border border-slate-300 px-4 py-3 text-sm font-bold text-slate-700 transition hover:bg-slate-50"
                        >
                          Cancel Consultation Edit
                        </button>
                        <button
                          type="button"
                          onClick={saveAppointment}
                          className="rounded-[0.5rem] bg-[#1B3C6C] px-4 py-3 text-sm font-bold text-white transition hover:bg-[#153158]"
                        >
                          Save Consultation
                        </button>
                      </div>
                    </div>
                  ) : selectedAppointment ? (
                    <div className="mt-4 grid gap-3 sm:grid-cols-2">
                      {[
                        [
                          'Assigned Rep',
                          selectedAppointment.assignedRepId
                            ? users.find(
                                (user) =>
                                  user.id === selectedAppointment.assignedRepId
                              )?.name ?? selectedAppointment.assignedRepId
                            : 'Unassigned Rep',
                        ],
                        [
                          'Assigned Contractor',
                          selectedAppointment.contractorId
                            ? contractors.find(
                                (contractor) =>
                                  contractor.id === selectedAppointment.contractorId
                              )?.companyName ?? 'Unassigned Contractor'
                            : 'Unassigned Contractor',
                        ],
                        [
                          'Type',
                          formatAppointmentType(
                            selectedAppointment.appointmentType
                          ),
                        ],
                        [
                          'Date',
                          selectedAppointment.appointmentDate || 'Not set',
                        ],
                        [
                          'Time',
                          selectedAppointment.appointmentTime || 'Not set',
                        ],
                        [
                          'Status',
                          formatAppointmentStatus(selectedAppointment.status),
                        ],
                        [
                          'Location',
                          selectedAppointment.location || 'Not set',
                        ],
                        [
                          'Customer Notes',
                          selectedAppointment.customerNotes || 'No customer notes yet',
                        ],
                        [
                          'Internal Notes - Not visible to customer',
                          selectedAppointment.internalNotes ||
                            selectedAppointment.notes ||
                            'No internal notes yet',
                        ],
                      ].map(([label, value]) => (
                        <div
                          key={label}
                          className="rounded-[0.5rem] border border-slate-200 bg-white p-3"
                        >
                          <p className="text-xs font-bold uppercase tracking-[0.12em] text-slate-500">
                            {label}
                          </p>
                          <p className="mt-2 text-sm font-bold text-slate-900">
                            {value}
                          </p>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="mt-4 rounded-[0.5rem] border border-dashed border-slate-300 bg-white p-4 text-sm font-semibold text-slate-500">
                      No consultation has been booked for this deal yet.
                    </p>
                  )}
                </section>
              )}

              {/* Drawings / Permits — sits ABOVE the signed agreement, because
                  on a live job these are the files a rep opens most often, and
                  the agreement is signed once and then rarely touched. */}
              {!isAddingDeal && selectedDeal && (() => {
                const docs = dealDocuments.filter((d) => d.dealId === selectedDeal.id);
                const openDoc = async (docId: string) => {
                  setDocError('');
                  // Tab opened synchronously so popup blockers allow it, then
                  // pointed at the signed URL — same approach as the agreement.
                  const tab = window.open('about:blank', '_blank');
                  const url = await dealDocumentLink(docId);
                  if (url) {
                    if (tab) tab.location.href = url;
                    else window.location.href = url;
                  } else {
                    tab?.close();
                    setDocError('Could not open that file. Try again.');
                  }
                };
                const handleDocUpload = async (files: File[]) => {
                  if (!files.length) return;
                  setDocError('');
                  setDocProgress({ done: 0, total: files.length });
                  const failed: string[] = [];
                  // Sequential, not Promise.all. A rep on site attaching eight
                  // permit photos over LTE would saturate the connection pool if
                  // these all went at once, and a partial failure inside a
                  // Promise.all is far harder to report usefully than one that
                  // simply names the files that did not make it.
                  for (let i = 0; i < files.length; i++) {
                    const file = files[i]!;
                    try {
                      const blob = await upload(
                        `deal-documents/${selectedDeal.id}/${Date.now()}-${file.name}`,
                        file,
                        {
                          // The store is configured private — public uploads are rejected
                          access: 'private',
                          handleUploadUrl: `/api/deals/${selectedDeal.id}`,
                          contentType: file.type || 'application/octet-stream',
                        }
                      );
                      await addDealDocument(
                        selectedDeal.id,
                        file.name,
                        blob.url,
                        file.type || '',
                        currentUser
                      );
                    } catch {
                      failed.push(file.name);
                    }
                    setDocProgress({ done: i + 1, total: files.length });
                  }
                  setDocProgress(null);
                  // Names the failures rather than a bare "upload failed", so a
                  // rep knows exactly which ones to retry.
                  if (failed.length) {
                    setDocError(
                      failed.length === files.length
                        ? 'None of those uploaded. Check your connection and try again.'
                        : `Could not upload: ${failed.join(', ')}`
                    );
                  }
                };
                const uploading = docProgress !== null;
                return (
                  <section className="mt-6 rounded-[0.5rem] border border-sky-200 bg-sky-50/60 p-4">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <p className="text-xs font-bold uppercase tracking-[0.12em] text-sky-700">Project Files</p>
                        <h3 className="mt-1 text-lg font-black text-slate-950">Drawings / Permits</h3>
                      </div>
                      <label className={`inline-flex shrink-0 cursor-pointer items-center gap-2 rounded-[0.5rem] border border-sky-300 bg-white px-3 py-2 text-sm font-bold text-sky-800 transition hover:bg-sky-50 ${uploading ? 'pointer-events-none opacity-50' : ''}`}>
                        <Upload className="h-4 w-4" />
                        {uploading ? `Uploading ${Math.min(docProgress.done + 1, docProgress.total)} of ${docProgress.total}…` : 'Upload files'}
                        {/* `multiple` is the whole point of this section. Images
                            are accepted as well as PDFs — reps photograph a
                            stamped permit on site far more often than they scan
                            one, and HEIC covers iPhone. The list matches the
                            server's allowedContentTypes exactly; advertising a
                            type the handshake rejects just produces a failure a
                            rep cannot act on. */}
                        <input
                          type="file"
                          multiple
                          accept=".pdf,application/pdf,image/jpeg,image/png,image/heic,image/heif,image/webp"
                          className="sr-only"
                          disabled={uploading}
                          onChange={(e) => {
                            const list = Array.from(e.target.files ?? []);
                            e.target.value = '';
                            void handleDocUpload(list);
                          }}
                        />
                      </label>
                    </div>

                    {docError && <p className="mt-2 text-sm font-semibold text-red-600">{docError}</p>}

                    {docs.length === 0 ? (
                      <p className="mt-3 rounded-[0.5rem] border border-dashed border-sky-300 bg-white p-4 text-sm font-semibold text-slate-500">
                        No drawings or permits attached yet.
                      </p>
                    ) : (
                      <div className="mt-3 space-y-2">
                        {docs.map((doc) => (
                          <div key={doc.id} className="flex items-center justify-between gap-3 rounded-[0.5rem] border border-sky-200 bg-white px-3 py-2.5">
                            <div className="flex min-w-0 items-center gap-2.5">
                              {doc.contentType.startsWith('image/') ? (
                                <ImageIcon className="h-4 w-4 shrink-0 text-sky-600" />
                              ) : (
                                <FileText className="h-4 w-4 shrink-0 text-sky-600" />
                              )}
                              <span className="truncate text-sm font-bold text-slate-800">{doc.fileName}</span>
                              <span className="shrink-0 text-xs text-slate-400">{new Date(doc.createdAt).toLocaleDateString()}</span>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                onClick={() => openDoc(doc.id)}
                                className="flex h-8 w-8 items-center justify-center rounded-full text-slate-500 transition hover:bg-slate-100 hover:text-slate-800"
                                title="View / Download"
                              >
                                <Download className="h-3.5 w-3.5" />
                              </button>
                              {canDeleteSelectedDeal && (
                                <button
                                  type="button"
                                  onClick={() => deleteDealDocument(doc.id)}
                                  className="flex h-8 w-8 items-center justify-center rounded-full text-slate-400 transition hover:bg-red-50 hover:text-red-600"
                                  title="Delete"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                );
              })()}

              {!isAddingDeal && selectedDeal && (() => {
                const dealAgreements = salesAgreements.filter((a) => a.dealId === selectedDeal.id);
                const openAgreement = async (agreementId: string) => {
                  setAgreementError('');
                  // Open the tab synchronously so popup blockers allow it,
                  // then point it at the signed URL once we have it
                  const tab = window.open('about:blank', '_blank');
                  const url = await getAgreementLink(agreementId, selectedDeal.id);
                  if (url) {
                    if (tab) tab.location.href = url;
                    else window.location.href = url;
                  } else {
                    tab?.close();
                    setAgreementError('Could not open the agreement. Try again.');
                  }
                };
                const handleAgreementUpload = async (file: File) => {
                  setAgreementError('');
                  setAgreementUploading(true);
                  try {
                    // upload() requests its token from our API (handleUpload
                    // handshake), then uploads straight to Vercel Blob
                    const blob = await upload(
                      `agreements/${selectedDeal.id}/${file.name}`,
                      file,
                      {
                        // The store is configured private — public uploads are rejected
                        access: 'private',
                        handleUploadUrl: `/api/deals/${selectedDeal.id}`,
                        contentType: file.type || 'application/pdf',
                      }
                    );
                    await addSalesAgreement(selectedDeal.id, file.name, blob.url, currentUser);
                  } catch (err) {
                    setAgreementError(err instanceof Error ? err.message : 'Upload failed.');
                  }
                  setAgreementUploading(false);
                };
                return (
                  <section className="mt-6 rounded-[0.5rem] border border-emerald-200 bg-emerald-50/60 p-4">
                    <div className="flex items-center justify-between gap-3 max-lg:flex-wrap">
                      <div>
                        <p className="text-xs font-bold uppercase tracking-[0.12em] text-emerald-700">Sales Agreement</p>
                        <h3 className="mt-1 text-lg font-black text-slate-950">Signed Agreement</h3>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {/* Generate a branded agreement for this deal in the Contract Creator. */}
                        <button
                          type="button"
                          onClick={() => navigate('/portal/contracts', { state: { dealId: selectedDeal.id } })}
                          className="inline-flex items-center gap-2 rounded-[0.5rem] bg-emerald-700 px-3 py-2 text-sm font-bold text-white transition hover:bg-emerald-800"
                        >
                          <FileSignature className="h-4 w-4" />
                          Generate
                        </button>
                        <label className={`inline-flex cursor-pointer items-center gap-2 rounded-[0.5rem] border border-emerald-300 bg-white px-3 py-2 text-sm font-bold text-emerald-800 transition hover:bg-emerald-50 ${agreementUploading ? 'pointer-events-none opacity-50' : ''}`}>
                          <Upload className="h-4 w-4" />
                          {agreementUploading ? 'Uploading…' : 'Attach PDF'}
                          <input
                            type="file"
                            accept=".pdf,application/pdf"
                            className="sr-only"
                            disabled={agreementUploading}
                            onChange={(e) => { const f = e.target.files?.[0]; if (f) handleAgreementUpload(f); e.target.value = ''; }}
                          />
                        </label>
                      </div>
                    </div>

                    {agreementError && (
                      <p className="mt-2 text-sm font-semibold text-red-600">{agreementError}</p>
                    )}

                    {dealAgreements.length === 0 ? (
                      <p className="mt-3 rounded-[0.5rem] border border-dashed border-emerald-300 bg-white p-4 text-sm font-semibold text-slate-500">
                        No agreements attached yet.
                      </p>
                    ) : (
                      <div className="mt-3 space-y-2">
                        {dealAgreements.map((agreement) => (
                          <div key={agreement.id} className="flex items-center justify-between gap-3 rounded-[0.5rem] border border-emerald-200 bg-white px-3 py-2.5">
                            <div className="flex min-w-0 items-center gap-2.5">
                              <FileText className="h-4 w-4 shrink-0 text-emerald-600" />
                              <span className="truncate text-sm font-bold text-slate-800">{agreement.fileName}</span>
                              <span className="shrink-0 text-xs text-slate-400">{new Date(agreement.createdAt).toLocaleDateString()}</span>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                onClick={() => openAgreement(agreement.id)}
                                className="flex h-8 w-8 items-center justify-center rounded-full text-slate-500 transition hover:bg-slate-100 hover:text-slate-800"
                                title="View / Download"
                              >
                                <FileText className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => openAgreement(agreement.id)}
                                className="flex h-8 w-8 items-center justify-center rounded-full text-slate-500 transition hover:bg-slate-100 hover:text-slate-800"
                                title="Download"
                              >
                                <Download className="h-3.5 w-3.5" />
                              </button>
                              {canDeleteSelectedDeal && (
                                <button
                                  type="button"
                                  onClick={() => deleteSalesAgreement(agreement.id)}
                                  className="flex h-8 w-8 items-center justify-center rounded-full text-slate-400 transition hover:bg-red-50 hover:text-red-600"
                                  title="Delete"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                );
              })()}

              {!isAddingDeal && selectedDeal && (
                <section className="mt-6 rounded-[0.5rem] border border-slate-200 bg-slate-50 p-4">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
                    <div>
                      <p className="text-xs font-bold uppercase tracking-[0.12em] text-slate-500">
                        Activity Timeline
                      </p>
                      <h3 className="mt-1 text-lg font-black text-slate-950">
                        Deal activity
                      </h3>
                    </div>
                    <div className="flex flex-col gap-2 sm:min-w-[18rem] sm:flex-row">
                      <input
                        value={activityNote}
                        onChange={(event) => setActivityNote(event.target.value)}
                        placeholder="Add Activity Note"
                        className="min-w-0"
                      />
                      <button
                        type="button"
                        onClick={saveActivityNote}
                        className="rounded-[0.5rem] bg-[#1B3C6C] px-3 py-2.5 text-sm font-bold text-white transition hover:bg-[#153158]"
                      >
                        Add Activity Note
                      </button>
                    </div>
                  </div>
                  <div className="mt-4">
                    {selectedDealTimeline.length > 0 ? (
                      <ol className="relative ml-1.5 space-y-4 border-l-2 border-slate-100 pl-5">
                        {selectedDealTimeline.map((activity) => (
                          <li key={activity.id} className="relative">
                            {/* Timeline node sitting on the connector line */}
                            <span
                              className={`absolute -left-[1.625rem] top-1 h-3 w-3 rounded-full ring-4 ring-white ${timelineDotColor(activity.actionType)}`}
                            />
                            <p className="text-sm font-bold leading-snug text-slate-900">
                              {activity.label}
                            </p>
                            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-semibold text-slate-400">
                              <span className="text-slate-500">{activity.actorName}</span>
                              <span className="text-slate-300">·</span>
                              <span>{formatTimelineTime(activity.createdAt)}</span>
                            </div>
                          </li>
                        ))}
                      </ol>
                    ) : (
                      <p className="rounded-[0.5rem] border border-dashed border-slate-300 bg-white p-4 text-sm font-semibold text-slate-500">
                        No activity yet
                      </p>
                    )}
                  </div>
                </section>
              )}
            </div>

            <div className="flex flex-col gap-2 border-t border-slate-200 p-5 sm:flex-row sm:justify-end">
              {canDeleteSelectedDeal && selectedDeal && (
                <button
                  type="button"
                  onClick={() => {
                    if (!selectedDeal || !currentUser) return;
                    deleteDeal(selectedDeal.id, currentUser);
                    closePanel();
                  }}
                  className="inline-flex items-center justify-center gap-2 rounded-[0.5rem] border border-red-200 bg-red-50 px-4 py-3 text-sm font-bold text-red-700 transition hover:bg-red-100 sm:mr-auto"
                >
                  <Trash2 className="h-4 w-4" />
                  Delete Deal
                </button>
              )}
              {isAdmin && !isAddingDeal && selectedDeal?.status === 'won' && (
                <button
                  type="button"
                  onClick={() => setInvoiceOpen(true)}
                  className="inline-flex items-center justify-center gap-2 rounded-[0.5rem] border border-violet-300 bg-violet-50 px-4 py-3 text-sm font-bold text-violet-800 transition hover:bg-violet-100"
                >
                  <FileText className="h-4 w-4" />
                  Commission Invoice
                </button>
              )}
              <button
                type="button"
                onClick={closePanel}
                className="rounded-[0.5rem] border border-slate-300 px-4 py-3 text-sm font-bold text-slate-700 transition hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={saveDeal}
                className="rounded-[0.5rem] bg-[#1B3C6C] px-4 py-3 text-sm font-bold text-white transition hover:bg-[#153158]"
              >
                Save Deal
              </button>
            </div>
          </div>
        </div>
      )}

      {isDispatchPanelOpen && selectedDeal && (
        <div className="fixed inset-0 z-[100] bg-slate-950/45 p-0 backdrop-blur-sm sm:p-5">
          <div className="portal-sheet ml-auto flex h-full w-full max-w-xl flex-col overflow-hidden bg-white shadow-[0_24px_80px_rgba(15,23,42,0.25)] sm:rounded-l-[0.5rem]">
            <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-5 pb-5" style={{ paddingTop: 'max(1.25rem, calc(1.25rem + env(safe-area-inset-top, 0px)))' }}>
              <div>
                <p className="text-xs font-bold uppercase tracking-[0.16em] text-[#32639b]">
                  Contractor Dispatch
                </p>
                <h2 className="mt-2 text-2xl font-black tracking-[-0.02em]">
                  Dispatch opportunity
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setIsDispatchPanelOpen(false)}
                className="flex h-10 w-10 items-center justify-center rounded-full border border-slate-200 text-slate-500 transition hover:bg-slate-50"
                aria-label="Close dispatch panel"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-5">
              <div className="rounded-[0.5rem] border border-amber-200 bg-amber-50 p-3">
                <p className="text-xs font-black uppercase tracking-[0.12em] text-amber-800">
                  Privacy Safe Summary
                </p>
                <p className="mt-2 text-sm font-semibold text-slate-700">
                  This message excludes homeowner name, phone, email, exact
                  address, internal notes, and commission details.
                </p>
              </div>
              {recommendedContractors.length > 0 && (
                <section className="mt-4 rounded-[0.5rem] border border-slate-200 bg-white p-4">
                  <p className="text-xs font-black uppercase tracking-[0.14em] text-[#32639b]">
                    Recommended Contractors
                  </p>
                  <div className="mt-3 space-y-2">
                    {recommendedContractors.map((recommendation) => (
                      <button
                        key={recommendation.contractor.id}
                        type="button"
                        onClick={() => toggleDispatchContractor(recommendation.contractor.id)}
                        className="w-full rounded-[0.5rem] border border-slate-200 bg-[#fbfdff] p-3 text-left transition hover:border-[#b8c9dd]"
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div>
                            <p className="text-sm font-black text-slate-950">
                              {recommendation.contractor.companyName}
                            </p>
                            <p className="mt-1 text-xs font-semibold text-slate-500">
                              {recommendation.label} /{' '}
                              {recommendation.reasons.join(', ')}
                            </p>
                          </div>
                          <span className="rounded-full bg-[#e8f1fb] px-2 py-1 text-[0.65rem] font-black text-[#1B3C6C]">
                            {dispatchForm.contractorIds.includes(
                              recommendation.contractor.id
                            )
                              ? 'Selected'
                              : 'Select'}
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                </section>
              )}
              <section className="mt-4 rounded-[0.5rem] border border-slate-200 bg-white p-4">
                <p className="text-xs font-black uppercase tracking-[0.14em] text-[#32639b]">
                  Select Contractor(s)
                </p>
                <div className="mt-3 grid gap-2">
                  {dispatchContractorOptions.map((contractor) => (
                    <label
                      key={contractor.id}
                      className="flex items-start gap-3 rounded-[0.5rem] border border-slate-200 bg-[#fbfdff] p-3 text-sm font-bold text-slate-700"
                    >
                      <input
                        type="checkbox"
                        checked={dispatchForm.contractorIds.includes(contractor.id)}
                        onChange={() => toggleDispatchContractor(contractor.id)}
                        className="mt-1"
                      />
                      <span>
                        <span className="block text-slate-950">
                          {contractor.companyName}
                        </span>
                        <span className="mt-1 block text-xs font-semibold text-slate-500">
                          {contractor.financingStatus === 'financing_available'
                            ? 'Financing available'
                            : contractor.financingStatus === 'cash_only'
                              ? dispatchForm.financingRequired
                                ? 'Cash only - caution for financed opportunity'
                                : 'Cash only'
                              : 'Pending financing'}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
              </section>
              <section className="mt-4 grid gap-4 sm:grid-cols-2">
                <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                  Estimated Project Range
                  <input
                    value={dispatchForm.estimatedProjectRange}
                    onChange={(event) =>
                      setDispatchForm((current) => ({
                        ...current,
                        estimatedProjectRange: event.target.value,
                      }))
                    }
                  />
                </label>
                <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                  Financing Required
                  <select
                    value={dispatchForm.financingRequired ? 'yes' : 'no'}
                    onChange={(event) =>
                      setDispatchForm((current) => ({
                        ...current,
                        financingRequired: event.target.value === 'yes',
                      }))
                    }
                  >
                    <option value="yes">Yes</option>
                    <option value="no">No</option>
                  </select>
                </label>
                <label className="grid gap-1.5 text-sm font-bold text-slate-700 sm:col-span-2">
                  Desired Timeline
                  <input
                    value={dispatchForm.desiredTimeline}
                    onChange={(event) =>
                      setDispatchForm((current) => ({
                        ...current,
                        desiredTimeline: event.target.value,
                      }))
                    }
                  />
                </label>
                <label className="grid gap-1.5 text-sm font-bold text-slate-700 sm:col-span-2">
                  Safe Summary
                  <textarea
                    rows={5}
                    value={dispatchForm.safeSummary}
                    onChange={(event) =>
                      setDispatchForm((current) => ({
                        ...current,
                        safeSummary: event.target.value,
                      }))
                    }
                  />
                </label>
              </section>
              <section className="mt-4 rounded-[0.5rem] border border-slate-200 bg-white p-4">
                <p className="text-xs font-black uppercase tracking-[0.14em] text-[#32639b]">
                  Preview Message
                </p>
                <pre className="mt-3 max-h-72 overflow-auto whitespace-pre-wrap rounded-[0.5rem] border border-slate-200 bg-slate-50 p-3 text-sm font-semibold leading-6 text-slate-700">
                  {dispatchPreviewMessage}
                </pre>
                {dispatchActionMessage && (
                  <p className="mt-3 rounded-[0.5rem] border border-[#c9d9eb] bg-[#f6faff] p-3 text-sm font-bold text-[#1B3C6C]">
                    {dispatchActionMessage}
                  </p>
                )}
              </section>
            </div>
            <div className="flex flex-col gap-2 border-t border-slate-200 p-5 sm:flex-row sm:justify-end">
              <button
                type="button"
                onClick={copyDispatchMessage}
                className="rounded-[0.5rem] border border-slate-300 px-4 py-3 text-sm font-bold text-slate-700 transition hover:bg-slate-50"
              >
                Copy Message
              </button>
              <button
                type="button"
                onClick={openDispatchEmailClient}
                disabled={
                  selectedDispatchContractors.length !== 1 ||
                  !selectedDispatchContractors[0]?.email
                }
                className="rounded-[0.5rem] border border-[#b8c9dd] bg-[#f6faff] px-4 py-3 text-sm font-bold text-[#1B3C6C] transition hover:bg-[#e8f1fb] disabled:cursor-not-allowed disabled:opacity-50"
              >
                Open Email Client
              </button>
              <button
                type="button"
                onClick={markDispatchesSent}
                className="rounded-[0.5rem] bg-[#1B3C6C] px-4 py-3 text-sm font-bold text-white transition hover:bg-[#153158]"
              >
                Mark as Sent
              </button>
            </div>
          </div>
        </div>
      )}

      {invoiceOpen && isAdmin && selectedDeal && (
        <Suspense fallback={null}>
          <CommissionInvoice
            deal={selectedDeal}
            contractor={contractors.find((c) => c.id === selectedDeal.assignedContractorId)}
            onClose={() => {
              setInvoiceOpen(false);
              refreshInvoiceLedger();
            }}
          />
        </Suspense>
      )}

      {/* ── Trash bin ── */}
      {trashOpen && (
        <div className="fixed inset-0 z-[105] bg-slate-950/45 p-0 backdrop-blur-sm sm:p-5">
          <div className="portal-sheet ml-auto flex h-full w-full max-w-lg flex-col overflow-hidden bg-white shadow-[0_24px_80px_rgba(15,23,42,0.25)] sm:rounded-[0.5rem]">
            <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-5 pb-5" style={{ paddingTop: 'max(1.25rem, calc(1.25rem + env(safe-area-inset-top, 0px)))' }}>
              <div>
                <p className="text-xs font-bold uppercase tracking-[0.16em] text-[#32639b]">Recently Deleted</p>
                <h2 className="mt-2 text-2xl font-black tracking-[-0.02em]">Trash bin</h2>
                <p className="mt-1 text-sm font-semibold text-slate-500">Restore a deal, or delete it permanently.</p>
              </div>
              <button
                type="button"
                onClick={() => setTrashOpen(false)}
                className="flex h-10 w-10 items-center justify-center rounded-full border border-slate-200 text-slate-500 transition hover:bg-slate-50"
                aria-label="Close trash"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-5">
              {trashLoading ? (
                <p className="text-sm font-semibold text-slate-400">Loading…</p>
              ) : trashedDeals.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-16 text-center">
                  <span className="flex h-12 w-12 items-center justify-center rounded-full bg-slate-100 text-slate-400">
                    <Trash2 className="h-6 w-6" />
                  </span>
                  <p className="mt-3 text-sm font-bold text-slate-600">Trash is empty</p>
                  <p className="mt-1 text-xs font-medium text-slate-400">Deleted deals show up here so you can recover them.</p>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {trashedDeals.map((deal) => (
                    <div key={deal.id} className="flex items-center justify-between gap-3 rounded-[0.5rem] border border-slate-200 bg-[#fbfdff] p-3">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-black text-slate-900">{deal.homeownerName}</p>
                        <p className="truncate text-xs font-semibold text-slate-500">
                          {[deal.city, deal.projectType].filter(Boolean).join(' · ')} · {formatCurrency(deal.estimatedJobValue)}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleRestoreDeal(deal)}
                          className="inline-flex items-center gap-1.5 rounded-full bg-[#1B3C6C] px-3 py-1.5 text-xs font-black text-white transition hover:bg-[#153158]"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          Restore
                        </button>
                        <button
                          type="button"
                          onClick={() => handlePurgeDeal(deal)}
                          className="flex h-8 w-8 items-center justify-center rounded-full text-slate-400 transition hover:bg-red-50 hover:text-red-600"
                          title="Delete permanently"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {dealPendingDelete && (
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-slate-950/55 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-[0.5rem] bg-white p-5 shadow-[0_24px_80px_rgba(15,23,42,0.3)]">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-red-50 text-red-700">
                <Trash2 className="h-5 w-5" />
              </div>
              <div>
                <h2 className="text-lg font-black text-slate-950">
                  Delete deal
                </h2>
                <p className="mt-2 text-sm font-semibold leading-6 text-slate-600">
                  Delete this deal? This cannot be undone in the local
                  prototype.
                </p>
                <p className="mt-2 text-sm font-bold text-slate-900">
                  {dealPendingDelete.homeownerName}
                </p>
              </div>
            </div>
            <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:justify-end">
              <button
                type="button"
                onClick={() => setDealPendingDelete(null)}
                className="rounded-[0.5rem] border border-slate-300 px-4 py-3 text-sm font-bold text-slate-700 transition hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={confirmDeleteDeal}
                className="rounded-[0.5rem] bg-red-700 px-4 py-3 text-sm font-bold text-white transition hover:bg-red-800"
              >
                Delete Deal
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

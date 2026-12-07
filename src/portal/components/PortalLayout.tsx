import {
  BarChart3,
  Eye,
  Bell,
  BellOff,
  BriefcaseBusiness,
  Building2,
  CalendarDays,
  Camera,
  FileSignature,
  Gauge,
  HandCoins,
  Inbox,
  ReceiptText,
  LineChart,
  AlertTriangle,
  ListTodo,
  LogOut,
  MoreHorizontal,
  PhoneCall,
  Search,
  ShieldCheck,
  TableProperties,
  Trophy,
  UserRound,
  X, Megaphone, Wallet,
  PanelLeftClose, PanelLeftOpen, Rows3
} from 'lucide-react';
import { ChangeEvent, FormEvent, useEffect, useState } from 'react';
import PullToRefresh from './PullToRefresh';
import {
  getPushPermissionState,
  registerPushNotifications,
  unregisterPushNotifications,
} from '../lib/pushNotifications';
import type { LucideIcon } from 'lucide-react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { cn } from '../../lib/utils';
import { usePortalAuth } from '../auth';
import { lostDealIds } from '../data/followUps';
import { countNeedsAttention } from '../data/needsAttention';
import { usePortalData } from '../data/store';
import { repCanAccess, featureForPath, type RepFeatureKey } from '../data/repFeatures';
import { torontoToday } from '../lib/time';
import { useCompactModeSetting, useCompactRailExpanded } from '../lib/compactMode';
import AdminActivityCenter from './AdminActivityCenter';
import GlobalSearch from './GlobalSearch';
import Toaster from './Toaster';
import ContractorPaymentAlert from './ContractorPaymentAlert';

type NavItem = {
  label: string;
  href: string;
  icon: LucideIcon;
  mobileLabel?: string;
  adminOnly?: boolean;
  feature?: RepFeatureKey;
};

// Order matters: Call Queue sits near the end so it doesn't crowd the core
// sections for reps (especially in the mobile "More" menu). Admin is always last.
const navItems: NavItem[] = [
  { label: 'Dashboard', href: '/portal/dashboard', icon: Gauge },
  { label: 'Contractors', href: '/portal/contractors', icon: Building2, feature: 'contractors' },
  { label: 'Deals', href: '/portal/deals', icon: BriefcaseBusiness, feature: 'deals' },
  { label: 'Contracts', href: '/portal/contracts', icon: FileSignature, feature: 'contracts' },
  {
    label: 'Consultations',
    mobileLabel: 'Consults',
    href: '/portal/appointments',
    icon: CalendarDays,
    feature: 'consultations',
  },
  { label: 'Clients', href: '/portal/clients', icon: UserRound, feature: 'clients' },
  { label: 'Tasks', href: '/portal/tasks', icon: ListTodo, feature: 'tasks' },
  { label: 'Performance', href: '/portal/performance', icon: LineChart, feature: 'analytics' },
  { label: 'Advertising', mobileLabel: 'Ads', href: '/portal/advertising', icon: Megaphone },
  { label: 'Call Queue', href: '/portal/workspace', icon: PhoneCall, feature: 'workspace' },
  { label: 'Submissions', href: '/portal/submissions', icon: Inbox, adminOnly: true },
  { label: 'Invoices', href: '/portal/invoices', icon: ReceiptText, adminOnly: true },
  { label: 'Admin', href: '/portal/admin', icon: ShieldCheck, adminOnly: true },
];

// Contractor accounts get a tiny, read-only nav: just their scoped calendar + clients.
const contractorNavItems: NavItem[] = [
  { label: 'Dashboard', href: '/portal/cx-dashboard', icon: Gauge },
  { label: 'Calendar', href: '/portal/cx-calendar', icon: CalendarDays },
  { label: 'Payments', href: '/portal/cx-payments', icon: Wallet },
  { label: 'Clients', href: '/portal/cx-clients', icon: UserRound },
];

export default function PortalLayout() {
  const { currentUser, isAdmin, isContractor, logout, updateCurrentUser, viewingAsRepId, setViewAs } =
    usePortalAuth();
  const { changeUserPassword, updateUser, deals, getVisibleAppointmentsForUser, loadError, refetch, repAccess, users } = usePortalData();

  // Global quick-search (Cmd/Ctrl+K, or "/" when not typing)
  const [searchOpen, setSearchOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable;
      if ((e.key === 'k' || e.key === 'K') && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setSearchOpen((v) => !v);
      } else if (e.key === '/' && !typing) {
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Needs-attention count for badge on Consultations nav item.
  // The rule itself lives in needsAttention.ts, shared with the dashboard's
  // "Needs attention" list — this used to be a second hand-written copy that
  // had drifted, and the badge undercounted as a result.
  const today = torontoToday();
  const visibleAppointments = currentUser ? getVisibleAppointmentsForUser(currentUser) : [];
  // A deal dragged to Lost stops asking to be followed up — see followUps.ts.
  const lostDeals = lostDealIds(deals);
  // Deliberately NOT everything visible. Since repVisibility.ts, a rep can see
  // a paired colleague's consultations and the history of a customer
  // transferred to them — but this badge means "you have something to do", and
  // an outcome Keven has not logged is not Steven's to log. Counting what is
  // merely visible would nag each of them with the other's work.
  const attentionAppointments = currentUser?.role === 'admin'
    ? visibleAppointments
    : visibleAppointments.filter((a) => a.assignedRepId === currentUser?.id);
  const needsAttentionCount = countNeedsAttention(attentionAppointments, { lostDeals, today });
  // Push notifications
  const [pushState, setPushState] = useState<'unsupported' | 'default' | 'granted' | 'denied' | 'registering'>('default');
  useEffect(() => {
    setPushState(getPushPermissionState());
  }, []);
  // A device that already allowed notifications never shows the button
  // again, so it would keep a subscription made with an old key forever.
  // Refresh it quietly once per load; permission is already granted, so this
  // never prompts. Best-effort.
  useEffect(() => {
    if (!currentUser?.id || getPushPermissionState() !== 'granted') return;
    registerPushNotifications(currentUser.id).catch(() => false);
  }, [currentUser?.id]);
  const handleTogglePush = async () => {
    if (!currentUser) return;
    if (pushState === 'granted') {
      await unregisterPushNotifications(currentUser.id);
      setPushState('default');
      return;
    }
    // Check support before attempting
    const hasNotification = 'Notification' in window;
    const hasPushManager = 'PushManager' in window;
    const hasServiceWorker = 'serviceWorker' in navigator;
    if (!hasNotification || !hasPushManager || !hasServiceWorker) {
      alert(
        `Push not available in this browser context.\n\nSupport: Notification=${hasNotification}, PushManager=${hasPushManager}, ServiceWorker=${hasServiceWorker}\n\nMake sure you opened this from your Home Screen icon (not Safari).`
      );
      return;
    }
    setPushState('registering');
    try {
      const ok = await registerPushNotifications(currentUser.id);
      if (ok) {
        setPushState('granted');
      } else {
        const perm = Notification.permission;
        setPushState(perm === 'denied' ? 'denied' : 'default');
        if (perm === 'denied') {
          alert('Notifications are blocked. Go to iPhone Settings → Notifications → find OntarioReno and enable.');
        } else {
          alert(`Push registration returned false. Permission: "${perm}". VAPID key present: ${!!import.meta.env.VITE_VAPID_PUBLIC_KEY}`);
        }
      }
    } catch (err) {
      setPushState('default');
      alert(`Push error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // Compact window mode (admin toggle, per device) — see lib/compactMode.ts.
  const [compactMode, setCompactMode] = useCompactModeSetting();
  const [railExpanded, setRailExpanded] = useCompactRailExpanded();
  const showRail = compactMode && !railExpanded;

  const [isPasswordPanelOpen, setIsPasswordPanelOpen] = useState(false);
  const[isMoreMenuOpen, setIsMoreMenuOpen] = useState(false);
  const [passwordForm, setPasswordForm] = useState({
    confirmPassword: '',
    currentPassword: '',
    newPassword: '',
  });
  const [passwordMessage, setPasswordMessage] = useState('');
  const [passwordStatus, setPasswordStatus] = useState<'idle' | 'success' | 'error'>('idle');
  const location = useLocation();
  const navigate = useNavigate();
  const visibleNavItems = isContractor
    ? contractorNavItems
    : navItems.filter((item) => {
        if (item.adminOnly) return isAdmin;
        if (isAdmin) return true;
        return item.feature ? repCanAccess(repAccess, item.feature) : true;
      });

  // Deep-link enforcement: a rep who types/bookmarks a URL for a section they're
  // no longer allowed into is bounced to the dashboard.
  useEffect(() => {
    if (!currentUser || isAdmin || isContractor) return;
    const feature = featureForPath(location.pathname);
    if (feature && !repCanAccess(repAccess, feature)) {
      navigate('/portal/dashboard', { replace: true });
    }
  }, [currentUser, isAdmin, isContractor, location.pathname, repAccess, navigate]);
  // Installed desktop app with no title bar: Chrome paints the corner behind
  // minimize / maximize / close in the theme colour. The site's is dark navy,
  // which would sit there as a dark block on the portal's light page, so the
  // portal's background colour is used while the title bar is taken over.
  // Only then: phones and browser tabs keep the navy theme colour.
  useEffect(() => {
    const overlay = (navigator as Navigator & {
      windowControlsOverlay?: EventTarget & { visible: boolean };
    }).windowControlsOverlay;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!overlay || !meta) return;
    const original = meta.content;
    const apply = () => { meta.content = overlay.visible ? '#eef3f8' : original; };
    apply();
    overlay.addEventListener('geometrychange', apply);
    return () => {
      overlay.removeEventListener('geometrychange', apply);
      meta.content = original;
    };
  }, []);
  // Contractors can only ever be on their scoped cx- pages — anything else
  // (dashboard, deep links, etc.) bounces to their own dashboard.
  useEffect(() => {
    if (!currentUser || !isContractor) return;
    if (!location.pathname.startsWith('/portal/cx-')) {
      navigate('/portal/cx-dashboard', { replace: true });
    }
  }, [currentUser, isContractor, location.pathname, navigate]);
  const mobilePrimaryHrefs = [
    '/portal/dashboard',
    '/portal/deals',
    '/portal/appointments',
    '/portal/contractors',
  ];
  const mobilePrimaryItems = isContractor
    ? visibleNavItems
    : mobilePrimaryHrefs
        .map((href) => visibleNavItems.find((item) => item.href === href))
        .filter((item): item is (typeof visibleNavItems)[number] => Boolean(item));
  const mobileMoreItems = isContractor
    ? []
    : visibleNavItems.filter((item) => !mobilePrimaryHrefs.includes(item.href));
  const isMoreRouteActive = mobileMoreItems.some((item) =>
    location.pathname.startsWith(item.href)
  );

  const handleLogout = () => {
    logout();
    navigate('/portal/login', { replace: true });
  };

  const closePasswordPanel = () => {
    setIsPasswordPanelOpen(false);
    setPasswordForm({
      confirmPassword: '',
      currentPassword: '',
      newPassword: '',
    });
    setPasswordMessage('');
    setPasswordStatus('idle');
  };

  const handlePasswordChange = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!currentUser) return;

    if (passwordForm.newPassword !== passwordForm.confirmPassword) {
      setPasswordStatus('error');
      setPasswordMessage('New password and confirmation must match.');
      return;
    }

    const result = await changeUserPassword(
      currentUser.id,
      passwordForm.currentPassword,
      passwordForm.newPassword,
      currentUser
    );
    if (!result.ok) {
      setPasswordStatus('error');
      setPasswordMessage(result.message ?? 'Password could not be changed.');
      return;
    }

    setPasswordStatus('success');
    setPasswordMessage('Password updated successfully.');
    setPasswordForm({
      confirmPassword: '',
      currentPassword: '',
      newPassword: '',
    });
  };

  const handleProfileImageUpload = (
    event: ChangeEvent<HTMLInputElement>
  ) => {
    const file = event.target.files?.[0];
    if (!file || !currentUser) return;
    event.target.value = '';

    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        // Resize to max 200×200, keeping aspect ratio
        const MAX = 200;
        const scale = Math.min(1, MAX / Math.max(img.width, img.height));
        const w = Math.round(img.width * scale);
        const h = Math.round(img.height * scale);
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
        // Update store + auth context so sidebar updates immediately
        updateUser(currentUser.id, { avatarUrl: dataUrl }, currentUser);
        updateCurrentUser({ avatarUrl: dataUrl });
      };
      img.src = reader.result as string;
    };
    reader.readAsDataURL(file);
  };

  const profileAvatar = currentUser?.avatarUrl ? (
    <img
      src={currentUser.avatarUrl}
      alt={currentUser.name}
      className="h-full w-full object-cover"
    />
  ) : (
    currentUser?.avatarInitial
  );

  // The admin "View as…" picker, shared by the full header and the slim
  // compact-mode bar so the two can never offer different lists.
  const viewAsOptions = (
    <>
      <option value="">View as…</option>
      <optgroup label="Reps">
        {users
          .filter((user) => user.role === 'rep' && user.active)
          .map((rep) => (
            <option key={rep.id} value={rep.id}>
              {rep.name}
            </option>
          ))}
      </optgroup>
      {users.some((user) => user.role === 'contractor' && user.active) && (
        <optgroup label="Contractors">
          {users
            .filter((user) => user.role === 'contractor' && user.active)
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
        </optgroup>
      )}
    </>
  );
  const viewAsControl = isAdmin && !viewingAsRepId && (
    <label className="flex items-center gap-2 rounded-full border border-white bg-white px-3 py-2 shadow-sm">
      <Eye className="h-4 w-4 text-[#1B3C6C]" />
      <span className="sr-only">View the portal as a rep or contractor</span>
      <select
        value=""
        onChange={(event) => event.target.value && setViewAs(event.target.value)}
        title="See the portal exactly as a rep or contractor sees it — read-only"
        className="border-0 bg-transparent p-0 text-sm font-semibold text-slate-700 focus:ring-0"
      >
        {viewAsOptions}
      </select>
    </label>
  );

  const railButton =
    'flex h-7 w-7 shrink-0 items-center justify-center rounded-[0.4rem] text-blue-100/70 transition hover:bg-white/10 hover:text-white';

  const compactToggle = isAdmin && !viewingAsRepId ? (
    <button
      type="button"
      onClick={() => setCompactMode(!compactMode)}
      className={cn(
        'flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border px-3 text-sm font-semibold shadow-sm transition',
        compactMode
          ? 'border-[#1B3C6C] bg-[#1B3C6C] py-1.5 text-white hover:bg-[#153158]'
          : 'border-white bg-white py-2 text-slate-700 hover:text-[#1B3C6C]'
      )}
      title={compactMode
        ? 'Back to the full layout'
        : 'Compact window mode: a slim header and an icon-only menu, for stacked or small windows. Saved on this computer only.'}
      aria-pressed={compactMode}
    >
      <Rows3 className="h-4 w-4" />
      {compactMode ? 'Compact on' : 'Compact view'}
    </button>
  ) : null;

  return (
    <div className={cn('portal-app min-h-screen bg-[#eef3f8] text-slate-950', compactMode && 'portal-compact')}>
      <PullToRefresh onRefresh={refetch} />
      {/* Installed desktop app with no title bar: the strip to drag the
          window by. Zero height anywhere else (see .portal-titlebar-drag). */}
      <div
        aria-hidden="true"
        className={cn(
          'portal-titlebar-drag fixed left-0 right-0 top-0 z-[45]',
          showRail ? 'lg:left-[4.5rem]' : 'lg:left-[17.5rem]'
        )}
      />
      <div style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }} className="portal-mobile-header fixed inset-x-0 top-0 z-40 border-b border-white/65 bg-white/88 px-4 pb-3 pt-3 shadow-[0_10px_28px_rgba(15,23,42,0.08)] backdrop-blur-xl lg:hidden">
        <div className="flex items-center justify-between">
          <img src="/logo.png" alt="OntarioReno" className="h-9 w-auto" />
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              className="flex h-10 w-10 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-600 shadow-sm transition hover:text-[#1B3C6C]"
              aria-label="Search"
            >
              <Search className="h-4 w-4" />
            </button>
            <AdminActivityCenter variant="mobile" />
            <label className="relative flex h-10 w-10 cursor-pointer shrink-0 overflow-visible rounded-full">
              <span className="flex h-10 w-10 overflow-hidden rounded-full bg-[#f4c35a] text-[#071525]">
                <span className="flex h-full w-full items-center justify-center text-sm font-black">
                  {profileAvatar}
                </span>
              </span>
              <span className="absolute -bottom-0.5 -right-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-[#1B3C6C] ring-1 ring-white">
                <Camera className="h-2.5 w-2.5 text-white" />
              </span>
              <input
                type="file"
                accept="image/*"
                onChange={handleProfileImageUpload}
                className="hidden"
              />
            </label>
            {/* Push toggle and sign out live in the More sheet on phones: a second
                bell beside the activity bell read as a duplicate, and sign out
                one tap from everything was too easy to hit by accident. */}
          </div>
        </div>
      </div>

      {/* The sidebar is viewport-height and its content is not. On a laptop
          with a shorter window — or any browser carrying a couple of extra
          toolbars — the nav list pushed the profile block off the bottom, and
          with no overflow anywhere it simply could not be reached: Change
          password and Sign out were invisible with no way to scroll to them.
          It went unnoticed because it only appears below roughly 900px of
          viewport height, and not at all on a tall display.

          Fixed by giving the column a real layout: the header and the profile
          block hold their size, and the NAV takes the remaining space and
          scrolls. Sign out is therefore always on screen regardless of window
          height, which is the right trade — a rep can scroll to find a page,
          but should never have to hunt for the way out. */}
      <aside className={cn(
        'fixed inset-y-0 left-0 z-30 hidden w-[17.5rem] flex-col overflow-hidden border-r border-white/70 bg-[#071525] px-5 text-white shadow-[18px_0_42px_rgba(7,21,37,0.12)]',
        showRail ? 'lg:hidden' : 'lg:flex',
        compactMode ? 'py-4' : 'py-6'
      )}>
        <div className="flex h-full min-h-0 flex-col">
          <div className="shrink-0">
            <div className="flex items-center justify-between gap-2 px-1 pt-1">
              <img src="/logo-sidebar.png" alt="OntarioReno" className={cn('w-auto', compactMode ? 'h-9' : 'h-11')} />
              {compactMode && (
                <button
                  type="button"
                  onClick={() => setRailExpanded(false)}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[0.5rem] text-blue-100/70 transition hover:bg-white/10 hover:text-white"
                  title="Collapse the menu"
                  aria-label="Collapse the menu"
                >
                  <PanelLeftClose className="h-4.5 w-4.5" />
                </button>
              )}
            </div>
            <div className={cn('mt-8 rounded-[0.5rem] border border-white/10 bg-white/[0.06] p-4', compactMode && 'hidden')}>
              <p className="text-xs font-semibold uppercase tracking-[0.18em] text-blue-100/70">
                Broker Portal
              </p>
              <h1 className="mt-2 text-xl font-bold tracking-[-0.01em]">
                Sales command center
              </h1>
            </div>
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              className="mt-4 flex w-full items-center gap-2 rounded-[0.5rem] border border-white/10 bg-white/[0.06] px-3.5 py-2.5 text-sm font-semibold text-blue-100/70 transition hover:bg-white/[0.1]"
            >
              <Search className="h-4 w-4" />
              <span className="flex-1 text-left">Search…</span>
              <span className="rounded border border-white/15 px-1.5 py-0.5 text-[0.6rem] font-bold text-blue-100/60">⌘K</span>
            </button>
          </div>

          {/* min-h-0 is required: without it a flex child refuses to shrink
              below its content and the overflow never engages. */}
          <nav className={cn('min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-1', compactMode ? 'mt-4' : 'mt-7')}>
            {visibleNavItems.map((item) => (
              <NavLink
                key={item.href}
                to={item.href}
                className={({ isActive }) =>
                  cn(
                    'flex items-center gap-3 rounded-[0.5rem] px-3.5 py-3 text-sm font-semibold transition',
                    isActive
                      ? 'bg-white text-[#102b4c] shadow-[0_14px_26px_rgba(0,0,0,0.14)]'
                      : 'text-blue-50/82 hover:bg-white/10 hover:text-white'
                  )
                }
              >
                <item.icon className="h-4.5 w-4.5" />
                {item.label}
              </NavLink>
            ))}
          </nav>

          <div className="mt-4 shrink-0 rounded-[0.5rem] border border-white/10 bg-white/[0.06] p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 overflow-hidden rounded-full bg-[#f4c35a] text-sm font-black text-[#071525]">
                <div className="flex h-full w-full items-center justify-center">
                  {profileAvatar}
                </div>
              </div>
              <div>
                <p className="text-sm font-bold">{currentUser?.name}</p>
                <p className="text-xs font-medium text-blue-100/70">
                  {currentUser?.role === 'admin' ? 'Admin' : currentUser?.role === 'contractor' ? 'Contractor partner' : 'Sales Rep'}
                </p>
              </div>
            </div>
            <label className="mt-4 flex w-full cursor-pointer items-center justify-center gap-2 rounded-[0.5rem] border border-white/12 bg-white/8 px-3 py-2.5 text-sm font-semibold text-white transition hover:bg-white/14">
              <Camera className="h-4 w-4" />
              Upload profile image
              <input
                type="file"
                accept="image/*"
                onChange={handleProfileImageUpload}
                className="hidden"
              />
            </label>
            <button
              type="button"
              onClick={() => setIsPasswordPanelOpen(true)}
              className="mt-2 flex w-full items-center justify-center rounded-[0.5rem] border border-white/12 bg-white/8 px-3 py-2.5 text-sm font-semibold text-white transition hover:bg-white/14"
            >
              Change password
            </button>
            <button
              type="button"
              onClick={handleLogout}
              className="mt-2 flex w-full items-center justify-center gap-2 rounded-[0.5rem] border border-red-400/30 bg-red-500/10 px-3 py-2.5 text-sm font-semibold text-red-200 transition hover:bg-red-500/20"
            >
              <LogOut className="h-4 w-4" />
              Sign out
            </button>
          </div>
        </div>
      </aside>

      {/* Compact window mode: the sidebar as a 4rem icon rail. Every section
          the full sidebar lists is here (same visibleNavItems), just without
          labels; the expand button brings the full one back. */}
      {showRail && (
        <aside className="fixed inset-y-0 left-0 z-30 hidden w-[4.5rem] flex-col items-center border-r border-white/70 bg-[#071525] py-2.5 text-white shadow-[18px_0_42px_rgba(7,21,37,0.12)] lg:flex">
          {/* Height is the scarce thing in a stacked window, so the controls
              pair up two to a row and every section fits a ~600px window
              without scrolling. The nav still scrolls (visibly) below that. */}
          <div className="flex shrink-0 gap-1">
            <button
              type="button"
              onClick={() => setRailExpanded(true)}
              className={railButton}
              title="Expand the menu (profile, password)"
              aria-label="Expand the menu"
            >
              <PanelLeftOpen className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              className={railButton}
              title="Search (Ctrl+K)"
              aria-label="Search"
            >
              <Search className="h-4 w-4" />
            </button>
          </div>
          <nav className="mt-2 flex min-h-0 w-full flex-1 flex-col items-center gap-0.5 overflow-y-auto border-t border-white/10 pt-2 [scrollbar-color:rgba(255,255,255,0.25)_transparent] [scrollbar-width:thin]">
            {visibleNavItems.map((item) => {
              const showBadge = item.href === '/portal/appointments' && needsAttentionCount > 0;
              return (
                <NavLink
                  key={item.href}
                  to={item.href}
                  title={item.label}
                  aria-label={item.label}
                  className={({ isActive }) =>
                    cn(
                      'relative flex h-[2.125rem] w-10 shrink-0 items-center justify-center rounded-[0.5rem] transition',
                      isActive
                        ? 'bg-white text-[#102b4c] shadow-[0_10px_20px_rgba(0,0,0,0.18)]'
                        : 'text-blue-50/75 hover:bg-white/10 hover:text-white'
                    )
                  }
                >
                  <item.icon className="h-4.5 w-4.5" />
                  {showBadge && (
                    <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500 px-0.5 text-[0.5rem] font-black text-white ring-1 ring-[#071525]">
                      {needsAttentionCount > 9 ? '9+' : needsAttentionCount}
                    </span>
                  )}
                </NavLink>
              );
            })}
          </nav>
          {/* The header's controls live here while the rail is up, so the
              page itself starts at the very top of a short window. */}
          <div className="mt-2 flex shrink-0 flex-col items-center gap-1.5 border-t border-white/10 pt-2">
            {isAdmin && !viewingAsRepId && (
              <div className="flex gap-1">
                <label
                  className={cn(railButton, 'relative cursor-pointer')}
                  title="View as a rep or contractor (read-only)"
                >
                  <Eye className="h-4 w-4" />
                  <select
                    value=""
                    onChange={(event) => event.target.value && setViewAs(event.target.value)}
                    aria-label="View the portal as a rep or contractor"
                    className="absolute inset-0 cursor-pointer opacity-0"
                  >
                    {viewAsOptions}
                  </select>
                </label>
                <button
                  type="button"
                  onClick={() => setCompactMode(false)}
                  className={cn(railButton, 'bg-white/10 text-white hover:bg-white/20')}
                  title="Compact view is on. Click for the full layout."
                  aria-label="Turn off compact view"
                >
                  <Rows3 className="h-4 w-4" />
                </button>
              </div>
            )}
            <div className="flex items-center gap-1">
              <AdminActivityCenter variant="desktop" />
              <button
                type="button"
                onClick={handleLogout}
                className={cn(railButton, 'text-red-200/80 hover:bg-red-500/20 hover:text-red-100')}
                title="Sign out"
                aria-label="Sign out"
              >
                <LogOut className="h-4 w-4" />
              </button>
            </div>
          </div>
        </aside>
      )}

      <main
        style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 5rem)' }}
        className={cn(
          'min-h-screen px-4 pb-24 sm:px-6 lg:pb-10',
          compactMode
            ? cn('lg:px-4 lg:!pt-3 xl:px-5', showRail ? 'lg:ml-[4.5rem]' : 'lg:ml-[17.5rem]')
            : 'lg:ml-[17.5rem] lg:px-8 lg:pt-8 xl:px-10 2xl:px-12'
        )}
      >
        {/* Full-width content with comfortable gutters — consistent across every
            page so navigation never jumps. */}
        <div className="w-full">
          {loadError && (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-[0.6rem] border border-red-300 bg-red-50 px-4 py-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-5 w-5 shrink-0 text-red-600" />
                <p className="text-sm font-bold text-red-800">
                  Some data couldn&rsquo;t be loaded. Your records are safe — this is a temporary loading problem, not data loss.
                </p>
              </div>
              <button
                type="button"
                onClick={() => refetch()}
                className="rounded-[0.5rem] bg-red-600 px-3 py-2 text-sm font-bold text-white transition hover:bg-red-700"
              >
                Retry
              </button>
            </div>
          )}
          {/* ── Viewing as a rep ──────────────────────────────────────────
              Loud on purpose. The entire portal is showing someone else's
              data, and the one genuinely dangerous outcome here is forgetting
              that and reading a rep's empty column as your own. Writes are
              refused by the server while this is up, not merely hidden. */}
          {viewingAsRepId && (
            <div className="mb-4 flex flex-wrap items-center gap-3 rounded-[0.5rem] border-2 border-amber-300 bg-amber-50 px-4 py-3">
              <Eye className="h-4 w-4 shrink-0 text-amber-700" />
              <p className="min-w-0 flex-1 text-sm font-black text-amber-900">
                Viewing as {currentUser?.name ?? 'a rep'} — this is their view, read-only.
                <span className="ml-1 font-semibold text-amber-800">
                  Nothing you click can change anything.
                </span>
              </p>
              <button
                type="button"
                onClick={() => setViewAs(null)}
                className="shrink-0 rounded-[0.4rem] bg-amber-700 px-3 py-1.5 text-xs font-black text-white transition hover:bg-amber-800"
              >
                {isContractor ? 'Exit contractor view' : 'Exit rep view'}
              </button>
            </div>
          )}
          {/* The contractor pays the 45-day balances; when one is due it is
              said loudly, on every page of their portal. */}
          {isContractor && <ContractorPaymentAlert />}
          {compactMode && !showRail && (
            <div className="mb-2 hidden items-center justify-end gap-2 lg:flex [&_label]:py-1.5">
              {viewAsControl}
              <AdminActivityCenter variant="desktop" />
              {compactToggle}
            </div>
          )}
          <div className={cn('mb-6 hidden items-center justify-between', !compactMode && 'lg:flex')}>
            <div>
              <p className="text-sm font-semibold uppercase tracking-[0.16em] text-[#32639b]">
                Private access
              </p>
              <h2 className="mt-1 text-2xl font-black tracking-[-0.02em] text-slate-950">
                OntarioReno Broker Portal
              </h2>
            </div>
            <div className="flex items-center gap-3">
              {/* Admin-only, and only when not already viewing — the banner
                  above owns the exit. */}
              {viewAsControl}
              {!compactMode && <AdminActivityCenter variant="desktop" />}
              {!compactMode && compactToggle}
              <div className="flex items-center gap-2 rounded-full border border-white bg-white px-4 py-2 shadow-sm">
                <BarChart3 className="h-4 w-4 text-[#1B3C6C]" />
                <span className="text-sm font-semibold text-slate-700">
                  Broker Portal Beta
                </span>
              </div>
            </div>
          </div>
          {/* Keyed by route so each page fades in rather than snapping. The
              four Performance tabs are one page (PortalAnalytics) on four
              URLs — they share a key so switching tabs does not remount it. */}
          <div
            key={
              ['/portal/performance', '/portal/sales-tracker', '/portal/leaderboard', '/portal/commissions'].includes(location.pathname)
                ? 'analytics'
                : location.pathname
            }
            className="portal-page"
          >
            <Outlet />
          </div>
        </div>
      </main>

      <nav className="fixed inset-x-0 bottom-0 z-40 border-t border-slate-200/80 bg-white/94 px-2 pb-[calc(env(safe-area-inset-bottom,0px)+0.45rem)] pt-2 shadow-[0_-12px_28px_rgba(15,23,42,0.08)] backdrop-blur-xl lg:hidden">
        <div className="mx-auto grid max-w-lg grid-cols-5 gap-1">
          {mobilePrimaryItems.map((item) => {
            const showBadge = item.href === '/portal/appointments' && needsAttentionCount > 0;
            return (
              <NavLink
                key={item.href}
                to={item.href}
                onClick={() => setIsMoreMenuOpen(false)}
                className={({ isActive }) =>
                  cn(
                    'relative flex min-h-14 flex-col items-center justify-center gap-1 rounded-[0.5rem] px-0.5 text-[0.63rem] font-bold leading-none transition sm:text-[0.68rem]',
                    isActive
                      ? 'bg-[#e8f1fb] text-[#1B3C6C]'
                      : 'text-slate-500 hover:bg-slate-50 hover:text-[#1B3C6C]'
                  )
                }
              >
                <span className="relative">
                  <item.icon className="h-4.5 w-4.5" />
                  {showBadge && (
                    <span className="absolute -right-1.5 -top-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-red-500 text-[0.5rem] font-black text-white ring-1 ring-white">
                      {needsAttentionCount > 9 ? '9+' : needsAttentionCount}
                    </span>
                  )}
                </span>
                <span>{item.mobileLabel ?? item.label}</span>
              </NavLink>
            );
          })}
          <button
            type="button"
            onClick={() => setIsMoreMenuOpen((current) => !current)}
            className={cn(
              'flex min-h-14 flex-col items-center justify-center gap-1 rounded-[0.5rem] px-0.5 text-[0.63rem] font-bold leading-none transition sm:text-[0.68rem]',
              isMoreRouteActive || isMoreMenuOpen
                ? 'bg-[#e8f1fb] text-[#1B3C6C]'
                : 'text-slate-500 hover:bg-slate-50 hover:text-[#1B3C6C]'
            )}
            aria-expanded={isMoreMenuOpen}
            aria-controls="portal-mobile-more-menu"
          >
            <MoreHorizontal className="h-4.5 w-4.5" />
            <span>More</span>
          </button>
        </div>
      </nav>

      {isMoreMenuOpen && (
        <>
          <button
            type="button"
            className="fixed inset-0 z-30 h-full w-full bg-slate-950/30 backdrop-blur-[2px] lg:hidden"
            onClick={() => setIsMoreMenuOpen(false)}
            aria-label="Close more navigation"
          />
          <div
            id="portal-mobile-more-menu"
            className="fixed inset-x-3 bottom-[calc(env(safe-area-inset-bottom,0px)+5.35rem)] z-50 mx-auto max-w-lg overflow-hidden rounded-[0.5rem] border border-slate-200 bg-white shadow-[0_24px_70px_rgba(15,23,42,0.24)] lg:hidden"
          >
            <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
              <div>
                <p className="text-xs font-bold uppercase tracking-[0.14em] text-[#32639b]">
                  More
                </p>
                <p className="text-sm font-black text-slate-950">
                  Portal sections
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsMoreMenuOpen(false)}
                className="flex h-9 w-9 items-center justify-center rounded-full border border-slate-200 text-slate-500 transition hover:bg-slate-50"
                aria-label="Close more menu"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="grid max-h-[min(60vh,32rem)] gap-1 overflow-y-auto p-2">
              {mobileMoreItems.map((item) => (
                <NavLink
                  key={item.href}
                  to={item.href}
                  onClick={() => setIsMoreMenuOpen(false)}
                  className={({ isActive }) =>
                    cn(
                      'flex items-center gap-3 rounded-[0.5rem] px-3.5 py-3.5 text-sm font-bold transition',
                      isActive
                        ? 'bg-[#e8f1fb] text-[#1B3C6C]'
                        : 'text-slate-600 hover:bg-slate-50 hover:text-[#1B3C6C]'
                    )
                  }
                >
                  <span className="flex h-9 w-9 items-center justify-center rounded-[0.5rem] bg-slate-100 text-[#1B3C6C]">
                    <item.icon className="h-4.5 w-4.5" />
                  </span>
                  <span>{item.label}</span>
                </NavLink>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-2 border-t border-slate-100 p-2">
              <button
                type="button"
                onClick={handleTogglePush}
                disabled={pushState === 'registering' || pushState === 'denied' || pushState === 'unsupported'}
                className={cn(
                  'flex items-center justify-center gap-2 rounded-[0.5rem] border px-3 py-3 text-sm font-bold transition',
                  pushState === 'granted'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                    : pushState === 'denied' || pushState === 'unsupported'
                    ? 'cursor-not-allowed border-slate-200 bg-slate-50 text-slate-400'
                    : 'border-slate-200 bg-white text-slate-600'
                )}
              >
                {pushState === 'granted' ? <Bell className="h-4 w-4" /> : <BellOff className="h-4 w-4" />}
                {pushState === 'granted'
                  ? 'Alerts on'
                  : pushState === 'denied'
                  ? 'Alerts blocked'
                  : pushState === 'unsupported'
                  ? 'Add to Home Screen'
                  : pushState === 'registering'
                  ? 'Turning on…'
                  : 'Turn on alerts'}
              </button>
              <button
                type="button"
                onClick={handleLogout}
                className="flex items-center justify-center gap-2 rounded-[0.5rem] border border-slate-200 bg-white px-3 py-3 text-sm font-bold text-slate-600 transition hover:text-red-700"
              >
                <LogOut className="h-4 w-4" />
                Sign out
              </button>
            </div>
          </div>
        </>
      )}

      {isPasswordPanelOpen && (
        <div className="fixed inset-0 z-[100] bg-slate-950/45 p-0 backdrop-blur-sm sm:p-5">
          <div className="ml-auto flex h-full w-full max-w-md flex-col overflow-hidden bg-white shadow-[0_24px_80px_rgba(15,23,42,0.25)] sm:rounded-[0.5rem]">
            <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-5 pb-5" style={{ paddingTop: 'max(1.25rem, calc(1.25rem + env(safe-area-inset-top, 0px)))' }}>
              <div>
                <p className="text-xs font-bold uppercase tracking-[0.16em] text-[#32639b]">
                  Profile Security
                </p>
                <h2 className="mt-2 text-2xl font-black tracking-[-0.02em]">
                  Change password
                </h2>
              </div>
              <button
                type="button"
                onClick={closePasswordPanel}
                className="flex h-10 w-10 items-center justify-center rounded-full border border-slate-200 text-slate-500 transition hover:bg-slate-50"
                aria-label="Close password panel"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handlePasswordChange} className="grid gap-4 p-5">
              <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                Current Password
                <input
                  type="password"
                  value={passwordForm.currentPassword}
                  onChange={(event) =>
                    setPasswordForm((current) => ({
                      ...current,
                      currentPassword: event.target.value,
                    }))
                  }
                  autoComplete="current-password"
                  required
                />
              </label>
              <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                New Password
                <input
                  type="password"
                  minLength={8}
                  value={passwordForm.newPassword}
                  onChange={(event) =>
                    setPasswordForm((current) => ({
                      ...current,
                      newPassword: event.target.value,
                    }))
                  }
                  autoComplete="new-password"
                  required
                />
              </label>
              <label className="grid gap-1.5 text-sm font-bold text-slate-700">
                Confirm New Password
                <input
                  type="password"
                  minLength={8}
                  value={passwordForm.confirmPassword}
                  onChange={(event) =>
                    setPasswordForm((current) => ({
                      ...current,
                      confirmPassword: event.target.value,
                    }))
                  }
                  autoComplete="new-password"
                  required
                />
              </label>
              {passwordMessage && (
                <p className={`rounded-[0.5rem] border px-3 py-2 text-sm font-bold ${
                  passwordStatus === 'success'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                    : 'border-red-200 bg-red-50 text-red-700'
                }`}>
                  {passwordMessage}
                </p>
              )}
              <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
                <button
                  type="button"
                  onClick={closePasswordPanel}
                  className="rounded-[0.5rem] border border-slate-300 px-4 py-3 text-sm font-bold text-slate-700 transition hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-[0.5rem] bg-[#1B3C6C] px-4 py-3 text-sm font-bold text-white transition hover:bg-[#153158]"
                >
                  Save Password
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <GlobalSearch open={searchOpen} onClose={() => setSearchOpen(false)} />
      <Toaster />
    </div>
  );
}

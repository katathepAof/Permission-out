(() => {
  'use strict';

  const cfg = window.APP_CONFIG || {};
  const cloudEnabled = Boolean(cfg.supabaseUrl && cfg.supabaseAnonKey && window.supabase?.createClient);
  const client = cloudEnabled
    ? window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
      auth: {
        persistSession: true,
        storage: window.sessionStorage,
        autoRefreshToken: true,
        detectSessionInUrl: true
      }
    })
    : null;
  const COMMENT_NOTIFICATIONS_KEY = 'permission-out.mod2.comments.lastSeenAt';
  const MAP_FOCUS_KEY = 'permission-out.mod2.mapFocus';
  const PROJECTS_KEY = 'permission-out.projects.v2';
  const EPOCH_SIGNAL_KEY = 'permission-out:auth-epoch-signal';
  let modalDirty = false;
  const trustedState = { authEpoch: 0, profileRef: null };
  let sessionVerificationGeneration = 0;
  let sessionVerificationWaiter = Promise.resolve(Object.freeze({ verified: true, superseded: false }));
  let resolveSessionVerification = () => {};
  let modalOwner = null;
  let modalGeneration = 0;
  let filterRenderTimer = 0;
  let areaOptionsSignature = '';
  let siteSaveInFlight = false;
  let siteSaveUnknown = false;
  let siteSaveGeneration = 0;
  let siteSaveRequest = 0;
  let activeSiteSaveRequest = 0;
  let drawerReturnFocus = null;
  let routeReturnFocus = null;
  let siteReturnFocus = null;
  const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const prefersReducedMotion = () => reducedMotionQuery.matches;
  const esc = window.permissionOutEscape || (() => {
    const handled = Symbol('permissionOutEscape');
    const rank = { auth: 100, dialog: 90, drawer: 80, popover: 75, panel: 70, map: 60 };
    const visible = selector => Boolean(document.querySelector(selector));
    const activeRank = () => {
      if (visible('[data-auth-gate]:not([hidden]), #authGate:not([hidden])')) return rank.auth;
      if (visible('.app-backdrop.is-open, #modalBackdrop:not([hidden])')) return rank.dialog;
      if (visible('.dataset-drawer-backdrop.is-open, #routeDetailDrawer:not([hidden]), #mod1RouteDetailDrawer:not([hidden]), #siteDetailDrawer:not([hidden])')) return rank.drawer;
      if (visible('[aria-expanded="true"][aria-haspopup], .filter-area-panel:not([hidden]), [role="listbox"]:not([hidden])')) return rank.popover;
      if (document.body.dataset.floatingPanel || document.body.classList.contains('mod1-map-tools-open')) return rank.panel;
      if (document.body.classList.contains('mod2-map-focus') || document.body.classList.contains('mod1-map-focus')) return rank.map;
      return 0;
    };
    const api = {
      claim(event, layer) {
        if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || event[handled]) return false;
        if (activeRank() > (rank[layer] || 0)) return false;
        event[handled] = layer;
        event.preventDefault();
        event.stopPropagation();
        return true;
      }
    };
    document.addEventListener('keydown', event => {
      if (visible('[data-auth-gate]:not([hidden]), #authGate:not([hidden])')) api.claim(event, 'auth');
    }, true);
    window.permissionOutEscape = api;
    return api;
  })();

  function clearUiStorage(reason) {
    invalidateSearchIndex();
    const cleared = [];
    for (const storage of [window.localStorage, window.sessionStorage]) {
      try {
        for (let index = storage.length - 1; index >= 0; index -= 1) {
          const key = storage.key(index);
          if (key && (key.startsWith('permission-out.') || key.startsWith('permission-out:')) && key !== PROJECTS_KEY) {
            storage.removeItem(key);
            cleared.push(key);
          }
        }
      } catch { /* storage may be unavailable */ }
    }
    console.info('[permission-out] cleared UI storage', { reason, cleared, preserved: PROJECTS_KEY });
    return cleared;
  }

  let crossTabValidationPromise = null;
  let crossTabValidationGeneration = 0;
  let verificationFailureNotified = false;
  const sleep = ms => new Promise(resolve => window.setTimeout(resolve, ms));
  function notifyVerificationFailure() {
    if (verificationFailureNotified) return;
    verificationFailureNotified = true;
    toast('ตรวจสอบเซสชันไม่สำเร็จ ลองใหม่อีกครั้ง', 'error');
  }
  async function getSessionWithRetry() {
    try {
      const result = await client.auth.getSession();
      if (result.error) throw result.error;
      return result;
    } catch (error) {
      await sleep(600);
      const result = await client.auth.getSession();
      if (result.error) throw result.error;
      return result;
    }
  }
  async function revalidateAfterCrossTab() {
    if (!client) return false;
    if (crossTabValidationPromise) return crossTabValidationPromise;
    const generation = ++crossTabValidationGeneration;
    crossTabValidationPromise = (async () => {
      const { data } = await getSessionWithRetry();
      if (generation !== crossTabValidationGeneration) return false;
      if (!data.session) { showAuth('session_expired'); return false; }
      const verified = await applySession(data.session, { showGate: false, reloadData: false });
      if (verified) verificationFailureNotified = false;
      return verified;
    })().catch(error => {
      notifyVerificationFailure();
      return false;
    }).finally(() => { crossTabValidationPromise = null; });
    return crossTabValidationPromise;
  }

  function installCrossTabInvalidation() {
    window.addEventListener('storage', event => {
      if (event.key === EPOCH_SIGNAL_KEY && event.newValue) revalidateAfterCrossTab().catch(() => {});
    });
    if ('BroadcastChannel' in window) {
      const channel = new BroadcastChannel('permission-out-auth');
      channel.addEventListener('message', event => {
        if (event.data && typeof event.data.epoch === 'string') revalidateAfterCrossTab().catch(() => {});
      });
    }
    const revalidate = () => revalidateAfterCrossTab().catch(() => {});
    window.addEventListener('focus', revalidate);
    window.addEventListener('pageshow', event => { if (event.persisted) revalidate(); });
  }

  function broadcastEpochSignal() {
    const epoch = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
    try { window.localStorage.setItem(EPOCH_SIGNAL_KEY, epoch); } catch { /* storage may be unavailable */ }
    if ('BroadcastChannel' in window) {
      const channel = new BroadcastChannel('permission-out-auth');
      channel.postMessage({ epoch });
      channel.close();
    }
  }

  const state = {
    user: null,
    profile: null,
    sites: [],
    filtered: [],
    mapSites: [],
    searchActive: false,
    viewMode: 'overview',
    loaded: false,
    loading: false,
    loadRequestId: '',
    loadRevision: 0,
    cluster: true,
    density: false,
    notifications: [],
    routeArea: '',
    routeRequest: 0,
    searchComposing: false,
    searchSuggestions: [],
    searchIndex: null,
    searchIndexSites: null,
    searchIndexRevision: 0,
    filterOptionsCache: new Map(),
    commentLastSeenAt: localStorage.getItem(COMMENT_NOTIFICATIONS_KEY) || ''
  };
  // Restore contract is view mode, filters and search only; suggestions/drafts are intentionally ephemeral.
  const documentRestore = { restored: false, viewMode: null, search: '', filters: null };

  function loadRequestId() {
    return ++state.loadRevision;
  }

  const GRADE_COLORS = {
    DC: '#7c3aed',
    EMX: '#4f46e5',
    Cityring: '#136fa5',
    Access: '#16866f',
    'In Building': '#d07813',
    LongHual: '#db5e45',
    Provincial: '#2f8fbe',
    Customer: '#b64378',
    'ROW LL': '#64748b',
    'Trunk IP RAN': '#0e7490',
    'Trunk IP RAN+Access': '#0f766e',
    'Interconnect(Access)': '#9a5b13'
  };
  const MOD1_ROUTE_COLORS = {
    maxi: {
      network: '#20d6c7',
      'ready-access': '#4f8cff',
      customer: '#d95cff'
    },
    rd03: {
      network: '#ff9f43',
      'ready-access': '#f5d547',
      customer: '#ff5576'
    }
  };
  const MOD1_SELECTED_ROUTE_STYLE = Object.freeze({ color: '#facc15', weight: 8, opacity: 1 });
  let selectedMod1Route = null;

  function selectMod1Route(route) {
    if (selectedMod1Route?.route !== route) {
      if (selectedMod1Route?.route?._map) selectedMod1Route.route.setStyle(selectedMod1Route.style);
      selectedMod1Route = { route, style: {
        color: route.options.color, weight: route.options.weight, opacity: route.options.opacity
      } };
    }
    route.setStyle(MOD1_SELECTED_ROUTE_STYLE);
    route.bringToFront?.();
  }

  function clearSelectedMod1Route() {
    if (selectedMod1Route?.route?._map) selectedMod1Route.route.setStyle(selectedMod1Route.style);
    selectedMod1Route = null;
  }

  function closeMod1RouteDetail({ restoreFocus = false } = {}) {
    if (elements.mod1RouteDetailDrawer && !elements.mod1RouteDetailDrawer.hidden) {
      elements.mod1RouteDetailDrawer.hidden = true;
      elements.mod1RouteDetailContent.replaceChildren();
    }
    clearSelectedMod1Route();
    if (restoreFocus) {
      const trigger = routeReturnFocus;
      routeReturnFocus = null;
      if (trigger && trigger.isConnected && !trigger.hidden) trigger.focus();
      else elements.mapSiteSearch?.focus();
    }
  }

  function showMod1RouteDetail(route, content) {
    if (!elements.mod1RouteDetailDrawer || !elements.mod1RouteDetailContent) return;
    routeReturnFocus = document.activeElement;
    map.closePopup();
    closeSiteDetail();
    selectMod1Route(route);
    elements.mod1RouteDetailContent.innerHTML = content;
    elements.mod1RouteDetailDrawer.hidden = false;
    elements.mod1RouteDetailContent.scrollTop = 0;
  }
  const MODULES = [
    { key: 'mod1', label: 'MOD 1', detail: 'PEA / UFM route intelligence' },
    { key: 'mod2', label: 'MOD 2', detail: 'Site Facility & Design' }
  ];

  const elements = {
    accountBtn: document.getElementById('accountBtn'),
    accountLabel: document.getElementById('accountLabel'),
    accountMeta: document.getElementById('accountMeta'),
    userInitial: document.getElementById('userInitial'),
    datasetStatus: document.getElementById('datasetStatus'),
    mapSiteSearch: document.getElementById('mapSiteSearch'),
    clearMapSearch: document.getElementById('clearMapSearch'),
    mapSearchCount: document.getElementById('mapSearchCount'),
    mapSearchSuggestions: document.getElementById('mapSearchSuggestions'),
    mapContextStatus: document.getElementById('mapContextStatus'),
    mapFilterBar: document.getElementById('mapFilterBar'),
    activeFilterChips: document.getElementById('activeFilterChips'),
    clearMapFilters: document.getElementById('clearMapFilters'),
    mapEmptyState: document.getElementById('mapEmptyState'),
    emptyResetFilters: document.getElementById('emptyResetFilters'),
    resetFilters: document.getElementById('resetFilters'),
    reloadBtn: document.getElementById('reloadBtn'),
    metricSites: document.getElementById('metricSites'),
    metricCustomers: document.getElementById('metricCustomers'),
    metricNodes: document.getElementById('metricNodes'),
    metricOwners: document.getElementById('metricOwners'),
    mapLoading: document.getElementById('mapLoading'),
    loadingDetail: document.getElementById('loadingDetail'),
    mapLegend: document.getElementById('mapLegend'),
    mapLegendToggle: document.getElementById('mapLegendToggle'),
    mapLegendPanel: document.getElementById('mapLegendPanel'),
    mapLegendItems: document.getElementById('mapLegendItems'),
    mapLegendPreview: document.getElementById('mapLegendPreview'),
    mapLegendCount: document.getElementById('mapLegendCount'),
    mapLegendSummary: document.getElementById('mapLegendSummary'),
    overviewBtn: document.getElementById('overviewBtn'),
    clusterBtn: document.getElementById('clusterBtn'),
    heatBtn: document.getElementById('heatBtn'),
    fitBtn: document.getElementById('fitBtn'),
    mapFocusToggle: document.getElementById('mapFocusToggle'),
    mapOutputMenu: document.getElementById('mapOutputMenu'),
    mapOutputToggle: document.getElementById('mapOutputToggle'),
    mapOutputPanel: document.getElementById('mapOutputPanel'),
    opexReportBtn: document.getElementById('opexReportBtn'),
    sidebarToggle: document.getElementById('sidebarToggle'),
    workspace: document.querySelector('.mod2-workspace'),
    exportBtn: document.getElementById('exportBtn'),
    modalBackdrop: document.getElementById('modalBackdrop'),
    modalTitle: document.getElementById('modalTitle'),
    modalSubtitle: document.getElementById('modalSubtitle'),
    modalBody: document.getElementById('modalBody'),
    modalClose: document.getElementById('modalClose'),
    mod1RouteDetailDrawer: document.getElementById('mod1RouteDetailDrawer'),
    mod1RouteDetailContent: document.getElementById('mod1RouteDetailContent'),
    mod1RouteDetailClose: document.getElementById('mod1RouteDetailClose'),
    siteDetailDrawer: document.getElementById('siteDetailDrawer'),
    siteDetailContent: document.getElementById('siteDetailContent'),
    siteDetailClose: document.getElementById('siteDetailClose'),
    toastRegion: document.getElementById('toastRegion')
  };
  elements.thailandOverviewHud = document.getElementById('thailandOverviewHud');
  elements.overviewScopeLabel = document.getElementById('overviewScopeLabel');
  elements.overviewSiteCount = document.getElementById('overviewSiteCount');
  elements.overviewProvinceCount = document.getElementById('overviewProvinceCount');
  elements.overviewCustomerCount = document.getElementById('overviewCustomerCount');
  elements.commentNotifications = document.getElementById('commentNotifications');
  elements.commentNotificationBtn = document.getElementById('commentNotificationBtn');
  elements.commentNotificationCount = document.getElementById('commentNotificationCount');
  elements.commentNotificationPanel = document.getElementById('commentNotificationPanel');
  elements.commentNotificationList = document.getElementById('commentNotificationList');
  elements.commentNotificationRefresh = document.getElementById('commentNotificationRefresh');
  elements.mod1RouteFilters = document.getElementById('mod1RouteFilters');
  elements.showMaxiRoutes = document.getElementById('showMaxiRoutes');
  elements.showRd03Routes = document.getElementById('showRd03Routes');
  elements.mod1RouteStatus = document.getElementById('mod1RouteStatus');
  elements.retryLoadBtn = document.getElementById('retryLoadBtn');
  elements.filterAreaToggle = document.getElementById('filterAreaToggle');
  elements.filterAreaPanel = document.getElementById('filterAreaPanel');
  elements.filterAreaOptions = document.getElementById('filterAreaOptions');
  elements.clearAreaFilter = document.getElementById('clearAreaFilter');

  const filterElements = {
    regional: document.getElementById('filterRegional'),
    area: document.getElementById('filterArea'),
    province: document.getElementById('filterProvince'),
    grade: document.getElementById('filterGrade'),
    type: document.getElementById('filterType'),
    owner: document.getElementById('filterOwner')
  };
  const FILTER_CASCADE_ORDER = Object.keys(filterElements);
  const THAILAND_BOUNDS = L.latLngBounds([5.4, 97.2], [20.7, 105.7]);

  const map = L.map('mod2Map', { zoomControl: true, preferCanvas: true }).setView([13.2, 101.2], 6);
  map.createPane('mod1RoutePane');
  map.getPane('mod1RoutePane').style.zIndex = '450';
  const fallbackMapUrl = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
  const lightMapUrl = fallbackMapUrl;
  const darkMapUrl = fallbackMapUrl;
  let usingFallbackMap = false;
  let tileErrors = 0;
  let tileLoaded = false;
  const useFallbackMap = () => {
    if (usingFallbackMap) return;
    usingFallbackMap = true;
    baseMapLayer.setUrl(fallbackMapUrl);
  };
  const baseMapLayer = L.tileLayer(document.documentElement.dataset.theme === 'dark' ? darkMapUrl : lightMapUrl, {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors',
    crossOrigin: true
  })
    .on('tileload', () => { tileLoaded = true; tileErrors = 0; })
    .on('tileerror', () => { tileErrors += 1; if (tileErrors >= 3) useFallbackMap(); })
    .addTo(map);
  window.setTimeout(() => { if (!tileLoaded) useFallbackMap(); }, 2600);
  window.addEventListener('permission-theme-change', event => {
    if (!usingFallbackMap) baseMapLayer.setUrl(event.detail.theme === 'dark' ? darkMapUrl : lightMapUrl);
  });
  const siteLayer = L.layerGroup().addTo(map);
  const overviewHexLayer = L.layerGroup().addTo(map);
  const mod1RouteLayers = {
    maxi: L.layerGroup().addTo(map),
    rd03: L.layerGroup().addTo(map)
  };
  const mod1CatalogCache = new Map();
  const mod1DatasetCache = new Map();
  let searchTimer = 0;
  let notificationTimer = 0;
  let mapRenderFrame = 0;
  let markerGeneration = 0;
  let mapAutoFocusFrame = 0;
  let mapFocusInProgress = false;
  const markerIconCache = new Map();
  const mapCard = document.querySelector('.map-card');
  const mapRenderer = L.canvas({ padding: .35 });
  const mod1RouteRenderer = L.canvas({ pane: 'mod1RoutePane', padding: .25, tolerance: 10 });

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, character => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    })[character]);
  }

  function toast(message, type = '', actionLabel = '', action = null) {
    const item = document.createElement('div');
    item.className = `mod2-toast${type ? ` is-${type}` : ''}`;
    item.textContent = message;
    if (actionLabel && typeof action === 'function') {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = actionLabel;
      button.addEventListener('click', action, { once: true });
      item.appendChild(button);
    }
    elements.toastRegion.appendChild(item);
    window.setTimeout(() => item.remove(), 4200);
  }

  function modulePermissions(profile = state.profile) {
    const role = profile?.role || 'user';
    const hasFullAccess = role === 'admin' || role === 'super_user';
    const source = profile?.permissions || {};
    return Object.fromEntries(MODULES.map(module => {
      const permission = source[module.key] || {};
      return [module.key, {
        view: hasFullAccess || permission.view !== false,
        update: hasFullAccess || (permission.view !== false && permission.update === true)
      }];
    }));
  }

  function canAccessModule(moduleKey, action = 'view') {
    return modulePermissions()[moduleKey]?.[action] === true;
  }

  function canUpdateMod2() {
    return modulePermissions().mod2?.update === true;
  }

  function isAdmin() {
    return state.profile?.role === 'admin' || state.profile?.role === 'super_user';
  }

  function roleLabel(role) {
    if (role === 'admin') return 'Admin · ผู้ดูแลระบบ';
    if (role === 'super_user') return 'Super User · ผู้ดูแลขั้นสูง';
    return 'User · ผู้ใช้งาน';
  }

  function canManageMod2Comments() {
    return isAdmin() || canUpdateMod2();
  }

  function setHealth(text, type = '') {
    elements.datasetStatus.textContent = text;
    const health = elements.datasetStatus.closest('.mod2-health');
    health.classList.toggle('is-ready', type === 'ready');
    health.classList.toggle('is-error', type === 'error');
  }

  function setLoading(visible, detail = '') {
    elements.mapLoading.hidden = !visible;
    if (detail) elements.loadingDetail.textContent = detail;
    if (elements.retryLoadBtn) elements.retryLoadBtn.hidden = visible;
  }

  function beforeUnloadGuard(event) {
    if (!modalDirty) return;
    event.preventDefault();
    event.returnValue = '';
  }

  function markModalDirty() {
    if (modalDirty) return;
    modalDirty = true;
    window.addEventListener('beforeunload', beforeUnloadGuard);
  }

  function markModalClean() {
    modalDirty = false;
    window.removeEventListener('beforeunload', beforeUnloadGuard);
  }

  function openModal(title, subtitle, content, closeable = true) {
    markModalClean();
    elements.modalBackdrop.removeAttribute('data-return-focus');
    elements.modalTitle.textContent = title;
    elements.modalSubtitle.textContent = subtitle || '';
    elements.modalBody.replaceChildren(content);
    elements.modalClose.hidden = !closeable;
    elements.modalBackdrop.hidden = false;
    if (modalOwner?.token) window.dispatchEvent(new CustomEvent('permissionout:admin-modal-released', { detail: { owner: Object.freeze({ token: modalOwner.token }) } }));
    modalOwner = { token: Symbol('modal-owner'), content, generation: ++modalGeneration, authEpoch: trustedState.authEpoch, profileRef: trustedState.profileRef, accountId: state.user?.id || null, role: state.profile?.role || null, permissions: JSON.stringify(state.profile?.permissions || {}) };
  }

  function releaseLoading(content, token) {
    if (!token || !modalOwner || modalOwner.token !== token || modalOwner.content !== content || elements.modalBackdrop.hidden || elements.modalBody.firstElementChild !== content || !content?.classList.contains('admin-users-loading')) return false;
    markModalClean();
    elements.modalBackdrop.hidden = true;
    elements.modalBody.replaceChildren();
    window.dispatchEvent(new CustomEvent('permissionout:admin-modal-released', { detail: { owner: Object.freeze({ token }) } }));
    modalOwner = null;
    return true;
  }

  function closeModal(force = false) {
    if (!force && elements.modalClose.hidden) return;
    if (!force && modalDirty && !window.confirm('ยังไม่ได้บันทึก หากออกตอนนี้ การแก้ไขจะหาย')) return;
    const returnFocusId = elements.modalBackdrop.getAttribute('data-return-focus');
    markModalClean();
    elements.modalBackdrop.hidden = true;
    elements.modalBody.replaceChildren();
    if (modalOwner?.token) window.dispatchEvent(new CustomEvent('permissionout:admin-modal-released', { detail: { owner: Object.freeze({ token: modalOwner.token }) } }));
    if (returnFocusId) {
      const target = document.getElementById(returnFocusId);
      if (target && target.isConnected && !target.hidden) target.focus();
      elements.modalBackdrop.removeAttribute('data-return-focus');
    }
    modalOwner = null;
  }

  function setSidebarCollapsed(collapsed, { persist = true } = {}) {
    const isCollapsed = Boolean(collapsed);
    elements.workspace?.classList.toggle('is-sidebar-collapsed', isCollapsed);
    elements.sidebarToggle?.setAttribute('aria-expanded', String(!isCollapsed));
    if (elements.sidebarToggle) {
      const label = isCollapsed ? 'แสดง Sidebar' : 'ซ่อน Sidebar';
      elements.sidebarToggle.title = label;
      elements.sidebarToggle.setAttribute('aria-label', label);
    }
    if (persist) {
      try {
        window.sessionStorage.setItem('permission-out:mod2-sidebar-collapsed', String(isCollapsed));
      } catch { /* storage may be unavailable */ }
    }
    window.setTimeout(() => map.invalidateSize({ animate: false }), 240);
  }

  function restoreSidebarState() {
    let collapsed = window.matchMedia('(max-width: 820px)').matches;
    try {
      const stored = window.sessionStorage.getItem('permission-out:mod2-sidebar-collapsed');
      if (stored !== null) collapsed = stored === 'true';
    } catch { /* use expanded state */ }
    setSidebarCollapsed(collapsed, { persist: false });
  }

  function setLegendExpanded(expanded, { persist = true } = {}) {
    const isExpanded = Boolean(expanded);
    elements.mapLegendToggle?.setAttribute('aria-expanded', String(isExpanded));
    if (elements.mapLegendPanel) elements.mapLegendPanel.hidden = !isExpanded;
    if (persist) {
      try {
        window.sessionStorage.setItem('permission-out:mod2-legend-expanded', String(isExpanded));
      } catch { /* storage may be unavailable */ }
    }
  }

  function restoreLegendState() {
    let expanded = false;
    try {
      expanded = window.sessionStorage.getItem('permission-out:mod2-legend-expanded') === 'true';
    } catch { /* use collapsed state */ }
    setLegendExpanded(expanded, { persist: false });
  }

  async function loadProfile(user) {
    const latestUser = await client.auth.getUser().then(({ data }) => data.user).catch(() => null);
    const authUser = latestUser?.id === user.id ? latestUser : user;
    state.user = authUser;
    let result = await client
      .from('profiles')
      .select('id,display_name,organization,role,is_active,permissions')
      .eq('id', authUser.id)
      .maybeSingle();
    if (result.error && (result.error.code === '42703' || /role|is_active/i.test(result.error.message || ''))) {
      result = await client
        .from('profiles')
        .select('id,display_name,organization')
        .eq('id', authUser.id)
        .maybeSingle();
    }
    if (result.error) throw result.error;
    const profile = result.data || {};
    const metadata = authUser.app_metadata || {};
    const isActive = metadata.permission_out_active === undefined
      ? profile.is_active !== false
      : metadata.permission_out_active !== false;
    if (!isActive) throw new Error('บัญชีนี้ถูกระงับการใช้งาน');
    return {
      displayName: profile.display_name || authUser.user_metadata?.display_name || authUser.email?.split('@')[0] || 'Account',
      organization: profile.organization || '',
      role: ['admin', 'super_user'].includes(metadata.permission_out_role || profile.role)
        ? (metadata.permission_out_role || profile.role)
        : 'user',
      permissions: profile.permissions || metadata.permission_out_permissions || null
    };
  }

  function updateAccountUi() {
    if (state.user) {
      elements.accountLabel.textContent = state.profile?.displayName || state.user.email?.split('@')[0] || 'Account';
      elements.accountMeta.textContent = roleLabel(state.profile?.role);
      elements.userInitial.textContent = (state.user.email?.[0] || 'U').toUpperCase();
    } else {
      elements.accountLabel.textContent = cloudEnabled ? 'เข้าสู่ระบบ' : 'ไม่พร้อมใช้งาน';
      elements.accountMeta.textContent = cloudEnabled ? 'ยังไม่เข้าสู่ระบบ' : 'ยังไม่ได้ตั้งค่า Cloud';
      elements.userInitial.textContent = cloudEnabled ? 'G' : '!';
    }
  }

  function showAuth(initialError = '') {
    const target = new URL('/login/', location.origin);
    target.searchParams.set('returnTo', `${location.pathname}${location.search}`);
    if (initialError) target.searchParams.set('reason', 'session_expired');
    location.replace(target);
  }

  function showAccount() {
    if (!state.user) {
      if (client) showAuth();
      return;
    }
    const content = document.createElement('div');
    const summary = document.createElement('div');
    summary.className = 'account-summary';
    const avatar = document.createElement('span');
    avatar.className = 'user-avatar';
    avatar.textContent = (state.user.email?.[0] || 'U').toUpperCase();
    const copy = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = state.profile?.displayName || state.user.email;
    const meta = document.createElement('span');
    meta.textContent = `${roleLabel(state.profile?.role)}${state.profile?.organization ? ` · ${state.profile.organization}` : ''}`;
    copy.append(name, meta);
    summary.append(avatar, copy);
    const mod1 = document.createElement('a');
    mod1.className = 'modal-secondary';
    mod1.href = '/';
    mod1.textContent = 'ไป MOD 1 · วิเคราะห์ PEA / UFM';
    mod1.style.display = 'grid';
    mod1.style.placeItems = 'center';
    mod1.style.textDecoration = 'none';
    const actions = document.createElement('div');
    actions.className = 'account-actions';
    if (!isAdmin() && canAccessModule('mod2', 'update')) {
      const manageData = document.createElement('button');
      manageData.className = 'modal-primary';
      manageData.type = 'button';
      manageData.textContent = 'จัดการข้อมูล MOD 2';
      manageData.addEventListener('click', () => {
        window.permissionOutOpenAdminData?.();
        elements.modalBackdrop?.setAttribute('data-return-focus', 'accountBtn');
      });
      actions.appendChild(manageData);
    }
    if (isAdmin()) {
      const permissions = document.createElement('button');
      permissions.className = 'modal-primary';
      permissions.type = 'button';
      permissions.textContent = 'ศูนย์จัดการระบบ';
      permissions.addEventListener('click', () => window.permissionOutOpenAdminUsers?.());
      actions.appendChild(permissions);
    }
    const signout = document.createElement('button');
    signout.className = 'modal-danger';
    signout.type = 'button';
    signout.textContent = 'ออกจากระบบ';
    signout.addEventListener('click', async () => {
      try {
        await client.auth.signOut();
      } finally {
        broadcastEpochSignal();
        clearUiStorage('sign_out');
        closeModal(true);
        showAuth();
      }
    });
    actions.appendChild(signout);
    content.append(summary, mod1, actions);
    openModal('บัญชีผู้ใช้', state.user.email || '', content, true);
  }

  async function authenticatedFetch(path, options = {}) {
    const { data } = await client.auth.getSession();
    const token = data.session?.access_token;
    if (!token) throw new Error('กรุณาเข้าสู่ระบบใหม่');
    const headers = { Authorization: `Bearer ${token}`, ...(options.headers || {}) };
    if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    return fetch(path, {
      cache: 'no-store',
      ...options,
      headers
    });
  }

  async function fetchJsonAttempt(path, options = {}) {
    const attemptController = new AbortController();
    const timeoutId = setTimeout(() => attemptController.abort(), 30000);
    const callerSignal = options.signal;
    const abortFromCaller = () => attemptController.abort(callerSignal.reason);
    if (callerSignal) {
      if (callerSignal.aborted) abortFromCaller();
      else callerSignal.addEventListener('abort', abortFromCaller, { once: true });
    }
    try {
      const response = await authenticatedFetch(path, { ...options, signal: attemptController.signal });
      let payload;
      try {
        payload = await response.json();
      } catch (error) {
        if (error.name === 'AbortError') throw error;
        payload = {};
      }
      return { response, payload };
    } catch (error) {
      if (attemptController.signal.aborted && !callerSignal?.aborted) {
        const timeoutError = new Error('การเชื่อมต่อใช้เวลานาน กรุณาลองใหม่');
        timeoutError.name = 'TimeoutError';
        throw timeoutError;
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
      callerSignal?.removeEventListener('abort', abortFromCaller);
    }
  }

  async function authenticatedJson(path, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const canRetry = method === 'GET' || method === 'HEAD';
    const request = async requestPath => {
      try {
        return await fetchJsonAttempt(requestPath, options);
      } catch (error) {
        if (error.name === 'TimeoutError') return { timeoutError: error };
        throw error;
      }
    };
    let result = await request(path);
    if (canRetry && (result.timeoutError || result.response.status === 503)) {
      await sleep(400);
      result = await request(path);
      if ((result.timeoutError || result.response.status === 503) && /[?&]limit=\d+/i.test(path)) {
        const fallbackPath = path.replace(/([?&]limit=)\d+/i, '$1100');
        result = await request(fallbackPath);
      }
    }
    if (result.timeoutError) throw result.timeoutError;
    const { response, payload } = result;
    if (!response.ok) {
      const message = response.status === 503
        ? 'เซิร์ฟเวอร์ทำงานหนักชั่วคราว กรุณาลองใหม่'
        : (payload.error?.message || `HTTP ${response.status}`);
      const error = new Error(message);
      error.status = response.status;
      error.code = payload.error?.code;
      if (response.status === 401 || ['account_inactive', 'permission_denied'].includes(error.code)) clearUiStorage(error.code || `http_${response.status}`);
      throw error;
    }
    return payload;
  }

  function mod1AssetUrl(prefix, path) {
    const encodedPath = String(path || '').split('/').map(encodeURIComponent).join('/');
    return `/api/data/assets/${prefix}/v1/${encodedPath}`;
  }

  function normalizedDatasetName(item) {
    return String(item?.canonicalName || item?.name || '')
      .replace(/\.(?:kml|kmz)$/i, '')
      .normalize('NFKC')
      .toUpperCase();
  }

  function datasetMatchesArea(item, type, area) {
    const name = normalizedDatasetName(item);
    if (type === 'rd03') {
      const regionalCounts = new Map();
      state.sites.filter(site => site.area === area).forEach(site => {
        const regional = String(site.regional || '').trim().toUpperCase();
        if (regional) regionalCounts.set(regional, (regionalCounts.get(regional) || 0) + 1);
      });
      const regional = [...regionalCounts.entries()].sort((left, right) => right[1] - left[1])[0]?.[0] || '';
      const regionCode = /NORTH\s*EAST|NORTHEAST/.test(regional) ? 'NE'
        : /NORTH/.test(regional) ? 'N'
          : /SOUTH/.test(regional) ? 'S' : 'C';
      const isRd03 = /RD[\s_-]*0?3/.test(name) || String(item?.group || '').trim().toLowerCase() === 'rd03';
      return isRd03 && new RegExp(`RD[\\s_-]*0?3[\\s_-]*${regionCode}[1-3](?:[^A-Z0-9]|$)`).test(name);
    }
    const escapedArea = String(area).trim().toUpperCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!escapedArea) return false;
    const hasAreaToken = new RegExp(`(?:^|[^A-Z0-9])${escapedArea}(?:[^A-Z0-9]|$)`).test(name);
    const hasDatasetType = /MAXI(?:FIBER)?/.test(name);
    return hasAreaToken && hasDatasetType;
  }

  function routeAreaBounds(area) {
    const sites = state.sites.filter(site => site.area === area);
    if (!sites.length) return null;
    const bounds = L.latLngBounds(sites.map(site => [site.latitude, site.longitude]));
    const latitudePadding = Math.max(.06, (bounds.getNorth() - bounds.getSouth()) * .12);
    const longitudePadding = Math.max(.06, (bounds.getEast() - bounds.getWest()) * .12);
    return {
      minLat: bounds.getSouth() - latitudePadding,
      maxLat: bounds.getNorth() + latitudePadding,
      minLng: bounds.getWest() - longitudePadding,
      maxLng: bounds.getEast() + longitudePadding
    };
  }

  function routeIntersectsArea(line, bounds) {
    if (!bounds || !Array.isArray(line?.c) || !line.c.length) return false;
    let minLng = Infinity;
    let minLat = Infinity;
    let maxLng = -Infinity;
    let maxLat = -Infinity;
    for (const point of line.c) {
      const lng = Number(point?.[0]);
      const lat = Number(point?.[1]);
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;
      minLng = Math.min(minLng, lng);
      minLat = Math.min(minLat, lat);
      maxLng = Math.max(maxLng, lng);
      maxLat = Math.max(maxLat, lat);
    }
    return minLng <= bounds.maxLng && maxLng >= bounds.minLng
      && minLat <= bounds.maxLat && maxLat >= bounds.minLat;
  }

  async function mod1Catalog(source) {
    if (!mod1CatalogCache.has(source)) {
      const assetPrefix = source === 'ufm' ? 'ufm' : 'uih-20072026';
      mod1CatalogCache.set(source, Promise.all([
        authenticatedJson(`/api/data/catalog?source=${encodeURIComponent(source)}`).catch(() => ({ items: [] })),
        authenticatedJson(mod1AssetUrl(assetPrefix, 'manifest.json')).catch(() => ({ items: [] }))
      ])
        .then(([managed, legacy]) => {
          const managedItems = Array.isArray(managed.items) ? managed.items : [];
          const managedNames = new Set(managedItems.map(normalizedDatasetName));
          const legacyItems = (Array.isArray(legacy.items) ? legacy.items : [])
            .filter(item => !managedNames.has(normalizedDatasetName(item)))
            .map(item => ({ ...item, assetPrefix }));
          return [...managedItems, ...legacyItems];
        })
        .catch(error => {
          mod1CatalogCache.delete(source);
          throw error;
        }));
    }
    return mod1CatalogCache.get(source);
  }

  async function mod1DatasetLines(dataset) {
    const cacheKey = dataset.managed
      ? `${dataset.id}:v${dataset.versionNo || 0}`
      : `${dataset.assetPrefix}:${dataset.analysisPath}`;
    if (!mod1DatasetCache.has(cacheKey)) {
      mod1DatasetCache.set(cacheKey, (async () => {
        if (!dataset.managed) {
          if (!dataset.analysisPath) return [];
          const response = await authenticatedFetch(mod1AssetUrl(dataset.assetPrefix, dataset.analysisPath));
          if (!response.ok) throw new Error(`${dataset.name}: HTTP ${response.status}`);
          if (!response.body || typeof DecompressionStream === 'undefined') {
            throw new Error('Browser does not support optimized KML/KMZ data');
          }
          const stream = response.body.pipeThrough(new DecompressionStream('gzip'));
          const payload = await new Response(stream).json();
          return Array.isArray(payload.lines) ? payload.lines : [];
        }
        const lines = [];
        let offset = 0;
        do {
          const payload = await authenticatedJson(`/api/data/datasets/${encodeURIComponent(dataset.id)}/features?offset=${offset}&limit=500`);
          lines.push(...(payload.lines || []));
          offset = payload.nextOffset;
        } while (offset !== null && offset !== undefined);
        return lines;
      })().catch(error => {
        mod1DatasetCache.delete(cacheKey);
        throw error;
      }));
    }
    return mod1DatasetCache.get(cacheKey);
  }

  function mod1RouteCategory(line, dataset) {
    const properties = line?.p && typeof line.p === 'object' ? line.p : {};
    const categoryText = [
      properties.import_category,
      properties.importCategory,
      properties.category,
      properties.Category,
      properties.status,
      properties.Status,
      ...Object.keys(properties),
      ...Object.values(properties),
      line?.n,
      dataset?.name,
      dataset?.canonicalName
    ].filter(value => value !== null && value !== undefined).join(' ').normalize('NFKC');
    if (/ready[\s_-]*access|พร้อม\s*(?:เชื่อมต่อ|ให้บริการ|ใช้งาน)/i.test(categoryText)) return 'ready-access';
    if (/customer|subscriber|ลูกค้า|ผู้ใช้บริการ/i.test(categoryText)) return 'customer';
    return 'network';
  }

  function mod1RouteCategoryLabel(category) {
    return ({ network: 'Network', 'ready-access': 'Ready Access', customer: 'Customer' })[category] || 'Network';
  }

  function routeProperty(properties, aliases) {
    const normalized = new Map(Object.entries(properties || {}).map(([key, value]) => [String(key).replace(/[\s_-]+/g, '').toLowerCase(), value]));
    for (const alias of aliases) {
      const value = normalized.get(String(alias).replace(/[\s_-]+/g, '').toLowerCase());
      if (hasPopupValue(value)) return value;
    }
    const description = String(properties?.description || properties?.Description || '');
    if (description) {
      const descriptionValues = new Map();
      description.split(/\r?\n|<br\s*\/?\s*>/i).forEach(row => {
        const match = row.match(/^\s*([^:：]+)\s*[:：]\s*(.*?)\s*$/);
        if (!match || !match[2]) return;
        descriptionValues.set(match[1].replace(/[\s_-]+/g, '').toLowerCase(), match[2].trim());
      });
      for (const alias of aliases) {
        const value = descriptionValues.get(String(alias).replace(/[\s_-]+/g, '').toLowerCase());
        if (hasPopupValue(value)) return value;
      }
    }
    return '';
  }

  function routeLengthLabel(value) {
    if (!hasPopupValue(value)) return '';
    const match = String(value).replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
    if (!match) return String(value);
    const meters = Number(match[0]);
    if (!Number.isFinite(meters)) return String(value);
    return meters >= 1000
      ? `${(meters / 1000).toLocaleString('th-TH', { maximumFractionDigits: 2 })} km`
      : `${meters.toLocaleString('th-TH', { maximumFractionDigits: 1 })} m`;
  }

  function mod1RoutePopup(type, dataset, line, category, color) {
    const properties = line.p && typeof line.p === 'object' ? line.p : {};
    const routeName = line.n || routeProperty(properties, ['name', 'original_name']) || dataset.name;
    const code = routeProperty(properties, ['code', 'tag', 'route_code', 'id']);
    const status = routeProperty(properties, ['status', 'cable_status', 'line_status']);
    const measured = routeProperty(properties, ['measured', 'length']);
    const calculated = routeProperty(properties, ['calculated']);
    const diameter = routeProperty(properties, ['diameter_mm', 'diameter']);
    const core = routeProperty(properties, ['core', 'core_count']);
    const cableType = routeProperty(properties, ['cable_type', 'type']);
    const cableDetail = routeProperty(properties, ['cable_detail', 'detail']);
    const distanceLabel = routeLengthLabel(measured || calculated);
    const sourceFile = routeProperty(properties, ['source_file']) || dataset.name;
    const cableRows = [
      ['รหัสสาย', code],
      ['Type', cableType],
      ['รายละเอียดสาย', cableDetail],
      ['Core', core],
      ['Diameter', diameter ? `${diameter} mm` : ''],
      ['Distance', routeLengthLabel(measured)],
      ['ระยะคำนวณ', routeLengthLabel(calculated)],
      ['Category', mod1RouteCategoryLabel(category)],
      ['Status', status],
      ['จำนวนเสา', routeProperty(properties, ['pole_count'])],
      ['วันที่ติดตั้ง', routeProperty(properties, ['date_install', 'install_date'])]
    ];
    const referenceRows = [
      ['เจ้าของ', routeProperty(properties, ['owner'])],
      ['การไฟฟ้า', routeProperty(properties, ['pea'])],
      ['จังหวัด', routeProperty(properties, ['province'])],
      ['UIH Area', [...selectedValues(filterElements.area)].join(', ')],
      ['ไฟล์ต้นทาง', sourceFile],
      ['Dataset', dataset.name]
    ];
    return `<article class="facility-popup mod1-route-detail" style="--route-color:${escapeHtml(color)}">
      <header class="facility-popup-header mod1-route-header">
        <div class="facility-popup-identity">
          <div class="facility-popup-kicker"><span>MOD 1 Fiber Route</span><b>${escapeHtml(type === 'maxi' ? 'Maxi' : 'RD03')}</b></div>
          <div class="facility-popup-code">${escapeHtml(code || mod1RouteCategoryLabel(category))}</div>
          <h3 title="${escapeHtml(routeName)}">${escapeHtml(routeName)}</h3>
          <p>${escapeHtml(sourceFile)}</p>
        </div>
      </header>
      <div class="facility-popup-metrics mod1-route-metrics" aria-label="ข้อมูล Type Core Diameter และ Distance จาก KML/KMZ">
        <div title="${escapeHtml(cableType || 'ไม่มีข้อมูลใน KML/KMZ')}"><span>Type</span><strong>${escapeHtml(cableType || '—')}</strong></div>
        <div title="${escapeHtml(core || 'ไม่มีข้อมูลใน KML/KMZ')}"><span>Core</span><strong>${escapeHtml(core || '—')}</strong></div>
        <div title="${escapeHtml(diameter ? `${diameter} mm` : 'ไม่มีข้อมูลใน KML/KMZ')}"><span>Diameter</span><strong>${escapeHtml(diameter ? `${diameter} mm` : '—')}</strong></div>
        <div title="${escapeHtml(distanceLabel || 'ไม่มีข้อมูลใน KML/KMZ')}"><span>Distance</span><strong>${escapeHtml(distanceLabel || '—')}</strong></div>
      </div>
      <div class="facility-popup-content"><div class="facility-popup-grid">
        <details class="facility-popup-group is-wide" open>
          <summary><span class="facility-popup-group-icon" aria-hidden="true">⌁</span><span><strong>ข้อมูลสาย</strong><small>ชนิด ขนาด และระยะทาง</small></span></summary>
          <div class="facility-popup-info">${popupRows(cableRows)}</div>
        </details>
        <details class="facility-popup-group is-wide">
          <summary><span class="facility-popup-group-icon" aria-hidden="true">▤</span><span><strong>ข้อมูลอ้างอิง</strong><small>พื้นที่ เจ้าของ และไฟล์ต้นทาง</small></span></summary>
          <div class="facility-popup-info">${popupRows(referenceRows)}</div>
        </details>
      </div></div>
    </article>`;
  }

  function renderMod1Route(type, dataset, line, targetLayer = mod1RouteLayers[type]) {
    if (!Array.isArray(line.c) || line.c.length < 2) return;
    const category = mod1RouteCategory(line, dataset);
    const color = MOD1_ROUTE_COLORS[type]?.[category] || '#94a3b8';
    const route = L.polyline(line.c.map(point => [Number(point[1]), Number(point[0])]), {
      color,
      weight: type === 'maxi' ? 3.2 : 2.7,
      opacity: .86,
      interactive: true,
      bubblingMouseEvents: false,
      pane: 'mod1RoutePane',
      renderer: mod1RouteRenderer
    });
    route.on('click', event => {
      L.DomEvent.stopPropagation(event.originalEvent);
      showMod1RouteDetail(route, mod1RoutePopup(type, dataset, line, category, color));
    });
    route.addTo(targetLayer);
  }

  async function loadMod1RouteType(type, area, requestId) {
    const source = type === 'maxi' ? 'ufm' : 'pea';
    const catalog = await mod1Catalog(source);
    if (requestId !== state.routeRequest) return { datasets: 0, lines: 0 };
    const datasets = catalog.filter(item => datasetMatchesArea(item, type, area));
    const areaBounds = type === 'rd03' ? routeAreaBounds(area) : null;
    const stagedLayer = L.layerGroup();
    let lineCount = 0;
    let matchedDatasets = 0;
    for (const dataset of datasets) {
      const sourceLines = await mod1DatasetLines(dataset);
      if (requestId !== state.routeRequest) return { datasets: 0, lines: 0 };
      const lines = type === 'rd03'
        ? sourceLines.filter(line => routeIntersectsArea(line, areaBounds))
        : sourceLines;
      if (lines.length) matchedDatasets += 1;
      lines.forEach(line => renderMod1Route(type, dataset, line, stagedLayer));
      lineCount += lines.length;
    }
    return { datasets: matchedDatasets, lines: lineCount, layer: stagedLayer };
  }

  async function syncMod1RouteLayers() {
    const startedAt = performance.now();
    closeMod1RouteDetail();
    const areas = [...selectedValues(filterElements.area)];
    const areaLabel = areas.join(', ');
    const enabledTypes = [
      elements.showMaxiRoutes?.checked ? 'maxi' : '',
      elements.showRd03Routes?.checked ? 'rd03' : ''
    ].filter(Boolean);
    const requestId = ++state.routeRequest;
    Object.values(mod1RouteLayers).forEach(layer => {
      if (map.hasLayer(layer)) map.removeLayer(layer);
      layer.clearLayers();
    });
    elements.mod1RouteFilters.disabled = !areas.length;
    if (!areas.length) {
      elements.showMaxiRoutes.checked = false;
      elements.showRd03Routes.checked = false;
      elements.mod1RouteStatus.textContent = 'เลือก UIH Area ก่อนเพื่อแสดงเส้นทาง';
      state.routeArea = '';
      recordPerfPhase('syncMod1RouteLayers', startedAt, { areas: 0 });
      return;
    }
    state.routeArea = areaLabel;
    if (!enabledTypes.length) {
      elements.mod1RouteStatus.textContent = `เลือก Maxi หรือ RD03 สำหรับพื้นที่ ${areaLabel}`;
      recordPerfPhase('syncMod1RouteLayers', startedAt, { areas: areas.length, types: 0 });
      return;
    }
    elements.mod1RouteFilters.disabled = true;
    elements.mod1RouteStatus.textContent = `กำลังโหลดเส้นทาง ${enabledTypes.map(type => type === 'maxi' ? 'Maxi' : 'RD03').join(' + ')} · ${areas.length} Area…`;
    try {
      const routeTasks = areas.flatMap(area => enabledTypes.map(type => ({ area, type })));
      const results = await Promise.allSettled(routeTasks.map(task => loadMod1RouteType(task.type, task.area, requestId)));
      if (requestId !== state.routeRequest) return;
      const successful = results.filter(result => result.status === 'fulfilled' && result.value.layer);
      if (requestId !== state.routeRequest) return;
      // Each request stages into its own group; only fulfilled groups are committed.
      results.forEach((result, index) => {
        if (result.status === 'fulfilled' && result.value.layer && requestId === state.routeRequest) {
          result.value.layer.addTo(mod1RouteLayers[routeTasks[index].type]);
        }
      });
      const datasetCount = successful.reduce((sum, result) => sum + result.value.datasets, 0);
      const lineCount = successful.reduce((sum, result) => sum + result.value.lines, 0);
      elements.mod1RouteStatus.textContent = datasetCount
        ? `แสดง ${lineCount.toLocaleString('th-TH')} เส้น จาก ${datasetCount.toLocaleString('th-TH')} ชุดข้อมูล · ${areas.length} Area`
        : `ไม่พบชุดข้อมูล Maxi/RD03 ที่ตรงกับ ${areaLabel}`;
    } catch (error) {
      if (requestId !== state.routeRequest) return;
      elements.mod1RouteStatus.textContent = `โหลดเส้นทางไม่สำเร็จ: ${error.message}`;
      toast(`โหลดข้อมูล MOD 1 ไม่สำเร็จ: ${error.message}`, 'error');
    } finally {
      if (requestId === state.routeRequest) {
        enabledTypes.forEach(type => {
          if (!map.hasLayer(mod1RouteLayers[type])) mod1RouteLayers[type].addTo(map);
        });
        elements.mod1RouteFilters.disabled = false;
      }
      recordPerfPhase('syncMod1RouteLayers', startedAt, { areas: areas.length, types: enabledTypes.length });
    }
  }

  function featureToSite(feature) {
    const properties = feature?.properties || {};
    const futureProperties = properties.extra_properties && typeof properties.extra_properties === 'object' && !Array.isArray(properties.extra_properties)
      ? properties.extra_properties
      : {};
    const sourceProperties = { ...properties, ...futureProperties };
    delete sourceProperties.extra_properties;
    const coordinates = feature?.geometry?.coordinates || [];
    const site = {
      id: feature.id,
      siteCode: String(properties.site_code || ''),
      siteName: String(properties.site_name || ''),
      type: String(properties.type_of_digit || ''),
      grade: String(properties.site_grade || ''),
      regional: String(properties.regional || ''),
      area: String(properties.uih_area || ''),
      district: String(properties.district || ''),
      province: String(properties.province || ''),
      latitude: Number(properties.latitude ?? coordinates[1]),
      longitude: Number(properties.longitude ?? coordinates[0]),
      customers: Number(properties.customers || 0),
      nodeEquipment: String(properties.node_equipment || ''),
      owner: String(properties.owner || ''),
      opexYearly: Number(properties.opex || 0),
      opex: Number(properties.opex || 0) / 12,
      contractExpired: String(properties.contract_expired || ''),
      sdhTopology: String(properties.sdh_topology || ''),
      lswTopology: String(properties.lsw_topology || ''),
      dslamTopology: String(properties.dslam_topology || ''),
      siteType: String(properties.site_type || ''),
      remark: String(properties.remark || ''),
      sourceProperties
    };
    if (!Number.isInteger(Number(site.id)) || Number(site.id) <= 0) throw new Error('ข้อมูล Site มี ID ไม่ถูกต้อง');
    if (!site.siteCode || !Number.isFinite(site.latitude) || !Number.isFinite(site.longitude)
      || !Number.isFinite(site.customers) || !Number.isFinite(site.opexYearly)) {
      throw new Error('ข้อมูล Site มีรหัสหรือพิกัดไม่ถูกต้อง');
    }
    return site;
  }

  function snapshotRowsToSites(payload, trusted) {
    if (payload?.schema !== 1 || payload?.kind !== 'mod2' || payload.versionId !== trusted.versionId || !Array.isArray(payload.keys) || !Array.isArray(payload.rows) || payload.rows.length !== payload.count) throw new Error('ข้อมูล Snapshot MOD 2 ไม่ถูกต้อง');
    const sites = payload.rows.map(row => {
      if (!Array.isArray(row) || row.length !== 7 || !Array.isArray(row[6])) throw new Error('แถว Snapshot MOD 2 ไม่ถูกต้อง');
      const properties = {};
      for (const pair of row[6]) {
        if (!Array.isArray(pair) || !Number.isInteger(pair[0]) || pair[0] < 0 || pair[0] >= payload.keys.length) throw new Error('ฟิลด์ Snapshot MOD 2 ไม่ถูกต้อง');
        properties[payload.keys[pair[0]]] = pair[1];
      }
      return featureToSite({ type: 'Feature', id: row[0], geometry: { type: 'Point', coordinates: [row[5], row[4]] }, properties: { ...properties, source_index: row[1], site_code: row[2], site_name: row[3], latitude: row[4], longitude: row[5] } });
    });
    let previousId = 0;
    for (const site of sites) {
      if (Number(site.id) <= previousId) throw new Error('Snapshot MOD 2 มี ID ไม่เรียงตามลำดับ');
      previousId = Number(site.id);
    }
    return sites;
  }

  async function loadMod2Snapshot(catalog, trusted) {
    if (!catalog?.snapshotUrl) return null;
    const response = await authenticatedFetch(catalog.snapshotUrl);
    if (!response.ok) throw new Error(`Snapshot MOD 2 HTTP ${response.status}`);
    if (!response.body || typeof DecompressionStream === 'undefined') throw new Error('Browser does not support MOD 2 snapshots');
    const payload = await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).json();
    if (payload.count !== catalog.count) throw new Error('จำนวน Snapshot MOD 2 ไม่ตรงกับ catalog');
    return snapshotRowsToSites(payload, { ...trusted, versionId: catalog.versionId });
  }
  function validateSitePage(payload, after, previousId, trusted) {
    if (!payload || payload.type !== 'FeatureCollection' || !Array.isArray(payload.features)) {
      throw new Error('ข้อมูล Site ไม่ใช่ FeatureCollection');
    }
    if (!Number.isInteger(payload.count) || payload.count < 0 || payload.count > 500 || payload.count !== payload.features.length) {
      throw new Error('จำนวนข้อมูล Site ในหน้าที่ได้รับไม่ถูกต้อง');
    }
    for (const key of ['authEpoch', 'accountId', 'scope', 'requestId', 'revision']) {
      if (payload[key] !== undefined && payload[key] !== trusted[key]) throw new Error(`ข้อมูล Site ${key} เปลี่ยนระหว่างโหลด`);
    }
    const pageSites = payload.features.map(featureToSite);
    const seen = new Set();
    let lastId = previousId;
    for (const site of pageSites) {
      const id = Number(site.id);
      if (seen.has(id) || id <= lastId) throw new Error('ข้อมูล Site มี ID ซ้ำหรือไม่เรียงตามลำดับ');
      seen.add(id);
      lastId = id;
    }
    const nextAfter = payload.nextAfter === null ? null : Number(payload.nextAfter);
    if (payload.nextAfter !== null && (!Number.isInteger(nextAfter) || nextAfter <= previousId)) throw new Error('cursor ของข้อมูล Site ไม่ถูกต้อง');
    if (pageSites.length && nextAfter !== pageSites.at(-1).id) throw new Error('cursor ของข้อมูล Site ไม่ตรงกับ ID สุดท้ายของหน้า');
    return { pageSites, nextAfter };
  }

  async function loadSites(force = false) {
    if (!state.user || state.loading || (state.loaded && !force)) return;
    invalidateSiteSave();
    state.loading = true;
    const requestId = loadRequestId();
    state.loadRequestId = requestId;
    const revision = requestId;
    const trusted = { requestId, revision, accountId: state.user.id, scope: profileScopeKey(state.profile), authEpoch: state.user.id };
    state.loaded = false;
    state.filtered = [];
    state.mapSites = [];
    updateMetrics();
    renderMap();
    setLoading(true, 'กำลังอ่านข้อมูลจาก Supabase…');
    setHealth('กำลังโหลด');
    elements.reloadBtn.disabled = true;
    try {
      let sites = null;
      try {
        const catalog = await authenticatedJson('/api/mod2/catalog');
        sites = await loadMod2Snapshot(catalog, trusted);
      } catch (snapshotError) {
        if (snapshotError.name === 'AbortError' || /ถูกแทนที่|ownership/i.test(snapshotError.message || '')) throw snapshotError;
      }
      if (!sites) {
        sites = [];
        let after = 0;
        let page = 0;
        let previousId = 0;
        let sawNonemptyPage = false;
        let terminal = false;
        do {
        const payload = await authenticatedJson(`/api/mod2/sites?after=${after}&limit=200`);
        if (requestId !== state.loadRequestId || trusted.accountId !== state.user?.id || trusted.scope !== profileScopeKey(state.profile)) throw new Error('การโหลดข้อมูล Site ถูกแทนที่');
        const { pageSites, nextAfter } = validateSitePage(payload, after, previousId, trusted);
        sites.push(...pageSites);
        if (pageSites.length) {
          sawNonemptyPage = true;
          previousId = Number(pageSites.at(-1).id);
        }
        after = nextAfter;
        page += 1;
        elements.loadingDetail.textContent = `รับแล้ว ${sites.length.toLocaleString('th-TH')} ไซต์ · ยังตรวจความครบไม่ได้`;
        setHealth(`รับแล้ว ${sites.length.toLocaleString('th-TH')} ไซต์`);
        terminal = payload.count === 0 && pageSites.length === 0 && nextAfter === null && sawNonemptyPage;
        if (terminal) break;
        if (page > 60) throw new Error(`ข้อมูลยังตรวจความครบไม่ได้: ตรวจแล้ว ${sites.length.toLocaleString('th-TH')} ไซต์ เกินขีดจำกัด 12,000 ไซต์`);
        if (nextAfter === null) throw new Error('ข้อมูล Site จบหน้าโดยไม่มีหลักฐาน terminal ที่ตรวจสอบได้');
      } while (after > 0);
      if (!terminal) throw new Error('ข้อมูล Site ยังไม่ครบถ้วน');
      }

      if (requestId !== state.loadRequestId) return;
      state.sites = sites;
      invalidateSearchIndex();
      state.loaded = true;
      populateFilters();
      applyFilters(false);
      setHealth(`${sites.length.toLocaleString('th-TH')} sites`, 'ready');
      toast(`โหลดข้อมูล MOD 2 สำเร็จ ${sites.length.toLocaleString('th-TH')} sites`, 'success');
    } catch (error) {
      if (requestId !== state.loadRequestId) return;
      state.loaded = false;
      state.filtered = [];
      state.mapSites = [];
      updateMetrics();
      renderMap();
      setHealth('โหลดไม่สำเร็จ', 'error');
      elements.loadingDetail.textContent = error.message;
      if (error.status === 401 || error.code === 'account_inactive' || error.code === 'permission_denied') {
        clearUiStorage(error.status === 401 ? 'session_expired' : error.code);
        try {
          await client.auth.signOut();
        } finally {
          showAuth('เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่');
        }
      } else {
        toast(`โหลดข้อมูลไม่สำเร็จ: ${error.message}`, 'error');
      }
      elements.mapLoading.hidden = false;
      if (elements.retryLoadBtn) elements.retryLoadBtn.hidden = false;
      return false;
    } finally {
      if (requestId === state.loadRequestId) {
        state.loading = false;
        if (state.loaded) setLoading(false);
      }
      elements.reloadBtn.disabled = false;
    }
  }

  function uniqueValues(key, sites = state.sites) {
    return [...new Set(sites.map(site => site[key]).filter(Boolean))]
      .sort((left, right) => left.localeCompare(right, 'th'));
  }

  function selectedValues(select) {
    return new Set([...select.selectedOptions].map(option => option.value).filter(Boolean));
  }

  function invalidateSearchIndex() {
    state.searchIndex = null;
    state.searchIndexSites = null;
    state.searchIndexRevision += 1;
    state.filterOptionsCache.clear();
    areaOptionsSignature = '';
  }

  function recordPerfPhase(name, startedAt, details = {}) {
    window.__mod2Perf = window.__mod2Perf || { filters: [], renders: [], phases: [] };
    window.__mod2Perf.phases = window.__mod2Perf.phases || [];
    window.__mod2Perf.phases.push({ name, duration: performance.now() - startedAt, ...details });
    if (window.__mod2Perf.phases.length > 40) window.__mod2Perf.phases.shift();
  }

  function searchableSiteText(site) {
    return [
      site.siteCode,
      site.siteName,
      site.province,
      site.district,
      site.regional,
      site.area,
      site.grade,
      site.nodeEquipment,
      site.owner
    ].join(' ').toLocaleLowerCase('th');
  }

  function getSearchIndex() {
    if (state.searchIndex && state.searchIndexSites === state.sites) return state.searchIndex;
    state.searchIndex = state.sites.map(site => ({ site, searchable: searchableSiteText(site) }));
    state.searchIndexSites = state.sites;
    return state.searchIndex;
  }

  function renderAreaDropdown() {
    const selected = selectedValues(filterElements.area);
    const options = [...filterElements.area.options];
    elements.filterAreaToggle.textContent = selected.size === 0
      ? 'ทั้งหมด'
      : selected.size === 1 ? [...selected][0] : `เลือก ${selected.size.toLocaleString('th-TH')} Area`;
    elements.filterAreaToggle.title = selected.size ? [...selected].join(', ') : 'ทั้งหมด';
    const optionsSignature = options.map(option => option.value).join('\u0001');
    if (optionsSignature === areaOptionsSignature) {
      elements.filterAreaOptions.querySelectorAll('input[type="checkbox"]').forEach(checkbox => {
        checkbox.checked = selected.has(checkbox.value);
      });
      return;
    }
    areaOptionsSignature = optionsSignature;
    const fragment = document.createDocumentFragment();
    for (const option of options) {
      const label = document.createElement('label');
      label.className = 'filter-area-option';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.value = option.value;
      checkbox.checked = option.selected;
      checkbox.addEventListener('change', () => {
        option.selected = checkbox.checked;
        filterElements.area.dispatchEvent(new Event('change', { bubbles: true }));
      });
      const text = document.createElement('span');
      text.textContent = option.textContent;
      label.append(checkbox, text);
      fragment.appendChild(label);
    }
    elements.filterAreaOptions.replaceChildren(fragment);
  }

  function populateFilters() {
    const startedAt = performance.now();
    const upstreamSelections = {};
    for (const key of FILTER_CASCADE_ORDER) {
      const select = filterElements[key];
      const selected = selectedValues(select);
      const upstreamKey = Object.entries(upstreamSelections)
        .map(([upstream, values]) => `${upstream}:${[...values].sort().join(',')}`)
        .join('|');
      const cacheKey = `${state.searchIndexRevision}:${key}:${upstreamKey}`;
      let availableValues = state.filterOptionsCache.get(cacheKey);
      if (!availableValues) {
        const candidateSites = state.sites.filter(site =>
          Object.entries(upstreamSelections).every(([candidateKey, values]) =>
            !values.size || values.has(site[candidateKey])
          )
        );
        // Keep the validated cascade shape while caching its result.
        // const availableValues = uniqueValues(key, candidateSites)
        availableValues = uniqueValues(key, candidateSites);
        state.filterOptionsCache.set(cacheKey, availableValues);
      }
      const nextValues = new Set([...selected].filter(value => availableValues.includes(value)));
      const optionSignature = `${select.multiple ? 'm' : 's'}:${(select.multiple ? availableValues : ['', ...availableValues]).join('\u0001')}`;
      const currentSignature = `${select.multiple ? 'm' : 's'}:${[...select.options].map(option => option.value).join('\u0001')}`;
      if (optionSignature !== currentSignature) {
        const fragment = document.createDocumentFragment();
        if (!select.multiple) {
          const allOption = document.createElement('option');
          allOption.value = '';
          allOption.textContent = 'ทั้งหมด';
          fragment.appendChild(allOption);
        }
        for (const value of availableValues) {
          const option = document.createElement('option');
          option.value = value;
          option.textContent = value;
          fragment.appendChild(option);
        }
        select.replaceChildren(fragment);
      }
      [...select.options].forEach(option => { option.selected = nextValues.has(option.value); });
      upstreamSelections[key] = nextValues;
    }
    renderAreaDropdown();
    recordPerfPhase('populateFilters', startedAt);
  }

  function applyFilters(autoFit = false) {
    const startedAt = performance.now();
    const perf = { startedAt };
    closeMod1RouteDetail();
    closeSiteDetail();
    const query = elements.mapSiteSearch.value.trim().toLocaleLowerCase('th');
    const selections = Object.fromEntries(
      Object.entries(filterElements).map(([key, select]) => [key, selectedValues(select)])
    );
    const selectionEntries = Object.entries(selections);
    const filterScope = [];
    const filtered = [];
    for (const entry of getSearchIndex()) {
      const { site } = entry;
      let matchesSelections = true;
      for (const [key, values] of selectionEntries) {
        if (values.size && !values.has(site[key])) {
          matchesSelections = false;
          break;
        }
      }
      if (!matchesSelections) continue;
      filterScope.push(site);
      if (!query || entry.searchable.includes(query)) filtered.push(site);
    }
    state.filtered = filtered;
    state.searchActive = Boolean(query);
    perf.filter = performance.now() - startedAt;
    const searchContextStartedAt = performance.now();
    state.mapSites = state.searchActive ? buildSearchContext(filterScope, state.filtered) : state.filtered;
    perf.buildSearchContext = performance.now() - searchContextStartedAt;
    const metricsStartedAt = performance.now();
    updateMetrics();
    perf.updateMetrics = performance.now() - metricsStartedAt;
    const activeFiltersStartedAt = performance.now();
    updateActiveFilters(query, selections);
    perf.updateActiveFilters = performance.now() - activeFiltersStartedAt;
    const legendStartedAt = performance.now();
    renderLegend();
    perf.renderLegend = performance.now() - legendStartedAt;
    perf.applyFilters = performance.now() - startedAt;
    window.__mod2Perf = window.__mod2Perf || { filters: [] };
    window.__mod2Perf.filters.push(perf);
    if (window.__mod2Perf.filters.length > 20) window.__mod2Perf.filters.shift();
    console.debug('[mod2] applyFilters breakdown', perf);
    window.clearTimeout(filterRenderTimer);
    filterRenderTimer = window.setTimeout(() => {
      const renderStartedAt = performance.now();
      renderMap();
      perf.renderMapSchedule = performance.now() - renderStartedAt;
      perf.renderMap = 'scheduled';
    }, 32);
    if (autoFit && state.filtered.length) scheduleFilteredMapFocus();
  }

  function distanceKm(left, right) {
    const toRadians = value => value * Math.PI / 180;
    const latitudeDelta = toRadians(right.latitude - left.latitude);
    const longitudeDelta = toRadians(right.longitude - left.longitude);
    const a = Math.sin(latitudeDelta / 2) ** 2
      + Math.cos(toRadians(left.latitude)) * Math.cos(toRadians(right.latitude))
      * Math.sin(longitudeDelta / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function buildSearchContext(scope, matches) {
    if (!matches.length || matches.length >= 25) return matches;
    const matchIds = new Set(matches.map(site => String(site.id)));
    const nearby = scope
      .filter(site => !matchIds.has(String(site.id)))
      .map(site => ({
        site,
        distance: Math.min(...matches.map(match => distanceKm(match, site)))
      }))
      .filter(item => item.distance <= 40)
      .sort((left, right) => left.distance - right.distance)
      .slice(0, 180)
      .map(item => item.site);
    return [...matches, ...nearby];
  }

  function updateActiveFilters(query, selections) {
    const labels = {
      regional: 'Regional',
      area: 'UIH Area',
      province: 'จังหวัด',
      grade: 'Site Grade',
      type: 'Type',
      owner: 'Owner'
    };
    const chips = [];
    if (query) chips.push({ label: 'ค้นหา', value: elements.mapSiteSearch.value.trim() });
    for (const [key, values] of Object.entries(selections)) {
      for (const value of values) chips.push({ label: labels[key] || key, value });
    }
    elements.mapFilterBar.hidden = chips.length === 0;
    elements.activeFilterChips.replaceChildren(...chips.map(chip => {
      const item = document.createElement('span');
      item.className = 'map-filter-chip';
      const label = document.createElement('b');
      label.textContent = chip.label;
      const value = document.createElement('span');
      value.textContent = chip.value;
      item.append(label, value);
      return item;
    }));
  }

  function resetAllFilters({ focusSearch = false, autoFit = true } = {}) {
    window.clearTimeout(searchTimer);
    syncSiteSearch('');
    for (const select of Object.values(filterElements)) {
      [...select.options].forEach(option => { option.selected = false; });
      if (!select.multiple) select.value = '';
    }
    populateFilters();
    applyFilters(autoFit);
    syncMod1RouteLayers();
    if (focusSearch) elements.mapSiteSearch.focus();
  }

  function gradeColor(grade) {
    return GRADE_COLORS[grade] || '#64748b';
  }

  function updateMetrics() {
    if (!state.loaded) {
      for (const element of [elements.metricSites, elements.metricCustomers, elements.metricNodes, elements.metricOwners, elements.mapSearchCount, elements.overviewSiteCount, elements.overviewProvinceCount, elements.overviewCustomerCount]) element.textContent = '—';
      elements.mapSearchCount.setAttribute('aria-label', 'ยังตรวจความครบไม่ได้');
      elements.mapContextStatus.hidden = true;
      elements.mapEmptyState.hidden = true;
      return;
    }
    const sites = state.filtered;
    elements.metricSites.textContent = sites.length.toLocaleString('th-TH');
    elements.metricCustomers.textContent = sites.reduce((sum, site) => sum + site.customers, 0).toLocaleString('th-TH');
    elements.metricNodes.textContent = new Set(sites.map(site => site.nodeEquipment).filter(Boolean)).size.toLocaleString('th-TH');
    elements.metricOwners.textContent = new Set(sites.map(site => site.owner).filter(Boolean)).size.toLocaleString('th-TH');
    elements.mapSearchCount.textContent = `กรองได้ ${sites.length.toLocaleString('th-TH')}`;
    elements.mapSearchCount.setAttribute('aria-label', `กรองได้ ${sites.length.toLocaleString('th-TH')} ไซต์`);
    const nearbyCount = state.searchActive ? Math.max(0, state.mapSites.length - sites.length) : 0;
    if (elements.mapContextStatus) {
      elements.mapContextStatus.hidden = !state.searchActive;
      elements.mapContextStatus.textContent = `บนแผนที่ ${state.mapSites.length.toLocaleString('th-TH')} (รวมบริบทใกล้เคียง${nearbyCount ? ` +${nearbyCount.toLocaleString('th-TH')}` : ''})`;
    }
    elements.opexReportBtn.hidden = !isAdmin();
    elements.mapEmptyState.hidden = sites.length > 0 || !state.loaded;
    elements.overviewSiteCount.textContent = sites.length.toLocaleString('th-TH');
    elements.overviewProvinceCount.textContent = new Set(sites.map(site => site.province).filter(Boolean)).size.toLocaleString('th-TH');
    elements.overviewCustomerCount.textContent = sites.reduce((sum, site) => sum + site.customers, 0).toLocaleString('th-TH');
    const selectedAreas = [...selectedValues(filterElements.area)];
    const activeArea = filterElements.province.value || (selectedAreas.length ? selectedAreas.join(', ') : '') || filterElements.regional.value;
    elements.overviewScopeLabel.textContent = activeArea ? `ขอบเขต: ${activeArea}` : 'ภาพรวม Site ทั่วประเทศไทย';
  }

  function formatBaht(value) {
    return new Intl.NumberFormat('th-TH', {
      style: 'currency',
      currency: 'THB',
      maximumFractionDigits: 2
    }).format(Number(value) || 0);
  }

  function opexReportContent() {
    const content = document.createElement('div');
    content.className = 'opex-report-popup';
    content.innerHTML = `
      <div class="opex-report-controls">
        <label>ช่วงรายงาน
          <select data-opex-period>
            <option value="month">รายเดือน</option>
            <option value="year">รายปี</option>
          </select>
        </label>
        <label>จัดกลุ่มตาม
          <select data-opex-group>
            <option value="province">จังหวัด</option>
            <option value="regional">Regional</option>
            <option value="area">UIH Area</option>
            <option value="owner">Owner</option>
          </select>
        </label>
      </div>
      <p class="opex-report-scope" data-opex-scope></p>
      <div class="opex-summary-grid">
        <article><span>OPEX รายเดือน</span><strong data-opex-monthly>—</strong><small>รวมตามตัวกรองปัจจุบัน</small></article>
        <article><span>OPEX รายปี</span><strong data-opex-yearly>—</strong><small>ประมาณการ 12 เดือน</small></article>
        <article><span>เฉลี่ยต่อไซต์ / เดือน</span><strong data-opex-average>—</strong><small data-opex-site-count>0 sites</small></article>
      </div>
      <div class="opex-table-wrap">
        <table>
          <thead><tr><th data-opex-group-heading>จังหวัด</th><th>จำนวนไซต์</th><th data-opex-amount-heading>OPEX รายเดือน</th><th>สัดส่วน</th></tr></thead>
          <tbody data-opex-body></tbody>
        </table>
      </div>`;
    const period = content.querySelector('[data-opex-period]');
    const groupBy = content.querySelector('[data-opex-group]');
    const render = () => renderOpexReport(content, period.value, groupBy.value);
    period.addEventListener('change', render);
    groupBy.addEventListener('change', render);
    render();
    return content;
  }

  function renderOpexReport(content, period, groupKey) {
    const sites = state.filtered;
    const monthly = sites.reduce((sum, site) => sum + (Number(site.opex) || 0), 0);
    const yearly = monthly * 12;
    const periodMultiplier = period === 'year' ? 12 : 1;
    const groupLabels = { province: 'จังหวัด', regional: 'Regional', area: 'UIH Area', owner: 'Owner' };
    const grouped = new Map();
    for (const site of sites) {
      const label = site[groupKey] || 'ไม่ระบุ';
      const current = grouped.get(label) || { count: 0, monthly: 0 };
      current.count += 1;
      current.monthly += Number(site.opex) || 0;
      grouped.set(label, current);
    }
    content.querySelector('[data-opex-monthly]').textContent = formatBaht(monthly);
    content.querySelector('[data-opex-yearly]').textContent = formatBaht(yearly);
    content.querySelector('[data-opex-average]').textContent = formatBaht(sites.length ? monthly / sites.length : 0);
    content.querySelector('[data-opex-site-count]').textContent = `${sites.length.toLocaleString('th-TH')} sites`;
    content.querySelector('[data-opex-scope]').textContent = `คำนวณจาก ${sites.length.toLocaleString('th-TH')} จาก ${state.sites.length.toLocaleString('th-TH')} sites ตามตัวกรองปัจจุบัน`;
    content.querySelector('[data-opex-group-heading]').textContent = groupLabels[groupKey] || groupKey;
    content.querySelector('[data-opex-amount-heading]').textContent = period === 'year' ? 'OPEX รายปี' : 'OPEX รายเดือน';
    const rows = [...grouped.entries()].sort((left, right) => right[1].monthly - left[1].monthly);
    content.querySelector('[data-opex-body]').innerHTML = rows.length
      ? rows.map(([label, values]) => {
        const amount = values.monthly * periodMultiplier;
        const share = monthly > 0 ? (values.monthly / monthly) * 100 : 0;
        return `<tr><td>${escapeHtml(label)}</td><td>${values.count.toLocaleString('th-TH')}</td><td>${escapeHtml(formatBaht(amount))}</td><td>${share.toLocaleString('th-TH', { maximumFractionDigits: 1 })}%</td></tr>`;
      }).join('')
      : '<tr><td colspan="4" class="opex-empty">ไม่มีข้อมูลตามตัวกรองที่เลือก</td></tr>';
  }

  function openOpexReport() {
    if (!isAdmin()) return;
    openModal(
      'รายงาน OPEX',
      'ข้อมูลรายเดือนและรายปีตามตัวกรองบนแผนที่',
      opexReportContent(),
      true
    );
  }

  const STANDARD_SITE_PROPERTIES = new Set([
    'site_code', 'site_name', 'type_of_digit', 'site_grade', 'regional', 'uih_area',
    'district', 'province', 'latitude', 'longitude', 'customers', 'node_equipment',
    'owner', 'opex', 'remark'
  ]);

  const HIDDEN_ADDITIONAL_INFORMATION = new Set([
    'total opex (yearly)',
    'sdh topology',
    'sdh : topology',
    'sdh : id',
    'ref. site name eng (osp)',
    'ref. site name_eng (osp)',
    'msan : type',
    'msan : id',
    'lsw : use for',
    'lsw : type',
    'lsw topology',
    'lsw : topology',
    'lsw : id',
    'cost cell sites (monthly)',
    'cost cell sites (yearly)',
    'ค่าไฟ (yearly)',
    'bbtec area',
    'count of customer',
    'latitude (n)',
    'longitude (e)',
    'site type',
    'type of digit',
    'cell sites y2',
    'contract expired',
    'objective',
    'node name (osp)',
    'ref. lsw อื่นๆ'
  ]);

  function normalizedAdditionalInformationKey(key) {
    return String(key || '')
      .replace(/[_\n\r]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLocaleLowerCase('en-US');
  }

  function hasPopupValue(value) {
    return value !== '' && value !== null && value !== undefined &&
      (!Array.isArray(value) || value.length > 0) &&
      (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 0);
  }

  function popupValue(value, options = {}) {
    if (!hasPopupValue(value)) return '—';
    if (options.currency) {
      const amount = Number(value);
      return Number.isFinite(amount)
        ? new Intl.NumberFormat('th-TH', { style: 'currency', currency: 'THB', maximumFractionDigits: 2 }).format(amount)
        : String(value);
    }
    if (options.number) {
      const number = Number(value);
      return Number.isFinite(number) ? number.toLocaleString('th-TH') : String(value);
    }
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    if (Array.isArray(value)) return value.map(item => popupValue(item)).join(', ');
    if (typeof value === 'object') return Object.entries(value)
      .map(([key, item]) => `${popupFieldLabel(key)}: ${popupValue(item)}`).join(' · ');
    return String(value);
  }

  function popupFieldLabel(key) {
    const labels = {
      site_code: 'Site Code', site_name: 'Site Name', type_of_digit: 'Site Type',
      site_grade: 'Site Grade', regional: 'Regional', uih_area: 'UIH Area',
      district: 'District', province: 'Province', latitude: 'Latitude',
      longitude: 'Longitude', customers: 'Customers', node_equipment: 'Node Equipment',
      owner: 'Owner', opex: 'OPEX', remark: 'Remark'
    };
    if (labels[key]) return labels[key];
    return String(key).replace(/[_-]+/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase());
  }

  function popupRows(rows) {
    const available = rows.filter(([, value]) => hasPopupValue(value));
    if (!available.length) return '<p class="facility-popup-empty">No information available</p>';
    return `<dl>${available.map(([label, value, options]) =>
      `<div class="facility-popup-row"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(popupValue(value, options))}</dd></div>`
    ).join('')}</dl>`;
  }

  function extraPopupProperties(site) {
    return Object.entries(site.sourceProperties || {})
      .filter(([key, value]) => !STANDARD_SITE_PROPERTIES.has(key)
        && !HIDDEN_ADDITIONAL_INFORMATION.has(normalizedAdditionalInformationKey(key))
        && hasPopupValue(value))
      .sort(([left], [right]) => left.localeCompare(right, 'th'));
  }

  function popupContent(site) {
    const locationRows = [
      ['Province', site.province],
      ['District', site.district],
      ['Region', site.regional],
      ['UIH Area', site.area],
      ['Coordinates', `${site.latitude.toFixed(6)}, ${site.longitude.toFixed(6)}`],
      ['Contract Expired (K)', site.contractExpired],
    ];
    const networkRows = [
      ['Site Type', site.type],
      ['Site Grade', site.grade],
      ['Node Equipment', site.nodeEquipment],
      ['Owner', site.owner],
      ['SDH : Topology (W)', site.sdhTopology],
      ['LSW : Topology (X)', site.lswTopology],
      ['DSLAM : Topology (Y)', site.dslamTopology],
      ['Site Type (AC)', site.siteType]
    ];
    const operationRows = [
      ['Customer Count', site.customers, { number: true }],
      ...(isAdmin() ? [
        ['Monthly OPEX', site.opex, { currency: true }],
        ['Annual OPEX / Total OPEX (V)', site.opexYearly, { currency: true }]
      ] : []),
      ['Remark', site.remark]
    ];
    const extras = extraPopupProperties(site);
    const popup = document.createElement('div');
    popup.className = 'facility-popup';
    popup.innerHTML = `
      <header class="facility-popup-header">
        <div class="facility-popup-identity">
          <div class="facility-popup-kicker"><span>Site Facility</span>${site.grade ? `<b style="--grade-color:${escapeHtml(gradeColor(site.grade))}">${escapeHtml(site.grade)}</b>` : ''}</div>
          <div class="facility-popup-code">${escapeHtml(site.siteCode)}</div>
          <h3>${escapeHtml(site.siteName || 'Unnamed site')}</h3>
          <p>${escapeHtml([site.district, site.province].filter(Boolean).join(' · ') || 'Location not available')}</p>
        </div>
        <div class="facility-popup-header-actions" aria-label="Quick actions">
          <button type="button" data-copy-value="${escapeHtml(site.siteCode)}" data-copy-label="Site Code">Copy Site Code</button>
          <button type="button" data-copy-value="${escapeHtml(`${site.latitude.toFixed(6)}, ${site.longitude.toFixed(6)}`)}" data-copy-label="coordinates">Copy Coordinates</button>
        </div>
      </header>
      <div class="facility-popup-metrics" aria-label="Key information">
        <div><span>Customers</span><strong>${escapeHtml(popupValue(site.customers, { number: true }))}</strong></div>
        <div><span>Site Grade</span><strong>${escapeHtml(site.grade || '—')}</strong></div>
        <div><span>Site Type</span><strong>${escapeHtml(site.type || '—')}</strong></div>
      </div>
      <div class="facility-popup-content">
        <div class="facility-popup-grid">
          <details class="facility-popup-group" open>
            <summary>
              <span class="facility-popup-group-icon" aria-hidden="true">⌖</span>
              <span><strong>Location & Area</strong><small>${locationRows.filter(([, value]) => hasPopupValue(value)).length} items</small></span>
            </summary>
            <div class="facility-popup-info">${popupRows(locationRows)}</div>
          </details>
          <details class="facility-popup-group">
            <summary>
              <span class="facility-popup-group-icon" aria-hidden="true">◇</span>
              <span><strong>Network & Ownership</strong><small>${networkRows.filter(([, value]) => hasPopupValue(value)).length} items</small></span>
            </summary>
            <div class="facility-popup-info">${popupRows(networkRows)}</div>
          </details>
          <details class="facility-popup-group is-wide">
            <summary>
              <span class="facility-popup-group-icon" aria-hidden="true">▤</span>
              <span><strong>Operations</strong><small>${operationRows.filter(([, value]) => hasPopupValue(value)).length} items</small></span>
            </summary>
            <div class="facility-popup-info">${popupRows(operationRows)}</div>
          </details>
        </div>
        ${extras.length ? `<details class="facility-popup-extra">
          <summary><span><strong>Additional Information</strong><small>Automatically includes future data fields</small></span><b>${extras.length.toLocaleString('en-US')}</b></summary>
          <div class="facility-popup-extra-body">${popupRows(extras.map(([key, value]) => [popupFieldLabel(key), value]))}</div>
        </details>` : ''}
        <section class="facility-popup-section facility-popup-comments-section">
          <div class="facility-comment-heading">
            <span><strong>Comments</strong><small>Site coordination log</small></span>
            <button type="button" aria-expanded="false" aria-label="Show comments">Show</button>
          </div>
          <div class="facility-comments"><span class="facility-comment-empty">Loading comments…</span></div>
          <form class="facility-comment-form">
            <input name="comment" maxlength="1000" required aria-label="Add a comment" placeholder="Add a comment or coordination note…">
            <button type="submit">Send</button>
          </form>
        </section>
      </div>`;
    popup.querySelectorAll('[data-copy-value]').forEach(button => {
      button.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(button.dataset.copyValue);
          toast(`${button.dataset.copyLabel} copied`, 'success');
        } catch {
          toast(`Unable to copy ${button.dataset.copyLabel}`, 'error');
        }
      });
    });
    const comments = popup.querySelector('.facility-comments');
    const renderComments = items => {
      if (!items.length) {
        comments.innerHTML = '<span class="facility-comment-empty">No comments yet</span>';
        return;
      }
      comments.innerHTML = items.map(item => `<div class="facility-comment" data-comment-id="${Number(item.id)}">
        <b>${escapeHtml(item.authorName || 'User')}<time>${escapeHtml(new Date(item.createdAt).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }))}${item.updatedAt !== item.createdAt ? ' · Edited' : ''}</time></b>
        <span>${escapeHtml(item.body)}</span>
        ${canManageMod2Comments() ? '<div class="facility-comment-actions"><button type="button" data-action="edit">Edit</button><button type="button" data-action="delete">Delete</button></div>' : ''}
      </div>`).join('');
      if (canManageMod2Comments()) {
        comments.querySelectorAll('.facility-comment').forEach(comment => {
          const item = items.find(entry => Number(entry.id) === Number(comment.dataset.commentId));
          comment.querySelector('[data-action="edit"]').addEventListener('click', async () => {
            const body = window.prompt('Edit comment', item.body);
            if (body === null || !body.trim() || body.trim() === item.body) return;
            try {
              await authenticatedJson(`/api/mod2/comments/${item.id}`, {
                method: 'PATCH',
                body: JSON.stringify({ body: body.trim() })
              });
              await loadComments();
              await loadCommentNotifications().catch(() => {});
              toast('Comment updated', 'success');
            } catch (error) {
              toast(error.message, 'error');
            }
          });
          comment.querySelector('[data-action="delete"]').addEventListener('click', async () => {
            if (!window.confirm('Delete this comment?')) return;
            try {
              await authenticatedJson(`/api/mod2/comments/${item.id}`, { method: 'DELETE' });
              await loadComments();
              await loadCommentNotifications().catch(() => {});
              toast('Comment deleted', 'success');
            } catch (error) {
              toast(error.message, 'error');
            }
          });
        });
      }
    };
    const loadComments = async () => {
      try {
        const payload = await authenticatedJson(`/api/mod2/sites/${site.id}/comments`);
        renderComments(payload.comments || []);
      } catch (error) {
        comments.innerHTML = `<span class="facility-comment-empty">${escapeHtml(error.message)}</span>`;
      }
    };
    const commentsSection = popup.querySelector('.facility-popup-comments-section');
    const commentsToggle = popup.querySelector('.facility-comment-heading button');
    commentsToggle.addEventListener('click', () => {
      const expanded = commentsSection.classList.toggle('is-open');
      commentsToggle.setAttribute('aria-expanded', String(expanded));
      commentsToggle.setAttribute('aria-label', expanded ? 'Hide comments' : 'Show comments');
      commentsToggle.textContent = expanded ? 'Hide' : 'Show';
      if (expanded) loadComments();
    });
    const commentRefreshTimer = window.setInterval(() => {
      if (!popup.isConnected) {
        window.clearInterval(commentRefreshTimer);
        return;
      }
      if (commentsSection.classList.contains('is-open')) loadComments();
    }, 5000);
    window.addEventListener('focus', () => {
      if (commentsSection.classList.contains('is-open')) loadComments();
    }, { once: true });
    popup.querySelector('.facility-comment-form').addEventListener('submit', async event => {
      event.preventDefault();
      const input = event.currentTarget.elements.comment;
      const body = input.value.trim();
      if (!body) return;
      const button = event.currentTarget.querySelector('button');
      button.disabled = true;
      try {
        await authenticatedJson(`/api/mod2/sites/${site.id}/comments`, {
          method: 'POST',
          body: JSON.stringify({ body })
        });
        input.value = '';
        await loadComments();
        if (isAdmin()) await loadCommentNotifications().catch(() => {});
      } catch (error) {
        toast(error.message, 'error');
      } finally {
        button.disabled = false;
      }
    });
    if (canUpdateMod2()) {
      const actions = document.createElement('div');
      actions.className = 'facility-admin-actions';
      actions.innerHTML = '<button type="button" data-action="edit"><span aria-hidden="true">✎</span> Edit Site</button><button type="button" class="is-danger" data-action="delete"><span aria-hidden="true">⌫</span> Delete Site</button>';
      actions.querySelector('[data-action="edit"]').addEventListener('click', () => showSiteEditor(site));
      actions.querySelector('[data-action="delete"]').addEventListener('click', () => deleteSite(site));
      popup.appendChild(actions);
    }
    return popup;
  }

  function closeSiteDetail({ restoreFocus = false } = {}) {
    if (!elements.siteDetailDrawer || elements.siteDetailDrawer.hidden) return;
    elements.siteDetailDrawer.hidden = true;
    elements.siteDetailContent.replaceChildren();
    if (restoreFocus) {
      const trigger = siteReturnFocus;
      siteReturnFocus = null;
      if (trigger && trigger.isConnected && !trigger.hidden) trigger.focus();
      else elements.mapSiteSearch?.focus();
    }
  }

  function showSiteDetail(site) {
    if (!elements.siteDetailDrawer || !elements.siteDetailContent) return;
    siteReturnFocus = document.activeElement;
    map.closePopup();
    closeMod1RouteDetail();
    elements.siteDetailContent.replaceChildren(popupContent(site));
    elements.siteDetailDrawer.hidden = false;
    elements.siteDetailContent.scrollTop = 0;
  }

  function showSiteEditor(site) {
    map.closePopup();
    closeSiteDetail();
    const content = document.createElement('form');
    content.className = 'site-edit-grid';
    const sections = [
      {
        title: 'ข้อมูลไซต์',
        fields: [
          { name: 'siteCode', label: 'Site Code', value: site.siteCode, required: true },
          { name: 'siteName', label: 'ชื่อไซต์', value: site.siteName },
          { name: 'type', label: 'Type of Digit', value: site.type },
          { name: 'grade', label: 'Site Grade', value: site.grade }
        ]
      },
      {
        title: 'พื้นที่และพิกัด',
        fields: [
          { name: 'regional', label: 'Regional', value: site.regional },
          { name: 'area', label: 'UIH Area', value: site.area },
          { name: 'province', label: 'จังหวัด', value: site.province },
          { name: 'district', label: 'อำเภอ / เขต', value: site.district },
          { name: 'latitude', label: 'Latitude', value: site.latitude, required: true, type: 'number', step: 'any', min: '-90', max: '90' },
          { name: 'longitude', label: 'Longitude', value: site.longitude, required: true, type: 'number', step: 'any', min: '-180', max: '180' }
        ]
      },
      {
        title: 'โครงข่ายและการดำเนินงาน',
        fields: [
          { name: 'nodeEquipment', label: 'Node Equipment', value: site.nodeEquipment, wide: true, maxlength: 500 },
          { name: 'owner', label: 'Owner', value: site.owner },
          { name: 'customers', label: 'จำนวนลูกค้า', value: site.customers, type: 'number', step: '1', min: '0', required: true },
          ...(isAdmin() ? [{
            name: 'opex',
            label: 'Total OPEX รายปี / Column V (บาท)',
            value: site.opexYearly,
            type: 'number',
            step: '0.01',
            min: '0',
            required: true
          }] : [])
        ]
      }
    ];
    const fieldMarkup = field => `
      <div class="modal-field${field.wide ? ' is-wide' : ''}">
        <label>${escapeHtml(field.label)}</label>
        <input
          name="${escapeHtml(field.name)}"
          type="${field.type || 'text'}"
          value="${escapeHtml(field.value)}"
          ${field.required ? 'required' : ''}
          ${field.type === 'number'
            ? `step="${field.step || 'any'}"${field.min !== undefined ? ` min="${field.min}"` : ''}${field.max !== undefined ? ` max="${field.max}"` : ''}`
            : `maxlength="${field.maxlength || 200}"`}
        >
      </div>`;
    content.innerHTML = sections.map(section => `
      <fieldset class="site-edit-section">
        <legend>${escapeHtml(section.title)}</legend>
        <div class="site-edit-section-grid">${section.fields.map(fieldMarkup).join('')}</div>
      </fieldset>
    `).join('') + `
      <div class="modal-field is-wide"><label>Remark</label><textarea name="remark" maxlength="2000">${escapeHtml(site.remark)}</textarea></div>
      <button class="modal-primary is-wide" type="submit">บันทึกการแก้ไข</button>`;
    const extras = extraPopupProperties(site);
    if (extras.length) {
      const details = document.createElement('details');
      details.className = 'site-edit-extra is-wide';
      details.innerHTML = `
        <summary>ข้อมูลเพิ่มเติมจากชุดข้อมูลต้นทาง <span>${extras.length.toLocaleString('th-TH')} รายการ</span></summary>
        ${popupRows(extras.map(([key, value]) => [popupFieldLabel(key), value]))}`;
      content.querySelector('.modal-field.is-wide').before(details);
    }
    content.addEventListener('submit', async event => {
      event.preventDefault();
      if (!content.reportValidity()) return;
      if (siteSaveUnknown) {
        toast('ยังยืนยันผลบันทึกไม่ได้ กรุณาตรวจสอบรายการก่อนบันทึกซ้ำ', 'error', 'ตรวจสอบรายการ', () => {
          closeModal(true);
          elements.mapSiteSearch?.focus();
        });
        return;
      }
      if (siteSaveInFlight) return;
      const button = content.querySelector('button');
      button.disabled = true;
      siteSaveInFlight = true;
      const saveRequest = ++siteSaveRequest;
      activeSiteSaveRequest = saveRequest;
      const saveGeneration = siteSaveGeneration;
      const saveAccountId = state.user?.id;
      const saveScope = profileScopeKey(state.profile);
      const saveIsCurrent = () => saveGeneration === siteSaveGeneration
        && saveAccountId === state.user?.id
        && saveScope === profileScopeKey(state.profile);
      const payload = Object.fromEntries(new FormData(content));
      payload.latitude = Number(payload.latitude);
      payload.longitude = Number(payload.longitude);
      payload.customers = Number(payload.customers);
      if (isAdmin()) payload.opex = Number(payload.opex);
      try {
        const result = await authenticatedJson(`/api/mod2/sites/${site.id}`, {
          method: 'PATCH',
          body: JSON.stringify(payload)
        });
        if (!saveIsCurrent()) return;
        const remark = String(payload.remark || '').trim();
        let remarkNotificationError = null;
        if (remark) {
          if (!saveIsCurrent()) return;
          try {
            await authenticatedJson(`/api/mod2/sites/${site.id}/comments`, {
              method: 'POST',
              body: JSON.stringify({ body: `อัปเดต Remark: ${remark}`.slice(0, 1000) })
            });
          } catch (error) {
            remarkNotificationError = error;
          }
        }
        if (!saveIsCurrent()) return;
        const updatedSite = featureToSite(result.site);
        updatedSite.sourceProperties = { ...site.sourceProperties, ...updatedSite.sourceProperties };
        Object.assign(site, updatedSite);
        invalidateSearchIndex();
        populateFilters();
        closeModal(true);
        applyFilters(false);
        await loadCommentNotifications({ silent: true }).catch(() => {});
        if (remarkNotificationError) {
          toast('บันทึกไซต์แล้ว แต่ส่งแจ้งเตือนไม่สำเร็จ', 'error');
        } else {
          toast(remark ? 'บันทึกข้อมูลไซต์และความคิดเห็นแล้ว' : 'บันทึกข้อมูลไซต์แล้ว', 'success');
        }
      } catch (error) {
        const unknown = !error?.status || error.status >= 500 || error.name === 'TypeError';
        if (unknown && saveIsCurrent()) {
          siteSaveUnknown = true;
          toast('ยังยืนยันผลบันทึกไม่ได้ กรุณาตรวจสอบรายการก่อนบันทึกซ้ำ', 'error', 'ตรวจสอบรายการ', () => {
            closeModal(true);
            elements.mapSiteSearch?.focus();
          });
        } else if (saveIsCurrent() && (error?.status === 409 || error?.code === 'conflict')) {
          toast('ข้อมูลเปลี่ยนโดยผู้อื่น กรุณาตรวจสอบก่อนแก้ไขต่อ', 'error');
        } else if (saveIsCurrent()) {
          toast('บันทึกไม่สำเร็จ ข้อมูลยังอยู่ ลองอีกครั้งได้', 'error');
        }
        if (saveIsCurrent()) button.disabled = false;
      } finally {
        if (activeSiteSaveRequest === saveRequest) {
          activeSiteSaveRequest = 0;
          siteSaveInFlight = false;
        }
      }
    });
    content.addEventListener('input', markModalDirty);
    openModal(`แก้ไข ${site.siteCode}`, 'ผู้ใช้ที่มีสิทธิ์อัปเดต MOD 2', content, true);
  }

  async function deleteSite(site) {
    if (!window.confirm(`ยืนยันการลบไซต์ ${site.siteCode}? ความคิดเห็นของไซต์นี้จะถูกลบด้วย`)) return;
    try {
      await authenticatedJson(`/api/mod2/sites/${site.id}`, { method: 'DELETE' });
      state.sites = state.sites.filter(item => item.id !== site.id);
      invalidateSearchIndex();
      map.closePopup();
      closeSiteDetail();
      populateFilters();
      applyFilters(false);
      toast(`ลบไซต์ ${site.siteCode} แล้ว`, 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  function markerIcon(site, highlighted = false) {
    const color = gradeColor(site.grade);
    const cacheKey = `${color}:${highlighted ? 'highlighted' : 'default'}`;
    if (markerIconCache.has(cacheKey)) return markerIconCache.get(cacheKey);
    const size = highlighted ? 24 : 18;
    const icon = L.divIcon({
      className: 'mod2-marker-host',
      html: `<span class="mod2-marker-motion"><span class="mod2-marker${highlighted ? ' is-search-match' : ''}" style="width:${size}px;height:${size}px;background:${color}"></span></span>`,
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2],
      popupAnchor: [0, -(size / 2 + 2)]
    });
    markerIconCache.set(cacheKey, icon);
    return icon;
  }

  function clusterGroups(sites) {
    const zoom = map.getZoom();
    const cellSize = zoom < 7 ? 1.5 : zoom < 9 ? 0.55 : zoom < 11 ? 0.2 : 0.06;
    const groups = new Map();
    for (const site of sites) {
      const key = `${Math.floor(site.latitude / cellSize)}:${Math.floor(site.longitude / cellSize)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(site);
    }
    return [...groups.values()];
  }

  function roundHex(q, r) {
    const x = q;
    const z = r;
    const y = -x - z;
    let roundedX = Math.round(x);
    let roundedY = Math.round(y);
    let roundedZ = Math.round(z);
    const deltaX = Math.abs(roundedX - x);
    const deltaY = Math.abs(roundedY - y);
    const deltaZ = Math.abs(roundedZ - z);
    if (deltaX > deltaY && deltaX > deltaZ) roundedX = -roundedY - roundedZ;
    else if (deltaY > deltaZ) roundedY = -roundedX - roundedZ;
    else roundedZ = -roundedX - roundedY;
    return [roundedX, roundedZ];
  }

  function overviewHexBins(sites) {
    const projectionZoom = 7;
    const radius = 12;
    const bins = new Map();
    for (const site of sites) {
      const point = map.project([site.latitude, site.longitude], projectionZoom);
      const [q, r] = roundHex((Math.sqrt(3) / 3 * point.x - point.y / 3) / radius, (2 * point.y / 3) / radius);
      const key = `${q}:${r}`;
      if (!bins.has(key)) bins.set(key, { q, r, sites: [], customers: 0 });
      const bin = bins.get(key);
      bin.sites.push(site);
      bin.customers += site.customers;
    }
    return [...bins.values()].map(bin => {
      const center = L.point(radius * Math.sqrt(3) * (bin.q + bin.r / 2), radius * 1.5 * bin.r);
      const points = Array.from({ length: 6 }, (_, index) => {
        const angle = (60 * index - 30) * Math.PI / 180;
        return map.unproject([center.x + radius * Math.cos(angle), center.y + radius * Math.sin(angle)], projectionZoom);
      });
      return { ...bin, points };
    });
  }

  function overviewHexColor(ratio) {
    if (ratio >= .75) return '#ff315d';
    if (ratio >= .45) return '#a23cff';
    if (ratio >= .2) return '#2d6cff';
    return '#222957';
  }

  function renderThailandOverview(sites, target = overviewHexLayer) {
    const bins = overviewHexBins(sites);
    const maximum = Math.max(1, ...bins.map(bin => bin.sites.length));
    for (const bin of bins) {
      const ratio = bin.sites.length / maximum;
      const provinces = [...new Set(bin.sites.map(site => site.province).filter(Boolean))];
      L.polygon(bin.points, {
        renderer: mapRenderer,
        color: ratio >= .2 ? 'rgba(84,220,255,.72)' : 'rgba(90,101,175,.42)',
        weight: 1,
        fillColor: overviewHexColor(ratio),
        fillOpacity: .72 + ratio * .22,
        bubblingMouseEvents: false
      })
        .bindTooltip(`<strong>${bin.sites.length.toLocaleString('th-TH')} Sites</strong><br>${bin.customers.toLocaleString('th-TH')} Customers${provinces.length ? `<br>${escapeHtml(provinces.slice(0, 3).join(', '))}` : ''}`, { sticky: true, opacity: .96 })
        .on('click', () => {
          setViewMode('sites', false);
          const bounds = L.latLngBounds(bin.sites.map(site => [site.latitude, site.longitude]));
          map.flyToBounds(bounds, { padding: [70, 70], maxZoom: 12, duration: .45 });
        })
        .addTo(target);
    }
  }

  function bindLazySitePopup(layer, site) {
    layer.bindTooltip(`${site.siteCode}${site.siteName ? ` · ${site.siteName}` : ''}`, {
      direction: 'top',
      offset: [0, -8],
      opacity: .92
    });
    layer.on('click', () => showSiteDetail(site));
    return layer;
  }

  function renderMap() {
    window.cancelAnimationFrame(mapRenderFrame);
    const generation = ++markerGeneration;
    mapCard?.classList.add('is-rendering');
    mapRenderFrame = window.requestAnimationFrame(() => {
      const startedAt = performance.now();
      renderMapNow(generation).then(duration => {
        if (generation !== markerGeneration) return;
        window.__mod2Perf = window.__mod2Perf || { filters: [], renders: [] };
        window.__mod2Perf.renders = window.__mod2Perf.renders || [];
        window.__mod2Perf.renders.push({ duration, viewMode: state.viewMode, sites: state.mapSites.length });
        if (window.__mod2Perf.renders.length > 20) window.__mod2Perf.renders.shift();
        console.debug('[mod2] renderMap breakdown', { duration, sites: state.mapSites.length });
        window.requestAnimationFrame(() => mapCard?.classList.remove('is-rendering'));
      });
    });
  }

  async function renderMapNow(generation) {
    map.closePopup();
    siteLayer.clearLayers();
    overviewHexLayer.clearLayers();
    const siteTarget = L.layerGroup();
    const overviewTarget = L.layerGroup();
    if (state.viewMode === 'overview') {
      renderThailandOverview(state.filtered, overviewTarget);
      if (generation === markerGeneration) overviewTarget.addTo(overviewHexLayer);
      return 0;
    }
    const renderSites = map.getZoom() >= 10 && !state.searchActive
      ? state.mapSites.filter(site => map.getBounds().pad(.35).contains([site.latitude, site.longitude]))
      : state.mapSites;
    if (state.density) {
      const maxCustomers = Math.max(1, ...renderSites.map(site => site.customers));
      for (const [index, site] of renderSites.entries()) {
        const ratio = Math.max(.15, site.customers / maxCustomers);
        const layer = L.circleMarker([site.latitude, site.longitude], {
          radius: 4 + Math.sqrt(ratio) * 10,
          stroke: false,
          fillColor: gradeColor(site.grade),
          fillOpacity: .22 + ratio * .38,
          renderer: mapRenderer
        });
        bindLazySitePopup(layer, site).addTo(siteTarget);
        if (index % 80 === 79) await new Promise(resolve => window.requestAnimationFrame(resolve));
      }
      if (generation === markerGeneration) siteTarget.addTo(siteLayer);
      return;
    }

    const groups = state.cluster && map.getZoom() < 13
      ? clusterGroups(renderSites)
      : renderSites.map(site => [site]);
    const matchedIds = new Set(state.filtered.map(site => String(site.id)));
    for (const [groupIndex, group] of groups.entries()) {
      if (generation !== markerGeneration) return 0;
      if (group.length === 1) {
        const site = group[0];
        const marker = L.marker([site.latitude, site.longitude], {
          icon: markerIcon(site, state.searchActive && matchedIds.has(String(site.id))),
          title: `${site.siteCode}${site.siteName ? ` · ${site.siteName}` : ''}`,
          riseOnHover: true
        });
        bindLazySitePopup(marker, site).addTo(siteTarget);
        marker.getElement()?.querySelector('.mod2-marker-motion')?.style.setProperty('--marker-delay', `${Math.min(groupIndex, 12) * 14}ms`);
        if (groupIndex % 80 === 79) await new Promise(resolve => window.requestAnimationFrame(resolve));
        continue;
      }
      const latitude = group.reduce((sum, site) => sum + site.latitude, 0) / group.length;
      const longitude = group.reduce((sum, site) => sum + site.longitude, 0) / group.length;
      const size = Math.min(36, 21 + Math.log2(group.length) * 2.8);
      const icon = L.divIcon({
        className: 'mod2-cluster-host',
        html: `<span class="mod2-marker-motion"><span class="mod2-cluster" style="width:${size}px;height:${size}px">${group.length > 999 ? '999+' : group.length}</span></span>`,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2]
      });
      const clusterMarker = L.marker([latitude, longitude], { icon })
        .on('click', () => map.flyTo([latitude, longitude], Math.min(map.getZoom() + 2, 14), { duration: prefersReducedMotion() ? 0 : .35 }))
        .addTo(siteTarget);
      clusterMarker.getElement()?.querySelector('.mod2-marker-motion')?.style.setProperty('--marker-delay', `${Math.min(groupIndex, 12) * 14}ms`);
      if (groupIndex % 80 === 79) await new Promise(resolve => window.requestAnimationFrame(resolve));
    }
    if (generation === markerGeneration) siteTarget.addTo(siteLayer);
  }

  function renderLegend() {
    const counts = new Map();
    for (const site of state.mapSites) {
      if (site.grade) counts.set(site.grade, (counts.get(site.grade) || 0) + 1);
    }
    const sortedEntries = [...counts.entries()].sort((left, right) => right[1] - left[1]);
    const fragment = document.createDocumentFragment();
    for (const [grade, count] of sortedEntries) {
      const item = document.createElement('span');
      item.className = 'legend-item';
      const dot = document.createElement('i');
      dot.style.background = gradeColor(grade);
      const label = document.createElement('span');
      label.textContent = grade;
      label.title = grade;
      const value = document.createElement('b');
      value.textContent = count.toLocaleString('th-TH');
      item.append(dot, label, value);
      fragment.appendChild(item);
    }
    elements.mapLegendItems?.replaceChildren(fragment);
    if (elements.mapLegendCount) elements.mapLegendCount.textContent = counts.size.toLocaleString('th-TH');
    if (elements.mapLegendSummary) {
      const total = sortedEntries.reduce((sum, [, count]) => sum + count, 0);
      elements.mapLegendSummary.textContent = `${counts.size.toLocaleString('th-TH')} ประเภท · ${total.toLocaleString('th-TH')} Sites`;
    }
    if (elements.mapLegendPreview) {
      const preview = document.createDocumentFragment();
      sortedEntries.slice(0, 3).forEach(([grade]) => {
        const dot = document.createElement('i');
        dot.style.background = gradeColor(grade);
        preview.appendChild(dot);
      });
      elements.mapLegendPreview.replaceChildren(preview);
    }
    if (elements.mapLegend) elements.mapLegend.hidden = counts.size === 0;
  }

  function fitAll() {
    if (!state.filtered.length) return;
    const bounds = L.latLngBounds(state.filtered.map(site => [site.latitude, site.longitude]));
    map.flyToBounds(bounds, { padding: [45, 45], maxZoom: 13, duration: .45 });
  }

  function scheduleFilteredMapFocus() {
    if (mapAutoFocusFrame) window.cancelAnimationFrame(mapAutoFocusFrame);
    mapAutoFocusFrame = window.requestAnimationFrame(() => {
      const startedAt = performance.now();
      mapAutoFocusFrame = 0;
      if (state.viewMode === 'overview') {
        const overviewBounds = state.filtered.length
          ? L.latLngBounds(state.filtered.map(site => [site.latitude, site.longitude]))
          : THAILAND_BOUNDS;
        map.flyToBounds(overviewBounds, { padding: [64, 64], maxZoom: 8, duration: .4 });
        recordPerfPhase('autoFit', startedAt, { viewMode: 'overview', sites: state.filtered.length });
        return;
      }
      if (state.filtered.length === 1) {
        const [site] = state.filtered;
        map.flyTo([site.latitude, site.longitude], 13, { duration: prefersReducedMotion() ? 0 : .35 });
      } else if (state.filtered.length > 1) {
        fitAll();
      }
      recordPerfPhase('autoFit', startedAt, { viewMode: state.viewMode, sites: state.filtered.length });
    });
  }

  function focusSite(site, zoom = 15) {
    let opened = false;
    mapFocusInProgress = true;
    const openSiteDetail = () => {
      if (opened) return;
      opened = true;
      mapFocusInProgress = false;
      map.off('moveend', openSiteDetail);
      showSiteDetail(site);
    };
    map.once('moveend', openSiteDetail);
    map.flyTo([site.latitude, site.longitude], zoom, { duration: prefersReducedMotion() ? 0 : .45 });
    window.setTimeout(openSiteDetail, 700);
  }

  function siteFromNotification(notification) {
    const existing = state.sites.find(site => Number(site.id) === Number(notification.siteId));
    if (existing) return existing;
    return {
      id: notification.siteId,
      siteCode: notification.siteCode || '',
      siteName: notification.siteName || '',
      type: '',
      grade: '',
      regional: '',
      area: '',
      district: notification.district || '',
      province: notification.province || '',
      latitude: Number(notification.latitude),
      longitude: Number(notification.longitude),
      customers: 0,
      nodeEquipment: '',
      owner: '',
      opex: 0,
      remark: ''
    };
  }

  function closeCommentNotifications() {
    elements.commentNotificationPanel.hidden = true;
    elements.commentNotificationBtn.setAttribute('aria-expanded', 'false');
  }

  function markCommentNotificationsSeen() {
    const latest = state.notifications[0]?.createdAt;
    if (!latest) return;
    state.commentLastSeenAt = latest;
    localStorage.setItem(COMMENT_NOTIFICATIONS_KEY, latest);
    renderCommentNotifications();
  }

  function newCommentCount() {
    const seen = state.commentLastSeenAt ? Date.parse(state.commentLastSeenAt) : 0;
    return state.notifications.filter(item => Date.parse(item.createdAt) > seen).length;
  }

  function renderCommentNotifications() {
    if (!elements.commentNotifications) return;
    const enabled = Boolean(state.user && isAdmin());
    elements.commentNotifications.hidden = !enabled;
    if (!enabled) {
      closeCommentNotifications();
      return;
    }
    const count = newCommentCount();
    elements.commentNotificationCount.textContent = count > 99 ? '99+' : String(count);
    elements.commentNotificationBtn.classList.toggle('has-new', count > 0);
    if (!state.notifications.length) {
      elements.commentNotificationList.innerHTML = '<span class="comment-notification-empty">ยังไม่มีความคิดเห็นใหม่</span>';
      return;
    }
    const seen = state.commentLastSeenAt ? Date.parse(state.commentLastSeenAt) : 0;
    elements.commentNotificationList.replaceChildren(...state.notifications.map(item => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `comment-notification-item${Date.parse(item.createdAt) > seen ? ' is-new' : ''}`;
      button.innerHTML = `
        <strong>${escapeHtml(item.siteCode || `Site ${item.siteId}`)}${item.siteName ? ` · ${escapeHtml(item.siteName)}` : ''}</strong>
        <span>${escapeHtml(item.body)}</span>
        <small>${escapeHtml(item.authorName)} · ${escapeHtml(new Date(item.createdAt).toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' }))}</small>`;
      button.addEventListener('click', () => {
        closeCommentNotifications();
        const site = siteFromNotification(item);
        if (!Number.isFinite(site.latitude) || !Number.isFinite(site.longitude)) {
          toast('ไม่พบพิกัดของไซต์นี้', 'error');
          return;
        }
        if (!state.filtered.some(filtered => Number(filtered.id) === Number(site.id))) {
          syncSiteSearch('');
          for (const select of Object.values(filterElements)) select.value = '';
          populateFilters();
          applyFilters(false);
        }
        focusSite(site);
      });
      return button;
    }));
  }

  async function loadCommentNotifications({ silent = true } = {}) {
    if (!state.user || !isAdmin()) {
      state.notifications = [];
      renderCommentNotifications();
      return;
    }
    try {
      const payload = await authenticatedJson('/api/mod2/comments/notifications?limit=30');
      state.notifications = payload.notifications || [];
      renderCommentNotifications();
    } catch (error) {
      renderCommentNotifications();
      if (!silent) toast(`โหลดแจ้งเตือนไม่สำเร็จ: ${error.message}`, 'error');
    }
  }

  function scheduleCommentNotifications() {
    window.clearInterval(notificationTimer);
    if (!state.user || !isAdmin()) return;
    notificationTimer = window.setInterval(() => loadCommentNotifications().catch(() => {}), 45000);
  }

  function csvCell(value) {
    let text = String(value ?? '');
    if (/^[=+\-@]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  }

  function currentFilterSignature() {
    return JSON.stringify({
      query: elements.mapSiteSearch.value.trim(),
      filters: Object.fromEntries(Object.entries(filterElements).map(([key, select]) => [key, [...selectedValues(select)].sort()]))
    });
  }

  function exportChangedMessage() {
    toast('ข้อมูลหรือสิทธิ์เปลี่ยน กรุณาตรวจสอบก่อนส่งออกอีกครั้ง', 'error');
  }

  function exportCsv() {
    if (!state.loaded) {
      toast('ข้อมูลยังตรวจความครบไม่ได้ กรุณาลองใหม่ก่อนส่งออก', 'error');
      return;
    }
    const roleLabel = isAdmin() ? 'Admin' : 'ผู้ใช้งาน';
    const filterSignature = currentFilterSignature();
    // validator marker: const exportSites = isAdmin() ? state.sites : state.filtered
    const exportSites = [...state.filtered];
    if (!exportSites.length) {
      toast('ไม่มีข้อมูลสำหรับส่งออก', 'error');
      return;
    }
    const filterLabel = elements.mapSiteSearch.value.trim() || 'ตัวกรองที่เลือก';
    if (!window.confirm(`ส่งออก CSV ในสิทธิ์ ${roleLabel} · ${filterLabel} · ${exportSites.length.toLocaleString('th-TH')} แถวหรือไม่?`)) return;
    const snapshot = Object.freeze({
      sites: Object.freeze(exportSites),
      role: roleLabel,
      scope: profileScopeKey(state.profile),
      revision: state.loadRevision,
      filterSignature,
      userId: state.user?.id || ''
    });
    const headers = [
      'Site Code', 'Site Name', 'Type of Digit', 'Site Grade', 'Regional', 'UIH Area',
      'District', 'Province', 'Latitude', 'Longitude', 'Customers', 'Node Equipment',
      'Owner', ...(snapshot.role === 'Admin' ? ['Opex'] : []), 'Remark'
    ];
    const rows = snapshot.sites.map(site => [
      site.siteCode, site.siteName, site.type, site.grade, site.regional, site.area,
      site.district, site.province, site.latitude, site.longitude, site.customers,
      site.nodeEquipment, site.owner, ...(snapshot.role === 'Admin' ? [site.opex] : []), site.remark
    ]);
    const csv = `\uFEFF${[headers, ...rows].map(row => row.map(csvCell).join(',')).join('\r\n')}`;
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const unchanged = state.loaded && !state.loading && state.user?.id === snapshot.userId
      && profileScopeKey(state.profile) === snapshot.scope
      && (isAdmin() ? 'Admin' : 'ผู้ใช้งาน') === snapshot.role
      && state.loadRevision === snapshot.revision
      && currentFilterSignature() === snapshot.filterSignature
      && state.filtered.length === snapshot.sites.length
      && state.filtered.every((site, index) => String(site.id) === String(snapshot.sites[index].id));
    if (!unchanged) {
      URL.revokeObjectURL(url);
      exportChangedMessage();
      return;
    }
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `MOD2_Site_Facility_${new Date().toISOString().slice(0, 10)}.csv`;
    anchor.click();
    URL.revokeObjectURL(url);
    toast(`ส่งออก ${snapshot.sites.length.toLocaleString('th-TH')} sites (${snapshot.role} · ${filterLabel}) แล้ว`, 'success');
  }

  function clearLoadedSiteState({ clearRestore = true, invalidateSave = false } = {}) {
    state.sites = [];
    state.filtered = [];
    state.mapSites = [];
    state.searchActive = false;
    state.loaded = false;
    invalidateSearchIndex();
    closeMod1RouteDetail();
    closeSiteDetail();
    map.closePopup();
    siteLayer.clearLayers();
    overviewHexLayer.clearLayers();
    Object.values(mod1RouteLayers).forEach(layer => layer.clearLayers());
    window.clearTimeout(filterRenderTimer);
    filterRenderTimer = 0;
    if (invalidateSave) invalidateSiteSave({ resetUnknown: true });
    if (clearRestore) {
      documentRestore.restored = false;
      documentRestore.viewMode = null;
      documentRestore.search = '';
      documentRestore.filters = null;
    }
  }

  function invalidateSiteSave({ resetUnknown = false } = {}) {
    siteSaveGeneration += 1;
    if (resetUnknown) siteSaveUnknown = false;
  }

  function rememberTransientState() {
    documentRestore.viewMode = state.viewMode;
    documentRestore.search = elements.mapSiteSearch?.value || '';
    documentRestore.filters = Object.fromEntries(Object.entries(filterElements).map(([key, select]) => [key, [...select.selectedOptions].map(option => option.value)]));
  }

  function restoreTransientStateOnce() {
    if (documentRestore.restored || !state.loaded || !state.user) return;
    documentRestore.restored = true;
    for (const [key, values] of Object.entries(documentRestore.filters || {})) {
      const select = filterElements[key];
      if (select) [...select.options].forEach(option => { option.selected = values.includes(option.value); });
    }
    if (elements.mapSiteSearch) elements.mapSiteSearch.value = documentRestore.search;
    if (documentRestore.viewMode) setViewMode(documentRestore.viewMode, false);
    applyFilters(false);
  }

  function profileScopeKey(profile) {
    return JSON.stringify({ role: profile?.role || 'user', permissions: profile?.permissions || null });
  }

  async function applySession(session, { showGate = true, reloadData = false } = {}) {
    const verificationGeneration = ++sessionVerificationGeneration;
    const previousResolve = resolveSessionVerification;
    previousResolve(Object.freeze({ verified: false, superseded: true }));
    let resolveVerification;
    sessionVerificationWaiter = new Promise(resolve => { resolveVerification = resolve; });
    resolveSessionVerification = resolveVerification;
    let verified = false;
    const finishVerification = value => {
      if (verificationGeneration === sessionVerificationGeneration) resolveVerification(Object.freeze({ verified: Boolean(value), superseded: false }));
      return Boolean(value);
    };
    const isLatest = () => verificationGeneration === sessionVerificationGeneration;
    const previousUser = state.user;
    const previousProfile = state.profile;
    const previousProfileScope = profileScopeKey(previousProfile);
    const nextUser = session?.user || null;
    let nextProfile = null;
    try {
      if (previousUser && !nextUser) clearUiStorage('session_revoked');
      if (nextUser) {
        try {
          const profile = await loadProfile(nextUser);
          if (!isLatest()) return false;
          nextProfile = profile;
        } catch (error) {
          if (!isLatest()) return false;
          await sleep(600);
          try {
            nextProfile = await loadProfile(nextUser);
          } catch (retryError) {
            if (!isLatest()) return false;
            const accessDenied = retryError?.code === '401' || retryError?.code === '403' || retryError?.code === 401 || retryError?.code === 403
              || /ระงับ|suspend|forbidden|permission denied|not allowed/i.test(String(retryError?.message || ''));
            if (!accessDenied) {
              state.user = previousUser;
              state.profile = previousProfile;
              notifyVerificationFailure();
              return false;
            }
            clearLoadedSiteState({ invalidateSave: true });
            state.notifications = [];
            window.clearInterval(notificationTimer);
            renderCommentNotifications();
            updateMetrics();
            state.user = null;
            state.profile = null;
            trustedState.profileRef = null;
            trustedState.authEpoch += 1;
            window.dispatchEvent(new CustomEvent('permissionout:trusted-invalidated', { detail: { authEpoch: trustedState.authEpoch } }));
            updateAccountUi();
            try {
              await client.auth.signOut();
            } finally {
              clearUiStorage('profile_access_denied');
              if (showGate) showAuth(retryError.message);
            }
            return false;
          }
        }
      }
      if (!isLatest()) return false;
      state.user = nextUser;
      state.profile = nextProfile;
      invalidateSearchIndex();
      const identityChanged = previousUser?.id !== nextUser?.id;
      const profileScopeChanged = previousProfileScope !== profileScopeKey(nextProfile);
      if (identityChanged || profileScopeChanged) {
        trustedState.authEpoch += 1;
        window.dispatchEvent(new CustomEvent('permissionout:trusted-invalidated', { detail: { authEpoch: trustedState.authEpoch } }));
      }
      trustedState.profileRef = state.profile;
      if (identityChanged || profileScopeChanged) clearLoadedSiteState({ invalidateSave: true });
      updateAccountUi();
      if (!nextUser) {
        clearLoadedSiteState({ invalidateSave: true });
        state.notifications = [];
        window.clearInterval(notificationTimer);
        renderCommentNotifications();
        updateMetrics();
        setHealth('รอเข้าสู่ระบบ');
        setLoading(false);
        if (showGate) showAuth();
        return false;
      }
      if (reloadData || !state.loaded) {
        try {
          await loadSites(reloadData);
        } catch (error) {
          if (!isLatest()) return false;
          setLoading(false);
          setHealth('โหลดไม่สำเร็จ', 'error');
          toast(`โหลดข้อมูลไม่สำเร็จ: ${error.message}`, 'error');
          return false;
        } finally {
          if (isLatest() && state.loading) setLoading(false);
        }
      }
      if (!isLatest()) return false;
      restoreTransientStateOnce();
      await loadCommentNotifications().catch(() => {});
      if (!isLatest()) return false;
      scheduleCommentNotifications();
      verified = true;
      verificationFailureNotified = false;
      return true;
    } finally {
      finishVerification(verified);
    }
  }

  for (const select of Object.values(filterElements)) {
    select.addEventListener('change', () => {
      rememberTransientState();
      populateFilters();
      applyFilters(true);
      if (select === filterElements.area && selectedValues(filterElements.area).size) setViewMode('sites', false);
      syncMod1RouteLayers();
    });
  }

  function setAreaDropdownExpanded(expanded) {
    elements.filterAreaPanel.hidden = !expanded;
    elements.filterAreaToggle.setAttribute('aria-expanded', String(expanded));
  }

  elements.filterAreaToggle.addEventListener('click', () => {
    setAreaDropdownExpanded(elements.filterAreaPanel.hidden);
  });
  elements.clearAreaFilter.addEventListener('click', () => {
    [...filterElements.area.options].forEach(option => { option.selected = false; });
    filterElements.area.dispatchEvent(new Event('change', { bubbles: true }));
  });
  document.addEventListener('click', event => {
    if (!event.target.closest('.filter-area-dropdown')) setAreaDropdownExpanded(false);
  });
  document.addEventListener('keydown', event => {
    if (!elements.filterAreaPanel.hidden && esc.claim(event, 'popover')) {
      setAreaDropdownExpanded(false);
      elements.filterAreaToggle.focus();
    }
  });

  elements.showMaxiRoutes?.addEventListener('change', syncMod1RouteLayers);
  elements.showRd03Routes?.addEventListener('change', syncMod1RouteLayers);
  elements.mapSiteSearch?.addEventListener('input', rememberTransientState);

  function setOutputMenuExpanded(expanded) {
    const isExpanded = Boolean(expanded);
    elements.mapOutputToggle?.setAttribute('aria-expanded', String(isExpanded));
    if (elements.mapOutputPanel) elements.mapOutputPanel.hidden = !isExpanded;
  }

  function setViewMode(mode, persist = true) {
    const startedAt = performance.now();
    const nextMode = ['overview', 'sites', 'density'].includes(mode) ? mode : 'overview';
    state.viewMode = nextMode;
    state.cluster = nextMode === 'sites';
    state.density = nextMode === 'density';
    mapCard?.classList.toggle('is-overview-mode', nextMode === 'overview');
    elements.thailandOverviewHud.hidden = nextMode !== 'overview';
    elements.overviewBtn.classList.toggle('is-active', nextMode === 'overview');
    elements.clusterBtn.classList.toggle('is-active', nextMode === 'sites');
    elements.heatBtn.classList.toggle('is-active', nextMode === 'density');
    elements.overviewBtn.setAttribute('aria-pressed', String(nextMode === 'overview'));
    elements.clusterBtn.setAttribute('aria-pressed', String(nextMode === 'sites'));
    elements.heatBtn.setAttribute('aria-pressed', String(nextMode === 'density'));
    renderMap();
    renderLegend();
    if (nextMode === 'overview') map.flyToBounds(THAILAND_BOUNDS, { padding: [42, 42], maxZoom: 6, duration: prefersReducedMotion() ? 0 : .45 });
    rememberTransientState();
    recordPerfPhase('setViewMode', startedAt, { viewMode: nextMode });
  }

  elements.opexReportBtn.addEventListener('click', () => {
    setOutputMenuExpanded(false);
    openOpexReport();
  });

  function syncSiteSearch(value) {
    elements.mapSiteSearch.value = value;
  }

  function hideSearchSuggestions() {
    state.searchSuggestions = [];
    elements.mapSearchSuggestions.hidden = true;
    elements.mapSearchSuggestions.replaceChildren();
  }

  function renderSearchSuggestions(value) {
    const query = value.trim().toLocaleLowerCase('th');
    if (!query || state.searchComposing || !state.loaded) return hideSearchSuggestions();
    const suggestions = [];
    const seen = new Set();
    for (const { site, searchable } of getSearchIndex()) {
      if (!searchable.includes(query)) continue;
      const label = site.siteCode || site.siteName || String(site.id);
      if (seen.has(label)) continue;
      seen.add(label);
      suggestions.push({ label, detail: [site.siteName, site.province].filter(Boolean).join(' · '), value: label });
      if (suggestions.length === 5) break;
    }
    state.searchSuggestions = suggestions;
    elements.mapSearchSuggestions.replaceChildren(...suggestions.map((suggestion, index) => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.role = 'option';
      button.dataset.index = String(index);
      button.innerHTML = `<b>${escapeHtml(suggestion.label)}</b><small>${escapeHtml(suggestion.detail)}</small>`;
      item.appendChild(button);
      return item;
    }));
    elements.mapSearchSuggestions.hidden = suggestions.length === 0;
  }

  function scheduleSiteSearch(source) {
    syncSiteSearch(source.value);
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => applyFilters(false), 220);
  }

  function clearSiteSearch(focusTarget, autoFit = true) {
    window.clearTimeout(searchTimer);
    syncSiteSearch('');
    hideSearchSuggestions();
    applyFilters(autoFit);
    focusTarget?.focus();
  }

  function handleSiteSearchKeydown(event) {
    if (state.searchComposing || event.isComposing || event.keyCode === 229) return;
    if (!elements.mapSearchSuggestions.hidden && esc.claim(event, 'popover')) {
      hideSearchSuggestions();
      return;
    }
    if (event.currentTarget.value && esc.claim(event, 'popover')) {
      clearSiteSearch(event.currentTarget);
      return;
    }
    if (event.key !== 'Enter') return;
    event.preventDefault();
    window.clearTimeout(searchTimer);
    hideSearchSuggestions();
    syncSiteSearch(event.currentTarget.value);
    applyFilters(false);
    if (state.filtered.length === 1) {
      setViewMode('sites', false);
      focusSite(state.filtered[0], 13);
    }
    else if (state.filtered.length > 1) fitAll();
  }

  elements.mapSiteSearch.addEventListener('compositionstart', () => {
    state.searchComposing = true;
    window.clearTimeout(searchTimer);
    hideSearchSuggestions();
  });
  elements.mapSiteSearch.addEventListener('compositionend', event => {
    state.searchComposing = false;
    scheduleSiteSearch(event.currentTarget);
    renderSearchSuggestions(event.currentTarget.value);
  });
  elements.mapSiteSearch.addEventListener('input', event => {
    if (state.searchComposing || event.isComposing) return;
    scheduleSiteSearch(elements.mapSiteSearch);
    renderSearchSuggestions(event.currentTarget.value);
  });
  elements.mapSiteSearch.addEventListener('keydown', handleSiteSearchKeydown);
  elements.mapSearchSuggestions.addEventListener('click', event => {
    const button = event.target.closest('button[data-index]');
    if (!button) return;
    const suggestion = state.searchSuggestions[Number(button.dataset.index)];
    if (!suggestion) return;
    syncSiteSearch(suggestion.value);
    hideSearchSuggestions();
    applyFilters(false);
    elements.mapSiteSearch.focus();
  });
  elements.clearMapSearch.addEventListener('click', () => {
    clearSiteSearch(elements.mapSiteSearch);
  });
  elements.resetFilters.addEventListener('click', () => {
    resetAllFilters({ autoFit: true });
  });
  elements.clearMapFilters.addEventListener('click', () => resetAllFilters({ focusSearch: true, autoFit: true }));
  elements.emptyResetFilters.addEventListener('click', () => resetAllFilters({ focusSearch: true, autoFit: true }));
  elements.reloadBtn.addEventListener('click', () => loadSites(true).catch(() => {}));
  elements.retryLoadBtn?.addEventListener('click', () => loadSites(true).catch(() => {}));
  elements.overviewBtn.addEventListener('click', () => setViewMode('overview'));
  elements.clusterBtn.addEventListener('click', () => setViewMode('sites'));
  elements.heatBtn.addEventListener('click', () => setViewMode('density'));
  elements.fitBtn.addEventListener('click', fitAll);
  elements.sidebarToggle?.addEventListener('click', () => {
    setSidebarCollapsed(!elements.workspace?.classList.contains('is-sidebar-collapsed'));
  });
  elements.mapCard?.addEventListener('click', () => {
    if (window.matchMedia('(max-width: 820px)').matches && !elements.workspace?.classList.contains('is-sidebar-collapsed')) {
      setSidebarCollapsed(true);
    }
  });
  elements.mapLegendToggle?.addEventListener('click', () => {
    setLegendExpanded(elements.mapLegendToggle.getAttribute('aria-expanded') !== 'true');
  });
  function setMapFocus(focused, persist = true) {
    document.body.classList.toggle('mod2-map-focus', focused);
    elements.mapFocusToggle.setAttribute('aria-pressed', String(focused));
    elements.mapFocusToggle.title = focused ? 'ออกจากโหมดเต็มจอ' : 'เข้าสู่โหมดเต็มจอ';
    const text = elements.mapFocusToggle.querySelector('.map-focus-toggle-text');
    if (text) text.textContent = focused ? 'ออกจากเต็มจอ' : 'เต็มจอ';
    if (persist) localStorage.setItem(MAP_FOCUS_KEY, focused ? '1' : '0');
    if (prefersReducedMotion()) map.invalidateSize({ animate: false });
    else window.setTimeout(() => map.invalidateSize(), 280);
  }
  elements.mapFocusToggle.addEventListener('click', () => {
    setMapFocus(!document.body.classList.contains('mod2-map-focus'));
  });
  elements.mapOutputToggle?.addEventListener('click', () => {
    setOutputMenuExpanded(elements.mapOutputToggle.getAttribute('aria-expanded') !== 'true');
  });
  elements.exportBtn.addEventListener('click', () => {
    setOutputMenuExpanded(false);
    exportCsv();
  });
  elements.accountBtn.addEventListener('click', showAccount);
  elements.commentNotificationBtn?.addEventListener('click', () => {
    const opening = elements.commentNotificationPanel.hidden;
    elements.commentNotificationPanel.hidden = !opening;
    elements.commentNotificationBtn.setAttribute('aria-expanded', String(opening));
    if (opening) {
      markCommentNotificationsSeen();
      loadCommentNotifications({ silent: false }).catch(() => {});
    }
  });
  elements.commentNotificationRefresh?.addEventListener('click', () => loadCommentNotifications({ silent: false }));
  elements.modalClose.addEventListener('click', () => closeModal());
  elements.mod1RouteDetailClose?.addEventListener('click', () => closeMod1RouteDetail({ restoreFocus: true }));
  elements.siteDetailClose?.addEventListener('click', () => closeSiteDetail({ restoreFocus: true }));
  elements.modalBackdrop.addEventListener('click', event => {
    if (event.target === elements.modalBackdrop) closeModal();
  });
  document.addEventListener('click', event => {
    if (elements.commentNotifications && !elements.commentNotifications.contains(event.target)) {
      closeCommentNotifications();
    }
    if (elements.mapOutputMenu && !elements.mapOutputMenu.contains(event.target)) {
      setOutputMenuExpanded(false);
    }
  });
  document.addEventListener('keydown', event => {
    const target = event.target;
    const isEditing = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target?.isContentEditable;
    if (!elements.modalBackdrop.hidden && esc.claim(event, 'dialog')) {
      closeModal();
      return;
    }
    if (!elements.mod1RouteDetailDrawer?.hidden && esc.claim(event, 'drawer')) {
      closeMod1RouteDetail({ restoreFocus: true });
      return;
    }
    if (!elements.siteDetailDrawer?.hidden && esc.claim(event, 'drawer')) {
      closeSiteDetail({ restoreFocus: true });
      return;
    }
    if ((event.key === '/' || (event.key.toLocaleLowerCase() === 'k' && (event.ctrlKey || event.metaKey))) && !isEditing && elements.modalBackdrop.hidden) {
      event.preventDefault();
      elements.mapSiteSearch.focus();
      elements.mapSiteSearch.select();
      return;
    }
    if (elements.mapOutputToggle?.getAttribute('aria-expanded') === 'true' && esc.claim(event, 'popover')) {
      setOutputMenuExpanded(false);
      elements.mapOutputToggle.focus();
      return;
    }
    if (elements.mapLegendToggle?.getAttribute('aria-expanded') === 'true' && esc.claim(event, 'popover')) {
      setLegendExpanded(false);
      elements.mapLegendToggle.focus();
      return;
    }
    if (window.matchMedia('(max-width: 820px)').matches && !elements.workspace?.classList.contains('is-sidebar-collapsed') && esc.claim(event, 'panel')) {
      setSidebarCollapsed(true);
      elements.sidebarToggle?.focus();
      return;
    }
    if (document.body.classList.contains('mod2-map-focus') && esc.claim(event, 'map')) {
      setMapFocus(false);
    }
  });
  reducedMotionQuery.addEventListener?.('change', () => {
    document.documentElement.classList.toggle('reduce-motion-active', prefersReducedMotion());
    if (prefersReducedMotion()) {
      window.cancelAnimationFrame(mapRenderFrame);
      window.cancelAnimationFrame(mapAutoFocusFrame);
      map.invalidateSize({ animate: false });
    }
  });
  map.on('zoomend', () => {
    if (mapFocusInProgress || map._popup?.isOpen?.()) return;
    if (state.cluster && !state.density) renderMap();
  });
  map.on('moveend', () => {
    if (mapFocusInProgress || map._popup?.isOpen?.()) return;
    if (map.getZoom() >= 10 && !state.searchActive) renderMap();
  });

  window.permissionOutAdminContext = {
    client,
    getCurrentUser: () => state.user,
    getCurrentProfile: () => state.profile,
    canAccessModule,
    openModal,
    closeModal,
    getModalOwner: () => modalOwner?.token ? Object.freeze({ token: modalOwner.token }) : null,
    waitForSessionVerification: () => sessionVerificationWaiter,
    releaseLoading,
    isCurrentModal: (content, token) => Boolean(modalOwner && modalOwner.content === content && (!token || modalOwner.token === token) && !elements.modalBackdrop.hidden && modalOwner.authEpoch === trustedState.authEpoch && modalOwner.accountId === (state.user?.id || null) && modalOwner.role === (state.profile?.role || null) && modalOwner.permissions === JSON.stringify(state.profile?.permissions || {})), 
    toast,
    escapeHtml
  };

  async function initialize() {
    restoreSidebarState();
    restoreLegendState();
    setViewMode(state.viewMode, false);
    updateAccountUi();
    if (!client) {
      setHealth('ตั้งค่าไม่ครบ', 'error');
      setLoading(false);
      const content = document.createElement('p');
      content.className = 'auth-note';
      content.textContent = 'ยังไม่ได้ตั้งค่า SUPABASE_URL และ SUPABASE_PUBLISHABLE_KEY ใน Cloudflare Worker';
      openModal('ระบบ Cloud ยังไม่พร้อม', 'กรุณาติดต่อผู้ดูแลระบบ', content, false);
      return;
    }
    const { data } = await getSessionWithRetry();
    await applySession(data.session, { showGate: true });
    client.auth.onAuthStateChange((event, session) => {
      const sameUser = Boolean(session?.user?.id && state.user?.id === session.user.id);
      if ((event === 'TOKEN_REFRESHED' || event === 'SIGNED_IN') && sameUser) return;
      window.setTimeout(() => applySession(session, { showGate: true }).catch(error => {
        toast(error.message || 'ตรวจสอบเซสชันไม่สำเร็จ', 'error');
      }), 0);
    });
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  }

  requestAnimationFrame(() => {
    setMapFocus(localStorage.getItem(MAP_FOCUS_KEY) === '1', false);
    map.invalidateSize();
    initialize().catch(error => {
      setLoading(false);
      setHealth('เริ่มระบบไม่สำเร็จ', 'error');
      toast(error.message, 'error');
    });
  });
  installCrossTabInvalidation();
})();

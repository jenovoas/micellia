import {
    ADMIN_USER_ROLES,
    ADMIN_USERS_ENDPOINTS,
    AdminUsersApi,
    type AdminUser,
    type AdminUserRole,
    type AdminUserStatusFilter,
    type ListUsersQuery,
    type ListUsersResponse,
    type ResetPasswordPayload,
} from "../services/adminUsersApi";
import {
    AdminApi,
    ORDER_STATUSES,
    type AuthSession,
    type Order,
    type OrderStatus,
    type TruthSyncVerification,
} from "../services/adminApi";
import { ApiError, errorMessage, type FetchLike } from "../services/http";
import { clear, formatAmount, h, icon, setHidden } from "./dom";
import { renderLedgerContent, renderLoading, renderNotice, renderOrdersTable, renderOverview, renderUsersTable, roleLabel, type LoadState } from "./render";
import { S60 } from "./s60";

const VIEWS = ["resumen", "pedidos", "usuarios", "monitoreo", "ledger"] as const;
type ViewName = (typeof VIEWS)[number];

const VIEW_TITLES: Record<ViewName, string> = {
    resumen: "Resumen",
    pedidos: "Pedidos",
    usuarios: "Usuarios y accesos",
    monitoreo: "Monitoreo",
    ledger: "Ledger TruthSync",
};

const STATE_ORDER = [
    "PREPARACION",
    "INCUBACION",
    "INDUCCION",
    "FRUCTIFICACION",
    "COSECHA",
    "SANITIZACION",
] as const;

interface ChamberState {
    name: string;
    description: string;
    badgeClass: string;
}

const CHAMBER_STATES: Record<string, ChamberState> = {
    PREPARACION: {
        name: "Preparación",
        description: "Fase de ingreso manual de lote y trazabilidad física del sustrato. Esperando inoculación.",
        badgeClass: "badge--warning",
    },
    INCUBACION: {
        name: "Incubación",
        description: "Oscuridad total. Alta concentración de CO₂ para desarrollo del micelio. Humedad templada.",
        badgeClass: "badge--warning",
    },
    INDUCCION: {
        name: "Inducción",
        description: "Choque térmico (descenso de temperatura a 18-20 °C) y lumínico para inducir formación de primordios.",
        badgeClass: "badge--warning",
    },
    FRUCTIFICACION: {
        name: "Fructificación",
        description: "Humedad relativa en 85-95 %, temperatura de 18-22 °C, máxima aireación HEPA (CO₂ bajo control).",
        badgeClass: "badge--active",
    },
    COSECHA: {
        name: "Cosecha",
        description: "Retiro y pesaje manual de cuerpos fructíferos. Registro de rendimiento en TruthSync.",
        badgeClass: "badge--active",
    },
    SANITIZACION: {
        name: "Sanitización",
        description: "Limpieza estructural y pasteurización manual de la cámara de fructificación.",
        badgeClass: "badge--warning",
    },
    CONTAMINACION_ALERTA: {
        name: "Alerta: contaminación",
        description: "¡Peligro! Presunta espora ajena detectada o caída de flujo de aire. Compuertas de aireación cerradas herméticamente.",
        badgeClass: "badge--danger",
    },
};

type LogType = "info" | "success" | "warning" | "error";

interface LogEntry {
    time: string;
    type: LogType;
    text: string;
}

type WsStatus = "idle" | "connecting" | "connected" | "disconnected";

export interface AdminAppDeps {
    api?: AdminApi;
    usersApi?: AdminUsersApi;
    fetchImpl?: FetchLike;
    webSocketFactory?: (url: string) => WebSocket | null;
}

type DocumentWithViewTransition = Document & {
    startViewTransition?: (callback: () => void) => unknown;
};

function isAdminUserRole(value: string): value is AdminUserRole {
    return (ADMIN_USER_ROLES as readonly string[]).includes(value);
}

function isValidEmail(value: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

export class AdminApp {
    private readonly doc: Document;
    private readonly win: Window;
    private readonly api: AdminApi;
    private readonly usersApi: AdminUsersApi;
    private readonly createWebSocket: (url: string) => WebSocket | null;

    private session: AuthSession | null = null;
    private eventsBound = false;
    private activeView: ViewName = "resumen";

    private ordersState: LoadState<Order[]> = { status: "idle" };
    private truthState: LoadState<TruthSyncVerification> = { status: "idle" };
    private usersState: LoadState<ListUsersResponse> = { status: "idle" };
    private usersQuery: ListUsersQuery = {};
    private usersHasLoaded = false;
    private readonly usersCache = new Map<string, AdminUser>();

    private ordersSearch = "";
    private ordersStatus = "";

    private ordersRequestId = 0;
    private truthRequestId = 0;
    private usersRequestId = 0;
    private authCheckToken = 0;
    private readonly listenerController = new AbortController();

    private drawerOpen = false;
    private dialogReturnFocus: HTMLElement | null = null;

    private socket: WebSocket | null = null;
    private wsReconnectTimer: number | null = null;
    private wsStatus: WsStatus = "idle";
    private currentChamberState: string | null = null;
    private currentLogTab: "obs" | "sec" = "obs";
    private readonly logsObs: LogEntry[] = [];
    private readonly logsSec: LogEntry[] = [];

    constructor(doc: Document = document, deps: AdminAppDeps = {}) {
        this.doc = doc;
        this.win = doc.defaultView ?? window;
        const fetchImpl = deps.fetchImpl;
        this.api = deps.api ?? new AdminApi(fetchImpl ? { fetchImpl } : {});
        this.usersApi = deps.usersApi ?? new AdminUsersApi(fetchImpl ? { fetchImpl } : {});
        this.createWebSocket =
            deps.webSocketFactory ??
            ((url: string) => {
                if (typeof globalThis.WebSocket !== "function") return null;
                return new globalThis.WebSocket(url);
            });
    }

    async start(): Promise<void> {
        this.bindStaticEvents();
        await this.checkSession();
    }

    destroy(): void {
        this.listenerController.abort();
        this.stopRealtime();
        this.closeOpenDialogs();
        this.session = null;
    }

    /* ------------------------------------------------------------------ */
    /* Utilidades DOM                                                      */
    /* ------------------------------------------------------------------ */

    private el<T extends HTMLElement = HTMLElement>(id: string): T {
        const element = this.doc.getElementById(id);
        if (!element) throw new Error(`Elemento no encontrado: #${id}`);
        return element as T;
    }

    private setFieldError(
        input: HTMLInputElement | HTMLSelectElement,
        errorEl: HTMLElement,
        message: string | null,
    ): void {
        if (message) {
            errorEl.textContent = message;
            errorEl.hidden = false;
            input.setAttribute("aria-invalid", "true");
        } else {
            errorEl.textContent = "";
            errorEl.hidden = true;
            input.removeAttribute("aria-invalid");
        }
    }

    private setAlert(element: HTMLElement, message: string | null): void {
        if (message) {
            element.textContent = message;
            element.hidden = false;
        } else {
            element.textContent = "";
            element.hidden = true;
        }
    }

    private checkedRadioValue(name: string): string {
        const checked = this.doc.querySelector<HTMLInputElement>(`input[name="${name}"]:checked`);
        return checked?.value ?? "";
    }

    private static errorDetail(error: unknown): string {
        if (error instanceof ApiError) {
            const status = error.status > 0 ? ` (HTTP ${error.status})` : "";
            return `${error.message}${status}`;
        }
        return errorMessage(error);
    }

    /* ------------------------------------------------------------------ */
    /* Sesión y acceso                                                     */
    /* ------------------------------------------------------------------ */

    private bindStaticEvents(): void {
        if (this.eventsBound) return;
        this.eventsBound = true;
        const signal = this.listenerController.signal;

        this.win.addEventListener("hashchange", () => {
            if (!this.session) return;
            this.activateView(this.getViewFromHash());
        }, { signal });

        this.el("mobile-menu-toggle").addEventListener("click", () => {
            if (this.drawerOpen) this.closeDrawer();
            else this.openDrawer();
        });
        this.el("nav-scrim").addEventListener("click", () => this.closeDrawer());
        for (const link of this.doc.querySelectorAll<HTMLAnchorElement>("[data-view-link]")) {
            link.addEventListener("click", () => this.closeDrawer({ restoreFocus: false }));
        }
        for (const link of this.doc.querySelectorAll<HTMLAnchorElement>("#admin-sidebar a[href]")) {
            link.addEventListener("click", () => this.closeDrawer({ restoreFocus: false }));
        }

        this.doc.addEventListener("keydown", (event) => {
            if (!this.drawerOpen) return;
            if (event.key === "Escape") {
                event.preventDefault();
                this.closeDrawer();
            } else if (event.key === "Tab") {
                this.trapDrawerFocus(event);
            }
        }, { signal });

        this.win.addEventListener("resize", () => {
            if (this.drawerOpen && this.win.innerWidth > 960) this.closeDrawer({ restoreFocus: false });
        }, { signal });

        this.el("logout-button").addEventListener("click", () => {
            void this.handleLogout();
        });
        this.el("retry-session-button").addEventListener("click", () => {
            void this.checkSession();
        });

        const staffForm = this.el<HTMLFormElement>("staff-login-form");
        staffForm.addEventListener("submit", (event) => {
            event.preventDefault();
            void this.handleStaffLogin();
        });

        this.doc.addEventListener("click", (event) => {
            const target = event.target as Element | null;
            const actionEl = target?.closest?.<HTMLElement>("[data-action]");
            if (!actionEl) return;
            void this.handleAction(actionEl.dataset.action ?? "", actionEl);
        }, { signal });

        this.el("refresh-overview-btn").addEventListener("click", () => {
            void this.loadOrders(true);
            void this.loadTruthSync(true);
            void this.loadUsers(true);
            this.showToast("Actualizando datos de la organización…", "info", 2500);
        });
        this.el("refresh-orders-btn").addEventListener("click", () => {
            void this.loadOrders(true);
        });
        this.el("refresh-ledger-btn").addEventListener("click", () => {
            void this.loadTruthSync(true);
        });

        const ordersForm = this.el<HTMLFormElement>("orders-filter-form");
        ordersForm.addEventListener("submit", (event) => {
            event.preventDefault();
            this.applyOrdersFiltersFromInputs();
        });
        this.el("orders-status-filter").addEventListener("change", () => {
            this.applyOrdersFiltersFromInputs();
        });
        this.el("orders-clear-filters").addEventListener("click", () => {
            this.clearOrdersFilters();
        });
        this.el("orders-content").addEventListener("change", (event) => {
            const target = event.target as HTMLSelectElement | null;
            if (!target || target.tagName !== "SELECT" || !target.dataset.orderId) return;
            void this.handleOrderStatusChange(target);
        });

        const usersForm = this.el<HTMLFormElement>("users-filter-form");
        usersForm.addEventListener("submit", (event) => {
            event.preventDefault();
            this.applyUsersFiltersFromInputs();
        });
        this.el("users-role-filter").addEventListener("change", () => {
            this.applyUsersFiltersFromInputs();
        });
        this.el("users-status-filter").addEventListener("change", () => {
            this.applyUsersFiltersFromInputs();
        });
        this.el("users-clear-filters").addEventListener("click", () => {
            this.clearUsersFilters();
        });
        this.el("btn-new-user").addEventListener("click", () => {
            this.openCreateDialog();
        });

        const createForm = this.el<HTMLFormElement>("create-user-form");
        createForm.addEventListener("submit", (event) => {
            event.preventDefault();
            void this.handleCreateUser();
        });
        for (const radio of this.doc.querySelectorAll<HTMLInputElement>('input[name="create-access-mode"]')) {
            radio.addEventListener("change", () => this.syncCreateAccessMode());
        }

        const editForm = this.el<HTMLFormElement>("edit-user-form");
        editForm.addEventListener("submit", (event) => {
            event.preventDefault();
            void this.handleEditUser();
        });

        const resetForm = this.el<HTMLFormElement>("reset-password-form");
        resetForm.addEventListener("submit", (event) => {
            event.preventDefault();
            void this.handleResetPassword();
        });
        for (const radio of this.doc.querySelectorAll<HTMLInputElement>('input[name="reset-mode"]')) {
            radio.addEventListener("change", () => this.syncResetMode());
        }

        for (const dialog of this.doc.querySelectorAll<HTMLDialogElement>("dialog.modal")) {
            for (const closeBtn of dialog.querySelectorAll<HTMLElement>("[data-close-dialog]")) {
                closeBtn.addEventListener("click", () => this.closeDialog(dialog));
            }
            dialog.addEventListener("click", (event) => {
                if (event.target === dialog) this.closeDialog(dialog);
            });
            dialog.addEventListener("close", () => this.onDialogClosed(dialog));
        }

        this.el("tab-obs").addEventListener("click", () => this.setLogTab("obs"));
        this.el("tab-sec").addEventListener("click", () => this.setLogTab("sec"));
        const tablist = this.doc.querySelector<HTMLElement>(".tab-buttons");
        tablist?.addEventListener("keydown", (event) => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            if (event.key === "Home") this.setLogTab("obs", true);
            else if (event.key === "End") this.setLogTab("sec", true);
            else this.setLogTab(this.currentLogTab === "obs" ? "sec" : "obs", true);
        });

        this.el("btn-next-state").addEventListener("click", () => this.sendChamberAction("next_state"));
        this.el("btn-trigger-alert").addEventListener("click", () => this.sendChamberAction("trigger_alert"));

        this.win.addEventListener("beforeunload", () => this.stopRealtime(), { signal });
    }

    private sessionErrorMessage(error: unknown): string {
        const login = new URLSearchParams(this.win.location.search).get("login");
        if (login === "denied") return "Tu cuenta del portal no tiene acceso al panel de Micelia.";
        if (login === "failed") return "No se pudo completar el ingreso con el portal. Intenta nuevamente.";
        if (error instanceof ApiError) {
            if (error.status === 503) return "El portal no responde en este momento (HTTP 503). Intenta en unos minutos.";
            if (error.status === 403) return "Tu cuenta no tiene permiso para acceder al panel de administración.";
            if (error.status === 401) return "";
            if (error.kind === "network") return "No se pudo conectar con el servidor para verificar tu sesión.";
            return `No se pudo verificar tu sesión: ${AdminApp.errorDetail(error)}`;
        }
        return `No se pudo verificar tu sesión: ${errorMessage(error)}`;
    }

    private async checkSession(): Promise<void> {
        const token = ++this.authCheckToken;
        this.setAuthView("checking");
        try {
            const session = await this.api.getSession();
            if (token !== this.authCheckToken) return;
            this.session = session;
            this.applySession(session);
            this.cleanLoginQuery();
            this.setAuthView("authenticated");
            this.startRealtime();
            this.activateView(this.getViewFromHash());
        } catch (error) {
            if (token !== this.authCheckToken) return;
            this.session = null;
            this.stopRealtime();
            this.setAuthView("unauthenticated", this.sessionErrorMessage(error));
        }
    }

    private cleanLoginQuery(): void {
        try {
            const url = new URL(this.win.location.href);
            if (!url.searchParams.has("login")) return;
            url.searchParams.delete("login");
            this.win.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
        } catch {
            // En entornos sin History API la URL queda intacta.
        }
    }

    private setAuthView(mode: "checking" | "unauthenticated" | "authenticated", message = ""): void {
        const check = this.el("session-check");
        const auth = this.el("auth-screen");
        const shell = this.el("admin-shell");
        if (mode === "checking") {
            setHidden(check, false);
            setHidden(auth, true);
            setHidden(shell, true);
            return;
        }
        if (mode === "unauthenticated") {
            setHidden(check, true);
            setHidden(auth, false);
            setHidden(shell, true);
            this.setAlert(this.el("auth-gate-error"), message || null);
            this.setAlert(this.el("staff-login-error"), null);
            return;
        }
        setHidden(check, true);
        setHidden(auth, true);
        setHidden(shell, false);
    }

    private applySession(session: AuthSession): void {
        const displayName = session.email || session.sub;
        const avatar = displayName.trim().charAt(0).toUpperCase() || "·";
        this.el("session-avatar").textContent = avatar;
        this.el("session-name").textContent = displayName;
        this.el("session-meta").textContent = `${roleLabel(session.profile || session.role)} · ${session.tenant_id}`;
        const tenant = this.el("topbar-tenant");
        tenant.textContent = `Org. ${session.tenant_id}`;
        setHidden(tenant, false);
    }

    private async handleStaffLogin(): Promise<void> {
        const emailInput = this.el<HTMLInputElement>("staff-email");
        const passwordInput = this.el<HTMLInputElement>("staff-password");
        const emailError = this.el("staff-email-error");
        const passwordError = this.el("staff-password-error");
        const formError = this.el("staff-login-error");
        const submit = this.el<HTMLButtonElement>("staff-login-submit");

        this.setFieldError(emailInput, emailError, null);
        this.setFieldError(passwordInput, passwordError, null);
        this.setAlert(formError, null);

        const email = emailInput.value.trim();
        const password = passwordInput.value;
        let firstInvalid: HTMLElement | null = null;
        if (!isValidEmail(email)) {
            this.setFieldError(emailInput, emailError, "Ingresa un correo electrónico válido.");
            firstInvalid = emailInput;
        }
        if (password === "") {
            this.setFieldError(passwordInput, passwordError, "Ingresa tu contraseña.");
            firstInvalid ??= passwordInput;
        }
        if (firstInvalid) {
            firstInvalid.focus();
            return;
        }

        submit.disabled = true;
        submit.textContent = "Ingresando…";
        try {
            await this.api.staffLogin({ email, password });
            passwordInput.value = "";
            await this.checkSession();
            if (!this.session) {
                this.setAlert(
                    this.el("staff-login-error"),
                    "El servidor respondió, pero no se pudo confirmar la sesión. Intenta nuevamente.",
                );
            }
        } catch (error) {
            passwordInput.value = "";
            this.setAlert(formError, this.staffLoginErrorMessage(error));
        } finally {
            submit.disabled = false;
            submit.textContent = "Ingresar al panel";
        }
    }

    private staffLoginErrorMessage(error: unknown): string {
        if (error instanceof ApiError) {
            if (error.status === 404 || error.status === 405 || error.status === 501) {
                return "El ingreso propio de administración aún no está activo en el servidor (PIN-123). Usa tu cuenta del portal.";
            }
            if (error.status === 401) return "Correo o contraseña incorrectos.";
            if (error.status === 403) return "Tu cuenta no tiene permiso para ingresar al panel.";
            if (error.status === 429) return "Demasiados intentos. Espera unos minutos antes de volver a intentar.";
            if (error.kind === "network") return "No se pudo conectar con el servidor. Revisa tu conexión e inténtalo de nuevo.";
            return `No se pudo iniciar sesión: ${AdminApp.errorDetail(error)}`;
        }
        return `No se pudo iniciar sesión: ${errorMessage(error)}`;
    }

    private setLogoutControlsDisabled(disabled: boolean): void {
        this.el<HTMLButtonElement>("logout-button").disabled = disabled;
        const retry = this.doc.getElementById("retry-logout-button") as HTMLButtonElement | null;
        if (retry) retry.disabled = disabled;
    }

    private showLogoutFailure(message: string): void {
        this.el("logout-failure-detail").textContent = message;
        setHidden(this.el("logout-failure"), false);
    }

    private hideLogoutFailure(): void {
        const banner = this.doc.getElementById("logout-failure");
        if (!banner) return;
        this.el("logout-failure-detail").textContent = "";
        setHidden(banner, true);
    }

    private finishLocalLogout(): void {
        this.authCheckToken++;
        this.ordersRequestId++;
        this.truthRequestId++;
        this.usersRequestId++;
        this.session = null;
        this.stopRealtime();
        this.closeOpenDialogs();
        this.resetDataState();
    }

    private async handleLogout(): Promise<void> {
        const button = this.el<HTMLButtonElement>("logout-button");
        if (button.disabled) return;
        this.setLogoutControlsDisabled(true);
        try {
            let logoutError: unknown = null;
            try {
                await this.api.logout();
            } catch (error) {
                logoutError = error;
            }

            if (logoutError === null) {
                this.finishLocalLogout();
                this.setAuthView("unauthenticated");
                this.showToast("Sesión cerrada.", "info");
                return;
            }

            // El cierre no se confirmó: revalidamos la sesión antes de tocar el estado local.
            let sessionState: "active" | "inactive" | "unknown" = "unknown";
            try {
                const session = await this.api.getSession();
                this.session = session;
                this.applySession(session);
                sessionState = "active";
            } catch (error) {
                if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
                    sessionState = "inactive";
                } else {
                    sessionState = "unknown";
                }
            }

            if (sessionState === "inactive") {
                this.finishLocalLogout();
                this.setAuthView(
                    "unauthenticated",
                    "Tu sesión ya no está activa en el servidor. Ingresa nuevamente.",
                );
                return;
            }

            const reason = AdminApp.errorDetail(logoutError);
            this.showLogoutFailure(
                sessionState === "active"
                    ? `No se pudo cerrar la sesión (${reason}). La cookie de sesión sigue activa en este navegador; reintenta el cierre antes de dejar el equipo.`
                    : `No se pudo cerrar la sesión (${reason}) ni confirmar su estado con el servidor. La sesión local se mantiene; reintenta el cierre.`,
            );
        } finally {
            this.setLogoutControlsDisabled(false);
        }
    }

    private handleUnauthorized(error: unknown): boolean {
        if (error instanceof ApiError && error.status === 401) {
            this.authCheckToken++;
            this.ordersRequestId++;
            this.truthRequestId++;
            this.usersRequestId++;
            this.session = null;
            this.stopRealtime();
            this.closeOpenDialogs();
            this.resetDataState();
            this.setAuthView("unauthenticated", "Tu sesión expiró o fue revocada. Ingresa nuevamente.");
            return true;
        }
        return false;
    }

    /* ------------------------------------------------------------------ */
    /* Navegación y drawer                                                 */
    /* ------------------------------------------------------------------ */

    private getViewFromHash(): ViewName {
        const raw = this.win.location.hash.replace(/^#/, "");
        return (VIEWS as readonly string[]).includes(raw) ? (raw as ViewName) : "resumen";
    }

    private withViewTransition(update: () => void): void {
        const doc = this.doc as DocumentWithViewTransition;
        const reduce =
            typeof this.win.matchMedia === "function" &&
            this.win.matchMedia("(prefers-reduced-motion: reduce)").matches;
        if (typeof doc.startViewTransition === "function" && !reduce) {
            try {
                doc.startViewTransition(update);
                return;
            } catch {
                // Si la API falla, aplicamos el cambio sin animación.
            }
        }
        update();
    }

    private activateView(view: ViewName): void {
        this.activeView = view;
        this.closeDrawer({ restoreFocus: false });
        this.withViewTransition(() => {
            for (const section of this.doc.querySelectorAll<HTMLElement>(".view")) {
                section.hidden = section.dataset.view !== view;
            }
            for (const link of this.doc.querySelectorAll<HTMLAnchorElement>("[data-view-link]")) {
                if (link.dataset.viewLink === view) link.setAttribute("aria-current", "page");
                else link.removeAttribute("aria-current");
            }
            this.doc.title = `${VIEW_TITLES[view]} · Administración Micelia`;
        });
        this.renderActiveView();
        void this.ensureViewData(view);
    }

    private ensureViewData(view: ViewName): void {
        if (!this.session) return;
        if (view === "resumen") {
            void this.loadOrders();
            void this.loadTruthSync();
            void this.loadUsers();
        } else if (view === "pedidos") {
            void this.loadOrders();
        } else if (view === "usuarios") {
            void this.loadUsers();
        } else if (view === "ledger") {
            void this.loadTruthSync();
        } else if (view === "monitoreo") {
            this.renderMonitoring();
            if (!this.socket) this.startRealtime();
        }
    }

    private openDrawer(): void {
        const sidebar = this.el("admin-sidebar");
        const scrim = this.el("nav-scrim");
        const toggle = this.el<HTMLButtonElement>("mobile-menu-toggle");
        this.drawerOpen = true;
        sidebar.classList.add("is-open");
        setHidden(scrim, false);
        toggle.setAttribute("aria-expanded", "true");
        toggle.setAttribute("aria-label", "Cerrar menú de navegación");
        const firstLink = sidebar.querySelector<HTMLElement>(".nav__link");
        firstLink?.focus();
    }

    private closeDrawer(options: { restoreFocus?: boolean } = {}): void {
        if (!this.drawerOpen) return;
        const sidebar = this.el("admin-sidebar");
        const scrim = this.el("nav-scrim");
        const toggle = this.el<HTMLButtonElement>("mobile-menu-toggle");
        this.drawerOpen = false;
        sidebar.classList.remove("is-open");
        setHidden(scrim, true);
        toggle.setAttribute("aria-expanded", "false");
        toggle.setAttribute("aria-label", "Abrir menú de navegación");
        if (options.restoreFocus !== false) toggle.focus();
    }

    private trapDrawerFocus(event: KeyboardEvent): void {
        const sidebar = this.el("admin-sidebar");
        const focusables = Array.from(
            sidebar.querySelectorAll<HTMLElement>(
                'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ),
        ).filter((element) => !element.closest("[hidden]"));
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (!first || !last) return;
        const active = this.doc.activeElement;
        if (event.shiftKey && (active === first || !sidebar.contains(active))) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && (active === last || !sidebar.contains(active))) {
            event.preventDefault();
            first.focus();
        }
    }

    /* ------------------------------------------------------------------ */
    /* Carga de datos                                                      */
    /* ------------------------------------------------------------------ */

    private renderIfActive(...views: ViewName[]): void {
        if (views.includes(this.activeView)) this.renderActiveView();
    }

    private async loadOrders(force = false): Promise<void> {
        if (!this.session) return;
        if (!force && (this.ordersState.status === "loading" || this.ordersState.status === "success")) return;
        const requestId = ++this.ordersRequestId;
        this.ordersState = { status: "loading" };
        this.renderIfActive("resumen", "pedidos");
        try {
            const orders = await this.api.getOrders();
            if (requestId !== this.ordersRequestId) return;
            this.ordersState = { status: "success", data: orders };
        } catch (error) {
            if (requestId !== this.ordersRequestId) return;
            if (this.handleUnauthorized(error)) return;
            this.ordersState = { status: "error", error };
        }
        this.renderIfActive("resumen", "pedidos");
    }

    private async loadTruthSync(force = false): Promise<void> {
        if (!this.session) return;
        if (!force && (this.truthState.status === "loading" || this.truthState.status === "success")) return;
        const requestId = ++this.truthRequestId;
        this.truthState = { status: "loading" };
        this.renderIfActive("resumen", "ledger");
        try {
            const truth = await this.api.verifyTruthSync();
            if (requestId !== this.truthRequestId) return;
            this.truthState = { status: "success", data: truth };
        } catch (error) {
            if (requestId !== this.truthRequestId) return;
            if (this.handleUnauthorized(error)) return;
            this.truthState = { status: "error", error };
        }
        this.renderIfActive("resumen", "ledger");
    }

    private async loadUsers(force = false): Promise<void> {
        if (!this.session) return;
        if (!force && (this.usersState.status === "loading" || this.usersState.status === "success")) return;
        const requestId = ++this.usersRequestId;
        this.usersState = { status: "loading" };
        this.renderIfActive("resumen", "usuarios");
        try {
            const data = await this.usersApi.listUsers(this.usersQuery);
            if (requestId !== this.usersRequestId) return;
            this.usersState = { status: "success", data };
            this.usersHasLoaded = true;
            for (const user of data.users) this.usersCache.set(user.id, user);
        } catch (error) {
            if (requestId !== this.usersRequestId) return;
            if (this.handleUnauthorized(error)) return;
            this.usersState = { status: "error", error };
        }
        this.renderIfActive("resumen", "usuarios");
    }

    private renderActiveView(): void {
        if (!this.session) return;
        if (this.activeView === "resumen") this.renderOverviewView();
        else if (this.activeView === "pedidos") this.renderOrdersView();
        else if (this.activeView === "usuarios") this.renderUsersView();
        else if (this.activeView === "ledger") this.renderLedgerView();
        else if (this.activeView === "monitoreo") this.renderMonitoring();
    }

    /* ------------------------------------------------------------------ */
    /* Resumen                                                             */
    /* ------------------------------------------------------------------ */

    private renderOverviewView(): void {
        if (!this.session) return;
        const container = this.el("overview-content");
        container.replaceChildren(
            renderOverview({
                session: this.session,
                orders: this.ordersState,
                truth: this.truthState,
                users: this.usersState,
                tenantId: this.session.tenant_id,
            }),
        );
    }

    /* ------------------------------------------------------------------ */
    /* Pedidos                                                             */
    /* ------------------------------------------------------------------ */

    private applyOrdersFiltersFromInputs(): void {
        this.ordersSearch = this.el<HTMLInputElement>("orders-search").value.trim();
        this.ordersStatus = this.el<HTMLSelectElement>("orders-status-filter").value;
        this.renderOrdersView();
    }

    private clearOrdersFilters(): void {
        this.el<HTMLFormElement>("orders-filter-form").reset();
        this.ordersSearch = "";
        this.ordersStatus = "";
        this.renderOrdersView();
    }

    private getFilteredOrders(orders: Order[]): Order[] {
        const search = this.ordersSearch.toLowerCase();
        return orders.filter((order) => {
            if (this.ordersStatus && order.status !== this.ordersStatus) return false;
            if (!search) return true;
            const haystack = `#${order.id} ${order.id} ${order.customer_name} ${order.customer_email} ${order.items}`.toLowerCase();
            return haystack.includes(search);
        });
    }

    private renderOrdersView(): void {
        const form = this.el<HTMLFormElement>("orders-filter-form");
        const summary = this.el("orders-summary");
        const content = this.el("orders-content");
        const state = this.ordersState;
        form.hidden = state.status !== "success";

        if (state.status === "idle" || state.status === "loading") {
            summary.textContent = "";
            content.replaceChildren(renderLoading("Cargando pedidos…"));
            return;
        }
        if (state.status === "error") {
            summary.textContent = "";
            const forbidden = state.error instanceof ApiError && state.error.status === 403;
            const retry = h("button", {
                className: "btn btn--secondary",
                attrs: { type: "button", "data-action": "retry-orders" },
            }, [icon("icon-refresh"), h("span", { text: "Reintentar carga" })]);
            content.replaceChildren(
                renderNotice({
                    tone: "error",
                    iconName: "icon-alert",
                    title: forbidden ? "Sin permiso para ver pedidos" : "No se pudieron cargar los pedidos",
                    body: [AdminApp.errorDetail(state.error), " No se muestran datos de ejemplo."],
                    actions: [retry],
                }),
            );
            return;
        }

        const orders = state.data;
        if (orders.length === 0) {
            summary.textContent = "0 pedidos registrados";
            content.replaceChildren(
                h("div", { className: "empty-state" }, [
                    h("strong", { text: "No hay pedidos registrados." }),
                    h("span", { text: "Cuando ingrese un pedido real aparecerá aquí." }),
                ]),
            );
            return;
        }

        const filtered = this.getFilteredOrders(orders);
        summary.textContent =
            filtered.length === orders.length
                ? `${orders.length} pedido${orders.length === 1 ? "" : "s"} registrado${orders.length === 1 ? "" : "s"}`
                : `${filtered.length} de ${orders.length} pedidos`;
        if (filtered.length === 0) {
            content.replaceChildren(
                h("div", { className: "empty-state" }, [
                    h("strong", { text: "Ningún pedido coincide con los filtros." }),
                    h("span", { text: "Prueba con otro término o limpia los filtros." }),
                    h("button", {
                        className: "btn btn--secondary",
                        text: "Limpiar filtros",
                        attrs: { type: "button", "data-action": "clear-order-filters" },
                    }),
                ]),
            );
            return;
        }
        content.replaceChildren(h("div", { className: "table-wrap" }, [renderOrdersTable(filtered, ORDER_STATUSES)]));
    }

    private async handleOrderStatusChange(select: HTMLSelectElement): Promise<void> {
        if (!this.session) return;
        const orderId = select.dataset.orderId;
        if (!orderId) return;
        const order =
            this.ordersState.status === "success"
                ? this.ordersState.data.find((item) => String(item.id) === orderId)
                : undefined;
        if (!order) {
            select.disabled = false;
            return;
        }
        const newStatus = select.value;
        if (newStatus === order.status) return;
        select.disabled = true;
        try {
            const response = await this.api.updateOrderStatus(order.id, newStatus as OrderStatus);
            if (
                response &&
                typeof response === "object" &&
                "status" in response &&
                (response as { status?: unknown }).status === "error"
            ) {
                throw new ApiError(400, "El servidor rechazó el cambio de estado.", "validation");
            }
            this.showToast(`Pedido #${order.id} actualizado a “${newStatus}”.`, "success");
            await this.loadOrders(true);
        } catch (error) {
            if (this.handleUnauthorized(error)) return;
            select.disabled = false;
            select.value = order.status;
            this.showToast(`No se pudo actualizar el pedido #${order.id}: ${errorMessage(error)}`, "error");
        }
    }

    /* ------------------------------------------------------------------ */
    /* Ledger                                                              */
    /* ------------------------------------------------------------------ */

    private renderLedgerView(): void {
        const container = this.el("ledger-content");
        container.replaceChildren(renderLedgerContent(this.truthState));
    }

    /* ------------------------------------------------------------------ */
    /* Usuarios y accesos                                                  */
    /* ------------------------------------------------------------------ */

    private applyUsersFiltersFromInputs(): void {
        const search = this.el<HTMLInputElement>("users-search").value.trim();
        const role = this.el<HTMLSelectElement>("users-role-filter").value;
        const status = this.el<HTMLSelectElement>("users-status-filter").value;
        const query: ListUsersQuery = {};
        if (search) query.search = search;
        if (role && isAdminUserRole(role)) query.role = role;
        if (status === "active" || status === "inactive") query.status = status as AdminUserStatusFilter;
        this.usersQuery = query;
        void this.loadUsers(true);
    }

    private clearUsersFilters(): void {
        this.el<HTMLFormElement>("users-filter-form").reset();
        this.usersQuery = {};
        void this.loadUsers(true);
    }

    private hasActiveUserFilters(): boolean {
        return Boolean(this.usersQuery.search || this.usersQuery.role || this.usersQuery.status);
    }

    private retryUsersButton(): HTMLElement {
        return h(
            "button",
            {
                className: "btn btn--secondary",
                attrs: { type: "button", "data-action": "retry-users" },
            },
            [icon("icon-refresh"), h("span", { text: "Reintentar conexión" })],
        );
    }

    private renderUsersView(): void {
        const form = this.el<HTMLFormElement>("users-filter-form");
        const newButton = this.el<HTMLButtonElement>("btn-new-user");
        const summary = this.el("users-summary");
        const content = this.el("users-content");
        const state = this.usersState;

        form.hidden = !(this.usersHasLoaded || state.status === "success");
        newButton.hidden = state.status !== "success";

        if (state.status === "idle" || state.status === "loading") {
            summary.textContent = this.usersHasLoaded ? "Actualizando usuarios…" : "";
            content.replaceChildren(renderLoading("Cargando usuarios…"));
            return;
        }

        if (state.status === "error") {
            summary.textContent = "";
            const error = state.error;
            if (error instanceof ApiError && (error.status === 404 || error.status === 405 || error.status === 501)) {
                content.replaceChildren(
                    renderNotice({
                        tone: "pending",
                        iconName: "icon-lock",
                        title: "El backend de usuarios aún no está activo",
                        body: [
                            "La consulta a ",
                            h("code", { text: "GET /api/admin/users" }),
                            ` respondió HTTP ${error.status}. `,
                            "El panel ya está listo con el contrato borrador de PIN-123 y mostrará los usuarios reales cuando Forja active los endpoints. ",
                            "No hay usuarios de ejemplo ni altas, cambios o contraseñas simuladas.",
                        ],
                        actions: [this.retryUsersButton()],
                        details: {
                            summary: "Contrato que espera el panel",
                            items: [
                                ADMIN_USERS_ENDPOINTS.list,
                                ADMIN_USERS_ENDPOINTS.create,
                                ADMIN_USERS_ENDPOINTS.update,
                                ADMIN_USERS_ENDPOINTS.resetPassword,
                            ],
                        },
                    }),
                );
                return;
            }
            const forbidden = error instanceof ApiError && error.status === 403;
            content.replaceChildren(
                renderNotice({
                    tone: "error",
                    iconName: "icon-alert",
                    title: forbidden ? "Sin permiso para gestionar usuarios" : "No se pudieron cargar los usuarios",
                    body: [AdminApp.errorDetail(error), " No se muestran datos alternativos."],
                    actions: [this.retryUsersButton()],
                }),
            );
            return;
        }

        const data = state.data;
        const count = data.users.length;
        summary.textContent =
            data.total !== undefined && data.total > count
                ? `${count} de ${data.total} usuarios`
                : `${count} usuario${count === 1 ? "" : "s"}`;

        if (count === 0) {
            if (this.hasActiveUserFilters()) {
                content.replaceChildren(
                    h("div", { className: "empty-state" }, [
                        h("strong", { text: "No hay usuarios que coincidan con los filtros." }),
                        h("span", { text: "Prueba con otro término o limpia los filtros." }),
                        h("button", {
                            className: "btn btn--secondary",
                            text: "Limpiar filtros",
                            attrs: { type: "button", "data-action": "clear-user-filters" },
                        }),
                    ]),
                );
            } else {
                content.replaceChildren(
                    h("div", { className: "empty-state" }, [
                        h("strong", { text: "Aún no hay usuarios en esta organización." }),
                        h("span", { text: "Crea la primera cuenta para que el equipo acceda al panel." }),
                        h("button", {
                            className: "btn btn--primary",
                            attrs: { type: "button", "data-action": "open-create-user" },
                        }, [icon("icon-user-plus"), h("span", { text: "Crear primer usuario" })]),
                    ]),
                );
            }
            return;
        }

        content.replaceChildren(h("div", { className: "table-wrap" }, [renderUsersTable(data.users)]));
    }

    private async handleAction(action: string, target: HTMLElement): Promise<void> {
        if (action === "retry-orders") {
            await this.loadOrders(true);
        } else if (action === "retry-ledger") {
            await this.loadTruthSync(true);
        } else if (action === "retry-users") {
            await this.loadUsers(true);
        } else if (action === "clear-order-filters") {
            this.clearOrdersFilters();
        } else if (action === "clear-user-filters") {
            this.clearUsersFilters();
        } else if (action === "open-create-user") {
            this.openCreateDialog();
        } else if (action === "edit-user") {
            this.openEditDialog(target.dataset.userId ?? "");
        } else if (action === "reset-user-password") {
            this.openResetDialog(target.dataset.userId ?? "");
        } else if (action === "assign-temporary-password") {
            this.openResetDialog(target.dataset.userId ?? "", "temporary");
        } else if (action === "retry-logout") {
            await this.handleLogout();
        } else if (action === "dismiss-logout-failure") {
            this.hideLogoutFailure();
        }
    }

    private findUser(userId: string): AdminUser | null {
        if (this.usersState.status === "success") {
            const user = this.usersState.data.users.find((item) => item.id === userId);
            if (user) return user;
        }
        return this.usersCache.get(userId) ?? null;
    }

    private clearUsersActionStatus(): void {
        const status = this.doc.getElementById("users-action-status");
        if (!status) return;
        status.replaceChildren();
        status.hidden = true;
    }

    private showUsersActionStatus(
        email: string,
        userId: string,
        body: string,
        actionLabel: string,
    ): void {
        const container = this.el("users-action-status");
        const action = h(
            "button",
            {
                className: "btn btn--primary",
                attrs: {
                    type: "button",
                    "data-action": "assign-temporary-password",
                    "data-user-id": userId,
                    "aria-label": `Asignar contraseña temporal a ${email}`,
                },
            },
            [icon("icon-key"), h("span", { text: actionLabel })],
        );
        container.replaceChildren(
            renderNotice({
                tone: "pending",
                iconName: "icon-alert",
                title: "Correo no disponible: usa una contraseña temporal",
                body: [body],
                actions: [action],
            }),
        );
        container.hidden = false;
    }

    /* ------------------------------------------------------------------ */
    /* Diálogos                                                            */
    /* ------------------------------------------------------------------ */

    private openDialog(dialog: HTMLDialogElement): void {
        const active = this.doc.activeElement;
        this.dialogReturnFocus = active instanceof HTMLElement ? active : null;
        if (typeof dialog.showModal === "function") {
            if (!dialog.open) dialog.showModal();
        } else {
            dialog.setAttribute("open", "");
        }
        const focusTarget = dialog.querySelector<HTMLElement>(
            'input:not([type="hidden"]):not([hidden]), select:not([hidden]), textarea:not([hidden])',
        );
        focusTarget?.focus();
    }

    private closeDialog(dialog: HTMLDialogElement): void {
        if (typeof dialog.close === "function") {
            if (dialog.open) dialog.close();
        } else {
            dialog.removeAttribute("open");
            dialog.dispatchEvent(new Event("close"));
        }
    }

    private closeOpenDialogs(): void {
        for (const dialog of this.doc.querySelectorAll<HTMLDialogElement>("dialog.modal")) {
            if (dialog.open || dialog.hasAttribute("open")) this.closeDialog(dialog);
        }
    }

    private resetDialog(dialog: HTMLDialogElement): void {
        const form = dialog.querySelector<HTMLFormElement>("form");
        form?.reset();
        for (const alert of dialog.querySelectorAll<HTMLElement>('[role="alert"], [role="status"]')) {
            this.setAlert(alert, null);
        }
        for (const error of dialog.querySelectorAll<HTMLElement>(".field-error")) {
            error.textContent = "";
            error.hidden = true;
        }
        for (const field of dialog.querySelectorAll<HTMLElement>("[aria-invalid]")) {
            field.removeAttribute("aria-invalid");
        }
        for (const password of dialog.querySelectorAll<HTMLInputElement>('input[type="password"]')) {
            password.value = "";
        }
    }

    private onDialogClosed(dialog: HTMLDialogElement): void {
        this.resetDialog(dialog);
        if (dialog.id === "user-modal") this.syncCreateAccessMode();
        if (dialog.id === "reset-password-modal") this.syncResetMode();
        const returnFocus = this.dialogReturnFocus;
        this.dialogReturnFocus = null;
        if (returnFocus && returnFocus.isConnected && !returnFocus.closest("[hidden]")) {
            returnFocus.focus();
        }
    }

    private openCreateDialog(): void {
        if (this.usersState.status !== "success") return;
        const dialog = this.el<HTMLDialogElement>("user-modal");
        this.resetDialog(dialog);
        const temporaryRadio = dialog.querySelector<HTMLInputElement>('input[name="create-access-mode"][value="temporary"]');
        if (temporaryRadio) temporaryRadio.checked = true;
        this.syncCreateAccessMode();
        this.openDialog(dialog);
    }

    private syncCreateAccessMode(): void {
        const temporary = this.checkedRadioValue("create-access-mode") === "temporary";
        const field = this.el("create-password-field");
        const input = this.el<HTMLInputElement>("create-user-password");
        field.hidden = !temporary;
        input.required = temporary;
        if (!temporary) {
            input.value = "";
            this.setFieldError(input, this.el("create-user-password-error"), null);
        }
    }

    private openEditDialog(userId: string): void {
        const user = this.findUser(userId);
        if (!user) return;
        const dialog = this.el<HTMLDialogElement>("edit-user-modal");
        this.resetDialog(dialog);
        this.el<HTMLInputElement>("edit-user-id").value = user.id;
        this.el("edit-user-email").textContent = user.email;
        const roleSelect = this.el<HTMLSelectElement>("edit-user-role");
        if (!Array.from(roleSelect.options).some((option) => option.value === user.role)) {
            const option = this.doc.createElement("option");
            option.value = user.role;
            option.textContent = roleLabel(user.role);
            roleSelect.append(option);
        }
        roleSelect.value = user.role;
        this.el<HTMLInputElement>("edit-user-active").checked = user.active;
        this.openDialog(dialog);
    }

    private openResetDialog(userId: string, mode: "email" | "temporary" = "email"): void {
        const user = this.findUser(userId);
        if (!user) return;
        const dialog = this.el<HTMLDialogElement>("reset-password-modal");
        this.resetDialog(dialog);
        this.el<HTMLInputElement>("reset-user-id").value = user.id;
        this.el("reset-user-email").textContent = user.email;
        const targetRadio = dialog.querySelector<HTMLInputElement>(`input[name="reset-mode"][value="${mode}"]`);
        if (targetRadio) targetRadio.checked = true;
        this.syncResetMode();
        this.openDialog(dialog);
        if (mode === "temporary") this.el<HTMLInputElement>("reset-password-value").focus();
    }

    private syncResetMode(): void {
        const temporary = this.checkedRadioValue("reset-mode") === "temporary";
        const field = this.el("reset-password-field");
        const input = this.el<HTMLInputElement>("reset-password-value");
        field.hidden = !temporary;
        input.required = temporary;
        if (!temporary) {
            input.value = "";
            this.setFieldError(input, this.el("reset-password-value-error"), null);
        }
        this.el("reset-password-submit").textContent = temporary ? "Guardar contraseña" : "Enviar restablecimiento";
    }

    private mutationErrorMessage(error: unknown, fallback: string): string {
        if (error instanceof ApiError) {
            if (error.status === 404 || error.status === 405 || error.status === 501) {
                return "El backend de usuarios aún no está activo (PIN-123).";
            }
            if (error.status === 409) return "Ya existe un usuario con ese correo electrónico.";
            if (error.status === 403) return "No tienes permiso para realizar esta acción.";
            if (error.kind === "network") return "No se pudo conectar con el servidor. Intenta nuevamente.";
            return AdminApp.errorDetail(error);
        }
        return `${fallback}: ${errorMessage(error)}`;
    }

    private async handleCreateUser(): Promise<void> {
        if (this.usersState.status !== "success") return;
        const nameInput = this.el<HTMLInputElement>("create-user-name");
        const emailInput = this.el<HTMLInputElement>("create-user-email");
        const roleSelect = this.el<HTMLSelectElement>("create-user-role");
        const passwordInput = this.el<HTMLInputElement>("create-user-password");
        const alertEl = this.el("create-user-alert");
        const submit = this.el<HTMLButtonElement>("create-user-submit");

        this.setFieldError(nameInput, this.el("create-user-name-error"), null);
        this.setFieldError(emailInput, this.el("create-user-email-error"), null);
        this.setFieldError(roleSelect, this.el("create-user-role-error"), null);
        this.setFieldError(passwordInput, this.el("create-user-password-error"), null);
        this.setAlert(alertEl, null);

        const name = nameInput.value.trim();
        const email = emailInput.value.trim();
        const role = roleSelect.value;
        const mode = this.checkedRadioValue("create-access-mode");
        const temporary = mode === "temporary";
        let firstInvalid: HTMLElement | null = null;

        if (name === "") {
            this.setFieldError(nameInput, this.el("create-user-name-error"), "Ingresa el nombre del usuario.");
            firstInvalid = nameInput;
        }
        if (!isValidEmail(email)) {
            this.setFieldError(emailInput, this.el("create-user-email-error"), "Ingresa un correo electrónico válido.");
            firstInvalid ??= emailInput;
        }
        if (!isAdminUserRole(role)) {
            this.setFieldError(roleSelect, this.el("create-user-role-error"), "Selecciona un rol válido.");
            firstInvalid ??= roleSelect;
        }
        if (temporary && passwordInput.value.length < 12) {
            this.setFieldError(
                passwordInput,
                this.el("create-user-password-error"),
                "La contraseña temporal debe tener al menos 12 caracteres.",
            );
            firstInvalid ??= passwordInput;
        }
        if (firstInvalid) {
            firstInvalid.focus();
            return;
        }

        submit.disabled = true;
        submit.textContent = "Creando usuario…";
        try {
            const result = await this.usersApi.createUser({
                name,
                email,
                role: role as AdminUserRole,
                send_invitation: !temporary,
                ...(temporary ? { password: passwordInput.value } : {}),
            });
            const createdEmail = result.user.email || email;
            this.usersCache.set(result.user.id, result.user);
            this.closeDialog(this.el<HTMLDialogElement>("user-modal"));
            if (result.invitation_sent) {
                this.clearUsersActionStatus();
                this.showToast(`Usuario creado: ${createdEmail}`, "success");
            } else {
                const requestedInvitation = !temporary;
                this.showUsersActionStatus(
                    createdEmail,
                    result.user.id,
                    requestedInvitation
                        ? `El usuario ${createdEmail} se creó sin correo enviado. Asigna una contraseña temporal para darle acceso.`
                        : `El usuario ${createdEmail} se creó con contraseña temporal y sin correo enviado.`,
                    requestedInvitation ? "Asignar contraseña temporal" : "Cambiar contraseña temporal",
                );
            }
            await this.loadUsers(true);
        } catch (error) {
            if (this.handleUnauthorized(error)) return;
            this.setAlert(alertEl, this.mutationErrorMessage(error, "No se pudo crear el usuario"));
        } finally {
            submit.disabled = false;
            submit.textContent = "Crear usuario";
        }
    }

    private async handleEditUser(): Promise<void> {
        const userId = this.el<HTMLInputElement>("edit-user-id").value;
        const roleSelect = this.el<HTMLSelectElement>("edit-user-role");
        const activeInput = this.el<HTMLInputElement>("edit-user-active");
        const alertEl = this.el("edit-user-alert");
        const submit = this.el<HTMLButtonElement>("edit-user-submit");
        const email = this.el("edit-user-email").textContent ?? "";

        this.setFieldError(roleSelect, this.el("edit-user-role-error"), null);
        this.setAlert(alertEl, null);
        if (userId === "" || !isAdminUserRole(roleSelect.value)) {
            this.setFieldError(roleSelect, this.el("edit-user-role-error"), "Selecciona un rol válido.");
            roleSelect.focus();
            return;
        }

        submit.disabled = true;
        submit.textContent = "Guardando…";
        try {
            const result = await this.usersApi.updateUser(userId, {
                role: roleSelect.value as AdminUserRole,
                active: activeInput.checked,
            });
            this.usersCache.set(result.user.id, result.user);
            this.closeDialog(this.el<HTMLDialogElement>("edit-user-modal"));
            this.showToast(`Cambios guardados para ${result.user.email || email}.`, "success");
            await this.loadUsers(true);
        } catch (error) {
            if (this.handleUnauthorized(error)) return;
            this.setAlert(alertEl, this.mutationErrorMessage(error, "No se pudo guardar el usuario"));
        } finally {
            submit.disabled = false;
            submit.textContent = "Guardar cambios";
        }
    }

    private async handleResetPassword(): Promise<void> {
        const userId = this.el<HTMLInputElement>("reset-user-id").value;
        const passwordInput = this.el<HTMLInputElement>("reset-password-value");
        const alertEl = this.el("reset-password-alert");
        const submit = this.el<HTMLButtonElement>("reset-password-submit");
        const email = this.el("reset-user-email").textContent ?? "";
        const mode = this.checkedRadioValue("reset-mode") === "temporary" ? "temporary" : "email";

        const statusEl = this.el("reset-password-status");
        this.setFieldError(passwordInput, this.el("reset-password-value-error"), null);
        this.setAlert(alertEl, null);
        this.setAlert(statusEl, null);
        if (userId === "") return;
        if (mode === "temporary" && passwordInput.value.length < 12) {
            this.setFieldError(
                passwordInput,
                this.el("reset-password-value-error"),
                "La contraseña temporal debe tener al menos 12 caracteres.",
            );
            passwordInput.focus();
            return;
        }

        const payload: ResetPasswordPayload =
            mode === "email"
                ? { mode: "email" }
                : { mode: "temporary", temporary_password: passwordInput.value };
        submit.disabled = true;
        submit.textContent = "Procesando…";
        try {
            const result = await this.usersApi.resetPassword(userId, payload);
            if (result.status === "pending_delivery") {
                this.setAlert(
                    statusEl,
                    `Correo no disponible: usa una contraseña temporal. No se envió ningún correo a ${email || "este usuario"}; define una contraseña temporal aquí mismo.`,
                );
                const dialog = this.el<HTMLDialogElement>("reset-password-modal");
                const temporaryRadio = dialog.querySelector<HTMLInputElement>(
                    'input[name="reset-mode"][value="temporary"]',
                );
                if (temporaryRadio) temporaryRadio.checked = true;
                this.syncResetMode();
                passwordInput.focus();
                return;
            }
            this.closeDialog(this.el<HTMLDialogElement>("reset-password-modal"));
            this.clearUsersActionStatus();
            this.showToast(
                result.mode === "temporary" || result.status === "updated"
                    ? `Contraseña temporal actualizada para ${email}.`
                    : `Solicitud de restablecimiento enviada a ${email}.`,
                "success",
            );
        } catch (error) {
            if (this.handleUnauthorized(error)) return;
            this.setAlert(alertEl, this.mutationErrorMessage(error, "No se pudo restablecer la contraseña"));
        } finally {
            submit.disabled = false;
            submit.textContent =
                this.checkedRadioValue("reset-mode") === "temporary"
                    ? "Guardar contraseña"
                    : "Enviar restablecimiento";
        }
    }

    /* ------------------------------------------------------------------ */
    /* Toasts                                                              */
    /* ------------------------------------------------------------------ */

    private showToast(message: string, tone: "info" | "success" | "error" = "info", durationMs?: number): void {
        const region = this.el("toast-region");
        while (region.children.length >= 3) region.firstElementChild?.remove();
        const close = h(
            "button",
            {
                className: "toast__close",
                attrs: { type: "button", "aria-label": "Cerrar notificación" },
            },
            [icon("icon-close")],
        );
        const toast = h(
            "div",
            {
                className: `toast toast--${tone}`,
                attrs: { role: tone === "error" ? "alert" : "status" },
            },
            [h("span", { className: "toast__text", text: message }), close],
        );
        const remove = (): void => toast.remove();
        close.addEventListener("click", remove);
        region.append(toast);
        this.win.setTimeout(remove, durationMs ?? (tone === "error" ? 8000 : 5000));
    }

    /* ------------------------------------------------------------------ */
    /* Monitoreo en tiempo real                                            */
    /* ------------------------------------------------------------------ */

    private wsUrl(): string {
        const protocol = this.win.location.protocol === "https:" ? "wss:" : "ws:";
        const host = this.win.location.host;
        return host ? `${protocol}//${host}/ws` : "ws://127.0.0.1:8080/ws";
    }

    private startRealtime(): void {
        if (!this.session) return;
        if (this.socket && (this.socket.readyState === 0 || this.socket.readyState === 1)) return;
        let socket: WebSocket | null = null;
        try {
            socket = this.createWebSocket(this.wsUrl());
        } catch {
            socket = null;
        }
        if (!socket) {
            this.wsStatus = "disconnected";
            this.renderMonitoring();
            return;
        }
        this.socket = socket;
        this.wsStatus = "connecting";
        this.renderMonitoring();

        socket.onopen = () => {
            if (this.socket !== socket) return;
            this.wsStatus = "connected";
            this.addLog("obs", "success", "Conexión establecida con el daemon de Cortex.");
            this.renderMonitoring();
        };
        socket.onmessage = (event: MessageEvent) => {
            if (this.socket !== socket) return;
            try {
                const data: unknown = JSON.parse(String(event.data));
                if (data && typeof data === "object" && !Array.isArray(data)) {
                    this.handleRealtimeMessage(data as Record<string, unknown>);
                }
            } catch {
                this.addLog("obs", "warning", "Mensaje de telemetría inválido recibido de Cortex.");
                this.renderMonitoring();
            }
        };
        socket.onerror = () => {
            // El cierre del socket gestiona el estado y la reconexión.
        };
        socket.onclose = () => {
            if (this.socket !== socket) return;
            this.socket = null;
            this.wsStatus = "disconnected";
            this.addLog("obs", "warning", "WebSocket desconectado.");
            this.renderMonitoring();
            if (this.session && !this.wsReconnectTimer) {
                this.wsReconnectTimer = this.win.setTimeout(() => {
                    this.wsReconnectTimer = null;
                    this.startRealtime();
                }, 5000);
            }
        };
    }

    private stopRealtime(): void {
        if (this.wsReconnectTimer) {
            this.win.clearTimeout(this.wsReconnectTimer);
            this.wsReconnectTimer = null;
        }
        const socket = this.socket;
        this.socket = null;
        this.wsStatus = "idle";
        if (socket) {
            socket.onopen = null;
            socket.onmessage = null;
            socket.onerror = null;
            socket.onclose = null;
            try {
                socket.close();
            } catch {
                // El socket ya estaba cerrado.
            }
        }
        this.renderMonitoring();
    }

    private handleRealtimeMessage(data: Record<string, unknown>): void {
        if (data.type === "order") {
            const customer = typeof data.customer_name === "string" && data.customer_name.trim()
                ? data.customer_name
                : "Cliente";
            const total = typeof data.total_amount === "number" ? ` (${formatAmount(data.total_amount)})` : "";
            this.addLog("obs", "info", `Pedido de ${customer}${total} firmado en TruthSync.`);
            this.invalidateOrderCachesAfterRealtimeEvent();
            this.renderMonitoring();
            return;
        }
        if (data.type === "order_status_update") {
            this.invalidateOrderCachesAfterRealtimeEvent();
            this.renderMonitoring();
            return;
        }
        if (data.cell_id !== undefined && data.cell_id !== null && data.cell_id !== "") {
            this.updateSensors(data);
            if (typeof data.current_state === "string" && data.current_state !== this.currentChamberState) {
                this.currentChamberState = data.current_state;
                this.addLog("obs", "info", `Estado de cámara: ${this.chamberStateName(data.current_state)}.`);
            }
            if (data.damper_closed && !data.last_damper_state) {
                this.addLog("sec", "warning", "Alerta MIP: compuertas damper cerradas por aislamiento preventivo.");
            }
            this.renderMonitoring();
        }
    }

    private chamberStateName(key: string): string {
        return CHAMBER_STATES[key]?.name ?? key;
    }

    /**
     * Un pedido nuevo o un cambio de estado invalida pedidos y ledger aunque
     * la vista activa sea otra; si el operador vuelve a Pedidos/Resumen/Ledger
     * se consulta el servidor en lugar de servir la caché anterior.
     */
    private invalidateOrderCachesAfterRealtimeEvent(): void {
        this.ordersRequestId++;
        this.truthRequestId++;
        this.ordersState = { status: "idle" };
        this.truthState = { status: "idle" };
        if (this.activeView === "pedidos") {
            void this.loadOrders();
        } else if (this.activeView === "resumen") {
            void this.loadOrders();
            void this.loadTruthSync();
        } else if (this.activeView === "ledger") {
            void this.loadTruthSync();
        }
    }

    private updateSensors(data: Record<string, unknown>): void {
        this.updateSensor(
            data.temp_raw,
            "temp-float",
            "temp-s60",
            "temp-gauge-circle",
            10,
            30,
            (value) => `${value.toFixed(2)} °C`,
        );
        this.updateSensor(
            data.hum_raw,
            "hum-float",
            "hum-s60",
            "hum-gauge-circle",
            50,
            100,
            (value) => `${value.toFixed(2)} %`,
        );
        this.updateSensor(
            data.co2_raw,
            "co2-float",
            "co2-s60",
            "co2-gauge-circle",
            300,
            3000,
            (value) => `${Math.round(value)} ppm`,
        );
    }

    private updateSensor(
        raw: unknown,
        floatId: string,
        s60Id: string,
        circleId: string,
        min: number,
        max: number,
        format: (value: number) => string,
    ): void {
        const floatEl = this.el(floatId);
        const s60El = this.el(s60Id);
        const circle = this.doc.getElementById(circleId);
        const circumference = 2 * Math.PI * 42;
        if (typeof raw !== "number" || !Number.isFinite(raw)) {
            floatEl.textContent = "Sin datos";
            s60El.textContent = "Sin datos";
            if (circle) {
                circle.style.strokeDasharray = String(circumference);
                circle.style.strokeDashoffset = String(circumference);
            }
            return;
        }
        const value = raw / S60.SCALE;
        floatEl.textContent = format(value);
        s60El.textContent = new S60(raw).toString();
        if (circle) {
            const percent = Math.max(0, Math.min(1, (value - min) / (max - min)));
            circle.style.strokeDasharray = String(circumference);
            circle.style.strokeDashoffset = String(circumference - percent * circumference);
        }
    }

    private updateChamberStateUi(): void {
        const badge = this.el("current-state-badge");
        const description = this.el("state-desc");
        const nextButton = this.el<HTMLButtonElement>("btn-next-state");
        const state = this.currentChamberState ? CHAMBER_STATES[this.currentChamberState] : undefined;

        if (!state) {
            badge.className = "badge badge--neutral";
            badge.textContent = "Sin datos";
            description.textContent = "Sin datos de la cámara todavía.";
            nextButton.textContent = "Iniciar en Preparación";
        } else {
            badge.className = `badge ${state.badgeClass}`;
            badge.textContent = state.name;
            description.textContent = state.description;
            if (this.currentChamberState === "CONTAMINACION_ALERTA") {
                nextButton.textContent = "Reiniciar a Preparación";
            } else {
                const index = STATE_ORDER.indexOf(this.currentChamberState as (typeof STATE_ORDER)[number]);
                const nextCode = STATE_ORDER[(index + 1) % STATE_ORDER.length] ?? "PREPARACION";
                nextButton.textContent = `Avanzar a ${CHAMBER_STATES[nextCode]?.name ?? nextCode}`;
            }
        }

        const activeIndex = this.currentChamberState
            ? STATE_ORDER.indexOf(this.currentChamberState as (typeof STATE_ORDER)[number])
            : -1;
        const steps = this.doc.querySelectorAll<HTMLElement>(".timeline-step");
        steps.forEach((step, index) => {
            step.classList.remove("is-done", "is-active");
            if (activeIndex >= 0 && index < activeIndex) step.classList.add("is-done");
            else if (activeIndex >= 0 && index === activeIndex) step.classList.add("is-active");
        });
    }

    private sendChamberAction(action: "next_state" | "trigger_alert"): void {
        if (this.socket && this.socket.readyState === 1) {
            this.socket.send(JSON.stringify({ action }));
            this.addLog("obs", "info", action === "next_state" ? "Solicitud de avance de estado enviada a Cortex." : "Solicitud de alerta de contaminación enviada a Cortex.");
        } else {
            this.addLog("obs", "warning", "Sin conexión con Cortex: no se aplicó ningún cambio.");
        }
        this.renderMonitoring();
    }

    private addLog(tab: "obs" | "sec", type: LogType, text: string): void {
        const list = tab === "obs" ? this.logsObs : this.logsSec;
        list.push({
            time: new Date().toLocaleTimeString("es-CL", { hour12: false }),
            type,
            text,
        });
        if (list.length > 300) list.splice(0, list.length - 300);
    }

    private setLogTab(tab: "obs" | "sec", focus = false): void {
        this.currentLogTab = tab;
        const obs = this.el<HTMLButtonElement>("tab-obs");
        const sec = this.el<HTMLButtonElement>("tab-sec");
        const obsActive = tab === "obs";
        obs.classList.toggle("is-active", obsActive);
        sec.classList.toggle("is-active", !obsActive);
        obs.setAttribute("aria-selected", String(obsActive));
        sec.setAttribute("aria-selected", String(!obsActive));
        obs.tabIndex = obsActive ? 0 : -1;
        sec.tabIndex = obsActive ? -1 : 0;
        if (focus) (obsActive ? obs : sec).focus();
        this.renderLogs();
    }

    private renderLogs(): void {
        const viewport = this.el("log-viewport");
        const list = this.currentLogTab === "obs" ? this.logsObs : this.logsSec;
        viewport.replaceChildren();
        if (list.length === 0) {
            viewport.append(h("p", { className: "log-empty", text: "Sin registros en esta sesión." }));
            return;
        }
        for (const entry of list) {
            viewport.append(
                h("div", { className: `log-line log-line--${entry.type}` }, [
                    h("span", { className: "log-time", text: `[${entry.time}]` }),
                    h("span", { text: entry.text }),
                ]),
            );
        }
        viewport.scrollTop = viewport.scrollHeight;
    }

    private renderMonitoring(): void {
        const wsBadge = this.el("ws-status");
        let wsLabel = "Sin conexión";
        let wsClass = "badge badge--neutral";
        if (this.wsStatus === "connected") {
            wsLabel = "Conexión activa";
            wsClass = "badge badge--success";
        } else if (this.wsStatus === "connecting") {
            wsLabel = "Conectando…";
            wsClass = "badge badge--warning";
        } else if (this.wsStatus === "disconnected" && this.session) {
            wsLabel = this.wsReconnectTimer ? "Reconectando…" : "Sin conexión";
            wsClass = this.wsReconnectTimer ? "badge badge--warning" : "badge badge--danger";
        }
        wsBadge.className = wsClass;
        wsBadge.textContent = wsLabel;
        this.updateChamberStateUi();
        this.renderLogs();
    }

    /* ------------------------------------------------------------------ */
    /* Reinicio de estado (logout / cambio de organización)                */
    /* ------------------------------------------------------------------ */

    private resetDataState(): void {
        this.ordersState = { status: "idle" };
        this.truthState = { status: "idle" };
        this.usersState = { status: "idle" };
        this.usersQuery = {};
        this.usersHasLoaded = false;
        this.usersCache.clear();
        this.ordersSearch = "";
        this.ordersStatus = "";
        this.currentChamberState = null;
        this.currentLogTab = "obs";
        this.logsObs.length = 0;
        this.logsSec.length = 0;
        this.wsStatus = "idle";

        this.el<HTMLFormElement>("orders-filter-form").reset();
        this.el<HTMLFormElement>("users-filter-form").reset();
        this.el("orders-summary").textContent = "";
        this.el("users-summary").textContent = "";
        this.clearUsersActionStatus();
        clear(this.el("overview-content"));
        clear(this.el("orders-content"));
        clear(this.el("users-content"));
        clear(this.el("ledger-content"));
        clear(this.el("toast-region"));
        this.el("topbar-tenant").textContent = "";
        setHidden(this.el("topbar-tenant"), true);
        this.hideLogoutFailure();

        for (const [floatId, s60Id, circleId] of [
            ["temp-float", "temp-s60", "temp-gauge-circle"],
            ["hum-float", "hum-s60", "hum-gauge-circle"],
            ["co2-float", "co2-s60", "co2-gauge-circle"],
        ] as const) {
            this.el(floatId).textContent = "Sin datos";
            this.el(s60Id).textContent = "Sin datos";
            const circle = this.doc.getElementById(circleId);
            if (circle) {
                const circumference = 2 * Math.PI * 42;
                circle.style.strokeDasharray = String(circumference);
                circle.style.strokeDashoffset = String(circumference);
            }
        }
        this.setLogTab("obs");
        this.renderMonitoring();
    }
}

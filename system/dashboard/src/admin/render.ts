import type { AuthSession, Order, TruthSyncVerification } from "../services/adminApi";
import type { AdminUser, ListUsersResponse } from "../services/adminUsersApi";
import { ApiError, errorMessage, isMissingEndpoint, isServiceUnavailable } from "../services/http";
import { formatAmount, formatDate, h, icon } from "./dom";

export type LoadState<T> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "success"; data: T }
  | { status: "error"; error: unknown };

export const ROLE_LABELS: Record<string, string> = {
  admin: "Administración",
  employee: "Operaciones",
  technician: "Técnico",
  monitoring: "Monitoreo",
  portal_admin: "Administración del portal",
  client: "Cliente",
};

export function roleLabel(role: string): string {
  return ROLE_LABELS[role] ?? role;
}

export function renderLoading(label: string): HTMLElement {
  return h("div", { className: "loading-state", attrs: { role: "status" } }, [
    h("span", { className: "spinner", attrs: { "aria-hidden": "true" } }),
    h("span", { text: label }),
  ]);
}

export interface NoticeOptions {
  tone: "pending" | "error" | "success" | "info";
  iconName: string;
  title: string;
  body: (Node | string)[];
  actions?: (Node | null | undefined | false)[];
  details?: { summary: string; items: string[] };
}

export function renderNotice(options: NoticeOptions): HTMLElement {
  const body = h("div", { className: "notice__body" }, [
    h("h2", { className: "notice__title", text: options.title }),
    h("p", { className: "notice__text" }, options.body),
  ]);
  if (options.actions && options.actions.length > 0) {
    body.append(h("div", { className: "notice__actions" }, options.actions));
  }
  if (options.details) {
    const details = h("details", { className: "notice__details" }, [
      h("summary", { text: options.details.summary }),
      h(
        "ul",
        {},
        options.details.items.map((item) => h("li", {}, [h("code", { text: item })])),
      ),
    ]);
    body.append(details);
  }
  return h("div", { className: `notice notice--${options.tone}` }, [
    h("span", { className: "notice__icon" }, [icon(options.iconName)]),
    body,
  ]);
}

function metricCard(
  iconName: string,
  label: string,
  value: string,
  detail: (Node | string)[],
  textVariant = false,
): HTMLElement {
  return h("article", { className: "metric-card" }, [
    h("p", { className: "metric-card__label" }, [icon(iconName), h("span", { text: label })]),
    h("p", {
      className: `metric-card__value${textVariant ? " metric-card__value--text" : ""}`,
      text: value,
    }),
    h("p", { className: "metric-card__detail" }, detail),
  ]);
}

function errorDetail(error: unknown): string {
  if (error instanceof ApiError) {
    const status = error.status > 0 ? ` (HTTP ${error.status})` : "";
    return `${error.message}${status}`;
  }
  return errorMessage(error);
}

function pendingBackendText(error: unknown): { value: string; detail: (Node | string)[] } {
  if (isMissingEndpoint(error)) {
    const status = error instanceof ApiError ? error.status : 0;
    return {
      value: "Pendiente PIN-123",
      detail: [
        "El endpoint ",
        h("code", { text: "GET /api/admin/users" }),
        ` respondió HTTP ${status}.`,
      ],
    };
  }
  if (isServiceUnavailable(error)) {
    return { value: "Sin conexión", detail: [errorDetail(error)] };
  }
  return { value: "No disponible", detail: [errorDetail(error)] };
}

export interface OverviewModel {
  session: AuthSession;
  orders: LoadState<Order[]>;
  truth: LoadState<TruthSyncVerification>;
  users: LoadState<ListUsersResponse>;
  tenantId: string;
}

export function renderOverview(model: OverviewModel): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const { session } = model;

  const displayName = session.email || session.sub;
  const sessionMeta = h("p", { className: "overview-session__meta" }, [
    "Rol ",
    h("strong", { text: `${roleLabel(session.role)} (${session.profile || "sin perfil"})` }),
    " · Organización ",
    h("strong", { text: session.tenant_id }),
  ]);
  fragment.append(
    h("section", { className: "overview-session", attrs: { "aria-label": "Sesión actual" } }, [
      h("div", { className: "overview-session__copy" }, [
        h("p", { className: "overview-session__kicker", text: "Sesión verificada" }),
        h("h2", { text: displayName }),
        sessionMeta,
      ]),
      h("span", { className: "overview-session__badge" }, [
        h("span", { className: "status-dot", attrs: { "aria-hidden": "true" } }),
        "Sesión activa",
      ]),
    ]),
  );

  let ordersValue = "Cargando…";
  let ordersDetail: (Node | string)[] = ["Consultando pedidos…"];
  let ordersText = true;
  if (model.orders.status === "loading" || model.orders.status === "idle") {
    ordersValue = "Cargando…";
  } else if (model.orders.status === "success") {
    const orders = model.orders.data;
    ordersValue = String(orders.length);
    ordersText = false;
    if (orders.length === 0) {
      ordersDetail = ["Todavía no hay pedidos registrados en esta organización."];
    } else {
      const counts = new Map<string, number>();
      for (const order of orders) {
        counts.set(order.status, (counts.get(order.status) ?? 0) + 1);
      }
      const summary = [...counts.entries()]
        .map(([status, count]) => `${status}: ${count}`)
        .join(" · ");
      ordersDetail = [summary];
    }
  } else if (model.orders.status === "error") {
    ordersValue = "No disponible";
    ordersText = true;
    ordersDetail = [errorDetail(model.orders.error)];
  }

  let truthValue = "Cargando…";
  let truthDetail: (Node | string)[] = ["Verificando cadena SHA-256…"];
  let truthText = true;
  if (model.truth.status === "loading" || model.truth.status === "idle") {
    truthValue = "Cargando…";
  } else if (model.truth.status === "success") {
    const truth = model.truth.data;
    truthValue = truth.chain_valid ? "Íntegra" : "Discrepancia";
    truthText = false;
    truthDetail = [
      `${truth.ledger_entries} eventos en el ledger · ${truth.orders_count} pedidos verificados.`,
    ];
  } else if (model.truth.status === "error") {
    truthValue = "No disponible";
    truthDetail = [errorDetail(model.truth.error)];
  }

  let usersValue = "Cargando…";
  let usersDetail: (Node | string)[] = ["Consultando usuarios…"];
  let usersText = true;
  if (model.users.status === "loading" || model.users.status === "idle") {
    usersValue = "Cargando…";
  } else if (model.users.status === "success") {
    const data = model.users.data;
    usersValue = String(data.total ?? data.users.length);
    usersText = false;
    usersDetail = [`Cuentas registradas en ${model.tenantId}.`];
  } else if (model.users.status === "error") {
    const pending = pendingBackendText(model.users.error);
    usersValue = pending.value;
    usersDetail = pending.detail;
  }

  fragment.append(
    h("div", { className: "metric-grid" }, [
      metricCard("icon-pedidos", "Pedidos registrados", ordersValue, ordersDetail, ordersText),
      metricCard("icon-ledger", "Ledger TruthSync", truthValue, truthDetail, truthText),
      metricCard("icon-usuarios", "Usuarios y accesos", usersValue, usersDetail, usersText),
    ]),
  );

  const quickLink = (href: string, iconName: string, title: string, desc: string): HTMLElement =>
    h("a", { className: "quick-link", attrs: { href } }, [
      h("span", { className: "quick-link__body" }, [
        h("span", { className: "quick-link__title", text: title }),
        h("span", { className: "quick-link__desc", text: desc }),
      ]),
      h("span", { className: "quick-link__icon" }, [icon(iconName)]),
    ]);

  fragment.append(
    h("nav", { className: "quick-grid", attrs: { "aria-label": "Accesos directos" } }, [
      quickLink("#pedidos", "icon-pedidos", "Pedidos", "Revisa pedidos reales y actualiza su estado."),
      quickLink("#usuarios", "icon-usuarios", "Usuarios y accesos", "Gestiona cuentas, roles y contraseñas."),
      quickLink("#ledger", "icon-ledger", "Ledger TruthSync", "Consulta la integridad de la cadena SHA-256."),
    ]),
  );

  return fragment;
}

export function renderOrdersTable(orders: Order[], statuses: readonly string[]): HTMLTableElement {
  const tbody = h("tbody");
  for (const order of orders) {
    const orderId = String(order.id);
    const statusOptions = statuses.includes(order.status)
      ? statuses
      : [...statuses, order.status || "Sin estado"];
    const select = h(
      "select",
      {
        className: "table-select",
        attrs: {
          "aria-label": `Estado del pedido #${orderId}`,
          "data-current-status": order.status,
        },
        dataset: { orderId },
      },
      statusOptions.map((status) =>
        h("option", {
          text: status,
          attrs: { value: status, selected: status === order.status },
        }),
      ),
    );
    if (select.value !== order.status) select.value = order.status;

    const signature = order.signature || "Sin firma";
    const row = h("tr", {}, [
      h("td", { attrs: { "data-label": "Pedido" } }, [
        h("div", { className: "cell-content" }, [
          h("span", { className: "cell-primary", text: `#${orderId}` }),
          h("span", { className: "cell-secondary", text: formatDate(order.timestamp, "Fecha no disponible") }),
        ]),
      ]),
      h("td", { attrs: { "data-label": "Cliente" } }, [
        h("div", { className: "cell-content" }, [
          h("span", { className: "cell-primary", text: order.customer_name || "Sin nombre" }),
          h("span", { className: "cell-secondary", text: order.customer_email || "Sin correo" }),
        ]),
      ]),
      h("td", { attrs: { "data-label": "Detalle" } }, [
        h("div", { className: "cell-content" }, [
          h("span", { className: "cell-secondary", text: order.items || "Sin detalle" }),
        ]),
      ]),
      h("td", { attrs: { "data-label": "Monto" } }, [
        h("div", { className: "cell-content" }, [
          h("span", { className: "cell-primary", text: formatAmount(order.total_amount) }),
        ]),
      ]),
      h("td", { attrs: { "data-label": "Estado" } }, [
        h("div", { className: "cell-content" }, [select]),
      ]),
      h("td", { attrs: { "data-label": "Firma" } }, [
        h("div", { className: "cell-content" }, [
          h("details", { className: "signature-details" }, [
            h("summary", { text: "Ver firma" }),
            h("code", { className: "cell-mono", text: signature }),
          ]),
        ]),
      ]),
    ]);
    tbody.append(row);
  }

  return h("table", { className: "data-table" }, [
    h("caption", { className: "visually-hidden", text: "Pedidos registrados en la organización" }),
    h("thead", {}, [
      h("tr", {}, [
        h("th", { text: "Pedido", attrs: { scope: "col" } }),
        h("th", { text: "Cliente", attrs: { scope: "col" } }),
        h("th", { text: "Detalle", attrs: { scope: "col" } }),
        h("th", { text: "Monto", attrs: { scope: "col" } }),
        h("th", { text: "Estado", attrs: { scope: "col" } }),
        h("th", { text: "Firma TruthSync", attrs: { scope: "col" } }),
      ]),
    ]),
    tbody,
  ]);
}

export function renderUsersTable(users: AdminUser[]): HTMLTableElement {
  const tbody = h("tbody");
  for (const user of users) {
    const actionEdit = h(
      "button",
      {
        className: "btn btn--secondary btn--small",
        attrs: {
          type: "button",
          "data-action": "edit-user",
          "data-user-id": user.id,
          "aria-label": `Editar usuario ${user.email}`,
        },
      },
      [icon("icon-edit"), h("span", { text: "Editar" })],
    );
    const actionReset = h(
      "button",
      {
        className: "btn btn--secondary btn--small",
        attrs: {
          type: "button",
          "data-action": "reset-user-password",
          "data-user-id": user.id,
          "aria-label": `Restablecer contraseña de ${user.email}`,
        },
      },
      [icon("icon-key"), h("span", { text: "Contraseña" })],
    );
    tbody.append(
      h("tr", {}, [
        h("td", { attrs: { "data-label": "Usuario" } }, [
          h("div", { className: "cell-content" }, [
            h("span", { className: "cell-primary", text: user.name }),
            h("span", { className: "cell-secondary", text: user.email }),
          ]),
        ]),
        h("td", { attrs: { "data-label": "Rol" } }, [
          h("div", { className: "cell-content" }, [
            h("span", { className: "badge badge--role", text: roleLabel(user.role) }),
          ]),
        ]),
        h("td", { attrs: { "data-label": "Estado" } }, [
          h("div", { className: "cell-content" }, [
            h("span", {
              className: `badge ${user.active ? "badge--active" : "badge--inactive"}`,
              text: user.active ? "Activo" : "Inactivo",
            }),
          ]),
        ]),
        h("td", { attrs: { "data-label": "Último acceso" } }, [
          h("div", { className: "cell-content" }, [
            h("span", {
              className: "cell-secondary",
              text: user.last_login_at ? formatDate(user.last_login_at) : "Sin registro",
            }),
          ]),
        ]),
        h("td", { attrs: { "data-label": "Acciones" } }, [
          h("div", { className: "cell-content" }, [
            h("div", { className: "cell-actions" }, [actionEdit, actionReset]),
          ]),
        ]),
      ]),
    );
  }

  return h("table", { className: "data-table" }, [
    h("caption", { className: "visually-hidden", text: "Usuarios de la organización" }),
    h("thead", {}, [
      h("tr", {}, [
        h("th", { text: "Usuario", attrs: { scope: "col" } }),
        h("th", { text: "Rol", attrs: { scope: "col" } }),
        h("th", { text: "Estado", attrs: { scope: "col" } }),
        h("th", { text: "Último acceso", attrs: { scope: "col" } }),
        h("th", { text: "Acciones", attrs: { scope: "col" } }),
      ]),
    ]),
    tbody,
  ]);
}

export function renderLedgerContent(
  state: LoadState<TruthSyncVerification>,
): DocumentFragment | HTMLElement {
  if (state.status === "idle" || state.status === "loading") {
    return renderLoading("Verificando la cadena SHA-256 del ledger…");
  }
  if (state.status === "error") {
    const retry = h("button", {
      className: "btn btn--secondary",
      text: "Reintentar verificación",
      attrs: { type: "button", "data-action": "retry-ledger" },
    });
    const forbidden = state.error instanceof ApiError && state.error.status === 403;
    return renderNotice({
      tone: "error",
      iconName: "icon-alert",
      title: forbidden ? "Sin permiso para verificar el ledger" : "No se pudo verificar el ledger",
      body: [errorDetail(state.error)],
      actions: [retry],
    });
  }

  const data = state.data;
  const fragment = document.createDocumentFragment();
  const valid = data.chain_valid;
  const banner = h("div", { className: "ledger-banner" }, [
    h("span", {
      className: `badge ${valid ? "badge--success" : "badge--danger"}`,
      text: valid ? "Cadena íntegra" : "Discrepancia detectada",
    }),
    h("strong", { text: valid ? "Las firmas encadenadas son consistentes." : "La cadena presenta una discrepancia." }),
  ]);
  fragment.append(banner);
  if (!valid) {
    fragment.append(
      renderNotice({
        tone: "error",
        iconName: "icon-alert",
        title: "Revisa el ledger antes de continuar",
        body: [
          "El servidor reportó que la cadena SHA-256 no es válida para esta organización. ",
          "No se modificó ningún registro desde este panel.",
        ],
      }),
    );
  }

  const stat = (label: string, value: string, mono = false): HTMLElement =>
    h("div", { className: "ledger-stat" }, [
      h("p", { className: "ledger-stat__label", text: label }),
      h("p", {
        className: `ledger-stat__value${mono ? " ledger-stat__value--mono" : ""}`,
        text: value,
      }),
    ]);

  fragment.append(
    h("div", { className: "ledger-grid" }, [
      stat("Organización", data.tenant_id || "Sin dato"),
      stat("Eventos en el ledger", String(data.ledger_entries ?? 0)),
      stat("Pedidos verificados", String(data.orders_count ?? 0)),
      stat(
        "Última firma del ledger",
        data.latest_ledger_signature || "Sin firmas registradas",
        true,
      ),
      stat(
        "Última firma de pedido",
        data.latest_order_signature || "Sin firmas registradas",
        true,
      ),
    ]),
  );
  return fragment;
}

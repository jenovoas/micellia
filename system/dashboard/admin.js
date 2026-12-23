/* Generado por scripts/build-admin.mjs desde src/admin y src/services. No editar a mano. */
"use strict";
(() => {
  var __defProp = Object.defineProperty;
  var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
  var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);

  // src/services/http.ts
  var ApiError = class extends Error {
    constructor(status, message, kind, code) {
      super(message);
      __publicField(this, "status");
      __publicField(this, "kind");
      __publicField(this, "code");
      this.name = "ApiError";
      this.status = status;
      this.kind = kind;
      this.code = code;
    }
  };
  function errorKindForStatus(status) {
    if (status === 401) return "unauthorized";
    if (status === 403) return "forbidden";
    if (status === 404) return "not_found";
    if (status === 405 || status === 501) return "unavailable";
    if (status === 409) return "conflict";
    if (status === 400 || status === 422) return "validation";
    if (status === 502 || status === 503) return "server";
    if (status >= 500) return "server";
    return "unknown";
  }
  function extractMessage(payload, fallback) {
    if (!payload || typeof payload !== "object") return { message: fallback };
    const record = payload;
    const messageCandidate = record.message ?? record.error ?? record.detail;
    const codeCandidate = record.code ?? record.error;
    const message = typeof messageCandidate === "string" && messageCandidate.trim() !== "" ? messageCandidate : fallback;
    const code = typeof codeCandidate === "string" && codeCandidate.trim() !== "" ? codeCandidate : void 0;
    return code === void 0 ? { message } : { message, code };
  }
  async function requestJson(options) {
    const {
      fetchImpl,
      url,
      method = "GET",
      body,
      signal,
      credentials = "include",
      headers = {}
    } = options;
    const init = {
      method,
      credentials,
      headers: {
        Accept: "application/json",
        ...body !== void 0 ? { "Content-Type": "application/json" } : {},
        ...headers
      }
    };
    if (body !== void 0) init.body = JSON.stringify(body);
    if (signal !== void 0) init.signal = signal;
    let response;
    try {
      response = await fetchImpl(url, init);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      throw new ApiError(0, "No se pudo conectar con el servidor.", "network", "network_error");
    }
    let payload = void 0;
    const contentType = response.headers?.get?.("content-type") ?? "";
    if (response.status !== 204) {
      try {
        const text = await response.text();
        if (text.trim() !== "") {
          payload = contentType.includes("json") || text.trim().startsWith("{") || text.trim().startsWith("[") ? JSON.parse(text) : text;
        }
      } catch {
        payload = void 0;
      }
    }
    if (!response.ok) {
      const fallback = response.statusText?.trim() || `HTTP ${response.status}`;
      const { message, code } = extractMessage(payload, fallback);
      throw new ApiError(response.status, message, errorKindForStatus(response.status), code);
    }
    return payload;
  }
  function isMissingEndpoint(error) {
    return error instanceof ApiError && (error.status === 404 || error.status === 405 || error.status === 501);
  }
  function isServiceUnavailable(error) {
    return error instanceof ApiError && (error.status === 502 || error.status === 503 || error.kind === "network");
  }
  function errorMessage(error, fallback = "Ocurrió un error inesperado.") {
    if (error instanceof Error && error.message.trim() !== "") return error.message;
    return fallback;
  }

  // src/services/adminUsersApi.ts
  var ADMIN_USERS_DEFAULT_BASE = "/api/admin/users";
  var ADMIN_USER_ROLES = ["admin", "employee", "technician", "monitoring"];
  var EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  var MIN_PASSWORD_LENGTH = 12;
  function cleanBaseUrl(baseUrl) {
    const trimmed = baseUrl.trim();
    if (trimmed === "") return ADMIN_USERS_DEFAULT_BASE;
    return trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
  }
  function validationError(message) {
    return new ApiError(400, message, "validation", "validation_error");
  }
  function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }
  function normalizeUser(raw) {
    if (!isRecord(raw)) throw new ApiError(502, "Respuesta de usuario inválida.", "server", "invalid_response");
    const id = raw.id;
    const email = raw.email;
    const name = raw.name;
    const role = raw.role;
    const active = raw.active;
    if (typeof id !== "string" && typeof id !== "number" || typeof email !== "string" || typeof name !== "string" || typeof role !== "string" || typeof active !== "boolean") {
      throw new ApiError(502, "Respuesta de usuario incompleta.", "server", "invalid_response");
    }
    const user = {
      id: String(id),
      email,
      name,
      role,
      active
    };
    if (typeof raw.created_at === "string") user.created_at = raw.created_at;
    if (typeof raw.last_login_at === "string" || raw.last_login_at === null) {
      user.last_login_at = raw.last_login_at;
    }
    return user;
  }
  function normalizeUserList(raw) {
    const source = Array.isArray(raw) ? { users: raw } : raw;
    if (!isRecord(source) || !Array.isArray(source.users)) {
      throw new ApiError(502, "Respuesta de listado de usuarios inválida.", "server", "invalid_response");
    }
    const users = source.users.map(normalizeUser);
    const total = typeof source.total === "number" && Number.isFinite(source.total) ? source.total : void 0;
    return total === void 0 ? { users } : { users, total };
  }
  function normalizeCreateResponse(raw) {
    if (isRecord(raw) && "user" in raw) {
      return {
        user: normalizeUser(raw.user),
        invitation_sent: raw.invitation_sent === true
      };
    }
    return { user: normalizeUser(raw), invitation_sent: false };
  }
  function normalizeUpdateResponse(raw) {
    if (isRecord(raw) && "user" in raw) return { user: normalizeUser(raw.user) };
    return { user: normalizeUser(raw) };
  }
  function normalizeResetResponse(raw, userId, payload) {
    if (raw === void 0 || raw === null) {
      return {
        user_id: userId,
        mode: payload.mode,
        status: payload.mode === "email" ? "sent" : "updated"
      };
    }
    if (!isRecord(raw)) {
      throw new ApiError(502, "Respuesta de restablecimiento inválida.", "server", "invalid_response");
    }
    const mode = raw.mode === "email" || raw.mode === "temporary" ? raw.mode : payload.mode;
    const status = raw.status === "sent" || raw.status === "updated" || raw.status === "pending_delivery" ? raw.status : mode === "email" ? "sent" : "updated";
    return {
      user_id: typeof raw.user_id === "string" || typeof raw.user_id === "number" ? String(raw.user_id) : userId,
      mode,
      status
    };
  }
  var AdminUsersApi = class {
    constructor(options = {}) {
      __publicField(this, "baseUrl");
      __publicField(this, "fetchImpl");
      __publicField(this, "credentials");
      this.baseUrl = cleanBaseUrl(options.baseUrl ?? ADMIN_USERS_DEFAULT_BASE);
      this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
      this.credentials = options.credentials ?? "include";
    }
    static isPendingBackend(error) {
      return isMissingEndpoint(error) || isServiceUnavailable(error);
    }
    static isUnavailable(error) {
      return error instanceof ApiError && (error.kind === "unavailable" || error.kind === "network");
    }
    static describeError(error, fallback = "No se pudo completar la solicitud.") {
      return errorMessage(error, fallback);
    }
    async listUsers(query = {}, signal) {
      const params = new URLSearchParams();
      const search = query.search?.trim();
      if (search) params.set("search", search);
      if (query.role) params.set("role", query.role);
      if (query.status) params.set("status", query.status);
      const suffix = params.toString();
      const url = suffix === "" ? this.baseUrl : `${this.baseUrl}?${suffix}`;
      const raw = await requestJson({
        fetchImpl: this.fetchImpl,
        url,
        method: "GET",
        credentials: this.credentials,
        ...signal !== void 0 ? { signal } : {}
      });
      return normalizeUserList(raw);
    }
    async createUser(payload, signal) {
      const email = payload.email.trim();
      const name = payload.name.trim();
      if (!EMAIL_PATTERN.test(email)) throw validationError("Ingresa un correo electrónico válido.");
      if (name === "") throw validationError("Ingresa el nombre del usuario.");
      if (!ADMIN_USER_ROLES.includes(payload.role)) throw validationError("Selecciona un rol válido.");
      if (!payload.send_invitation) {
        const password = payload.password ?? "";
        if (password.length < MIN_PASSWORD_LENGTH) {
          throw validationError(`La contraseña temporal debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.`);
        }
      }
      const body = {
        email,
        name,
        role: payload.role,
        send_invitation: payload.send_invitation
      };
      if (!payload.send_invitation) body.password = payload.password;
      const raw = await requestJson({
        fetchImpl: this.fetchImpl,
        url: this.baseUrl,
        method: "POST",
        body,
        credentials: this.credentials,
        ...signal !== void 0 ? { signal } : {}
      });
      return normalizeCreateResponse(raw);
    }
    async updateUser(userId, payload, signal) {
      const id = userId.trim();
      if (id === "") throw validationError("Identificador de usuario inválido.");
      const body = {};
      if (payload.role !== void 0) {
        if (!ADMIN_USER_ROLES.includes(payload.role)) throw validationError("Selecciona un rol válido.");
        body.role = payload.role;
      }
      if (payload.active !== void 0) body.active = payload.active;
      if (body.role === void 0 && body.active === void 0) {
        throw validationError("No hay cambios para guardar.");
      }
      const raw = await requestJson({
        fetchImpl: this.fetchImpl,
        url: `${this.baseUrl}/${encodeURIComponent(id)}`,
        method: "PATCH",
        body,
        credentials: this.credentials,
        ...signal !== void 0 ? { signal } : {}
      });
      return normalizeUpdateResponse(raw);
    }
    async resetPassword(userId, payload, signal) {
      const id = userId.trim();
      if (id === "") throw validationError("Identificador de usuario inválido.");
      const body = payload.mode === "email" ? { mode: "email" } : { mode: "temporary", temporary_password: payload.temporary_password };
      if (body.mode === "temporary" && body.temporary_password.length < MIN_PASSWORD_LENGTH) {
        throw validationError(`La contraseña temporal debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.`);
      }
      const raw = await requestJson({
        fetchImpl: this.fetchImpl,
        url: `${this.baseUrl}/${encodeURIComponent(id)}/reset-password`,
        method: "POST",
        body,
        credentials: this.credentials,
        ...signal !== void 0 ? { signal } : {}
      });
      return normalizeResetResponse(raw, id, body);
    }
  };
  var ADMIN_USERS_ENDPOINTS = {
    list: "GET /api/admin/users?search=&role=&status=",
    create: "POST /api/admin/users",
    update: "PATCH /api/admin/users/:id",
    resetPassword: "POST /api/admin/users/:id/reset-password"
  };

  // src/services/adminApi.ts
  var ORDER_STATUSES = [
    "Pendiente de pago",
    "Procesando",
    "Cosechando",
    "En Reparto",
    "Entregado"
  ];
  var ADMIN_AUTH_DEFAULT_BASE = "/api/admin/auth";
  var PORTAL_LOGOUT_URL = "/api/auth/portal/logout";
  function trimSlash(value) {
    return value.endsWith("/") ? value.slice(0, -1) : value;
  }
  function isRecord2(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }
  var AdminApi = class {
    constructor(options = {}) {
      __publicField(this, "baseUrl");
      __publicField(this, "authBaseUrl");
      __publicField(this, "fetchImpl");
      __publicField(this, "credentials");
      this.baseUrl = trimSlash(options.baseUrl ?? "");
      this.authBaseUrl = trimSlash(options.authBaseUrl ?? ADMIN_AUTH_DEFAULT_BASE);
      this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
      this.credentials = options.credentials ?? "include";
    }
    endpoint(path) {
      return `${this.baseUrl}${path}`;
    }
    async getSession(signal) {
      const raw = await requestJson({
        fetchImpl: this.fetchImpl,
        url: this.endpoint("/api/auth/session"),
        method: "GET",
        credentials: this.credentials,
        ...signal !== void 0 ? { signal } : {}
      });
      if (!isRecord2(raw) || typeof raw.sub !== "string" || typeof raw.tenant_id !== "string") {
        throw new ApiError(502, "La sesión recibida del servidor es inválida.", "server", "invalid_session");
      }
      return raw;
    }
    /** Borrador de ingreso propio de administración; PIN-123 lo implementará en backend. */
    async staffLogin(payload, signal) {
      const email = payload.email.trim();
      if (email === "" || !email.includes("@")) {
        throw new ApiError(400, "Ingresa un correo electrónico válido.", "validation", "validation_error");
      }
      if (payload.password === "") {
        throw new ApiError(400, "Ingresa tu contraseña.", "validation", "validation_error");
      }
      return requestJson({
        fetchImpl: this.fetchImpl,
        url: `${this.authBaseUrl}/login`,
        method: "POST",
        body: { email, password: payload.password },
        credentials: this.credentials,
        ...signal !== void 0 ? { signal } : {}
      });
    }
    async logout() {
      const raw = await requestJson({
        fetchImpl: this.fetchImpl,
        url: this.endpoint(PORTAL_LOGOUT_URL),
        method: "POST",
        credentials: this.credentials
      });
      if (raw && typeof raw === "object" && !Array.isArray(raw) && raw.revoked === false) {
        throw new ApiError(503, "El portal no confirmó la revocación de la sesión.", "server", "logout_not_revoked");
      }
    }
    async getOrders(signal) {
      const raw = await requestJson({
        fetchImpl: this.fetchImpl,
        url: this.endpoint("/api/orders"),
        method: "GET",
        credentials: this.credentials,
        ...signal !== void 0 ? { signal } : {}
      });
      if (!Array.isArray(raw)) {
        throw new ApiError(502, "La respuesta de pedidos es inválida.", "server", "invalid_response");
      }
      return raw;
    }
    async updateOrderStatus(orderId, newStatus, signal) {
      return requestJson({
        fetchImpl: this.fetchImpl,
        url: this.endpoint("/api/orders/status"),
        method: "PUT",
        body: { order_id: orderId, new_status: newStatus },
        credentials: this.credentials,
        ...signal !== void 0 ? { signal } : {}
      });
    }
    async verifyTruthSync(signal) {
      const raw = await requestJson({
        fetchImpl: this.fetchImpl,
        url: this.endpoint("/api/truthsync/verify"),
        method: "GET",
        credentials: this.credentials,
        ...signal !== void 0 ? { signal } : {}
      });
      if (!isRecord2(raw) || typeof raw.chain_valid !== "boolean") {
        throw new ApiError(502, "La respuesta de TruthSync es inválida.", "server", "invalid_response");
      }
      return raw;
    }
    static describeError(error, fallback = "No se pudo completar la solicitud.") {
      return errorMessage(error, fallback);
    }
  };

  // src/admin/dom.ts
  function h(tag, options = {}, children = []) {
    const element = document.createElement(tag);
    if (options.className) element.className = options.className;
    if (options.text !== void 0) element.textContent = options.text;
    if (options.title !== void 0) element.title = options.title;
    if (options.attrs) {
      for (const [name, value] of Object.entries(options.attrs)) {
        if (value === null || value === void 0 || value === false) continue;
        element.setAttribute(name, value === true ? "" : String(value));
      }
    }
    if (options.dataset) {
      for (const [name, value] of Object.entries(options.dataset)) {
        if (value !== void 0) element.dataset[name] = String(value);
      }
    }
    for (const child of children) {
      if (child === null || child === void 0 || child === false) continue;
      element.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return element;
  }
  var SVG_NS = "http://www.w3.org/2000/svg";
  function icon(name, className = "icon") {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", className);
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    const use = document.createElementNS(SVG_NS, "use");
    const symbolId = name.startsWith("icon-") ? name : `icon-${name}`;
    use.setAttribute("href", `#${symbolId}`);
    svg.append(use);
    return svg;
  }
  function clear(element) {
    element.replaceChildren();
  }
  function setHidden(element, hidden) {
    if (!element) return;
    if (hidden) element.setAttribute("hidden", "");
    else element.removeAttribute("hidden");
  }
  function formatDate(value, fallback = "Sin registro") {
    if (!value) return fallback;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return fallback;
    try {
      return new Intl.DateTimeFormat("es-CL", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit"
      }).format(date);
    } catch {
      return date.toLocaleString("es-CL");
    }
  }
  function formatAmount(amount) {
    if (!Number.isFinite(amount)) return "Monto no disponible";
    return `$${Math.round(amount).toLocaleString("es-CL")}`;
  }

  // src/admin/render.ts
  var ROLE_LABELS = {
    admin: "Administración",
    employee: "Operaciones",
    technician: "Técnico",
    monitoring: "Monitoreo",
    portal_admin: "Administración del portal",
    client: "Cliente"
  };
  function roleLabel(role) {
    return ROLE_LABELS[role] ?? role;
  }
  function renderLoading(label) {
    return h("div", { className: "loading-state", attrs: { role: "status" } }, [
      h("span", { className: "spinner", attrs: { "aria-hidden": "true" } }),
      h("span", { text: label })
    ]);
  }
  function renderNotice(options) {
    const body = h("div", { className: "notice__body" }, [
      h("h2", { className: "notice__title", text: options.title }),
      h("p", { className: "notice__text" }, options.body)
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
          options.details.items.map((item) => h("li", {}, [h("code", { text: item })]))
        )
      ]);
      body.append(details);
    }
    return h("div", { className: `notice notice--${options.tone}` }, [
      h("span", { className: "notice__icon" }, [icon(options.iconName)]),
      body
    ]);
  }
  function metricCard(iconName, label, value, detail, textVariant = false) {
    return h("article", { className: "metric-card" }, [
      h("p", { className: "metric-card__label" }, [icon(iconName), h("span", { text: label })]),
      h("p", {
        className: `metric-card__value${textVariant ? " metric-card__value--text" : ""}`,
        text: value
      }),
      h("p", { className: "metric-card__detail" }, detail)
    ]);
  }
  function errorDetail(error) {
    if (error instanceof ApiError) {
      const status = error.status > 0 ? ` (HTTP ${error.status})` : "";
      return `${error.message}${status}`;
    }
    return errorMessage(error);
  }
  function pendingBackendText(error) {
    if (isMissingEndpoint(error)) {
      const status = error instanceof ApiError ? error.status : 0;
      return {
        value: "Pendiente PIN-123",
        detail: [
          "El endpoint ",
          h("code", { text: "GET /api/admin/users" }),
          ` respondió HTTP ${status}.`
        ]
      };
    }
    if (isServiceUnavailable(error)) {
      return { value: "Sin conexión", detail: [errorDetail(error)] };
    }
    return { value: "No disponible", detail: [errorDetail(error)] };
  }
  function renderOverview(model) {
    const fragment = document.createDocumentFragment();
    const { session } = model;
    const displayName = session.email || session.sub;
    const sessionMeta = h("p", { className: "overview-session__meta" }, [
      "Rol ",
      h("strong", { text: `${roleLabel(session.role)} (${session.profile || "sin perfil"})` }),
      " · Organización ",
      h("strong", { text: session.tenant_id })
    ]);
    fragment.append(
      h("section", { className: "overview-session", attrs: { "aria-label": "Sesión actual" } }, [
        h("div", { className: "overview-session__copy" }, [
          h("p", { className: "overview-session__kicker", text: "Sesión verificada" }),
          h("h2", { text: displayName }),
          sessionMeta
        ]),
        h("span", { className: "overview-session__badge" }, [
          h("span", { className: "status-dot", attrs: { "aria-hidden": "true" } }),
          "Sesión activa"
        ])
      ])
    );
    let ordersValue = "Cargando…";
    let ordersDetail = ["Consultando pedidos…"];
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
        const counts = /* @__PURE__ */ new Map();
        for (const order of orders) {
          counts.set(order.status, (counts.get(order.status) ?? 0) + 1);
        }
        const summary = [...counts.entries()].map(([status, count]) => `${status}: ${count}`).join(" · ");
        ordersDetail = [summary];
      }
    } else if (model.orders.status === "error") {
      ordersValue = "No disponible";
      ordersText = true;
      ordersDetail = [errorDetail(model.orders.error)];
    }
    let truthValue = "Cargando…";
    let truthDetail = ["Verificando cadena SHA-256…"];
    let truthText = true;
    if (model.truth.status === "loading" || model.truth.status === "idle") {
      truthValue = "Cargando…";
    } else if (model.truth.status === "success") {
      const truth = model.truth.data;
      truthValue = truth.chain_valid ? "Íntegra" : "Discrepancia";
      truthText = false;
      truthDetail = [
        `${truth.ledger_entries} eventos en el ledger · ${truth.orders_count} pedidos verificados.`
      ];
    } else if (model.truth.status === "error") {
      truthValue = "No disponible";
      truthDetail = [errorDetail(model.truth.error)];
    }
    let usersValue = "Cargando…";
    let usersDetail = ["Consultando usuarios…"];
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
        metricCard("icon-usuarios", "Usuarios y accesos", usersValue, usersDetail, usersText)
      ])
    );
    const quickLink = (href, iconName, title, desc) => h("a", { className: "quick-link", attrs: { href } }, [
      h("span", { className: "quick-link__body" }, [
        h("span", { className: "quick-link__title", text: title }),
        h("span", { className: "quick-link__desc", text: desc })
      ]),
      h("span", { className: "quick-link__icon" }, [icon(iconName)])
    ]);
    fragment.append(
      h("nav", { className: "quick-grid", attrs: { "aria-label": "Accesos directos" } }, [
        quickLink("#pedidos", "icon-pedidos", "Pedidos", "Revisa pedidos reales y actualiza su estado."),
        quickLink("#usuarios", "icon-usuarios", "Usuarios y accesos", "Gestiona cuentas, roles y contraseñas."),
        quickLink("#ledger", "icon-ledger", "Ledger TruthSync", "Consulta la integridad de la cadena SHA-256.")
      ])
    );
    return fragment;
  }
  function renderOrdersTable(orders, statuses) {
    const tbody = h("tbody");
    for (const order of orders) {
      const orderId = String(order.id);
      const statusOptions = statuses.includes(order.status) ? statuses : [...statuses, order.status || "Sin estado"];
      const select = h(
        "select",
        {
          className: "table-select",
          attrs: {
            "aria-label": `Estado del pedido #${orderId}`,
            "data-current-status": order.status
          },
          dataset: { orderId }
        },
        statusOptions.map(
          (status) => h("option", {
            text: status,
            attrs: { value: status, selected: status === order.status }
          })
        )
      );
      if (select.value !== order.status) select.value = order.status;
      const signature = order.signature || "Sin firma";
      const row = h("tr", {}, [
        h("td", { attrs: { "data-label": "Pedido" } }, [
          h("div", { className: "cell-content" }, [
            h("span", { className: "cell-primary", text: `#${orderId}` }),
            h("span", { className: "cell-secondary", text: formatDate(order.timestamp, "Fecha no disponible") })
          ])
        ]),
        h("td", { attrs: { "data-label": "Cliente" } }, [
          h("div", { className: "cell-content" }, [
            h("span", { className: "cell-primary", text: order.customer_name || "Sin nombre" }),
            h("span", { className: "cell-secondary", text: order.customer_email || "Sin correo" })
          ])
        ]),
        h("td", { attrs: { "data-label": "Detalle" } }, [
          h("div", { className: "cell-content" }, [
            h("span", { className: "cell-secondary", text: order.items || "Sin detalle" })
          ])
        ]),
        h("td", { attrs: { "data-label": "Monto" } }, [
          h("div", { className: "cell-content" }, [
            h("span", { className: "cell-primary", text: formatAmount(order.total_amount) })
          ])
        ]),
        h("td", { attrs: { "data-label": "Estado" } }, [
          h("div", { className: "cell-content" }, [select])
        ]),
        h("td", { attrs: { "data-label": "Firma" } }, [
          h("div", { className: "cell-content" }, [
            h("details", { className: "signature-details" }, [
              h("summary", { text: "Ver firma" }),
              h("code", { className: "cell-mono", text: signature })
            ])
          ])
        ])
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
          h("th", { text: "Firma TruthSync", attrs: { scope: "col" } })
        ])
      ]),
      tbody
    ]);
  }
  function renderUsersTable(users) {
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
            "aria-label": `Editar usuario ${user.email}`
          }
        },
        [icon("icon-edit"), h("span", { text: "Editar" })]
      );
      const actionReset = h(
        "button",
        {
          className: "btn btn--secondary btn--small",
          attrs: {
            type: "button",
            "data-action": "reset-user-password",
            "data-user-id": user.id,
            "aria-label": `Restablecer contraseña de ${user.email}`
          }
        },
        [icon("icon-key"), h("span", { text: "Contraseña" })]
      );
      tbody.append(
        h("tr", {}, [
          h("td", { attrs: { "data-label": "Usuario" } }, [
            h("div", { className: "cell-content" }, [
              h("span", { className: "cell-primary", text: user.name }),
              h("span", { className: "cell-secondary", text: user.email })
            ])
          ]),
          h("td", { attrs: { "data-label": "Rol" } }, [
            h("div", { className: "cell-content" }, [
              h("span", { className: "badge badge--role", text: roleLabel(user.role) })
            ])
          ]),
          h("td", { attrs: { "data-label": "Estado" } }, [
            h("div", { className: "cell-content" }, [
              h("span", {
                className: `badge ${user.active ? "badge--active" : "badge--inactive"}`,
                text: user.active ? "Activo" : "Inactivo"
              })
            ])
          ]),
          h("td", { attrs: { "data-label": "Último acceso" } }, [
            h("div", { className: "cell-content" }, [
              h("span", {
                className: "cell-secondary",
                text: user.last_login_at ? formatDate(user.last_login_at) : "Sin registro"
              })
            ])
          ]),
          h("td", { attrs: { "data-label": "Acciones" } }, [
            h("div", { className: "cell-content" }, [
              h("div", { className: "cell-actions" }, [actionEdit, actionReset])
            ])
          ])
        ])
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
          h("th", { text: "Acciones", attrs: { scope: "col" } })
        ])
      ]),
      tbody
    ]);
  }
  function renderLedgerContent(state) {
    if (state.status === "idle" || state.status === "loading") {
      return renderLoading("Verificando la cadena SHA-256 del ledger…");
    }
    if (state.status === "error") {
      const retry = h("button", {
        className: "btn btn--secondary",
        text: "Reintentar verificación",
        attrs: { type: "button", "data-action": "retry-ledger" }
      });
      const forbidden = state.error instanceof ApiError && state.error.status === 403;
      return renderNotice({
        tone: "error",
        iconName: "icon-alert",
        title: forbidden ? "Sin permiso para verificar el ledger" : "No se pudo verificar el ledger",
        body: [errorDetail(state.error)],
        actions: [retry]
      });
    }
    const data = state.data;
    const fragment = document.createDocumentFragment();
    const valid = data.chain_valid;
    const banner = h("div", { className: "ledger-banner" }, [
      h("span", {
        className: `badge ${valid ? "badge--success" : "badge--danger"}`,
        text: valid ? "Cadena íntegra" : "Discrepancia detectada"
      }),
      h("strong", { text: valid ? "Las firmas encadenadas son consistentes." : "La cadena presenta una discrepancia." })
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
            "No se modificó ningún registro desde este panel."
          ]
        })
      );
    }
    const stat = (label, value, mono = false) => h("div", { className: "ledger-stat" }, [
      h("p", { className: "ledger-stat__label", text: label }),
      h("p", {
        className: `ledger-stat__value${mono ? " ledger-stat__value--mono" : ""}`,
        text: value
      })
    ]);
    fragment.append(
      h("div", { className: "ledger-grid" }, [
        stat("Organización", data.tenant_id || "Sin dato"),
        stat("Eventos en el ledger", String(data.ledger_entries ?? 0)),
        stat("Pedidos verificados", String(data.orders_count ?? 0)),
        stat(
          "Última firma del ledger",
          data.latest_ledger_signature || "Sin firmas registradas",
          true
        ),
        stat(
          "Última firma de pedido",
          data.latest_order_signature || "Sin firmas registradas",
          true
        )
      ])
    );
    return fragment;
  }

  // src/admin/s60.ts
  var _S60 = class _S60 {
    // 60^3
    constructor(raw) {
      __publicField(this, "raw", raw);
    }
    static fromFloat(value) {
      return new _S60(Math.round(value * _S60.SCALE));
    }
    toParts() {
      const absRaw = Math.abs(this.raw);
      const units = Math.floor(absRaw / _S60.SCALE);
      let remainder = absRaw % _S60.SCALE;
      const minutes = Math.floor(remainder / 3600);
      remainder %= 3600;
      const seconds = Math.floor(remainder / 60);
      const thirds = remainder % 60;
      return {
        units: this.raw < 0 ? -units : units,
        minutes,
        seconds,
        thirds
      };
    }
    toString() {
      const { units, minutes, seconds, thirds } = this.toParts();
      return `${units}° ${minutes}' ${seconds}" ${thirds}'''`;
    }
  };
  __publicField(_S60, "SCALE", 216e3);
  var S60 = _S60;

  // src/admin/app.ts
  var VIEWS = ["resumen", "pedidos", "usuarios", "monitoreo", "ledger"];
  var VIEW_TITLES = {
    resumen: "Resumen",
    pedidos: "Pedidos",
    usuarios: "Usuarios y accesos",
    monitoreo: "Monitoreo",
    ledger: "Ledger TruthSync"
  };
  var STATE_ORDER = [
    "PREPARACION",
    "INCUBACION",
    "INDUCCION",
    "FRUCTIFICACION",
    "COSECHA",
    "SANITIZACION"
  ];
  var CHAMBER_STATES = {
    PREPARACION: {
      name: "Preparación",
      description: "Fase de ingreso manual de lote y trazabilidad física del sustrato. Esperando inoculación.",
      badgeClass: "badge--warning"
    },
    INCUBACION: {
      name: "Incubación",
      description: "Oscuridad total. Alta concentración de CO₂ para desarrollo del micelio. Humedad templada.",
      badgeClass: "badge--warning"
    },
    INDUCCION: {
      name: "Inducción",
      description: "Choque térmico (descenso de temperatura a 18-20 °C) y lumínico para inducir formación de primordios.",
      badgeClass: "badge--warning"
    },
    FRUCTIFICACION: {
      name: "Fructificación",
      description: "Humedad relativa en 85-95 %, temperatura de 18-22 °C, máxima aireación HEPA (CO₂ bajo control).",
      badgeClass: "badge--active"
    },
    COSECHA: {
      name: "Cosecha",
      description: "Retiro y pesaje manual de cuerpos fructíferos. Registro de rendimiento en TruthSync.",
      badgeClass: "badge--active"
    },
    SANITIZACION: {
      name: "Sanitización",
      description: "Limpieza estructural y pasteurización manual de la cámara de fructificación.",
      badgeClass: "badge--warning"
    },
    CONTAMINACION_ALERTA: {
      name: "Alerta: contaminación",
      description: "¡Peligro! Presunta espora ajena detectada o caída de flujo de aire. Compuertas de aireación cerradas herméticamente.",
      badgeClass: "badge--danger"
    }
  };
  function isAdminUserRole(value) {
    return ADMIN_USER_ROLES.includes(value);
  }
  function isValidEmail(value) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  }
  var AdminApp = class _AdminApp {
    constructor(doc = document, deps = {}) {
      __publicField(this, "doc");
      __publicField(this, "win");
      __publicField(this, "api");
      __publicField(this, "usersApi");
      __publicField(this, "createWebSocket");
      __publicField(this, "session", null);
      __publicField(this, "eventsBound", false);
      __publicField(this, "activeView", "resumen");
      __publicField(this, "ordersState", { status: "idle" });
      __publicField(this, "truthState", { status: "idle" });
      __publicField(this, "usersState", { status: "idle" });
      __publicField(this, "usersQuery", {});
      __publicField(this, "usersHasLoaded", false);
      __publicField(this, "usersCache", /* @__PURE__ */ new Map());
      __publicField(this, "ordersSearch", "");
      __publicField(this, "ordersStatus", "");
      __publicField(this, "ordersRequestId", 0);
      __publicField(this, "truthRequestId", 0);
      __publicField(this, "usersRequestId", 0);
      __publicField(this, "authCheckToken", 0);
      __publicField(this, "listenerController", new AbortController());
      __publicField(this, "drawerOpen", false);
      __publicField(this, "dialogReturnFocus", null);
      __publicField(this, "socket", null);
      __publicField(this, "wsReconnectTimer", null);
      __publicField(this, "wsStatus", "idle");
      __publicField(this, "currentChamberState", null);
      __publicField(this, "currentLogTab", "obs");
      __publicField(this, "logsObs", []);
      __publicField(this, "logsSec", []);
      this.doc = doc;
      this.win = doc.defaultView ?? window;
      const fetchImpl = deps.fetchImpl;
      this.api = deps.api ?? new AdminApi(fetchImpl ? { fetchImpl } : {});
      this.usersApi = deps.usersApi ?? new AdminUsersApi(fetchImpl ? { fetchImpl } : {});
      this.createWebSocket = deps.webSocketFactory ?? ((url) => {
        if (typeof globalThis.WebSocket !== "function") return null;
        return new globalThis.WebSocket(url);
      });
    }
    async start() {
      this.bindStaticEvents();
      await this.checkSession();
    }
    destroy() {
      this.listenerController.abort();
      this.stopRealtime();
      this.closeOpenDialogs();
      this.session = null;
    }
    /* ------------------------------------------------------------------ */
    /* Utilidades DOM                                                      */
    /* ------------------------------------------------------------------ */
    el(id) {
      const element = this.doc.getElementById(id);
      if (!element) throw new Error(`Elemento no encontrado: #${id}`);
      return element;
    }
    setFieldError(input, errorEl, message) {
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
    setAlert(element, message) {
      if (message) {
        element.textContent = message;
        element.hidden = false;
      } else {
        element.textContent = "";
        element.hidden = true;
      }
    }
    checkedRadioValue(name) {
      const checked = this.doc.querySelector(`input[name="${name}"]:checked`);
      return checked?.value ?? "";
    }
    static errorDetail(error) {
      if (error instanceof ApiError) {
        const status = error.status > 0 ? ` (HTTP ${error.status})` : "";
        return `${error.message}${status}`;
      }
      return errorMessage(error);
    }
    /* ------------------------------------------------------------------ */
    /* Sesión y acceso                                                     */
    /* ------------------------------------------------------------------ */
    bindStaticEvents() {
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
      for (const link of this.doc.querySelectorAll("[data-view-link]")) {
        link.addEventListener("click", () => this.closeDrawer({ restoreFocus: false }));
      }
      for (const link of this.doc.querySelectorAll("#admin-sidebar a[href]")) {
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
      const staffForm = this.el("staff-login-form");
      staffForm.addEventListener("submit", (event) => {
        event.preventDefault();
        void this.handleStaffLogin();
      });
      this.doc.addEventListener("click", (event) => {
        const target = event.target;
        const actionEl = target?.closest?.("[data-action]");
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
      const ordersForm = this.el("orders-filter-form");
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
        const target = event.target;
        if (!target || target.tagName !== "SELECT" || !target.dataset.orderId) return;
        void this.handleOrderStatusChange(target);
      });
      const usersForm = this.el("users-filter-form");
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
      const createForm = this.el("create-user-form");
      createForm.addEventListener("submit", (event) => {
        event.preventDefault();
        void this.handleCreateUser();
      });
      for (const radio of this.doc.querySelectorAll('input[name="create-access-mode"]')) {
        radio.addEventListener("change", () => this.syncCreateAccessMode());
      }
      const editForm = this.el("edit-user-form");
      editForm.addEventListener("submit", (event) => {
        event.preventDefault();
        void this.handleEditUser();
      });
      const resetForm = this.el("reset-password-form");
      resetForm.addEventListener("submit", (event) => {
        event.preventDefault();
        void this.handleResetPassword();
      });
      for (const radio of this.doc.querySelectorAll('input[name="reset-mode"]')) {
        radio.addEventListener("change", () => this.syncResetMode());
      }
      for (const dialog of this.doc.querySelectorAll("dialog.modal")) {
        for (const closeBtn of dialog.querySelectorAll("[data-close-dialog]")) {
          closeBtn.addEventListener("click", () => this.closeDialog(dialog));
        }
        dialog.addEventListener("click", (event) => {
          if (event.target === dialog) this.closeDialog(dialog);
        });
        dialog.addEventListener("close", () => this.onDialogClosed(dialog));
      }
      this.el("tab-obs").addEventListener("click", () => this.setLogTab("obs"));
      this.el("tab-sec").addEventListener("click", () => this.setLogTab("sec"));
      const tablist = this.doc.querySelector(".tab-buttons");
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
    sessionErrorMessage(error) {
      const login = new URLSearchParams(this.win.location.search).get("login");
      if (login === "denied") return "Tu cuenta del portal no tiene acceso al panel de Micelia.";
      if (login === "failed") return "No se pudo completar el ingreso con el portal. Intenta nuevamente.";
      if (error instanceof ApiError) {
        if (error.status === 503) return "El portal no responde en este momento (HTTP 503). Intenta en unos minutos.";
        if (error.status === 403) return "Tu cuenta no tiene permiso para acceder al panel de administración.";
        if (error.status === 401) return "";
        if (error.kind === "network") return "No se pudo conectar con el servidor para verificar tu sesión.";
        return `No se pudo verificar tu sesión: ${_AdminApp.errorDetail(error)}`;
      }
      return `No se pudo verificar tu sesión: ${errorMessage(error)}`;
    }
    async checkSession() {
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
    cleanLoginQuery() {
      try {
        const url = new URL(this.win.location.href);
        if (!url.searchParams.has("login")) return;
        url.searchParams.delete("login");
        this.win.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
      } catch {
      }
    }
    setAuthView(mode, message = "") {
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
    applySession(session) {
      const displayName = session.email || session.sub;
      const avatar = displayName.trim().charAt(0).toUpperCase() || "·";
      this.el("session-avatar").textContent = avatar;
      this.el("session-name").textContent = displayName;
      this.el("session-meta").textContent = `${roleLabel(session.profile || session.role)} · ${session.tenant_id}`;
      const tenant = this.el("topbar-tenant");
      tenant.textContent = `Org. ${session.tenant_id}`;
      setHidden(tenant, false);
    }
    async handleStaffLogin() {
      const emailInput = this.el("staff-email");
      const passwordInput = this.el("staff-password");
      const emailError = this.el("staff-email-error");
      const passwordError = this.el("staff-password-error");
      const formError = this.el("staff-login-error");
      const submit = this.el("staff-login-submit");
      this.setFieldError(emailInput, emailError, null);
      this.setFieldError(passwordInput, passwordError, null);
      this.setAlert(formError, null);
      const email = emailInput.value.trim();
      const password = passwordInput.value;
      let firstInvalid = null;
      if (!isValidEmail(email)) {
        this.setFieldError(emailInput, emailError, "Ingresa un correo electrónico válido.");
        firstInvalid = emailInput;
      }
      if (password === "") {
        this.setFieldError(passwordInput, passwordError, "Ingresa tu contraseña.");
        firstInvalid ?? (firstInvalid = passwordInput);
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
            "El servidor respondió, pero no se pudo confirmar la sesión. Intenta nuevamente."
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
    staffLoginErrorMessage(error) {
      if (error instanceof ApiError) {
        if (error.status === 404 || error.status === 405 || error.status === 501) {
          return "El ingreso propio de administración aún no está activo en el servidor (PIN-123). Usa tu cuenta del portal.";
        }
        if (error.status === 401) return "Correo o contraseña incorrectos.";
        if (error.status === 403) return "Tu cuenta no tiene permiso para ingresar al panel.";
        if (error.status === 429) return "Demasiados intentos. Espera unos minutos antes de volver a intentar.";
        if (error.kind === "network") return "No se pudo conectar con el servidor. Revisa tu conexión e inténtalo de nuevo.";
        return `No se pudo iniciar sesión: ${_AdminApp.errorDetail(error)}`;
      }
      return `No se pudo iniciar sesión: ${errorMessage(error)}`;
    }
    setLogoutControlsDisabled(disabled) {
      this.el("logout-button").disabled = disabled;
      const retry = this.doc.getElementById("retry-logout-button");
      if (retry) retry.disabled = disabled;
    }
    showLogoutFailure(message) {
      this.el("logout-failure-detail").textContent = message;
      setHidden(this.el("logout-failure"), false);
    }
    hideLogoutFailure() {
      const banner = this.doc.getElementById("logout-failure");
      if (!banner) return;
      this.el("logout-failure-detail").textContent = "";
      setHidden(banner, true);
    }
    finishLocalLogout() {
      this.authCheckToken++;
      this.ordersRequestId++;
      this.truthRequestId++;
      this.usersRequestId++;
      this.session = null;
      this.stopRealtime();
      this.closeOpenDialogs();
      this.resetDataState();
    }
    async handleLogout() {
      const button = this.el("logout-button");
      if (button.disabled) return;
      this.setLogoutControlsDisabled(true);
      try {
        let logoutError = null;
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
        let sessionState = "unknown";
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
            "Tu sesión ya no está activa en el servidor. Ingresa nuevamente."
          );
          return;
        }
        const reason = _AdminApp.errorDetail(logoutError);
        this.showLogoutFailure(
          sessionState === "active" ? `No se pudo cerrar la sesión (${reason}). La cookie de sesión sigue activa en este navegador; reintenta el cierre antes de dejar el equipo.` : `No se pudo cerrar la sesión (${reason}) ni confirmar su estado con el servidor. La sesión local se mantiene; reintenta el cierre.`
        );
      } finally {
        this.setLogoutControlsDisabled(false);
      }
    }
    handleUnauthorized(error) {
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
    getViewFromHash() {
      const raw = this.win.location.hash.replace(/^#/, "");
      return VIEWS.includes(raw) ? raw : "resumen";
    }
    withViewTransition(update) {
      const doc = this.doc;
      const reduce = typeof this.win.matchMedia === "function" && this.win.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (typeof doc.startViewTransition === "function" && !reduce) {
        try {
          doc.startViewTransition(update);
          return;
        } catch {
        }
      }
      update();
    }
    activateView(view) {
      this.activeView = view;
      this.closeDrawer({ restoreFocus: false });
      this.withViewTransition(() => {
        for (const section of this.doc.querySelectorAll(".view")) {
          section.hidden = section.dataset.view !== view;
        }
        for (const link of this.doc.querySelectorAll("[data-view-link]")) {
          if (link.dataset.viewLink === view) link.setAttribute("aria-current", "page");
          else link.removeAttribute("aria-current");
        }
        this.doc.title = `${VIEW_TITLES[view]} · Administración Micelia`;
      });
      this.renderActiveView();
      void this.ensureViewData(view);
    }
    ensureViewData(view) {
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
    openDrawer() {
      const sidebar = this.el("admin-sidebar");
      const scrim = this.el("nav-scrim");
      const toggle = this.el("mobile-menu-toggle");
      this.drawerOpen = true;
      sidebar.classList.add("is-open");
      setHidden(scrim, false);
      toggle.setAttribute("aria-expanded", "true");
      toggle.setAttribute("aria-label", "Cerrar menú de navegación");
      const firstLink = sidebar.querySelector(".nav__link");
      firstLink?.focus();
    }
    closeDrawer(options = {}) {
      if (!this.drawerOpen) return;
      const sidebar = this.el("admin-sidebar");
      const scrim = this.el("nav-scrim");
      const toggle = this.el("mobile-menu-toggle");
      this.drawerOpen = false;
      sidebar.classList.remove("is-open");
      setHidden(scrim, true);
      toggle.setAttribute("aria-expanded", "false");
      toggle.setAttribute("aria-label", "Abrir menú de navegación");
      if (options.restoreFocus !== false) toggle.focus();
    }
    trapDrawerFocus(event) {
      const sidebar = this.el("admin-sidebar");
      const focusables = Array.from(
        sidebar.querySelectorAll(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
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
    renderIfActive(...views) {
      if (views.includes(this.activeView)) this.renderActiveView();
    }
    async loadOrders(force = false) {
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
    async loadTruthSync(force = false) {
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
    async loadUsers(force = false) {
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
    renderActiveView() {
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
    renderOverviewView() {
      if (!this.session) return;
      const container = this.el("overview-content");
      container.replaceChildren(
        renderOverview({
          session: this.session,
          orders: this.ordersState,
          truth: this.truthState,
          users: this.usersState,
          tenantId: this.session.tenant_id
        })
      );
    }
    /* ------------------------------------------------------------------ */
    /* Pedidos                                                             */
    /* ------------------------------------------------------------------ */
    applyOrdersFiltersFromInputs() {
      this.ordersSearch = this.el("orders-search").value.trim();
      this.ordersStatus = this.el("orders-status-filter").value;
      this.renderOrdersView();
    }
    clearOrdersFilters() {
      this.el("orders-filter-form").reset();
      this.ordersSearch = "";
      this.ordersStatus = "";
      this.renderOrdersView();
    }
    getFilteredOrders(orders) {
      const search = this.ordersSearch.toLowerCase();
      return orders.filter((order) => {
        if (this.ordersStatus && order.status !== this.ordersStatus) return false;
        if (!search) return true;
        const haystack = `#${order.id} ${order.id} ${order.customer_name} ${order.customer_email} ${order.items}`.toLowerCase();
        return haystack.includes(search);
      });
    }
    renderOrdersView() {
      const form = this.el("orders-filter-form");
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
          attrs: { type: "button", "data-action": "retry-orders" }
        }, [icon("icon-refresh"), h("span", { text: "Reintentar carga" })]);
        content.replaceChildren(
          renderNotice({
            tone: "error",
            iconName: "icon-alert",
            title: forbidden ? "Sin permiso para ver pedidos" : "No se pudieron cargar los pedidos",
            body: [_AdminApp.errorDetail(state.error), " No se muestran datos de ejemplo."],
            actions: [retry]
          })
        );
        return;
      }
      const orders = state.data;
      if (orders.length === 0) {
        summary.textContent = "0 pedidos registrados";
        content.replaceChildren(
          h("div", { className: "empty-state" }, [
            h("strong", { text: "No hay pedidos registrados." }),
            h("span", { text: "Cuando ingrese un pedido real aparecerá aquí." })
          ])
        );
        return;
      }
      const filtered = this.getFilteredOrders(orders);
      summary.textContent = filtered.length === orders.length ? `${orders.length} pedido${orders.length === 1 ? "" : "s"} registrado${orders.length === 1 ? "" : "s"}` : `${filtered.length} de ${orders.length} pedidos`;
      if (filtered.length === 0) {
        content.replaceChildren(
          h("div", { className: "empty-state" }, [
            h("strong", { text: "Ningún pedido coincide con los filtros." }),
            h("span", { text: "Prueba con otro término o limpia los filtros." }),
            h("button", {
              className: "btn btn--secondary",
              text: "Limpiar filtros",
              attrs: { type: "button", "data-action": "clear-order-filters" }
            })
          ])
        );
        return;
      }
      content.replaceChildren(h("div", { className: "table-wrap" }, [renderOrdersTable(filtered, ORDER_STATUSES)]));
    }
    async handleOrderStatusChange(select) {
      if (!this.session) return;
      const orderId = select.dataset.orderId;
      if (!orderId) return;
      const order = this.ordersState.status === "success" ? this.ordersState.data.find((item) => String(item.id) === orderId) : void 0;
      if (!order) {
        select.disabled = false;
        return;
      }
      const newStatus = select.value;
      if (newStatus === order.status) return;
      select.disabled = true;
      try {
        const response = await this.api.updateOrderStatus(order.id, newStatus);
        if (response && typeof response === "object" && "status" in response && response.status === "error") {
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
    renderLedgerView() {
      const container = this.el("ledger-content");
      container.replaceChildren(renderLedgerContent(this.truthState));
    }
    /* ------------------------------------------------------------------ */
    /* Usuarios y accesos                                                  */
    /* ------------------------------------------------------------------ */
    applyUsersFiltersFromInputs() {
      const search = this.el("users-search").value.trim();
      const role = this.el("users-role-filter").value;
      const status = this.el("users-status-filter").value;
      const query = {};
      if (search) query.search = search;
      if (role && isAdminUserRole(role)) query.role = role;
      if (status === "active" || status === "inactive") query.status = status;
      this.usersQuery = query;
      void this.loadUsers(true);
    }
    clearUsersFilters() {
      this.el("users-filter-form").reset();
      this.usersQuery = {};
      void this.loadUsers(true);
    }
    hasActiveUserFilters() {
      return Boolean(this.usersQuery.search || this.usersQuery.role || this.usersQuery.status);
    }
    retryUsersButton() {
      return h(
        "button",
        {
          className: "btn btn--secondary",
          attrs: { type: "button", "data-action": "retry-users" }
        },
        [icon("icon-refresh"), h("span", { text: "Reintentar conexión" })]
      );
    }
    renderUsersView() {
      const form = this.el("users-filter-form");
      const newButton = this.el("btn-new-user");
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
                "No hay usuarios de ejemplo ni altas, cambios o contraseñas simuladas."
              ],
              actions: [this.retryUsersButton()],
              details: {
                summary: "Contrato que espera el panel",
                items: [
                  ADMIN_USERS_ENDPOINTS.list,
                  ADMIN_USERS_ENDPOINTS.create,
                  ADMIN_USERS_ENDPOINTS.update,
                  ADMIN_USERS_ENDPOINTS.resetPassword
                ]
              }
            })
          );
          return;
        }
        const forbidden = error instanceof ApiError && error.status === 403;
        content.replaceChildren(
          renderNotice({
            tone: "error",
            iconName: "icon-alert",
            title: forbidden ? "Sin permiso para gestionar usuarios" : "No se pudieron cargar los usuarios",
            body: [_AdminApp.errorDetail(error), " No se muestran datos alternativos."],
            actions: [this.retryUsersButton()]
          })
        );
        return;
      }
      const data = state.data;
      const count = data.users.length;
      summary.textContent = data.total !== void 0 && data.total > count ? `${count} de ${data.total} usuarios` : `${count} usuario${count === 1 ? "" : "s"}`;
      if (count === 0) {
        if (this.hasActiveUserFilters()) {
          content.replaceChildren(
            h("div", { className: "empty-state" }, [
              h("strong", { text: "No hay usuarios que coincidan con los filtros." }),
              h("span", { text: "Prueba con otro término o limpia los filtros." }),
              h("button", {
                className: "btn btn--secondary",
                text: "Limpiar filtros",
                attrs: { type: "button", "data-action": "clear-user-filters" }
              })
            ])
          );
        } else {
          content.replaceChildren(
            h("div", { className: "empty-state" }, [
              h("strong", { text: "Aún no hay usuarios en esta organización." }),
              h("span", { text: "Crea la primera cuenta para que el equipo acceda al panel." }),
              h("button", {
                className: "btn btn--primary",
                attrs: { type: "button", "data-action": "open-create-user" }
              }, [icon("icon-user-plus"), h("span", { text: "Crear primer usuario" })])
            ])
          );
        }
        return;
      }
      content.replaceChildren(h("div", { className: "table-wrap" }, [renderUsersTable(data.users)]));
    }
    async handleAction(action, target) {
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
    findUser(userId) {
      if (this.usersState.status === "success") {
        const user = this.usersState.data.users.find((item) => item.id === userId);
        if (user) return user;
      }
      return this.usersCache.get(userId) ?? null;
    }
    clearUsersActionStatus() {
      const status = this.doc.getElementById("users-action-status");
      if (!status) return;
      status.replaceChildren();
      status.hidden = true;
    }
    showUsersActionStatus(email, userId, body, actionLabel) {
      const container = this.el("users-action-status");
      const action = h(
        "button",
        {
          className: "btn btn--primary",
          attrs: {
            type: "button",
            "data-action": "assign-temporary-password",
            "data-user-id": userId,
            "aria-label": `Asignar contraseña temporal a ${email}`
          }
        },
        [icon("icon-key"), h("span", { text: actionLabel })]
      );
      container.replaceChildren(
        renderNotice({
          tone: "pending",
          iconName: "icon-alert",
          title: "Correo no disponible: usa una contraseña temporal",
          body: [body],
          actions: [action]
        })
      );
      container.hidden = false;
    }
    /* ------------------------------------------------------------------ */
    /* Diálogos                                                            */
    /* ------------------------------------------------------------------ */
    openDialog(dialog) {
      const active = this.doc.activeElement;
      this.dialogReturnFocus = active instanceof HTMLElement ? active : null;
      if (typeof dialog.showModal === "function") {
        if (!dialog.open) dialog.showModal();
      } else {
        dialog.setAttribute("open", "");
      }
      const focusTarget = dialog.querySelector(
        'input:not([type="hidden"]):not([hidden]), select:not([hidden]), textarea:not([hidden])'
      );
      focusTarget?.focus();
    }
    closeDialog(dialog) {
      if (typeof dialog.close === "function") {
        if (dialog.open) dialog.close();
      } else {
        dialog.removeAttribute("open");
        dialog.dispatchEvent(new Event("close"));
      }
    }
    closeOpenDialogs() {
      for (const dialog of this.doc.querySelectorAll("dialog.modal")) {
        if (dialog.open || dialog.hasAttribute("open")) this.closeDialog(dialog);
      }
    }
    resetDialog(dialog) {
      const form = dialog.querySelector("form");
      form?.reset();
      for (const alert of dialog.querySelectorAll('[role="alert"], [role="status"]')) {
        this.setAlert(alert, null);
      }
      for (const error of dialog.querySelectorAll(".field-error")) {
        error.textContent = "";
        error.hidden = true;
      }
      for (const field of dialog.querySelectorAll("[aria-invalid]")) {
        field.removeAttribute("aria-invalid");
      }
      for (const password of dialog.querySelectorAll('input[type="password"]')) {
        password.value = "";
      }
    }
    onDialogClosed(dialog) {
      this.resetDialog(dialog);
      if (dialog.id === "user-modal") this.syncCreateAccessMode();
      if (dialog.id === "reset-password-modal") this.syncResetMode();
      const returnFocus = this.dialogReturnFocus;
      this.dialogReturnFocus = null;
      if (returnFocus && returnFocus.isConnected && !returnFocus.closest("[hidden]")) {
        returnFocus.focus();
      }
    }
    openCreateDialog() {
      if (this.usersState.status !== "success") return;
      const dialog = this.el("user-modal");
      this.resetDialog(dialog);
      const temporaryRadio = dialog.querySelector('input[name="create-access-mode"][value="temporary"]');
      if (temporaryRadio) temporaryRadio.checked = true;
      this.syncCreateAccessMode();
      this.openDialog(dialog);
    }
    syncCreateAccessMode() {
      const temporary = this.checkedRadioValue("create-access-mode") === "temporary";
      const field = this.el("create-password-field");
      const input = this.el("create-user-password");
      field.hidden = !temporary;
      input.required = temporary;
      if (!temporary) {
        input.value = "";
        this.setFieldError(input, this.el("create-user-password-error"), null);
      }
    }
    openEditDialog(userId) {
      const user = this.findUser(userId);
      if (!user) return;
      const dialog = this.el("edit-user-modal");
      this.resetDialog(dialog);
      this.el("edit-user-id").value = user.id;
      this.el("edit-user-email").textContent = user.email;
      const roleSelect = this.el("edit-user-role");
      if (!Array.from(roleSelect.options).some((option) => option.value === user.role)) {
        const option = this.doc.createElement("option");
        option.value = user.role;
        option.textContent = roleLabel(user.role);
        roleSelect.append(option);
      }
      roleSelect.value = user.role;
      this.el("edit-user-active").checked = user.active;
      this.openDialog(dialog);
    }
    openResetDialog(userId, mode = "email") {
      const user = this.findUser(userId);
      if (!user) return;
      const dialog = this.el("reset-password-modal");
      this.resetDialog(dialog);
      this.el("reset-user-id").value = user.id;
      this.el("reset-user-email").textContent = user.email;
      const targetRadio = dialog.querySelector(`input[name="reset-mode"][value="${mode}"]`);
      if (targetRadio) targetRadio.checked = true;
      this.syncResetMode();
      this.openDialog(dialog);
      if (mode === "temporary") this.el("reset-password-value").focus();
    }
    syncResetMode() {
      const temporary = this.checkedRadioValue("reset-mode") === "temporary";
      const field = this.el("reset-password-field");
      const input = this.el("reset-password-value");
      field.hidden = !temporary;
      input.required = temporary;
      if (!temporary) {
        input.value = "";
        this.setFieldError(input, this.el("reset-password-value-error"), null);
      }
      this.el("reset-password-submit").textContent = temporary ? "Guardar contraseña" : "Enviar restablecimiento";
    }
    mutationErrorMessage(error, fallback) {
      if (error instanceof ApiError) {
        if (error.status === 404 || error.status === 405 || error.status === 501) {
          return "El backend de usuarios aún no está activo (PIN-123).";
        }
        if (error.status === 409) return "Ya existe un usuario con ese correo electrónico.";
        if (error.status === 403) return "No tienes permiso para realizar esta acción.";
        if (error.kind === "network") return "No se pudo conectar con el servidor. Intenta nuevamente.";
        return _AdminApp.errorDetail(error);
      }
      return `${fallback}: ${errorMessage(error)}`;
    }
    async handleCreateUser() {
      if (this.usersState.status !== "success") return;
      const nameInput = this.el("create-user-name");
      const emailInput = this.el("create-user-email");
      const roleSelect = this.el("create-user-role");
      const passwordInput = this.el("create-user-password");
      const alertEl = this.el("create-user-alert");
      const submit = this.el("create-user-submit");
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
      let firstInvalid = null;
      if (name === "") {
        this.setFieldError(nameInput, this.el("create-user-name-error"), "Ingresa el nombre del usuario.");
        firstInvalid = nameInput;
      }
      if (!isValidEmail(email)) {
        this.setFieldError(emailInput, this.el("create-user-email-error"), "Ingresa un correo electrónico válido.");
        firstInvalid ?? (firstInvalid = emailInput);
      }
      if (!isAdminUserRole(role)) {
        this.setFieldError(roleSelect, this.el("create-user-role-error"), "Selecciona un rol válido.");
        firstInvalid ?? (firstInvalid = roleSelect);
      }
      if (temporary && passwordInput.value.length < 12) {
        this.setFieldError(
          passwordInput,
          this.el("create-user-password-error"),
          "La contraseña temporal debe tener al menos 12 caracteres."
        );
        firstInvalid ?? (firstInvalid = passwordInput);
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
          role,
          send_invitation: !temporary,
          ...temporary ? { password: passwordInput.value } : {}
        });
        const createdEmail = result.user.email || email;
        this.usersCache.set(result.user.id, result.user);
        this.closeDialog(this.el("user-modal"));
        if (result.invitation_sent) {
          this.clearUsersActionStatus();
          this.showToast(`Usuario creado: ${createdEmail}`, "success");
        } else {
          const requestedInvitation = !temporary;
          this.showUsersActionStatus(
            createdEmail,
            result.user.id,
            requestedInvitation ? `El usuario ${createdEmail} se creó sin correo enviado. Asigna una contraseña temporal para darle acceso.` : `El usuario ${createdEmail} se creó con contraseña temporal y sin correo enviado.`,
            requestedInvitation ? "Asignar contraseña temporal" : "Cambiar contraseña temporal"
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
    async handleEditUser() {
      const userId = this.el("edit-user-id").value;
      const roleSelect = this.el("edit-user-role");
      const activeInput = this.el("edit-user-active");
      const alertEl = this.el("edit-user-alert");
      const submit = this.el("edit-user-submit");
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
          role: roleSelect.value,
          active: activeInput.checked
        });
        this.usersCache.set(result.user.id, result.user);
        this.closeDialog(this.el("edit-user-modal"));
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
    async handleResetPassword() {
      const userId = this.el("reset-user-id").value;
      const passwordInput = this.el("reset-password-value");
      const alertEl = this.el("reset-password-alert");
      const submit = this.el("reset-password-submit");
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
          "La contraseña temporal debe tener al menos 12 caracteres."
        );
        passwordInput.focus();
        return;
      }
      const payload = mode === "email" ? { mode: "email" } : { mode: "temporary", temporary_password: passwordInput.value };
      submit.disabled = true;
      submit.textContent = "Procesando…";
      try {
        const result = await this.usersApi.resetPassword(userId, payload);
        if (result.status === "pending_delivery") {
          this.setAlert(
            statusEl,
            `Correo no disponible: usa una contraseña temporal. No se envió ningún correo a ${email || "este usuario"}; define una contraseña temporal aquí mismo.`
          );
          const dialog = this.el("reset-password-modal");
          const temporaryRadio = dialog.querySelector(
            'input[name="reset-mode"][value="temporary"]'
          );
          if (temporaryRadio) temporaryRadio.checked = true;
          this.syncResetMode();
          passwordInput.focus();
          return;
        }
        this.closeDialog(this.el("reset-password-modal"));
        this.clearUsersActionStatus();
        this.showToast(
          result.mode === "temporary" || result.status === "updated" ? `Contraseña temporal actualizada para ${email}.` : `Solicitud de restablecimiento enviada a ${email}.`,
          "success"
        );
      } catch (error) {
        if (this.handleUnauthorized(error)) return;
        this.setAlert(alertEl, this.mutationErrorMessage(error, "No se pudo restablecer la contraseña"));
      } finally {
        submit.disabled = false;
        submit.textContent = this.checkedRadioValue("reset-mode") === "temporary" ? "Guardar contraseña" : "Enviar restablecimiento";
      }
    }
    /* ------------------------------------------------------------------ */
    /* Toasts                                                              */
    /* ------------------------------------------------------------------ */
    showToast(message, tone = "info", durationMs) {
      const region = this.el("toast-region");
      while (region.children.length >= 3) region.firstElementChild?.remove();
      const close = h(
        "button",
        {
          className: "toast__close",
          attrs: { type: "button", "aria-label": "Cerrar notificación" }
        },
        [icon("icon-close")]
      );
      const toast = h(
        "div",
        {
          className: `toast toast--${tone}`,
          attrs: { role: tone === "error" ? "alert" : "status" }
        },
        [h("span", { className: "toast__text", text: message }), close]
      );
      const remove = () => toast.remove();
      close.addEventListener("click", remove);
      region.append(toast);
      this.win.setTimeout(remove, durationMs ?? (tone === "error" ? 8e3 : 5e3));
    }
    /* ------------------------------------------------------------------ */
    /* Monitoreo en tiempo real                                            */
    /* ------------------------------------------------------------------ */
    wsUrl() {
      const protocol = this.win.location.protocol === "https:" ? "wss:" : "ws:";
      const host = this.win.location.host;
      return host ? `${protocol}//${host}/ws` : "ws://127.0.0.1:8080/ws";
    }
    startRealtime() {
      if (!this.session) return;
      if (this.socket && (this.socket.readyState === 0 || this.socket.readyState === 1)) return;
      let socket = null;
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
      socket.onmessage = (event) => {
        if (this.socket !== socket) return;
        try {
          const data = JSON.parse(String(event.data));
          if (data && typeof data === "object" && !Array.isArray(data)) {
            this.handleRealtimeMessage(data);
          }
        } catch {
          this.addLog("obs", "warning", "Mensaje de telemetría inválido recibido de Cortex.");
          this.renderMonitoring();
        }
      };
      socket.onerror = () => {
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
          }, 5e3);
        }
      };
    }
    stopRealtime() {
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
        }
      }
      this.renderMonitoring();
    }
    handleRealtimeMessage(data) {
      if (data.type === "order") {
        const customer = typeof data.customer_name === "string" && data.customer_name.trim() ? data.customer_name : "Cliente";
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
      if (data.cell_id !== void 0 && data.cell_id !== null && data.cell_id !== "") {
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
    chamberStateName(key) {
      return CHAMBER_STATES[key]?.name ?? key;
    }
    /**
     * Un pedido nuevo o un cambio de estado invalida pedidos y ledger aunque
     * la vista activa sea otra; si el operador vuelve a Pedidos/Resumen/Ledger
     * se consulta el servidor en lugar de servir la caché anterior.
     */
    invalidateOrderCachesAfterRealtimeEvent() {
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
    updateSensors(data) {
      this.updateSensor(
        data.temp_raw,
        "temp-float",
        "temp-s60",
        "temp-gauge-circle",
        10,
        30,
        (value) => `${value.toFixed(2)} °C`
      );
      this.updateSensor(
        data.hum_raw,
        "hum-float",
        "hum-s60",
        "hum-gauge-circle",
        50,
        100,
        (value) => `${value.toFixed(2)} %`
      );
      this.updateSensor(
        data.co2_raw,
        "co2-float",
        "co2-s60",
        "co2-gauge-circle",
        300,
        3e3,
        (value) => `${Math.round(value)} ppm`
      );
    }
    updateSensor(raw, floatId, s60Id, circleId, min, max, format) {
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
    updateChamberStateUi() {
      const badge = this.el("current-state-badge");
      const description = this.el("state-desc");
      const nextButton = this.el("btn-next-state");
      const state = this.currentChamberState ? CHAMBER_STATES[this.currentChamberState] : void 0;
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
          const index = STATE_ORDER.indexOf(this.currentChamberState);
          const nextCode = STATE_ORDER[(index + 1) % STATE_ORDER.length] ?? "PREPARACION";
          nextButton.textContent = `Avanzar a ${CHAMBER_STATES[nextCode]?.name ?? nextCode}`;
        }
      }
      const activeIndex = this.currentChamberState ? STATE_ORDER.indexOf(this.currentChamberState) : -1;
      const steps = this.doc.querySelectorAll(".timeline-step");
      steps.forEach((step, index) => {
        step.classList.remove("is-done", "is-active");
        if (activeIndex >= 0 && index < activeIndex) step.classList.add("is-done");
        else if (activeIndex >= 0 && index === activeIndex) step.classList.add("is-active");
      });
    }
    sendChamberAction(action) {
      if (this.socket && this.socket.readyState === 1) {
        this.socket.send(JSON.stringify({ action }));
        this.addLog("obs", "info", action === "next_state" ? "Solicitud de avance de estado enviada a Cortex." : "Solicitud de alerta de contaminación enviada a Cortex.");
      } else {
        this.addLog("obs", "warning", "Sin conexión con Cortex: no se aplicó ningún cambio.");
      }
      this.renderMonitoring();
    }
    addLog(tab, type, text) {
      const list = tab === "obs" ? this.logsObs : this.logsSec;
      list.push({
        time: (/* @__PURE__ */ new Date()).toLocaleTimeString("es-CL", { hour12: false }),
        type,
        text
      });
      if (list.length > 300) list.splice(0, list.length - 300);
    }
    setLogTab(tab, focus = false) {
      this.currentLogTab = tab;
      const obs = this.el("tab-obs");
      const sec = this.el("tab-sec");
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
    renderLogs() {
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
            h("span", { text: entry.text })
          ])
        );
      }
      viewport.scrollTop = viewport.scrollHeight;
    }
    renderMonitoring() {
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
    resetDataState() {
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
      this.el("orders-filter-form").reset();
      this.el("users-filter-form").reset();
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
        ["co2-float", "co2-s60", "co2-gauge-circle"]
      ]) {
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
  };

  // src/admin/main.ts
  function boot() {
    const app = new AdminApp(document);
    window.__miceliaAdminApp = app;
    void app.start();
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();

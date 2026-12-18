// Simulación de la Aritmética Sexagesimal S60 en Frontend
class S60 {
    static SCALE = 216000; // 60^3

    static fromFloat(val) {
        const raw = Math.round(val * S60.SCALE);
        return new S60(raw);
    }

    constructor(raw) {
        this.raw = raw;
    }

    toParts() {
        const absRaw = Math.abs(this.raw);
        const units = Math.floor(absRaw / S60.SCALE);
        let remainder = absRaw % S60.SCALE;

        const minutes = Math.floor(remainder / 3600);
        remainder = remainder % 3600;

        const seconds = Math.floor(remainder / 60);
        const thirds = remainder % 60;

        const signedUnits = this.raw < 0 ? -units : units;
        return { units: signedUnits, minutes, seconds, thirds };
    }

    toString() {
        const { units, minutes, seconds, thirds } = this.toParts();
        return `${units}° ${minutes}' ${seconds}" ${thirds}'''`;
    }
}

// Estados del Sistema
const STATES = {
    PREPARACION: {
        name: "PREPARACIÓN",
        desc: "Fase de ingreso manual de lote y trazabilidad física del sustrato. Esperando inoculación.",
        class: "incubacion"
    },
    INCUBACION: {
        name: "INCUBACIÓN",
        desc: "Oscuridad total. Alta concentración de CO₂ para desarrollo del micelio. Humedad templada.",
        class: "incubacion"
    },
    INDUCCION: {
        name: "INDUCCIÓN",
        desc: "Choque térmico (descenso de temperatura a 18-20°C) y lumínico para inducir formación de primordios.",
        class: "alerta"
    },
    FRUCTIFICACION: {
        name: "FRUCTIFICACIÓN",
        desc: "Humedad relativa en 85-95%, temperatura de 18-22°C (plano técnico), máxima aireación HEPA (CO₂ bajo control).",
        class: ""
    },
    COSECHA: {
        name: "COSECHA",
        desc: "Retiro y pesaje manual de cuerpos fructíferos. Registro de rendimiento en TruthSync.",
        class: "incubacion"
    },
    SANITIZACION: {
        name: "SANITIZACIÓN",
        desc: "Limpieza estructural y pasteurización manual de la cámara de fructificación.",
        class: "alerta"
    },
    CONTAMINACION_ALERTA: {
        name: "ALERTA: CONTAMINACIÓN",
        desc: "¡PELIGRO! Presunta espora ajena detectada o caída de flujo de aire. Compuertas de aireación cerradas herméticamente.",
        class: "alerta"
    }
};

const STATE_ORDER = [
    "PREPARACION",
    "INCUBACION",
    "INDUCCION",
    "FRUCTIFICACION",
    "COSECHA",
    "SANITIZACION"
];

// Estado de la cámara: null hasta que Cortex informe uno
let currentStateKey = null;
let currentTab = "obs"; // 'obs' o 'sec'

// Bitácora: solo eventos ocurridos en esta sesión
const logsObs = [];
const logsSec = [];

// Referencias del DOM
const tempFloat = document.getElementById("temp-float");
const tempS60 = document.getElementById("temp-s60");
const humFloat = document.getElementById("hum-float");
const humS60 = document.getElementById("hum-s60");
const co2Float = document.getElementById("co2-float");
const co2S60 = document.getElementById("co2-s60");

const stateBadge = document.getElementById("current-state-badge");
const stateDesc = document.getElementById("state-desc");
const timelineSteps = document.querySelectorAll(".timeline-step");

const btnNextState = document.getElementById("btn-next-state");
const btnTriggerAlert = document.getElementById("btn-trigger-alert");

const tabObs = document.getElementById("tab-obs");
const tabSec = document.getElementById("tab-sec");
const logViewport = document.getElementById("log-viewport");

// Función para actualizar los gauges circulares SVG
function setGaugeValue(circleId, percent) {
    const circle = document.getElementById(circleId);
    if (!circle) return;
    const circumference = 2 * Math.PI * 42; // radio r=42 -> ~263.89
    circle.style.strokeDasharray = circumference;
    const clampedPercent = Math.max(0, Math.min(1, percent));
    const offset = circumference - (clampedPercent * circumference);
    circle.style.strokeDashoffset = offset;
}

// Funciones de Actualización de Sensores (raw S60; null = sin lectura)
function updateSensor(raw, floatEl, s60El, circleId, min, max, format) {
    const hasData = typeof raw === "number";
    const value = hasData ? raw / S60.SCALE : 0;
    floatEl.textContent = hasData ? format(value) : "Sin datos";
    s60El.textContent = hasData ? new S60(raw).toString() : "Sin datos";
    setGaugeValue(circleId, hasData ? (value - min) / (max - min) : 0);
}

function updateSensors(data) {
    updateSensor(data.temp_raw, tempFloat, tempS60, "temp-gauge-circle", 10, 30, v => `${v.toFixed(2)} °C`);
    updateSensor(data.hum_raw, humFloat, humS60, "hum-gauge-circle", 50, 100, v => `${v.toFixed(2)} %`);
    updateSensor(data.co2_raw, co2Float, co2S60, "co2-gauge-circle", 300, 3000, v => `${Math.round(v)} ppm`);
}

// Renderizar Historial de Logs
function renderLogs() {
    logViewport.innerHTML = "";
    const list = currentTab === "obs" ? logsObs : logsSec;
    if (list.length === 0) {
        logViewport.innerHTML = `<div class="log-line info"><span class="log-text">Sin registros.</span></div>`;
        return;
    }
    list.forEach(item => {
        const div = document.createElement("div");
        div.className = `log-line ${item.type}`;
        div.innerHTML = `<span class="log-time">[${escapeHtml(item.time)}]</span> <span class="log-text">${escapeHtml(item.text)}</span>`;
        logViewport.appendChild(div);
    });
    // Auto-scroll al fondo
    logViewport.scrollTop = logViewport.scrollHeight;
}

function addLog(tab, type, text) {
    const now = new Date();
    const timeStr = now.toTimeString().split(' ')[0];
    const logItem = { time: timeStr, type, text };
    
    if (tab === "obs") {
        logsObs.push(logItem);
    } else {
        logsSec.push(logItem);
    }
    renderLogs();
}

// Control del Estado Lógico
function updateStateUI() {
    const state = STATES[currentStateKey] || { name: "Sin datos", desc: "Sin datos de la cámara todavía.", class: "" };
    stateBadge.textContent = state.name;
    stateDesc.textContent = state.desc;
    
    // Quitar todas las clases especiales y poner la del estado
    stateBadge.className = "state-badge";
    if (state.class) {
        stateBadge.classList.add(state.class);
    }

    // Actualizar barra de timeline
    const activeIndex = STATE_ORDER.indexOf(currentStateKey);
    timelineSteps.forEach((step, idx) => {
        step.className = "timeline-step";
        if (idx < activeIndex) {
            step.classList.add("done");
        } else if (idx === activeIndex) {
            step.classList.add("active");
        }
    });

    if (currentStateKey === "CONTAMINACION_ALERTA") {
        btnNextState.textContent = "Reiniciar a Preparación";
        btnNextState.className = "btn btn-primary";
    } else {
        const nextIdx = (STATE_ORDER.indexOf(currentStateKey) + 1) % STATE_ORDER.length;
        const nextStateName = STATES[STATE_ORDER[nextIdx]].name;
        btnNextState.textContent = currentStateKey ? `Avanzar a ${nextStateName}` : "Iniciar en Preparación";
        btnNextState.className = "btn btn-primary";
    }
}

function sendChamberAction(action) {
    if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ action }));
    } else {
        addLog("obs", "warning", "Sin conexión con Cortex: no se aplicó ningún cambio.");
    }
}

btnNextState.addEventListener("click", () => sendChamberAction("next_state"));
btnTriggerAlert.addEventListener("click", () => sendChamberAction("trigger_alert"));

// Control de Tabs de Logs
tabObs.addEventListener("click", () => {
    currentTab = "obs";
    tabObs.classList.add("active");
    tabSec.classList.remove("active");
    renderLogs();
});

tabSec.addEventListener("click", () => {
    currentTab = "sec";
    tabSec.classList.add("active");
    tabObs.classList.remove("active");
    renderLogs();
});

// ==========================================================================
// AUTENTICACIÓN CORTEX API (JWT RS256 / PORTAL SSO + M2M CON X-Tenant-Id)
// ==========================================================================
const AUTH_TOKEN_STORAGE_KEY = "micelia_session_token";
const TENANT_ID_STORAGE_KEY = "micelia_tenant_id";
let currentAuthSession = null;

function getStoredAuthToken() {
    return (sessionStorage.getItem(AUTH_TOKEN_STORAGE_KEY) || "").trim();
}

function getStoredTenantId() {
    return (sessionStorage.getItem(TENANT_ID_STORAGE_KEY) || "").trim();
}

function clearAuthSessionStorage() {
    sessionStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
    sessionStorage.removeItem(TENANT_ID_STORAGE_KEY);
    currentAuthSession = null;
}

function buildOrdersAuthHeaders(extraHeaders = {}) {
    const headers = { ...extraHeaders };
    const token = getStoredAuthToken();
    const tenantId = getStoredTenantId();
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }
    if (tenantId) {
        headers["X-Tenant-Id"] = tenantId;
    }
    return headers;
}

function showAuthGate(errorMessage = "") {
    const modal = document.getElementById("auth-gate-modal");
    const errEl = document.getElementById("auth-gate-error");
    if (modal) modal.style.display = "flex";
    if (errEl) {
        if (errorMessage) {
            errEl.textContent = errorMessage;
            errEl.style.display = "block";
        } else {
            errEl.style.display = "none";
        }
    }
}

function hideAuthGate() {
    const modal = document.getElementById("auth-gate-modal");
    if (modal) modal.style.display = "none";
}

function configureOrdersApiToken() {
    showAuthGate();
}

async function initAuthenticatedSession() {
    // Limpiar restos legacy de autenticación simulada en localStorage
    localStorage.removeItem("micelia_current_user");
    localStorage.removeItem("micelia_users");

    try {
        const res = await fetch("/api/auth/session", {
            credentials: "include",
            headers: buildOrdersAuthHeaders(),
        });
        if (!res.ok) {
            currentAuthSession = null;
            const statusText = document.querySelector(".status-text");
            const pulseDot = document.querySelector(".pulse-dot");
            if (statusText) statusText.textContent = "Cortex Auth Required";
            if (pulseDot) pulseDot.className = "pulse-dot";
            if (window.self === window.top) {
                showAuthGate(res.status === 403 ? "Organización no autorizada o inactiva." : "");
            }
            return false;
        }
        currentAuthSession = await res.json();
        hideAuthGate();

        const subtitle = document.querySelector(".subtitle");
        if (subtitle) {
            const label = currentAuthSession.email || currentAuthSession.sub;
            subtitle.innerHTML = `Monitoreo en tiempo real bajo Protocolo Yatra S60 · Org: <strong>${currentAuthSession.tenant_id}</strong> · ${label} (${currentAuthSession.profile})`;
        }

        connectWebSocket();
        verifyTruthSyncStatus();
        return true;
    } catch (e) {
        console.error("Error verificando sesión en Cortex:", e);
        return false;
    }
}

async function verifyTruthSyncStatus() {
    try {
        const res = await fetch("/api/truthsync/verify", {
            credentials: "include",
            headers: buildOrdersAuthHeaders(),
        });
        if (!res.ok) return;
        const data = await res.json();
        if (data.chain_valid) {
            addLog("sec", "success", `TruthSync [${data.tenant_id}]: Cadena SHA-256 íntegra (${data.ledger_entries} eventos, ${data.orders_count} pedidos).`);
        } else {
            addLog("sec", "warning", `TruthSync [${data.tenant_id}]: ¡Discrepancia detectada en cadena SHA-256!`);
        }
    } catch (_) {}
}

// ==========================================================================
// CONEXIÓN WEBSOCKET CON CORTEX BACKEND
// ==========================================================================
let socket = null;
let wsReconnectTimer = null;

function connectWebSocket() {
    if (wsReconnectTimer) {
        clearTimeout(wsReconnectTimer);
        wsReconnectTimer = null;
    }
    if (!currentAuthSession) {
        return;
    }
    const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
    const baseWsUrl = location.host ? `${wsProto}//${location.host}/ws` : "ws://127.0.0.1:8080/ws";
    const params = new URLSearchParams();
    const token = getStoredAuthToken();
    const tenantId = getStoredTenantId();
    if (token) params.set("token", token);
    if (tenantId) params.set("tenant_id", tenantId);
    const queryStr = params.toString();
    const wsUrl = queryStr ? `${baseWsUrl}?${queryStr}` : baseWsUrl;
    socket = new WebSocket(wsUrl);

    socket.onopen = () => {
        console.log("WebSocket connected to Cortex");
        addLog("obs", "success", "Conexión establecida con el daemon de Cortex.");
        document.querySelector(".status-text").textContent = "Cortex Online (WS Connected)";
        document.querySelector(".pulse-dot").className = "pulse-dot green";
    };

    socket.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            
            // Si es un evento de nuevo pedido
            if (data.type === "order") {
                addLog("obs", "info", `Pedido de ${data.customer_name} (\$${data.total_amount.toLocaleString("es-CL")}) firmado en TruthSync!`);
                if (typeof viewDeliveries !== "undefined" && viewDeliveries.style.display === "block") {
                    loadAdminOrders();
                }
                return;
            }
            if (data.type === "order_status_update") {
                if (typeof viewDeliveries !== "undefined" && viewDeliveries.style.display === "block") {
                    loadAdminOrders();
                }
                return;
            }
            
            // Actualizar sensores
            if (data.cell_id) {
                updateSensors(data);
                
                // Actualizar estado de la cámara
                if (currentStateKey !== data.current_state) {
                    addLog("obs", "info", `Estado de cámara: ${data.current_state}`);
                    currentStateKey = data.current_state;
                    updateStateUI();
                }

                // Logs de actuadores basados en el estado del backend
                if (data.damper_closed && !data.last_damper_state) {
                    addLog("sec", "warning", "Alerta MIP: Compuertas damper cerradas por aislamiento preventivo.");
                }
            }
        } catch (e) {
            console.error("Error al procesar mensaje del WebSocket:", e);
        }
    };

    socket.onclose = () => {
        console.log("WebSocket connection closed. Retrying in 5 seconds...");
        addLog("obs", "warning", "WebSocket desconectado.");
        document.querySelector(".status-text").textContent = "Cortex Reconectando...";
        document.querySelector(".pulse-dot").className = "pulse-dot";
        if (currentAuthSession) {
            wsReconnectTimer = setTimeout(connectWebSocket, 5000);
        }
    };

    socket.onerror = (error) => {
        console.error("WebSocket error:", error);
    };
}

// Inicialización de la pantalla al cargar
updateSensors({});

// ==========================================================================
// SPA NAVIGATION & ORDER GESTION (ADMIN)
// ==========================================================================
const btnDashboard = document.getElementById("btn-dashboard");
const btnDeliveries = document.getElementById("btn-deliveries");
const btnTasks = document.getElementById("btn-tasks");
const btnMlForecast = document.getElementById("btn-ml-forecast");
const btnDossier = document.getElementById("btn-dossier");
const btnUsers = document.getElementById("btn-users");

const viewDashboard = document.getElementById("view-dashboard");
const viewDeliveries = document.getElementById("view-deliveries");
const viewTasks = document.getElementById("view-tasks");
const viewMlForecast = document.getElementById("view-ml-forecast");
const viewDossier = document.getElementById("view-dossier");
const viewUsers = document.getElementById("view-users");

function switchView(target) {
    viewDashboard.style.display = "none";
    viewDeliveries.style.display = "none";
    if (viewTasks) viewTasks.style.display = "none";
    viewMlForecast.style.display = "none";
    if (viewDossier) viewDossier.style.display = "none";
    if (viewUsers) viewUsers.style.display = "none";
    
    btnDashboard.classList.remove("active");
    btnDeliveries.classList.remove("active");
    if (btnTasks) btnTasks.classList.remove("active");
    btnMlForecast.classList.remove("active");
    if (btnDossier) btnDossier.classList.remove("active");
    if (btnUsers) btnUsers.classList.remove("active");

    if (target === "dashboard") {
        viewDashboard.style.display = "grid";
        btnDashboard.classList.add("active");
    } else if (target === "deliveries") {
        viewDeliveries.style.display = "block";
        btnDeliveries.classList.add("active");
        loadAdminOrders();
    } else if (target === "tasks") {
        if (viewTasks) viewTasks.style.display = "block";
        if (btnTasks) btnTasks.classList.add("active");
        loadAndRenderTasks();
    } else if (target === "ml-forecast") {
        viewMlForecast.style.display = "block";
        btnMlForecast.classList.add("active");
    } else if (target === "dossier") {
        if (viewDossier) {
            viewDossier.style.display = "block";
            btnDossier.classList.add("active");
        }
    } else if (target === "users") {
        if (viewUsers) {
            viewUsers.style.display = "block";
            btnUsers.classList.add("active");
            loadAndRenderUsers();
        }
    }
}

btnDashboard.addEventListener("click", (e) => { e.preventDefault(); switchView("dashboard"); });
btnDeliveries.addEventListener("click", (e) => { e.preventDefault(); switchView("deliveries"); });
if (btnTasks) btnTasks.addEventListener("click", (e) => { e.preventDefault(); switchView("tasks"); });
btnMlForecast.addEventListener("click", (e) => { e.preventDefault(); switchView("ml-forecast"); });
if (btnDossier) btnDossier.addEventListener("click", (e) => { e.preventDefault(); switchView("dossier"); });
if (btnUsers) btnUsers.addEventListener("click", (e) => { e.preventDefault(); switchView("users"); });

// Identidad activa en el Panel (provista por /api/auth/session)
window.loadAndRenderUsers = function() {
    const tableBody = document.getElementById("users-table-body");
    if (!tableBody) return;

    if (!currentAuthSession) {
        tableBody.innerHTML = `<tr><td colspan="4" style="padding: 2rem; text-align: center; color: var(--text-muted);">No hay sesión autenticada.</td></tr>`;
        return;
    }

    const u = currentAuthSession;
    tableBody.innerHTML = `
        <tr style="border-bottom: 1px solid rgba(195,181,159,0.08);">
            <td style="padding: 1rem; color: var(--text-primary); font-weight: 500;">${u.sub}</td>
            <td style="padding: 1rem; color: var(--text-muted);">${u.email || "—"}</td>
            <td style="padding: 1rem; color: var(--accent-gold); font-weight: 600;">${u.tenant_id}</td>
            <td style="padding: 1rem;">
                <span style="display: inline-block; padding: 0.25rem 0.5rem; border-radius: 4px; font-size: 0.8rem; font-weight: 600; background: rgba(74,140,66,0.15); color: #81c784;">
                    ${u.role} / ${u.profile}
                </span>
            </td>
        </tr>
    `;
};

function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function loadAdminOrders() {
    const tableBody = document.getElementById("admin-orders-table-body");
    try {
        const response = await fetch("/api/orders", {
            credentials: "include",
            headers: buildOrdersAuthHeaders()
        });
        if (response.status === 401 || response.status === 403) {
            tableBody.innerHTML = `<tr><td colspan="7" style="padding: 2rem; text-align: center; color: #f87171;">Sesión JWT RS256 requerida o sin acceso a la organización (${response.status}).</td></tr>`;
            showAuthGate();
            return;
        }
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        const orders = await response.json();
        
        if (orders.length === 0) {
            tableBody.innerHTML = `<tr><td colspan="7" style="padding: 2rem; text-align: center; color: var(--text-muted);">No hay pedidos registrados.</td></tr>`;
            return;
        }

        let html = "";
        orders.forEach(order => {
            const status = order.status || "Pendiente de pago";
            
            const selectHtml = `
                <select onchange="changeOrderStatus(${order.id}, this.value)" style="background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.1); border-radius: 6px; padding: 0.35rem 0.5rem; color: #fff; font-family: var(--font-sans); cursor: pointer;">
                    <option value="Pendiente de pago" ${status === "Pendiente de pago" ? "selected" : ""}>Pendiente de pago</option>
                    <option value="Procesando" ${status === "Procesando" ? "selected" : ""}>Procesando</option>
                    <option value="Cosechando" ${status === "Cosechando" ? "selected" : ""}>Cosechando</option>
                    <option value="En Reparto" ${status === "En Reparto" ? "selected" : ""}>En Reparto</option>
                    <option value="Entregado" ${status === "Entregado" ? "selected" : ""}>Entregado</option>
                </select>
            `;

            html += `
                <tr style="border-bottom: 1px solid rgba(255, 255, 255, 0.05); vertical-align: middle;">
                    <td style="padding: 1.25rem 1rem;">#${order.id}</td>
                    <td style="padding: 1.25rem 1rem; font-size: 0.8rem; color: var(--text-muted);">${new Date(order.timestamp).toLocaleDateString('es-CL')}</td>
                    <td style="padding: 1.25rem 1rem;">
                        <strong>${escapeHtml(order.customer_name)}</strong><br>
                        <small style="color: var(--text-muted);">${escapeHtml(order.customer_email)}</small>
                    </td>
                    <td style="padding: 1.25rem 1rem; font-size: 0.85rem; color: var(--text-muted);">${escapeHtml(order.items)}</td>
                    <td style="padding: 1.25rem 1rem; color: var(--accent-gold); font-weight: 600;">$${order.total_amount.toLocaleString("es-CL")}</td>
                    <td style="padding: 1.25rem 1rem;">${selectHtml}</td>
                    <td style="padding: 1.25rem 1rem; font-family: monospace; font-size: 0.75rem; color: var(--text-muted); word-break: break-all;">${order.signature}</td>
                </tr>
            `;
        });
        tableBody.innerHTML = html;

    } catch (e) {
        console.error("Error cargando pedidos en admin:", e);
        tableBody.innerHTML = `<tr><td colspan="7" style="padding: 2rem; text-align: center; color: red;">Error al conectar con la base de datos de Cortex.</td></tr>`;
    }
}

async function changeOrderStatus(orderId, newStatus) {
    try {
        const response = await fetch("/api/orders/status", {
            method: "PUT",
            credentials: "include",
            headers: buildOrdersAuthHeaders({ "Content-Type": "application/json" }),
            body: JSON.stringify({ order_id: orderId, new_status: newStatus })
        });
        if (response.status === 401 || response.status === 403) {
            alert("Sesión inválida o sin permiso en esta organización.");
            showAuthGate();
            return;
        }
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        const data = await response.json();
        if (data.status === "success") {
            addLog("obs", "info", `Pedido #${orderId} actualizado a '${newStatus}' y firmado en TruthSync.`);
            loadAdminOrders();
        } else {
            alert("No se pudo actualizar el estado del pedido.");
        }
    } catch (e) {
        console.error("Error al actualizar despacho:", e);
    }
}

updateStateUI();
renderLogs();

// Botón de configuración de token / sesión JWT
const btnApiToken = document.getElementById("btn-api-token");
if (btnApiToken) {
    btnApiToken.addEventListener("click", configureOrdersApiToken);
}

const authGateForm = document.getElementById("auth-gate-form");
if (authGateForm) {
    authGateForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const tokenInput = document.getElementById("auth-gate-token");
        const tenantInput = document.getElementById("auth-gate-tenant");
        const tokenVal = tokenInput ? tokenInput.value.trim() : "";
        const tenantVal = tenantInput ? tenantInput.value.trim() : "";
        if (tokenVal) {
            sessionStorage.setItem(AUTH_TOKEN_STORAGE_KEY, tokenVal);
        } else {
            sessionStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
        }
        if (tenantVal) {
            sessionStorage.setItem(TENANT_ID_STORAGE_KEY, tenantVal);
        } else {
            sessionStorage.removeItem(TENANT_ID_STORAGE_KEY);
        }
        const ok = await initAuthenticatedSession();
        if (!ok) {
            showAuthGate("Token JWT/M2M inválido, expirado o sin organización autorizada.");
        }
    });
}

// Botón de cerrar sesión
const btnLogout = document.getElementById("btn-logout");
if (btnLogout) {
    btnLogout.addEventListener("click", () => {
        clearAuthSessionStorage();
        if (socket) socket.close();
        window.location.href = "index.html";
    });
}

// ==========================================================================
// LABOUR LOAD BALANCING & TASK MANAGEMENT
// ==========================================================================
const EMPLOYEES = [
    { email: "maria.angelica@micelia.cl", name: "Maria Angélica" },
    { email: "cristian.novoa@micelia.cl", name: "Cristian Novoa" },
    { email: "jaime.novoa@micelia.cl", name: "Jaime Novoa" }
];

const TASKS_STORAGE_KEY = "micelia_tasks_v2";
localStorage.removeItem("micelia_tasks");

function getTasks() {
    return JSON.parse(localStorage.getItem(TASKS_STORAGE_KEY) || "[]");
}

function saveTasks(tasks) {
    localStorage.setItem(TASKS_STORAGE_KEY, JSON.stringify(tasks));
}

function loadAndRenderTasks() {
    const tasks = getTasks();
    const userEmail = currentAuthSession && currentAuthSession.email ? currentAuthSession.email.toLowerCase() : "";
    const isAdmin = currentAuthSession && (currentAuthSession.profile === "portal_admin" || currentAuthSession.profile === "employee" || userEmail === "maria.angelica@micelia.cl");

    // 1. Mostrar/Ocultar paneles según privilegios
    const adminPanel = document.getElementById("admin-task-creation-panel");
    const autoAssignBtn = document.getElementById("btn-auto-assign");
    if (adminPanel) adminPanel.style.display = isAdmin ? "block" : "none";
    if (autoAssignBtn) autoAssignBtn.style.display = isAdmin ? "flex" : "none";

    // 2. Calcular carga laboral por empleado (solo contamos tareas no completadas)
    const counts = {
        "maria.angelica@micelia.cl": 0,
        "cristian.novoa@micelia.cl": 0,
        "jaime.novoa@micelia.cl": 0
    };
    tasks.forEach(t => {
        if (t.status !== "Completada" && counts[t.assignee] !== undefined) {
            counts[t.assignee]++;
        }
    });

    // Renderizar contadores en la UI
    document.getElementById("load-maria").textContent = `${counts["maria.angelica@micelia.cl"]} pendiente(s)`;
    document.getElementById("load-cristian").textContent = `${counts["cristian.novoa@micelia.cl"]} pendiente(s)`;
    document.getElementById("load-jaime").textContent = `${counts["jaime.novoa@micelia.cl"]} pendiente(s)`;

    // Calcular porcentajes de barra de progreso (máximo de 5 tareas para 100%)
    const getPercent = (count) => Math.min((count / 5) * 100, 100);
    document.getElementById("progress-maria").style.width = `${getPercent(counts["maria.angelica@micelia.cl"])}%`;
    document.getElementById("progress-cristian").style.width = `${getPercent(counts["cristian.novoa@micelia.cl"])}%`;
    document.getElementById("progress-jaime").style.width = `${getPercent(counts["jaime.novoa@micelia.cl"])}%`;

    // Cambiar color de barras según carga
    const updateBarColor = (el, count) => {
        if (count >= 4) el.style.background = "var(--accent-red)";
        else if (count >= 2) el.style.background = "var(--accent-gold)";
        else el.style.background = "var(--accent-green)";
    };
    updateBarColor(document.getElementById("progress-maria"), counts["maria.angelica@micelia.cl"]);
    updateBarColor(document.getElementById("progress-cristian"), counts["cristian.novoa@micelia.cl"]);
    updateBarColor(document.getElementById("progress-jaime"), counts["jaime.novoa@micelia.cl"]);

    // 3. Renderizar la tabla de tareas
    const tbody = document.getElementById("tasks-table-body");
    if (!tbody) return;

    if (tasks.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" style="padding: 1.5rem; text-align: center; color: var(--text-muted);">No hay tareas asignadas.</td></tr>`;
        return;
    }

    let html = "";
    tasks.forEach(t => {
        const isOwnTask = (t.assignee.toLowerCase() === userEmail);
        const canEdit = isAdmin || isOwnTask;

        let statusClass = "state-badge";
        if (t.status === "Completada") statusClass += " green";
        else if (t.status === "Iniciada") statusClass += " yellow";

        let selectStatus = "";
        if (canEdit) {
            selectStatus = `
                <select onchange="updateTaskStatus(${t.id}, this.value)" style="background: rgba(0,0,0,0.3); border: 1px solid rgba(255,255,255,0.1); border-radius: 6px; padding: 0.25rem 0.5rem; color: #fff; font-size: 0.8rem; cursor: pointer;">
                    <option value="Pendiente" ${t.status === "Pendiente" ? "selected" : ""}>Pendiente</option>
                    <option value="Iniciada" ${t.status === "Iniciada" ? "selected" : ""}>Iniciada</option>
                    <option value="Completada" ${t.status === "Completada" ? "selected" : ""}>Completada</option>
                </select>
            `;
        } else {
            selectStatus = `<span class="${statusClass}">${t.status}</span>`;
        }

        // Acciones: los admins pueden reasignar o eliminar; los usuarios comunes solo pueden ver
        let actionsHtml = "";
        if (isAdmin) {
            actionsHtml = `
                <button onclick="deleteTask(${t.id})" class="btn btn-danger" style="padding: 0.25rem 0.5rem; font-size: 0.75rem; display: inline-flex; align-items: center; gap: 0.25rem;">
                    <span class="material-symbols-outlined" style="font-size: 0.9rem;">delete</span> Borrar
                </button>
            `;
        } else {
            actionsHtml = `<span style="color: var(--text-muted); font-size: 0.75rem;">Solo lectura</span>`;
        }

        const employeeName = EMPLOYEES.find(e => e.email === t.assignee)?.name || t.assignee;

        html += `
            <tr style="border-bottom: 1px solid rgba(255, 255, 255, 0.05); vertical-align: middle;">
                <td style="padding: 0.75rem;">#${t.id}</td>
                <td style="padding: 0.75rem; font-weight: 500; color: #fff;">${escapeHtml(t.desc)}</td>
                <td style="padding: 0.75rem;"><code>${employeeName}</code></td>
                <td style="padding: 0.75rem;"><span style="color: ${t.priority === 'Alta' ? 'var(--accent-red)' : t.priority === 'Media' ? 'var(--accent-gold)' : 'var(--text-muted)'}">${t.priority}</span></td>
                <td style="padding: 0.75rem;">${selectStatus}</td>
                <td style="padding: 0.75rem; text-align: right;">${actionsHtml}</td>
            </tr>
        `;
    });
    tbody.innerHTML = html;
}

// Balanceador automático de carga: asigna la tarea al empleado con menos tareas pendientes
function balanceTaskAssignee() {
    const tasks = getTasks();
    const counts = {
        "maria.angelica@micelia.cl": 0,
        "cristian.novoa@micelia.cl": 0,
        "jaime.novoa@micelia.cl": 0
    };
    tasks.forEach(t => {
        if (t.status !== "Completada" && counts[t.assignee] !== undefined) {
            counts[t.assignee]++;
        }
    });

    let bestAssignee = "cristian.novoa@micelia.cl";
    let minLoad = Infinity;

    // Buscamos el empleado con menor carga. Preferimos operarios sobre el admin si empatan
    const checkOrder = ["cristian.novoa@micelia.cl", "jaime.novoa@micelia.cl", "maria.angelica@micelia.cl"];
    checkOrder.forEach(email => {
        if (counts[email] < minLoad) {
            minLoad = counts[email];
            bestAssignee = email;
        }
    });

    return bestAssignee;
}

window.updateTaskStatus = function(id, status) {
    const tasks = getTasks();
    const task = tasks.find(t => t.id === id);
    if (task) {
        task.status = status;
        saveTasks(tasks);
        loadAndRenderTasks();
        logsObs.push({ time: new Date().toLocaleTimeString('es-CL'), type: "info", text: `Tarea #${id} actualizada a: ${status}` });
        renderLogs();
    }
};

window.deleteTask = function(id) {
    let tasks = getTasks();
    tasks = tasks.filter(t => t.id !== id);
    saveTasks(tasks);
    loadAndRenderTasks();
};

// Listeners para Creación y Balanceo automático
document.addEventListener("DOMContentLoaded", () => {
    const taskForm = document.getElementById("task-creation-form");
    if (taskForm) {
        taskForm.addEventListener("submit", (e) => {
            e.preventDefault();
            const desc = document.getElementById("task-desc-input").value;
            let assignee = document.getElementById("task-assignee-select").value;
            const priority = document.getElementById("task-priority-select").value;

            if (assignee === "auto") {
                assignee = balanceTaskAssignee();
            }

            const tasks = getTasks();
            const nextId = tasks.length > 0 ? Math.max(...tasks.map(t => t.id)) + 1 : 1;
            
            tasks.push({
                id: nextId,
                desc,
                assignee,
                priority,
                status: "Pendiente"
            });

            saveTasks(tasks);
            loadAndRenderTasks();
            taskForm.reset();
        });
    }

    const autoAssignBtn = document.getElementById("btn-auto-assign");
    if (autoAssignBtn) {
        autoAssignBtn.addEventListener("click", () => {
            const tasks = getTasks();
            // Balancear todas las tareas no completadas de forma equitativa
            tasks.forEach(t => {
                if (t.status !== "Completada") {
                    t.assignee = balanceTaskAssignee();
                }
            });
            saveTasks(tasks);
            loadAndRenderTasks();
            alert("Carga laboral balanceada automáticamente según pendientes.");
        });
    }
});

// Iniciar verificación de sesión JWT RS256 y conexión WebSocket con Cortex
initAuthenticatedSession();

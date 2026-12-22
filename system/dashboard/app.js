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
    logViewport.replaceChildren();
    const list = currentTab === "obs" ? logsObs : logsSec;
    if (list.length === 0) {
        const div = document.createElement("div");
        div.className = "log-line info";
        const span = document.createElement("span");
        span.className = "log-text";
        span.textContent = "Sin registros.";
        div.appendChild(span);
        logViewport.appendChild(div);
        return;
    }
    list.forEach(item => {
        const div = document.createElement("div");
        div.className = `log-line ${item.type}`;
        const timeSpan = document.createElement("span");
        timeSpan.className = "log-time";
        timeSpan.textContent = `[${item.time}]`;
        const textSpan = document.createElement("span");
        textSpan.className = "log-text";
        textSpan.textContent = String(item.text ?? "");
        div.append(timeSpan, document.createTextNode(" "), textSpan);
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
let currentAuthSession = null;

// La sesión vive en una cookie HttpOnly; el navegador no guarda tokens.
sessionStorage.removeItem("micelia_session_token");
sessionStorage.removeItem("micelia_tenant_id");

function buildOrdersAuthHeaders(extraHeaders = {}) {
    return { ...extraHeaders };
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

function loginErrorMessage(status) {
    const login = new URLSearchParams(window.location.search).get("login");
    if (login === "denied") return "Tu cuenta del portal no tiene acceso al panel de Micelia.";
    if (login === "failed") return "No se pudo completar el ingreso. Intenta nuevamente.";
    if (status === 503) return "El portal no responde. Intenta en unos minutos.";
    return status === 403 ? "Organización no autorizada o inactiva." : "";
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
                showAuthGate(loginErrorMessage(res.status));
            }
            return false;
        }
        currentAuthSession = await res.json();
        hideAuthGate();

        const subtitle = document.querySelector(".subtitle");
        if (subtitle) {
            const label = currentAuthSession.email || currentAuthSession.sub;
            const tenant = document.createElement("strong");
            tenant.textContent = String(currentAuthSession.tenant_id ?? "");
            subtitle.replaceChildren(
                document.createTextNode("Monitoreo en tiempo real bajo Protocolo Yatra S60 · Org: "),
                tenant,
                document.createTextNode(` · ${String(label ?? "")} (${String(currentAuthSession.profile ?? "")})`)
            );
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
    const wsUrl = baseWsUrl;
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

function createMessageRow(colSpan, message, style = "") {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = colSpan;
    cell.style.cssText = style;
    cell.textContent = message;
    row.appendChild(cell);
    return row;
}

function createTableCell(text, style = "") {
    const cell = document.createElement("td");
    cell.style.cssText = style;
    cell.textContent = String(text ?? "");
    return cell;
}

// Identidad activa en el Panel (provista por /api/auth/session)
window.loadAndRenderUsers = function() {
    const tableBody = document.getElementById("users-table-body");
    if (!tableBody) return;

    if (!currentAuthSession) {
        tableBody.replaceChildren(createMessageRow(4, "No hay sesión autenticada.", "padding: 2rem; text-align: center; color: var(--text-muted);"));
        return;
    }

    const u = currentAuthSession;
    const row = document.createElement("tr");
    row.style.cssText = "border-bottom: 1px solid rgba(195,181,159,0.08);";

    const roleCell = document.createElement("td");
    roleCell.style.cssText = "padding: 1rem;";
    const roleBadge = document.createElement("span");
    roleBadge.style.cssText = "display: inline-block; padding: 0.25rem 0.5rem; border-radius: 4px; font-size: 0.8rem; font-weight: 600; background: rgba(74,140,66,0.15); color: #81c784;";
    roleBadge.textContent = `${u.role} / ${u.profile}`;
    roleCell.appendChild(roleBadge);

    row.append(
        createTableCell(u.sub, "padding: 1rem; color: var(--text-primary); font-weight: 500;"),
        createTableCell(u.email || "—", "padding: 1rem; color: var(--text-muted);"),
        createTableCell(u.tenant_id, "padding: 1rem; color: var(--accent-gold); font-weight: 600;"),
        roleCell
    );
    tableBody.replaceChildren(row);
};

async function loadAdminOrders() {
    const tableBody = document.getElementById("admin-orders-table-body");
    try {
        const response = await fetch("/api/orders", {
            credentials: "include",
            headers: buildOrdersAuthHeaders()
        });
        if (response.status === 401 || response.status === 403) {
            tableBody.replaceChildren(createMessageRow(
                7,
                `Sesión JWT RS256 requerida o sin acceso a la organización (${response.status}).`,
                "padding: 2rem; text-align: center; color: #f87171;"
            ));
            showAuthGate();
            return;
        }
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        const orders = await response.json();
        
        if (orders.length === 0) {
            tableBody.replaceChildren(createMessageRow(
                7,
                "No hay pedidos registrados.",
                "padding: 2rem; text-align: center; color: var(--text-muted);"
            ));
            return;
        }

        const rows = orders.map(order => {
            const status = order.status || "Pendiente de pago";
            const row = document.createElement("tr");
            row.style.cssText = "border-bottom: 1px solid rgba(255, 255, 255, 0.05); vertical-align: middle;";

            const customerCell = document.createElement("td");
            customerCell.style.cssText = "padding: 1.25rem 1rem;";
            const customerName = document.createElement("strong");
            customerName.textContent = String(order.customer_name ?? "");
            const customerEmail = document.createElement("small");
            customerEmail.style.cssText = "color: var(--text-muted);";
            customerEmail.textContent = String(order.customer_email ?? "");
            customerCell.append(customerName, document.createElement("br"), customerEmail);

            const selectCell = document.createElement("td");
            selectCell.style.cssText = "padding: 1.25rem 1rem;";
            const select = document.createElement("select");
            select.style.cssText = "background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.1); border-radius: 6px; padding: 0.35rem 0.5rem; color: #fff; font-family: var(--font-sans); cursor: pointer;";
            ["Pendiente de pago", "Procesando", "Cosechando", "En Reparto", "Entregado"].forEach(optionValue => {
                const option = document.createElement("option");
                option.value = optionValue;
                option.textContent = optionValue;
                option.selected = status === optionValue;
                select.appendChild(option);
            });
            select.addEventListener("change", () => changeOrderStatus(order.id, select.value));
            selectCell.appendChild(select);

            row.append(
                createTableCell(`#${order.id}`, "padding: 1.25rem 1rem;"),
                createTableCell(new Date(order.timestamp).toLocaleDateString('es-CL'), "padding: 1.25rem 1rem; font-size: 0.8rem; color: var(--text-muted);"),
                customerCell,
                createTableCell(order.items, "padding: 1.25rem 1rem; font-size: 0.85rem; color: var(--text-muted);"),
                createTableCell(`$${order.total_amount.toLocaleString("es-CL")}`, "padding: 1.25rem 1rem; color: var(--accent-gold); font-weight: 600;"),
                selectCell,
                createTableCell(order.signature, "padding: 1.25rem 1rem; font-family: monospace; font-size: 0.75rem; color: var(--text-muted); word-break: break-all;")
            );
            return row;
        });
        tableBody.replaceChildren(...rows);

    } catch (e) {
        console.error("Error cargando pedidos en admin:", e);
        tableBody.replaceChildren(createMessageRow(
            7,
            "Error al conectar con la base de datos de Cortex.",
            "padding: 2rem; text-align: center; color: red;"
        ));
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
// Botón de cerrar sesión
const btnLogout = document.getElementById("btn-logout");
if (btnLogout) {
    btnLogout.addEventListener("click", async () => {
        const res = await fetch("/api/auth/portal/logout", { method: "POST" }).catch(() => null);
        currentAuthSession = null;
        if (socket) socket.close();
        alert(res && res.ok
            ? "Saliste de la tienda. Tu sesión del portal sigue abierta."
            : "Se cerró en este navegador, pero el portal no confirmó la revocación.");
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
    const isAdmin = currentAuthSession && (["portal_admin", "client", "employee", "technician"].includes(currentAuthSession.profile) || userEmail === "maria.angelica@micelia.cl");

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
        tbody.replaceChildren(createMessageRow(6, "No hay tareas asignadas.", "padding: 1.5rem; text-align: center; color: var(--text-muted);"));
        return;
    }

    const rows = tasks.map(t => {
        const isOwnTask = (t.assignee.toLowerCase() === userEmail);
        const canEdit = isAdmin || isOwnTask;

        let statusClass = "state-badge";
        if (t.status === "Completada") statusClass += " green";
        else if (t.status === "Iniciada") statusClass += " yellow";

        let statusControl;
        if (canEdit) {
            const select = document.createElement("select");
            select.style.cssText = "background: rgba(0,0,0,0.3); border: 1px solid rgba(255,255,255,0.1); border-radius: 6px; padding: 0.25rem 0.5rem; color: #fff; font-size: 0.8rem; cursor: pointer;";
            ["Pendiente", "Iniciada", "Completada"].forEach(optionValue => {
                const option = document.createElement("option");
                option.value = optionValue;
                option.textContent = optionValue;
                option.selected = t.status === optionValue;
                select.appendChild(option);
            });
            select.addEventListener("change", () => window.updateTaskStatus(t.id, select.value));
            statusControl = select;
        } else {
            statusControl = document.createElement("span");
            statusControl.className = statusClass;
            statusControl.textContent = String(t.status ?? "");
        }

        // Acciones: los admins pueden reasignar o eliminar; los usuarios comunes solo pueden ver
        let actionControl;
        if (isAdmin) {
            const button = document.createElement("button");
            button.className = "btn btn-danger";
            button.style.cssText = "padding: 0.25rem 0.5rem; font-size: 0.75rem; display: inline-flex; align-items: center; gap: 0.25rem;";
            const icon = document.createElement("span");
            icon.className = "material-symbols-outlined";
            icon.style.cssText = "font-size: 0.9rem;";
            icon.textContent = "delete";
            button.append(icon, document.createTextNode(" Borrar"));
            button.addEventListener("click", () => window.deleteTask(t.id));
            actionControl = button;
        } else {
            actionControl = document.createElement("span");
            actionControl.style.cssText = "color: var(--text-muted); font-size: 0.75rem;";
            actionControl.textContent = "Solo lectura";
        }

        const employeeName = EMPLOYEES.find(e => e.email === t.assignee)?.name || t.assignee;
        const employeeCode = document.createElement("code");
        employeeCode.textContent = String(employeeName ?? "");

        const priorityColor = t.priority === 'Alta' ? 'var(--accent-red)' : t.priority === 'Media' ? 'var(--accent-gold)' : 'var(--text-muted)';
        const prioritySpan = document.createElement("span");
        prioritySpan.style.color = priorityColor;
        prioritySpan.textContent = String(t.priority ?? "");

        const row = document.createElement("tr");
        row.style.cssText = "border-bottom: 1px solid rgba(255, 255, 255, 0.05); vertical-align: middle;";

        const idCell = createTableCell(`#${t.id}`, "padding: 0.75rem;");
        const textCell = createTableCell(t.desc, "padding: 0.75rem; font-weight: 500; color: #fff;");
        const employeeCell = document.createElement("td");
        employeeCell.style.cssText = "padding: 0.75rem;";
        employeeCell.appendChild(employeeCode);
        const priorityCell = document.createElement("td");
        priorityCell.style.cssText = "padding: 0.75rem;";
        priorityCell.appendChild(prioritySpan);
        const statusCell = document.createElement("td");
        statusCell.style.cssText = "padding: 0.75rem;";
        statusCell.appendChild(statusControl);
        const actionsCell = document.createElement("td");
        actionsCell.style.cssText = "padding: 0.75rem; text-align: right;";
        actionsCell.appendChild(actionControl);

        row.append(idCell, textCell, employeeCell, priorityCell, statusCell, actionsCell);
        return row;
    });
    tbody.replaceChildren(...rows);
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

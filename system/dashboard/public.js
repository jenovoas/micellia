// public.js - Lógica interactiva y cliente de Micelia (Carrito, Login Social, ML y Despachos)

// State global del Carrito y Usuario
let cart = [];
let catalog = []; // Productos y precios publicados por /api/store/catalog
let currentUser = null;
let userOrders = []; // Órdenes del usuario logueado
let socket = null;

// ==========================================================================
// SESIÓN PORTAL (JWT RS256) Y TIENDA MULTI-TENANT PÚBLICA
// ==========================================================================
const AUTH_TOKEN_STORAGE_KEY = "micelia_session_token";

function getStoreTenantId() {
    const params = new URLSearchParams(window.location.search);
    const raw = (params.get("tenant_id") || params.get("tenant") || "micelia").trim();
    return /^[a-zA-Z0-9_-]{1,100}$/.test(raw) ? raw : "micelia";
}

function getStoredSessionToken() {
    return (sessionStorage.getItem(AUTH_TOKEN_STORAGE_KEY) || "").trim();
}

function clearOrdersApiToken() {
    sessionStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
}

function buildOrdersAuthHeaders(extraHeaders = {}) {
    const token = getStoredSessionToken();
    if (!token) {
        return { ...extraHeaders };
    }
    return {
        ...extraHeaders,
        Authorization: `Bearer ${token}`,
    };
}

async function initPortalSession() {
    // Limpiar credenciales simuladas heredadas en localStorage
    localStorage.removeItem("micelia_users");
    localStorage.removeItem("micelia_current_user");

    try {
        const res = await fetch("/api/auth/session", {
            credentials: "include",
            headers: buildOrdersAuthHeaders(),
        });
        if (!res.ok) {
            currentUser = null;
            return;
        }
        const session = await res.json();
        currentUser = {
            name: session.email ? session.email.split("@")[0] : session.sub,
            email: session.email || session.sub,
            role: session.profile === "portal_admin" || session.profile === "employee" || session.profile === "technician" ? "operator" : session.profile,
            tenant_id: session.tenant_id,
        };
        updateUserUI();
        loadUserOrders();
    } catch (_) {
        currentUser = null;
    }
}

function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function formatClp(amount) {
    return `$${amount.toLocaleString("es-CL")} CLP`;
}

function findProduct(id) {
    return catalog.find(p => p.id === id);
}

async function loadCatalog() {
    const grid = document.getElementById("products-grid");
    try {
        const res = await fetch(`/api/store/catalog?tenant_id=${encodeURIComponent(getStoreTenantId())}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        catalog = (await res.json()).products;
        renderProducts();
        const activeTab = document.querySelector(".lifestyle-tab.active");
        if (activeTab) switchLifestyle(activeTab.getAttribute("data-tab"));
    } catch (err) {
        console.error("Error al cargar el catálogo:", err);
        if (grid) grid.innerHTML = `<p style="color: var(--text-muted-dark);">No se pudo cargar el catálogo. Recarga la página para intentarlo de nuevo.</p>`;
    }
}

function renderProducts() {
    const grid = document.getElementById("products-grid");
    if (!grid) return;
    grid.innerHTML = catalog.map(p => {
        const badgeStyle = p.variant === "rosada" ? ` style="background: rgba(220, 80, 120, 0.15); color: #ff6b8b; border-color: rgba(220, 80, 120, 0.3);"` : "";
        const b2b = p.variant === "b2b" ? " B2B" : "";
        return `
            <div class="product-card${b2b}">
                ${p.badge ? `<div class="product-badge${b2b}"${badgeStyle}>${escapeHtml(p.badge)}</div>` : ""}
                <div class="product-image">
                    <img src="${escapeHtml(p.image)}" alt="${escapeHtml(p.alt)}">
                </div>
                <h3>${escapeHtml(p.title)}</h3>
                <p style="font-size: 0.85rem; color: var(--bg-dark-forest); font-weight: 600; margin-bottom: 0.5rem; font-family: var(--font-display);">${escapeHtml(p.highlight)}</p>
                <p class="price">${formatClp(p.price)}${p.unit ? ` <small>/${escapeHtml(p.unit)}</small>` : ""}</p>
                <p class="desc">${escapeHtml(p.description)}</p>
                <button class="btn ${p.variant === "b2b" ? "btn-secondary" : "btn-primary"} add-to-cart-btn" data-id="${escapeHtml(p.id)}">${escapeHtml(p.button)}</button>
            </div>
        `;
    }).join("");
}

// Base de Datos de Artículos (Camino Micelia)
const PUBLIC_ARTICLES = {
    1: {
        title: "¿Qué es realmente el hongo ostra?",
        tag: "Fundamentos Micológicos",
        image: "oyster_mushrooms.png",
        content: `
            <p>El hongo ostra (<strong>Pleurotus ostreatus</strong>) es un organismo fascinante que pertenece al reino Fungi. A diferencia de las plantas, no produce clorofila ni realiza fotosíntesis. Su ciclo de vida es saprófito: obtiene su energía y nutrientes descomponiendo materia orgánica muerta, principalmente madera o restos agrícolas.</p>
            <h2>Estructura y Anatomía</h2>
            <p>Lo que consumimos habitualmente es el "cuerpo fructífero", el equivalente a la manzana en un manzano. El organismo real es el <strong>micelio</strong>, una red invisible de filamentos microscópicos llamadas hifas que colonizan el sustrato.</p>
            <p>El hongo ostra se caracteriza por su forma de concha u ostra, con un pie o tallo lateral corto y láminas que descienden por él. Su color varía desde tonos grises cenizos hasta cremas según las condiciones de temperatura y luminosidad.</p>
            <h2>Ecología y Resiliencia</h2>
            <p>Es una de las especies de hongos más vigorosas para cultivar, ya que su micelio es sumamente agresivo y coloniza los sustratos rápidamente, compitiendo de forma efectiva contra mohos y bacterias oportunistas.</p>
        `
    },
    2: {
        title: "¿Por qué cada vez más personas lo incorporan a su alimentación?",
        tag: "Compendio Nutricional",
        image: "raw_mushrooms.png",
        content: `
            <p>Ante la necesidad de transicionar hacia dietas más saludables y de menor impacto ecológico, el hongo ostra emerge como un superalimento proteico. En base seca, su contenido de proteína oscila entre el <strong>15% y el 30%</strong>, incorporando todos los aminoácidos esenciales requeridos por el cuerpo humano.</p>
            <h2>Nutrición y Salud Cardiovascular</h2>
            <p>Las setas ostra son naturalmente bajas en sodio y grasas saturadas, y no contienen colesterol. Contienen lovastatina natural, un compuesto clínicamente validado para regular los niveles de colesterol en la sangre.</p>
            <h2>Beta-glucanos y Sistema Inmune</h2>
            <p>Son ricos en polisacáridos complejos llamados <strong>beta-glucanos</strong>. Estas moléculas actúan como inmunomoduladores, estimulando la actividad de los macrófagos y las células asesinas naturales (NK) del sistema inmunitario. También aportan vitaminas del complejo B (B1, B2, B5, B9) y minerales esenciales como fósforo, potasio, hierro y zinc.</p>
        `
    },
    3: {
        title: "Cinco errores comunes al cocinar hongo ostra por primera vez",
        tag: "Guía Gastronómica",
        image: "steak.png",
        content: `
            <p>El hongo ostra destaca por su textura firme, carnosa y un sutil perfil de sabor umami. Sin embargo, su preparación culinaria difiere de otros vegetales. Evita estos errores para garantizar un resultado perfecto:</p>
            <h2>1. Lavarlos bajo el grifo de agua</h2>
            <p>Las setas actúan como esponjas físicas. Si las sumerges en agua, la absorberán por completo, y al cocinarlas se ablandarán y quedarán gomosas en lugar de dorarse. Límpialas únicamente con un paño húmedo o pincel de cocina si tienen restos de sustrato.</p>
            <h2>2. Cortarlos con cuchillo fino</h2>
            <p>El hongo ostra posee fibras longitudinales. Es mucho mejor desmenuzarlos a mano en tiras siguiendo el sentido natural de sus láminas. Esto preserva la textura carnosa similar al pollo deshilachado.</p>
            <h2>3. Usar una sartén fría o baja temperatura</h2>
            <p>Para lograr la caramelización y textura crujiente de los bordes, necesitas sellar a fuego alto. Agrega las setas cuando la sartén esté muy caliente con un poco de aceite de oliva o mantequilla.</p>
            <h2>4. Moverlos constantemente</h2>
            <p>Coloca las tiras en la sartén y déjalas dorar sin tocarlas durante 2-3 minutos. Voltéalas una sola vez. Si las revuelves constantemente, liberarán agua y terminarán cocinándose al vapor.</p>
            <h2>5. Salar al principio</h2>
            <p>La sal extrae el agua celular por ósmosis. Agrega la sal y especias únicamente al final de la cocción, justo antes de retirar del fuego.</p>
        `
    },
    4: {
        title: "¿Cómo se produce un hongo sin fertilizantes químicos?",
        tag: "Bioseguridad Limpia",
        image: "substrate_bags.png",
        content: `
            <p>En la agricultura convencional, la dependencia de agroquímicos es severa. El cultivo de setas, en cambio, es un proceso biológico puro que prescinde por completo de pesticidas y fertilizantes sintéticos.</p>
            <h2>Digestión Enzimática vs Fertilización</h2>
            <p>Los hongos no absorben fertilizantes. Se alimentan fragmentando la celulosa y lignina del sustrato mediante un cóctel de enzimas naturales (lacasas y peroxidasas). La nutrición viene directamente de la materia orgánica del sustrato.</p>
            <h2>La Inmersión Alcalina</h2>
            <p>Para asegurar que solo el micelio del hongo crezca y no otros mohos competidores, el sustrato se desinfecta. En lugar de quemar gas para generar vapor, sumergimos la paja en agua fría con cal hidratada (<strong>Ca(OH)2</strong>) al 1% durante 16 horas.</p>
            <p>El pH sube bruscamente a 12, eliminando esporas competidoras de forma iónica. Al escurrir el sustrato y exponerlo al aire, la cal reacciona con el CO2 atmosférico, transformándose en carbonato de calcio inocuo y devolviendo el pH a un rango neutro de 7-8 ideal para el micelio.</p>
        `
    },
    5: {
        title: "¿Qué residuos agrícolas pueden transformarse en alimento?",
        tag: "Economía Circular",
        image: "circular_economy.png",
        content: `
            <p>La Provincia de Arauco desecha anualmente miles de toneladas de subproductos forestales y agrícolas que comúnmente se queman en los campos, provocando contaminación. Micelia valoriza estos recursos.</p>
            <h2>Sustratos Aptos</h2>
            <p>El hongo ostra puede cultivarse en una variedad extraordinaria de residuos de alto contenido de carbono:</p>
            <ul>
                <li><strong>Paja de Trigo y Avena</strong>: El sustrato principal, aporta excelente porosidad y estructura física.</li>
                <li><strong>Virutas y Aserrines de Maderas Blandas</strong>: Procedentres de aserraderos locales (evitando pinos con alto contenido de resinas inhibidoras).</li>
                <li><strong>Borra de Café</strong>: Un residuo urbano rico en nitrógeno que potencia el crecimiento y calibre de las setas.</li>
            </ul>
            <h2>Retorno a la Tierra</h2>
            <p>Una vez finalizadas las cosechas, el sustrato remanente (llamado "sustrato gastado de setas" o SMS) está parcialmente digerido por el hongo y enriquecido con proteína micelial. Esto lo convierte en un excelente abono orgánico recuperador de suelos o en alimento nutritivo para ganado, cerrando un ciclo de residuo cero.</p>
        `
    }
};

// ==========================================================================
// INICIALIZACIÓN
// ==========================================================================
document.addEventListener("DOMContentLoaded", () => {
    // Inicializar Fondo 3D Mycelium
    initMycelium3D();

    // Navegación activa por scroll y click
    const navLinks = document.querySelectorAll(".nav-link");
    const sections = document.querySelectorAll("section[id]");

    function updateActiveNav() {
        let current = "";
        sections.forEach(s => {
            const top = s.getBoundingClientRect().top;
            if (top < 200) current = s.getAttribute("id");
        });
        navLinks.forEach(link => {
            link.classList.toggle("active", link.getAttribute("href") === "#" + current);
        });
    }

    navLinks.forEach(link => {
        link.addEventListener("click", () => {
            navLinks.forEach(l => l.classList.remove("active"));
            link.classList.add("active");
        });
    });

    window.addEventListener("scroll", updateActiveNav, { passive: true });
    updateActiveNav();

    // Referencias DOM
    const openCartBtn = document.getElementById("open-cart-btn");
    const closeCartBtn = document.getElementById("close-cart-btn");
    const cartSidebar = document.getElementById("cart-sidebar");
    const cartBackdrop = document.getElementById("cart-backdrop");
    const checkoutBtn = document.getElementById("checkout-btn");
    
    const checkoutModal = document.getElementById("checkout-modal");
    const checkoutForm = document.getElementById("checkout-form");
    
    const loginNavBtn = document.getElementById("login-nav-btn");
    const profileNavContainer = document.getElementById("profile-nav-container");
    const loginForm = document.getElementById("login-form");

    // Verificar sesión real en Cortex (/api/auth/session) sin usar localStorage
    initPortalSession();

    // Eventos de Navegación
    document.querySelectorAll("#login-nav-btn").forEach((btn) => {
        btn.addEventListener("click", (e) => {
            e.preventDefault();
            const modal = document.getElementById("login-modal");
            if (modal) modal.classList.add("open");
            else window.location.href = "index.html#acceso";
        });
    });

    if (profileNavContainer) {
        profileNavContainer.addEventListener("click", () => {
            if (currentUser && currentUser.role === "operator") {
                window.location.href = "admin.html";
            } else {
                openProfileModal();
            }
        });
    }

    if (window.location.hash === "#acceso") {
        document.getElementById("login-modal")?.classList.add("open");
    }

    // Abrir / Cerrar Carrito
    if (openCartBtn) {
        openCartBtn.addEventListener("click", () => {
            if (cartSidebar) cartSidebar.classList.add("open");
            if (cartBackdrop) cartBackdrop.classList.add("open");
        });
    }

    const closeCart = () => {
        if (cartSidebar) cartSidebar.classList.remove("open");
        if (cartBackdrop) cartBackdrop.classList.remove("open");
    };

    if (closeCartBtn) closeCartBtn.addEventListener("click", closeCart);
    if (cartBackdrop) cartBackdrop.addEventListener("click", closeCart);

    // Añadir al Carrito (las tarjetas se crean al cargar el catálogo)
    const productsGrid = document.getElementById("products-grid");
    if (productsGrid) {
        productsGrid.addEventListener("click", (e) => {
            const btn = e.target.closest(".add-to-cart-btn");
            if (!btn) return;
            addToCart(btn.getAttribute("data-id"));
            if (cartSidebar) cartSidebar.classList.add("open");
            if (cartBackdrop) cartBackdrop.classList.add("open");
        });
    }
    loadCatalog();

    // Registrar el pedido en Cortex. El total lo calcula el servidor.
    if (checkoutForm) {
        checkoutForm.addEventListener("submit", async (e) => {
            e.preventDefault();

            const value = id => document.getElementById(id)?.value.trim() || "";
            const errorBox = document.getElementById("checkout-error");
            const submitBtn = document.getElementById("submit-order-btn");
            const orderPayload = {
                tenant_id: getStoreTenantId(),
                customer_name: value("checkout-name"),
                customer_email: value("checkout-email"),
                customer_phone: value("checkout-phone"),
                delivery_address: value("checkout-address"),
                lines: cart.map(item => ({ product_id: item.id, quantity: item.quantity }))
            };

            errorBox.style.display = "none";
            submitBtn.disabled = true;
            try {
                const response = await fetch("/api/store/checkout", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(orderPayload)
                });
                const data = await response.json().catch(() => null);
                if (!response.ok || data?.status !== "success" || !data.id) {
                    throw new Error(data?.message || `HTTP ${response.status}`);
                }

                if (checkoutModal) checkoutModal.classList.remove("open");
                document.getElementById("order-result-title").textContent = `Pedido #${data.id} registrado`;
                document.getElementById("order-result-total").textContent = `Total: ${formatClp(data.total_amount)}`;
                document.getElementById("sig-hash-text").textContent = data.signature;
                document.getElementById("order-result-modal").classList.add("open");
                cart = [];
                renderCart();

                if (currentUser) {
                    await loadUserOrders();
                }
            } catch (err) {
                console.error("Error al enviar pedido a Cortex:", err);
                errorBox.textContent = "No pudimos confirmar el registro de tu pedido. Tu carrito se conserva; inténtalo nuevamente.";
                errorBox.style.display = "block";
            } finally {
                submitBtn.disabled = false;
            }
        });
    }

    // Abrir Modal de Checkout
    if (checkoutBtn) {
        checkoutBtn.addEventListener("click", () => {
            closeCart();
            // Si hay usuario logueado, pre-llenar formulario
            if (currentUser) {
                const nameInput = document.getElementById("checkout-name");
                const emailInput = document.getElementById("checkout-email");
                if (nameInput) nameInput.value = currentUser.name;
                if (emailInput) emailInput.value = currentUser.email;
            }
            if (checkoutModal) checkoutModal.classList.add("open");
        });
    }

    // Formulario de Seguimiento Público de Pedido
    const trackForm = document.getElementById("public-track-form");
    if (trackForm) {
        trackForm.addEventListener("submit", async (e) => {
            e.preventDefault();
            const orderId = document.getElementById("track-order-id")?.value.trim();
            const email = document.getElementById("track-order-email")?.value.trim();
            const resultBox = document.getElementById("track-order-result");
            if (!orderId || !email || !resultBox) return;

            resultBox.style.display = "block";
            resultBox.textContent = "Consultando TruthSync...";
            try {
                const tenantId = encodeURIComponent(getStoreTenantId());
                const res = await fetch(`/api/store/orders/${encodeURIComponent(orderId)}?email=${encodeURIComponent(email)}&tenant_id=${tenantId}`);
                if (!res.ok) {
                    resultBox.innerHTML = `<span style="color:#f87171;">Pedido no encontrado para ese correo y organización.</span>`;
                    return;
                }
                const order = await res.json();
                resultBox.innerHTML = `
                    <div><strong>Pedido #${order.id}</strong> (${escapeHtml(order.tenant_id)})</div>
                    <div>Estado: <strong style="color: var(--accent-gold);">${escapeHtml(order.status)}</strong></div>
                    <div>Detalle: ${escapeHtml(order.items)}</div>
                    <div style="font-family: monospace; font-size: 0.75rem; word-break: break-all; margin-top: 0.4rem;">Firma: ${order.signature}</div>
                `;
            } catch (_) {
                resultBox.innerHTML = `<span style="color:#f87171;">Error consultando estado del pedido.</span>`;
            }
        });
    }

    // Conectar WebSocket para recibir actualizaciones de despacho en tiempo real
    connectClientWebSocket();

    // Inicializar pestaña por defecto de estilos de vida si existe la sección
    if (document.getElementById("lifestyle-content-card")) {
        switchLifestyle('deportistas');
    }
});

// ==========================================================================
// RECOMENDACIONES SEGÚN LOS PEDIDOS DEL USUARIO
// ==========================================================================
function renderHabits() {
    const container = document.getElementById("profile-habits-container");
    if (!currentUser || !container) return;

    const myOrders = userOrders.filter(o => o.customer_email.toLowerCase() === currentUser.email.toLowerCase());
    if (myOrders.length === 0) {
        container.style.display = "none";
        return;
    }

    // Determinar hábito / perfil de consumo y personalizar contenido
    let kitCount = 0;
    let freshCount = 0;
    let horecaCount = 0;

    myOrders.forEach(order => {
        const desc = order.items.toLowerCase();
        if (desc.includes("kit")) kitCount++;
        if (desc.includes("fresco") || desc.includes("500g") || desc.includes("1kg")) freshCount++;
        if (desc.includes("horeca")) horecaCount++;
    });

    const habitsContainer = document.getElementById("profile-habits-container");
    const habitBadge = document.getElementById("habit-profile-badge");
    const habitContent = document.getElementById("habit-personalized-content");

    if (habitsContainer && habitBadge && habitContent) {
        habitsContainer.style.display = "block";
        
        if (horecaCount > 0) {
            habitBadge.textContent = "Socio Gastronómico HORECA";
            habitBadge.style.background = "#c3b59f";
            habitBadge.style.color = "#000";
            habitContent.innerHTML = `
                <p>Como socio gastronómico HORECA, tu flujo constante de setas ostra frescas es ideal para cocinas comerciales. Te recomendamos revisar el dossier de almacenamiento a granel y conservación de calidad:</p>
                <ul style="margin-top: 0.5rem; padding-left: 1.2rem; display: flex; flex-direction: column; gap: 0.5rem;">
                    <li>📖 <a href="view_doc.html?file=docs/compendio_nutricional.md&title=Compendio%20Nutricional%20y%20Conservaci%C3%B3n" style="color: var(--accent-gold); text-decoration: underline;">Compendio Nutricional y Conservación</a></li>
                    <li>♻️ <a href="view_doc.html?file=docs/economia_circular.md&title=Econom%C3%ADa%20Circular%20y%20Aprovechamiento%20de%20Mermas" style="color: var(--accent-gold); text-decoration: underline;">Economía Circular y Aprovechamiento de Mermas</a></li>
                </ul>
            `;
        } else if (kitCount >= freshCount && kitCount > 0) {
            habitBadge.textContent = "Cultivador Educativo / Hobbista";
            habitBadge.style.background = "#5aa469";
            habitBadge.style.color = "#fff";
            habitContent.innerHTML = `
                <p>¡Hola, cultivador! Vemos que prefieres nuestros Kits de Autocultivo. Para mejorar tu tasa de fructificación y el cuidado de tu micelio, te sugerimos leer las siguientes guías técnicas:</p>
                <ul style="margin-top: 0.5rem; padding-left: 1.2rem; display: flex; flex-direction: column; gap: 0.5rem;">
                    <li>🍄 <a href="view_doc.html?file=docs/guia_autocultivo.md&title=Gu%C3%ADa%20de%20Autocultivo%20Paso%20a%20Paso" style="color: var(--accent-gold); text-decoration: underline;">Guía de Autocultivo Paso a Paso</a></li>
                    <li>🔬 <a href="view_doc.html?file=docs/biologia_hongo_ostra.md&title=Biolog%C3%ADa%20y%20Fisiolog%C3%ADa%20del%20Hongo%20Ostra" style="color: var(--accent-gold); text-decoration: underline;">Biología y Fisiología del Hongo Ostra</a></li>
                </ul>
            `;
        } else if (freshCount > 0) {
            habitBadge.textContent = "Gourmet Saludable / Cocinero";
            habitBadge.style.background = "#8e7f6e";
            habitBadge.style.color = "#fff";
            habitContent.innerHTML = `
                <p>Vemos que eres un entusiasta de las setas ostra frescas en la cocina. Para potenciar tus platos y aprovechar al máximo su textura y sabor, te sugerimos explorar estas recetas de autor de nuestro chef:</p>
                <ul style="margin-top: 0.5rem; padding-left: 1.2rem; display: flex; flex-direction: column; gap: 0.5rem; list-style: none;">
                    <li>🥘 <a href="view_doc.html?file=docs/receta_risotto.md&title=Risotto%20Cremoso%20de%20Setas%20Ostra" style="color: var(--accent-gold); text-decoration: underline;">Risotto Cremoso de Setas Ostra</a></li>
                    <li>🥗 <a href="view_doc.html?file=docs/receta_ceviche.md&title=Ceviche%20Vegano%20Fiel%20de%20Setas" style="color: var(--accent-gold); text-decoration: underline;">Ceviche Vegano Fiel de Setas</a></li>
                    <li>🌮 <a href="view_doc.html?file=docs/receta_tacos.md&title=Tacos%20R%C3%BAsticos%20de%20Setas%20Salteadas" style="color: var(--accent-gold); text-decoration: underline;">Tacos Rústicos de Setas Salteadas</a></li>
                </ul>
            `;
        } else {
            habitsContainer.style.display = "none";
        }
    }
}

// ==========================================================================
// CONEXIÓN WEBSOCKET Y SEGUIMIENTO EN TIEMPO REAL
// ==========================================================================
function connectClientWebSocket() {
    if (!currentUser) {
        return;
    }
    const token = getStoredSessionToken();
    const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
    const baseWsUrl = location.host ? `${wsProto}//${location.host}/ws` : "ws://127.0.0.1:8080/ws";
    const wsUrl = token ? `${baseWsUrl}?token=${encodeURIComponent(token)}` : baseWsUrl;
    
    socket = new WebSocket(wsUrl);

    socket.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            
            // Si el WebSocket notifica un cambio de estado en una orden
            if (data.type === "order_status_update") {
                console.log(`WebSocket: Actualización de pedido #${data.order_id} recibida: ${data.new_status}`);
                // Buscar orden local y actualizar
                const order = userOrders.find(o => o.id === data.order_id);
                if (order) {
                    order.status = data.new_status;
                    order.signature = data.signature;
                    // Re-renderizar si el perfil está abierto
                    if (document.getElementById("profile-modal").classList.contains("open")) {
                        renderProfileOrders();
                    }
                }
            } else if (data.type === "order") {
                // Alerta de nueva orden de este usuario (completado por el endpoint POST)
                if (currentUser && data.customer_name.toLowerCase().includes(currentUser.name.toLowerCase())) {
                    loadUserOrders();
                }
            }
        } catch (e) {
            console.error("Error procesando mensaje WebSocket en cliente:", e);
        }
    };

    socket.onclose = () => {
        if (currentUser) {
            setTimeout(connectClientWebSocket, 5000);
        }
    };
}

function logoutUser() {
    currentUser = null;
    userOrders = [];
    clearOrdersApiToken();
    if (socket) socket.close();

    document.querySelectorAll("#login-nav-btn").forEach((el) => { el.style.display = "block"; });
    const profileCont = document.getElementById("profile-nav-container");
    if (profileCont) profileCont.style.display = "none";

    closeProfileModal();
}

function updateUserUI() {
    if (!currentUser) return;
    document.querySelectorAll("#login-nav-btn").forEach((el) => { el.style.display = "none"; });
    const profileCont = document.getElementById("profile-nav-container");
    if (profileCont) profileCont.style.display = "flex";

    const shortName = currentUser.name.split(" ")[0];
    const nameEl = document.getElementById("profile-name-text");
    if (nameEl) nameEl.textContent = shortName;
}

async function loadUserOrders() {
    if (!currentUser) return;
    try {
        const response = await fetch("/api/orders", {
            credentials: "include",
            headers: buildOrdersAuthHeaders()
        });
        if (response.status === 401 || response.status === 403) {
            clearOrdersApiToken();
            return;
        }
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        const allOrders = await response.json();
        if (!socket || socket.readyState === WebSocket.CLOSED) {
            connectClientWebSocket();
        }
        // Filtrar solo las del cliente autenticado
        userOrders = allOrders.filter(o => o.customer_email.toLowerCase() === currentUser.email.toLowerCase());
        
        const profileModal = document.getElementById("profile-modal");
        if (profileModal && profileModal.classList.contains("open")) {
            renderProfileOrders();
            renderHabits();
        }
    } catch (e) {
        console.error("Error al cargar pedidos del usuario:", e);
    }
}

function renderProfileOrders() {
    const list = document.getElementById("profile-orders-list");
    if (userOrders.length === 0) {
        list.innerHTML = `<p style="color: var(--text-muted); font-size: 0.95rem; text-align: center; margin: 2rem 0;">Aún no has realizado ningún pedido.</p>`;
        return;
    }

    let html = "";
    userOrders.forEach(order => {
        // Calcular porcentaje de barra según el estado
        let progressPercent = 0;
        let step1 = "", step2 = "", step3 = "", step4 = "";

        const status = order.status || "Pendiente de pago";

        if (status === "Procesando") {
            progressPercent = 5;
            step1 = "active";
        } else if (status === "Cosechando") {
            progressPercent = 33;
            step1 = "active";
            step2 = "active";
        } else if (status === "En Reparto") {
            progressPercent = 66;
            step1 = "active";
            step2 = "active";
            step3 = "active";
        } else if (status === "Entregado") {
            progressPercent = 100;
            step1 = "active";
            step2 = "active";
            step3 = "active";
            step4 = "active";
        }

        html += `
            <div class="profile-order-card" style="background: rgba(255,255,255,0.02); border: 1px solid rgba(255,255,255,0.05); border-radius: 12px; padding: 1.5rem; display: flex; flex-direction: column; gap: 1.25rem;">
                <div style="display: flex; justify-content: space-between; font-size: 0.9rem; color: var(--text-muted);">
                    <span>Pedido #${order.id} • ${new Date(order.timestamp).toLocaleDateString('es-CL')}</span>
                    <span style="color: var(--accent-gold); font-weight: 600;">$${order.total_amount.toLocaleString("es-CL")} CLP</span>
                </div>
                <div style="font-weight: 500; font-size: 0.95rem;">${escapeHtml(order.items.split(" (Despacho:")[0])}</div>
                <div style="font-size: 0.85rem;">Estado: <strong style="color: var(--accent-gold);">${escapeHtml(order.status)}</strong></div>
                
                <!-- Línea de seguimiento / Timeline -->
                <div class="delivery-timeline-container" style="position: relative; margin-top: 1rem; padding-bottom: 0.5rem;">
                    <div style="height: 4px; background: rgba(255,255,255,0.08); border-radius: 2px; position: absolute; top: 15px; left: 20px; right: 20px; z-index: 1;">
                        <div style="height: 100%; width: ${progressPercent}%; background: var(--accent-gold); border-radius: 2px; transition: width 0.6s ease;"></div>
                    </div>
                    
                    <div style="display: flex; justify-content: space-between; position: relative; z-index: 2;">
                        <div class="timeline-step ${step1}" style="text-align: center; font-size: 0.75rem; color: var(--text-muted);">
                            <span class="material-symbols-outlined" style="font-size: 1.4rem; padding: 6px; border-radius: 50%; background: #0c120e; border: 2px solid rgba(255,255,255,0.1); display: block; margin: 0 auto 0.5rem auto; width: 34px; height: 34px;">payments</span>
                            <span>Procesado</span>
                        </div>
                        <div class="timeline-step ${step2}" style="text-align: center; font-size: 0.75rem; color: var(--text-muted);">
                            <span class="material-symbols-outlined" style="font-size: 1.4rem; padding: 6px; border-radius: 50%; background: #0c120e; border: 2px solid rgba(255,255,255,0.1); display: block; margin: 0 auto 0.5rem auto; width: 34px; height: 34px;">agriculture</span>
                            <span>Cosechando</span>
                        </div>
                        <div class="timeline-step ${step3}" style="text-align: center; font-size: 0.75rem; color: var(--text-muted);">
                            <span class="material-symbols-outlined" style="font-size: 1.4rem; padding: 6px; border-radius: 50%; background: #0c120e; border: 2px solid rgba(255,255,255,0.1); display: block; margin: 0 auto 0.5rem auto; width: 34px; height: 34px;">local_shipping</span>
                            <span>En Reparto</span>
                        </div>
                        <div class="timeline-step ${step4}" style="text-align: center; font-size: 0.75rem; color: var(--text-muted);">
                            <span class="material-symbols-outlined" style="font-size: 1.4rem; padding: 6px; border-radius: 50%; background: #0c120e; border: 2px solid rgba(255,255,255,0.1); display: block; margin: 0 auto 0.5rem auto; width: 34px; height: 34px;">check_circle</span>
                            <span>Entregado</span>
                        </div>
                    </div>
                </div>

                <!-- Firma inmutable -->
                <div style="font-size: 0.75rem; background: rgba(0,0,0,0.2); border: 1px solid rgba(255,255,255,0.03); border-radius: 6px; padding: 0.5rem; color: var(--text-muted); font-family: monospace; word-break: break-all; margin-top: 0.5rem;">
                    <span style="color: var(--accent-gold);">TruthSync Signature:</span> ${order.signature}
                </div>
            </div>
        `;
    });

    list.innerHTML = html;
    
    // Inyectar clase active en CSS dinámico
    const styleElem = document.createElement("style");
    styleElem.innerHTML = `
        .timeline-step.active span {
            color: #0c120e !important;
            background: var(--accent-gold) !important;
            border-color: var(--accent-gold) !important;
            box-shadow: 0 0 10px var(--accent-gold-glow);
        }
        .timeline-step.active span + span, .timeline-step.active span ~ span {
            color: var(--accent-gold) !important;
            font-weight: 600;
        }
    `;
    document.head.appendChild(styleElem);
}

// ==========================================================================
// CONTROL DE MODALES EN PORTAL
// ==========================================================================

function openProfileModal() {
    const modal = document.getElementById("profile-modal");
    if (!modal) {
        window.location.href = "index.html";
        return;
    }
    modal.classList.add("open");
    
    // Cargar datos
    document.getElementById("profile-user-name").textContent = currentUser.name;
    document.getElementById("profile-user-email").textContent = currentUser.email;
    
    renderProfileOrders();
    renderHabits();
}

function closeProfileModal() {
    const profileModal = document.getElementById("profile-modal");
    if (profileModal) profileModal.classList.remove("open");
}

function closeLoginModal() {
    const loginModal = document.getElementById("login-modal");
    if (loginModal) loginModal.classList.remove("open");
}

function openArticleModal(id) {
    const article = PUBLIC_ARTICLES[id];
    if (!article) return;
    
    const container = document.getElementById("article-content");
    container.innerHTML = `
        <div class="article-content-body">
            <div class="article-modal-image-wrapper" style="width: 100%; height: 280px; overflow: hidden; border-radius: 16px; margin-bottom: 1.5rem;">
                <img src="${article.image}" style="width: 100%; height: 100%; object-fit: cover;" alt="${article.title}">
            </div>
            <span class="metadata">${article.tag} • Camino del Micelio</span>
            <h1>${article.title}</h1>
            ${article.content}
        </div>
    `;
    
    document.getElementById("article-modal").classList.add("open");
}

function closeArticleModal() {
    document.getElementById("article-modal").classList.remove("open");
}

function closeCheckoutModal() {
    document.getElementById("checkout-modal").classList.remove("open");
}

function closeOrderResult() {
    document.getElementById("order-result-modal").classList.remove("open");
}

// Auxiliares del Carrito
function addToCart(id) {
    const product = findProduct(id);
    if (!product) return;
    const existing = cart.find(item => item.id === id);
    if (existing) {
        existing.quantity += 1;
    } else {
        cart.push({ id, name: product.name, price: product.price, quantity: 1 });
    }
    renderCart();
}

function updateQuantity(id, delta) {
    const item = cart.find(item => item.id === id);
    if (item) {
        item.quantity += delta;
        if (item.quantity <= 0) {
            cart = cart.filter(i => i.id !== id);
        }
    }
    renderCart();
}

function calculateTotal() {
    return cart.reduce((sum, item) => sum + (item.price * item.quantity), 0);
}

function renderCart() {
    const container = document.getElementById("cart-items-container");
    const countBadge = document.querySelector(".cart-count");
    const totalPriceText = document.getElementById("cart-total-price");
    const checkoutBtn = document.getElementById("checkout-btn");
    
    const totalItems = cart.reduce((sum, item) => sum + item.quantity, 0);
    if (countBadge) countBadge.textContent = totalItems;
    if (!container) return;
    
    if (cart.length === 0) {
        container.innerHTML = `<div class="empty-cart-message">El carrito está vacío.</div>`;
        totalPriceText.textContent = "$0 CLP";
        checkoutBtn.disabled = true;
        return;
    }
    
    checkoutBtn.disabled = false;
    
    let html = "";
    
    cart.forEach(item => {
        html += `
            <div class="cart-item">
                <div class="cart-item-details">
                    <h4>${item.name}</h4>
                    <p>$${(item.price * item.quantity).toLocaleString("es-CL")} CLP</p>
                </div>
                <div class="cart-item-actions">
                    <button onclick="updateQuantity('${item.id}', -1)">-</button>
                    <span>${item.quantity}</span>
                    <button onclick="updateQuantity('${item.id}', 1)">+</button>
                </div>
            </div>
        `;
    });
    
    container.innerHTML = html;
    const total = calculateTotal();
    totalPriceText.textContent = `$${total.toLocaleString("es-CL")} CLP`;
}

// ==========================================================================
// SECCIÓN INTERACTIVA: ESTILOS DE VIDA
// ==========================================================================
const LIFESTYLES = {
    deportistas: {
        title: "Nutrición de Alto Rendimiento y Recuperación",
        desc: "Las setas ostra aportan hasta un 30% de proteínas puras en base seca, conteniendo todos los aminoácidos esenciales necesarios para la reparación de tejido muscular sin aportar grasas ni colesterol. Además, son ricas en potasio (previene calambres) y beta-glucanos que mitigan la inflamación posentrenamiento.",
        tip: "Saltea 150g de hongos ostra a fuego alto con espinaca y ajo. Consúmelos junto a tu carbohidrato favorito dentro de la ventana de 45 minutos posentrenamiento para una síntesis proteica óptima.",
        productId: "suscripcion-horeca",
        image: "athlete_mushrooms.png"
    },
    "tercera-edad": {
        title: "Bienestar Digestivo, Cardiovascular y Vitalidad",
        desc: "El hongo ostra posee una textura blanda idónea para adultos mayores, facilitando la masticación en comparación con carnes duras. Son ricos en lovastatina natural que regula el colesterol, bajísimos en sodio para el cuidado de la presión arterial, y contienen complejo B para el mantenimiento del tono celular.",
        tip: "Licúa hongos ostra previamente salteados con papas nativas cocidas, un toque de leche descremada y nuez moscada para una crema reconfortante, nutritiva y de facilísima digestión.",
        productId: "ostra-500",
        image: "soup_mushrooms.png"
    },
    naturalistas: {
        title: "Consumo Consciente y Ecología Circular",
        desc: "Micelia cultiva sin pesticidas ni fertilizantes químicos sintéticos. Reutilizamos subproductos de la paja de trigo y aserrín local, y envasamos en recipientes compostables biodegradables de celulosa agrícola. Apoyas de forma directa a la soberanía alimentaria de la Provincia de Arauco.",
        tip: "No deseches la caja de cartón ni las virutas de madera; incorpóralas directamente a tu compostera doméstica. Se degradarán en un abono excelente rico en nitrógeno en pocas semanas.",
        productId: "ostra-1kg",
        image: "eco_packaging.png"
    },
    gourmet: {
        title: "Experiencia Gourmet y Texturas Únicas",
        desc: "Ideal para chefs y entusiastas de la gastronomía. El hongo ostra posee fibras longitudinales perfectas para imitar cortes de carne deshilachada. Al caramelizarse con calor directo, desarrolla notas de sabor umami complejas que realzan risottos, salsas y pastas.",
        tip: "Deshilacha las setas a mano en tiras delgadas. Ponlas en una sartén precalentada muy caliente con aceite de oliva. No las muevas por 2 minutos para sellar los bordes, voltea una vez, agrega mantequilla y sal al final.",
        productId: "ostra-1kg",
        image: "cooking_mushrooms.png"
    },
    familias: {
        title: "Ciencia en Casa y Aprendizaje STEM",
        desc: "Fomenta la curiosidad y la alimentación saludable en los niños. Una oportunidad didáctica para ver el crecimiento exponencial de los hongos (¡doblan su tamaño cada 24 horas!) y enseñarles sobre la importancia biológica del Reino Fungi en la descomposición forestal.",
        tip: "Coloca el kit en un rincón ventilado de la cocina lejos de la luz solar directa. Deja que tus hijos pulvericen agua dos veces al día y lleven un registro del crecimiento diario para su bitácora escolar.",
        productId: "kit-educativo",
        image: "family_harvest.png"
    }
};

function switchLifestyle(id) {
    const data = LIFESTYLES[id];
    if (!data) return;

    // Cambiar clase active en los botones
    document.querySelectorAll(".lifestyle-tab").forEach(tab => {
        if (tab.getAttribute("data-tab") === id) {
            tab.classList.add("active");
        } else {
            tab.classList.remove("active");
        }
    });

    const card = document.getElementById("lifestyle-content-card");
    
    const product = findProduct(data.productId);
    const productHtml = product ? `
                    <div>
                        <span style="color: var(--text-muted); font-size: 0.85rem; display: block;">Producto Recomendado:</span>
                        <strong style="font-size: 1.1rem; color: var(--text-primary);">${escapeHtml(product.name)}</strong>
                        <span style="color: var(--accent-gold); font-weight: 600; margin-left: 0.5rem;">(${formatClp(product.price)}${product.unit ? ` /${escapeHtml(product.unit)}` : ""})</span>
                    </div>
                    <button class="btn btn-primary" onclick="addToCart('${escapeHtml(product.id)}')">
                        Añadir al Carrito
                    </button>` : "";

    card.innerHTML = `
        <div style="display: flex; gap: 2.5rem; flex-wrap: wrap;">
            <!-- Columna Izquierda: Texto e Información -->
            <div style="flex: 1.2; min-width: 280px; display: flex; flex-direction: column; gap: 1.5rem;">
                <div>
                    <h3 style="font-family: var(--font-display); font-size: 1.6rem; color: var(--accent-gold); margin-bottom: 0.85rem;">${data.title}</h3>
                    <p style="color: var(--text-primary); font-size: 1.05rem; line-height: 1.7; margin: 0;">${data.desc}</p>
                </div>
                
                <div style="background: rgba(255,255,255,0.02); border: 1px solid rgba(255,255,255,0.04); border-radius: 12px; padding: 1.5rem; display: flex; flex-direction: column; gap: 0.5rem;">
                    <h4 style="color: var(--accent-gold); font-size: 0.95rem; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; display: flex; align-items: center; gap: 0.5rem; margin: 0;">
                        <span class="material-symbols-outlined" style="font-size: 1.2rem;">tips_and_updates</span>
                        Consejo de Preparación / Cuidado
                    </h4>
                    <p style="color: var(--text-muted); font-size: 0.95rem; line-height: 1.6; margin: 0;">${data.tip}</p>
                </div>
                
                <div style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 1.5rem; border-top: 1px solid rgba(255,255,255,0.05); padding-top: 1.5rem; margin-top: auto;">
                    ${productHtml}
                </div>
            </div>
            
            <!-- Columna Derecha: Imagen Temática Destacada -->
            <div style="flex: 0.8; min-width: 280px; display: flex; align-items: center; justify-content: center;">
                <div style="width: 100%; max-width: 360px; height: 260px; overflow: hidden; border-radius: 20px; border: 1px solid rgba(255,255,255,0.08); box-shadow: 0 15px 30px rgba(0,0,0,0.5), 0 0 20px rgba(195,181,159,0.05);">
                    <img src="${data.image}" style="width: 100%; height: 100%; object-fit: cover; transition: transform 0.5s ease;" alt="${data.title}" onmouseover="this.style.transform='scale(1.03)'" onmouseout="this.style.transform='scale(1)'">
                </div>
            </div>
        </div>
    `;
}

// ==========================================================================
// RECIPES SLIDER / CAROUSEL
// ==========================================================================
let currentSlide = 0;

function showSlide(index) {
    const slides = document.querySelectorAll(".slide");
    const dots = document.querySelectorAll(".slider-dot");
    
    if (slides.length === 0) return;

    if (index >= slides.length) currentSlide = 0;
    else if (index < 0) currentSlide = slides.length - 1;
    else currentSlide = index;

    slides.forEach((slide, i) => {
        if (i === currentSlide) {
            slide.classList.add("active");
            if (dots[i]) dots[i].classList.add("active");
        } else {
            slide.classList.remove("active");
            if (dots[i]) dots[i].classList.remove("active");
        }
    });
}

function moveSlider(delta) {
    showSlide(currentSlide + delta);
}

function setSlide(index) {
    showSlide(index);
}

// Auto-rotar cada 8 segundos
let sliderInterval = setInterval(() => {
    moveSlider(1);
}, 8000);

function resetSliderInterval() {
    clearInterval(sliderInterval);
    sliderInterval = setInterval(() => {
        moveSlider(1);
    }, 8000);
}

// Configurar escuchadores al interactuar para detener la rotación molesta
document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll(".slider-arrow, .slider-dot").forEach(el => {
        el.addEventListener("click", resetSliderInterval);
    });
});

// ==========================================================================
// FONDO 3D DE RED DE MICELIO (THREE.JS)
// ==========================================================================
// ==========================================================================
// FONDO 3D DE RED DE MICELIO (THREE.JS) CON HONGOS OSTRA PROCEDURALES
// ==========================================================================
function createWireframeOysterMushroom(colorHex) {
    const group = new THREE.Group();
    
    // Material translúcido estilo rejilla holográfica
    const material = new THREE.MeshBasicMaterial({
        color: colorHex,
        wireframe: true,
        transparent: true,
        opacity: 0.18
    });

    // 1. Sombrero de Hongo Ostra (Pleurotoide - forma de abanico asimétrico)
    // El domo de la esfera achatada representa el sombrero, y las subdivisiones forman las "laminillas" (gills)
    const capGeo = new THREE.SphereGeometry(1.0, 16, 12, 0, Math.PI * 2, 0, Math.PI / 2.2);
    const cap = new THREE.Mesh(capGeo, material);
    cap.scale.set(1.4, 0.22, 1.0); // Achatado y alargado
    cap.rotation.x = 0.35;         // Inclinado característico
    cap.position.set(0, 0.8, -0.2);
    group.add(cap);

    // 2. Tallo (Stipe) lateral
    const stemGeo = new THREE.CylinderGeometry(0.06, 0.14, 1.2, 8, 3);
    const stem = new THREE.Mesh(stemGeo, material);
    stem.rotation.z = -0.2; // Inclinación lateral
    stem.position.set(-0.25, 0.25, 0);
    group.add(stem);

    // 3. Pequeño Hongo Secundario (Brote del racimo)
    const babyGroup = new THREE.Group();
    const babyCap = new THREE.Mesh(capGeo, material);
    babyCap.scale.set(0.7, 0.13, 0.5);
    babyCap.rotation.x = 0.45;
    babyCap.position.set(0, 0.4, -0.1);
    babyGroup.add(babyCap);

    const babyStem = new THREE.Mesh(stemGeo, material);
    babyStem.scale.set(0.6, 0.6, 0.6);
    babyStem.rotation.z = -0.35;
    babyStem.position.set(-0.15, 0.1, 0);
    babyGroup.add(babyStem);

    babyGroup.position.set(0.4, -0.2, 0.2);
    group.add(babyGroup);

    return group;
}

function initMycelium3D() {
    const container = document.getElementById('canvas-container');
    if (!container || typeof THREE === 'undefined') return;

    // 1. Escena, cámara y renderizador
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.1, 1000);
    camera.position.z = 8;

    // Fondo decorativo: sin WebGL la tienda debe seguir funcionando
    let renderer;
    try {
        renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
    } catch (err) {
        console.warn("Fondo 3D no disponible:", err);
        return;
    }
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    container.appendChild(renderer.domElement);

    // 2. Crear Racimos de Hongos Ostra Holográficos
    const mushrooms = [];
    const shroomColor = 0xc3b59f; // Color oro champán

    // Cluster 1 (Izquierda Superior)
    const m1 = createWireframeOysterMushroom(shroomColor);
    m1.position.set(-3.5, 1.8, -2.5);
    m1.scale.set(1.3, 1.3, 1.3);
    scene.add(m1);
    mushrooms.push(m1);

    // Cluster 2 (Derecha Inferior)
    const m2 = createWireframeOysterMushroom(shroomColor);
    m2.position.set(3.8, -1.8, -3.0);
    m2.rotation.y = Math.PI / 1.5;
    m2.scale.set(1.1, 1.1, 1.1);
    scene.add(m2);
    mushrooms.push(m2);

    // Cluster 3 (Centro Atrás)
    const m3 = createWireframeOysterMushroom(shroomColor);
    m3.position.set(0.2, 2.5, -4.5);
    m3.rotation.y = -Math.PI / 4;
    m3.scale.set(1.2, 1.2, 1.2);
    scene.add(m3);
    mushrooms.push(m3);

    // 3. Generación de nodos de micelio (Spores)
    const nodeCount = 90;
    const positions = [];
    const velocities = [];
    
    for (let i = 0; i < nodeCount; i++) {
        const x = (Math.random() - 0.5) * 12;
        const y = (Math.random() - 0.5) * 10;
        const z = (Math.random() - 0.5) * 8;
        positions.push(new THREE.Vector3(x, y, z));
        
        const vx = (Math.random() - 0.5) * 0.003;
        const vy = (Math.random() - 0.5) * 0.003;
        const vz = (Math.random() - 0.5) * 0.003;
        velocities.push(new THREE.Vector3(vx, vy, vz));
    }

    // 4. Puntos de crecimiento (Tip Points)
    const pointsGeometry = new THREE.BufferGeometry();
    const pointsArray = new Float32Array(nodeCount * 3);
    updatePointsArray();

    function updatePointsArray() {
        for (let i = 0; i < nodeCount; i++) {
            pointsArray[i * 3] = positions[i].x;
            pointsArray[i * 3 + 1] = positions[i].y;
            pointsArray[i * 3 + 2] = positions[i].z;
        }
        pointsGeometry.setAttribute('position', new THREE.BufferAttribute(pointsArray, 3));
    }

    const pointsMaterial = new THREE.PointsMaterial({
        size: 0.07,
        color: 0xc3b59f,
        transparent: true,
        opacity: 0.8,
        blending: THREE.AdditiveBlending
    });

    const pointsMesh = new THREE.Points(pointsGeometry, pointsMaterial);
    scene.add(pointsMesh);

    // 5. Conexiones del micelio (Líneas/Hifas)
    const lineMaterial = new THREE.LineBasicMaterial({
        color: 0xc3b59f,
        transparent: true,
        opacity: 0.12,
        blending: THREE.AdditiveBlending
    });

    const lineGeometry = new THREE.BufferGeometry();
    const lineMesh = new THREE.LineSegments(lineGeometry, lineMaterial);
    scene.add(lineMesh);

    // 6. Interacción del ratón
    let mouseX = 0, mouseY = 0;
    document.addEventListener('mousemove', (e) => {
        mouseX = (e.clientX / window.innerWidth) * 2 - 1;
        mouseY = -(e.clientY / window.innerHeight) * 2 + 1;
    });

    // 7. Bucle de animación
    const maxDistance = 2.4;
    
    function animate() {
        if (!isMycelium3DEnabled) {
            renderer.clear();
            return;
        }
        requestAnimationFrame(animate);

        // Deriva lenta de los nodos
        for (let i = 0; i < nodeCount; i++) {
            positions[i].add(velocities[i]);
            
            if (Math.abs(positions[i].x) > 7.5) velocities[i].x *= -1;
            if (Math.abs(positions[i].y) > 6.0) velocities[i].y *= -1;
            if (Math.abs(positions[i].z) > 5.0) velocities[i].z *= -1;
        }

        updatePointsArray();
        pointsGeometry.attributes.position.needsUpdate = true;

        // Construir líneas dinámicas
        const lineVertices = [];
        for (let i = 0; i < nodeCount; i++) {
            for (let j = i + 1; j < nodeCount; j++) {
                const dist = positions[i].distanceTo(positions[j]);
                if (dist < maxDistance) {
                    lineVertices.push(positions[i].x, positions[i].y, positions[i].z);
                    lineVertices.push(positions[j].x, positions[j].y, positions[j].z);
                }
            }
        }

        if (lineVertices.length > 0) {
            lineGeometry.setAttribute('position', new THREE.Float32BufferAttribute(lineVertices, 3));
            lineGeometry.computeBoundingSphere();
        } else {
            lineGeometry.deleteAttribute('position');
        }

        // Rotación general de la red
        pointsMesh.rotation.y += 0.0004;
        pointsMesh.rotation.x += 0.0001;
        lineMesh.rotation.y += 0.0004;
        lineMesh.rotation.x += 0.0001;

        // Flotar y rotar hongos ostra
        mushrooms.forEach((shroom, index) => {
            shroom.rotation.y += 0.0015;
            shroom.position.y += Math.sin(Date.now() * 0.0008 + index) * 0.0012;
        });

        // Parallax de la cámara
        camera.position.x += (mouseX * 1.8 - camera.position.x) * 0.03;
        camera.position.y += (mouseY * 1.5 - camera.position.y) * 0.03;
        camera.lookAt(scene.position);

        renderer.render(scene, camera);
    }

    animate();

    window.addEventListener('resize', () => {
        camera.aspect = window.innerWidth / window.innerHeight;
        camera.updateProjectionMatrix();
        renderer.setSize(window.innerWidth, window.innerHeight);
    });
}

// ==========================================================================
// CONTROL DEL SLIDER DE HÉROE (INICIO)
// ==========================================================================
let currentHeroSlide = 0;
let heroInterval = null;

function initHeroSlider() {
    const slides = document.querySelectorAll(".hero-slide");
    const dots = document.querySelectorAll(".hero-dot");
    if (slides.length === 0) return;

    // Iniciar con diapositiva aleatoria para dinamismo de entrada
    currentHeroSlide = Math.floor(Math.random() * slides.length);
    showHeroSlide(currentHeroSlide);

    startHeroInterval();
}

function showHeroSlide(index) {
    const slides = document.querySelectorAll(".hero-slide");
    const dots = document.querySelectorAll(".hero-dot");
    if (slides.length === 0) return;

    if (index >= slides.length) currentHeroSlide = 0;
    else if (index < 0) currentHeroSlide = slides.length - 1;
    else currentHeroSlide = index;

    slides.forEach((slide, i) => {
        if (i === currentHeroSlide) {
            slide.classList.add("active");
        } else {
            slide.classList.remove("active");
        }
    });

    dots.forEach((dot, i) => {
        if (i === currentHeroSlide) {
            dot.classList.add("active");
        } else {
            dot.classList.remove("active");
        }
    });
}

function setHeroSlide(index) {
    showHeroSlide(index);
    resetHeroInterval();
}

function startHeroInterval() {
    if (heroInterval) clearInterval(heroInterval);
    heroInterval = setInterval(() => {
        showHeroSlide(currentHeroSlide + 1);
    }, 8500); // Rotación automática cada 8.5 segundos
}

function resetHeroInterval() {
    clearInterval(heroInterval);
    startHeroInterval();
}

// Inicializar sliders y widgets de accesibilidad en la carga de la página
document.addEventListener("DOMContentLoaded", () => {
    initHeroSlider();
    initAccessibilityUI();
});

// ==========================================================================
// MÓDULO DE ACCESIBILIDAD Y TEMAS (A11Y)
// ==========================================================================
let ttsActive = false;
let ttsUtterance = null;
let isMycelium3DEnabled = true;

function initAccessibilityUI() {
    if (document.getElementById("a11y-widget-bubble")) return;

    // Crear Burbuja de Accesibilidad (Esquina Inferior Izquierda)
    const bubble = document.createElement("div");
    bubble.id = "a11y-widget-bubble";
    bubble.style.cssText = "position: fixed; bottom: 2rem; left: 2rem; width: 60px; height: 60px; background: #2b4c7e; color: white; border-radius: 50%; display: flex; align-items: center; justify-content: center; cursor: pointer; box-shadow: 0 8px 24px rgba(0,0,0,0.4); z-index: 999; transition: transform 0.3s ease;";
    bubble.innerHTML = `<span class="material-symbols-outlined" style="font-size: 2.1rem; color: white; display: flex; align-items: center; justify-content: center;">accessibility_new</span>`;
    
    bubble.addEventListener("mouseenter", () => bubble.style.transform = 'scale(1.06)');
    bubble.addEventListener("mouseleave", () => bubble.style.transform = 'scale(1)');
    bubble.addEventListener("click", toggleAccessibilityPanel);

    // Crear Panel de Accesibilidad
    const panel = document.createElement("div");
    panel.id = "a11y-panel";
    panel.className = "a11y-panel";
    panel.innerHTML = `
        <div class="a11y-header">
            <span class="a11y-title">Accesibilidad y Temas</span>
            <button class="a11y-close" onclick="toggleAccessibilityPanel()" style="background:none; border:none; color:var(--text-muted); cursor:pointer;">
                <span class="material-symbols-outlined" style="font-size: 1.2rem;">close</span>
            </button>
        </div>
        
        <!-- Tema Claro / Oscuro -->
        <div class="a11y-option">
            <span>Tema visual:</span>
            <div class="a11y-btn-group">
                <button class="a11y-btn" id="theme-btn-dark" onclick="setA11yTheme('dark')">Oscuro</button>
                <button class="a11y-btn" id="theme-btn-light" onclick="setA11yTheme('light')">Claro</button>
            </div>
        </div>

        <!-- Contraste Alto -->
        <div class="a11y-option">
            <span>Contraste Alto:</span>
            <div class="a11y-btn-group">
                <button class="a11y-btn" id="contrast-btn-off" onclick="setA11yContrast(false)">Normal</button>
                <button class="a11y-btn" id="contrast-btn-on" onclick="setA11yContrast(true)">Alto</button>
            </div>
        </div>

        <!-- Ajuste de Fuente -->
        <div class="a11y-option">
            <span>Tamaño de Texto:</span>
            <div class="a11y-btn-group">
                <button class="a11y-btn" id="font-btn-sm" onclick="setA11yFontSize('sm')">A-</button>
                <button class="a11y-btn" id="font-btn-md" onclick="setA11yFontSize('md')">Normal</button>
                <button class="a11y-btn" id="font-btn-lg" onclick="setA11yFontSize('lg')">A+</button>
            </div>
        </div>

        <!-- Carga Rápida (Sin Animaciones) -->
        <div class="a11y-option">
            <span>Carga Rápida (Sin Anim.):</span>
            <div class="a11y-btn-group">
                <button class="a11y-btn" id="anim-btn-off" onclick="setA11yAnimations(true)">No</button>
                <button class="a11y-btn" id="anim-btn-on" onclick="setA11yAnimations(false)">Sí</button>
            </div>
        </div>

        <!-- Lector de Pantalla por Voz -->
        <div class="a11y-option">
            <span>Lector de Voz (TTS):</span>
            <button class="a11y-btn" id="tts-btn" onclick="toggleA11yTTS()">Activar Lector</button>
        </div>
    `;

    document.body.appendChild(bubble);
    document.body.appendChild(panel);

    // Cargar preferencias del usuario y detectar preferencias del navegador/sistema
    applySavedA11ySettings();
}

function toggleAccessibilityPanel() {
    const panel = document.getElementById("a11y-panel");
    if (panel) {
        panel.classList.toggle("active");
    }
}

function setA11yTheme(theme) {
    if (theme === "light") {
        document.body.classList.add("light-theme");
        localStorage.setItem("a11y-theme", "light");
    } else {
        document.body.classList.remove("light-theme");
        localStorage.setItem("a11y-theme", "dark");
    }
    updateActiveButtons();
}

function setA11yContrast(highContrast) {
    if (highContrast) {
        document.body.classList.add("high-contrast");
        localStorage.setItem("a11y-contrast", "true");
    } else {
        document.body.classList.remove("high-contrast");
        localStorage.setItem("a11y-contrast", "false");
    }
    updateActiveButtons();
}

function setA11yFontSize(size) {
    document.body.classList.remove("font-scale-lg", "font-scale-xl");
    if (size === "lg") {
        document.body.classList.add("font-scale-lg");
        localStorage.setItem("a11y-font-size", "lg");
    } else if (size === "xl") {
        document.body.classList.add("font-scale-xl");
        localStorage.setItem("a11y-font-size", "xl");
    } else {
        localStorage.setItem("a11y-font-size", "md");
    }
    updateActiveButtons();
}

function setA11yAnimations(enabled) {
    if (enabled) {
        document.body.classList.remove("no-animations");
        localStorage.setItem("a11y-no-animations", "false");
        isMycelium3DEnabled = true;
        
        // Re-inicializar Three.js si es necesario
        if (typeof initMycelium3D === 'function') {
            const canvasContainer = document.getElementById('canvas-container');
            if (canvasContainer && canvasContainer.children.length === 0) {
                initMycelium3D();
            }
        }
        
        // Reactivar rotaciones
        startHeroInterval();
    } else {
        document.body.classList.add("no-animations");
        localStorage.setItem("a11y-no-animations", "true");
        isMycelium3DEnabled = false;
        
        // Limpiar el lienzo Three.js para liberar CPU/GPU al 100%
        const canvasContainer = document.getElementById('canvas-container');
        if (canvasContainer) {
            canvasContainer.innerHTML = ''; 
        }
        
        // Detener los intervalos de los sliders para que queden fijos
        if (heroInterval) clearInterval(heroInterval);
    }
    updateActiveButtons();
}

function toggleA11yTTS() {
    const btn = document.getElementById("tts-btn");
    if (!btn) return;

    if (!ttsActive) {
        ttsActive = true;
        btn.textContent = "Detener Lector";
        btn.style.background = "#ff4b4b";
        btn.style.color = "white";
        
        speakPageText();
    } else {
        ttsActive = false;
        btn.textContent = "Activar Lector";
        btn.style.background = "";
        btn.style.color = "";
        
        if (window.speechSynthesis) {
            window.speechSynthesis.cancel();
        }
    }
}

function speakPageText() {
    if (!window.speechSynthesis) {
        alert("La síntesis de voz no está soportada en este navegador.");
        return;
    }
    window.speechSynthesis.cancel();

    // Recolectar texto del cuerpo principal (títulos y párrafos)
    const elements = document.querySelectorAll("h1, h2, h3, p");
    let textToSpeak = "Panel de lectura de Micelia. ";
    elements.forEach(el => {
        if (el.closest("#a11y-panel") || el.closest(".navbar")) return;
        textToSpeak += el.innerText + ". ";
    });

    ttsUtterance = new SpeechSynthesisUtterance(textToSpeak);
    ttsUtterance.lang = "es-CL";
    ttsUtterance.rate = 1.0;
    
    ttsUtterance.onend = () => {
        if (ttsActive) toggleA11yTTS();
    };

    window.speechSynthesis.speak(ttsUtterance);
}

function applySavedA11ySettings() {
    // 1. Detección automática del tema del sistema o preferencia guardada
    const savedTheme = localStorage.getItem("a11y-theme");
    const prefersLight = window.matchMedia("(prefers-color-scheme: light)").matches;

    if (savedTheme === "light" || (!savedTheme && prefersLight)) {
        document.body.classList.add("light-theme");
    } else {
        document.body.classList.remove("light-theme");
    }

    // Escuchar cambios dinámicos del sistema en tiempo real si no hay preferencia explícita guardada
    window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", (e) => {
        if (!localStorage.getItem("a11y-theme")) {
            if (e.matches) {
                document.body.classList.add("light-theme");
            } else {
                document.body.classList.remove("light-theme");
            }
            updateActiveButtons();
        }
    });

    // 2. Cargar contraste guardado
    const savedContrast = localStorage.getItem("a11y-contrast");
    if (savedContrast === "true") {
        document.body.classList.add("high-contrast");
    }

    // 3. Cargar escala de fuente guardada
    const savedFontSize = localStorage.getItem("a11y-font-size");
    if (savedFontSize === "lg") {
        document.body.classList.add("font-scale-lg");
    } else if (savedFontSize === "xl") {
        // Mapeamos xl a font-scale-xl para mayor adaptabilidad
        document.body.classList.add("font-scale-xl");
    }

    // 4. Cargar estado de animaciones y carga rápida
    const savedNoAnimations = localStorage.getItem("a11y-no-animations");
    const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (savedNoAnimations === "true" || (!savedNoAnimations && prefersReducedMotion)) {
        setA11yAnimations(false);
    } else {
        setA11yAnimations(true);
    }

    updateActiveButtons();
}

function updateActiveButtons() {
    // Resetear clases activas de botones
    document.querySelectorAll(".a11y-btn").forEach(btn => btn.classList.remove("active"));

    // Botones de Tema
    if (document.body.classList.contains("light-theme")) {
        const btn = document.getElementById("theme-btn-light");
        if (btn) btn.classList.add("active");
    } else {
        const btn = document.getElementById("theme-btn-dark");
        if (btn) btn.classList.add("active");
    }

    // Botones de Contraste
    if (document.body.classList.contains("high-contrast")) {
        const btn = document.getElementById("contrast-btn-on");
        if (btn) btn.classList.add("active");
    } else {
        const btn = document.getElementById("contrast-btn-off");
        if (btn) btn.classList.add("active");
    }

    // Botones de Letra
    if (document.body.classList.contains("font-scale-lg")) {
        const btn = document.getElementById("font-btn-lg");
        if (btn) btn.classList.add("active");
    } else if (document.body.classList.contains("font-scale-xl")) {
        const btn = document.getElementById("font-btn-lg");
        if (btn) btn.classList.add("active");
    } else {
        const btn = document.getElementById("font-btn-md");
        if (btn) btn.classList.add("active");
    }

    // Botones de Animaciones (Carga Rápida)
    if (isMycelium3DEnabled) {
        const btn = document.getElementById("anim-btn-off");
        if (btn) btn.classList.add("active");
    } else {
        const btn = document.getElementById("anim-btn-on");
        if (btn) btn.classList.add("active");
    }
}

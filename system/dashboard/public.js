// public.js - Lógica interactiva y cliente de Micelia (Carrito, Login Social, ML y Despachos)

// State global del Carrito y Usuario
let cart = [];
let catalog = []; // Productos y precios publicados por /api/store/catalog

// ==========================================================================
// SESIÓN PORTAL (JWT RS256) Y TIENDA MULTI-TENANT PÚBLICA
// ==========================================================================

function getStoreTenantId() {
    const params = new URLSearchParams(window.location.search);
    const raw = (params.get("tenant_id") || params.get("tenant") || "micelia").trim();
    return /^[a-zA-Z0-9_-]{1,100}$/.test(raw) ? raw : "micelia";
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

function customerFacingCopy(value) {
    return String(value ?? "").split(/(?<=[.!?])\s+/).filter(sentence => !/(garantizad[oa]|mismo día|en vivo|repartimos|reparto gratis)/i.test(sentence)).join(" ");
}

function renderProducts() {
    const grid = document.getElementById("products-grid");
    if (!grid) return;
    grid.innerHTML = catalog.map(p => {
        const badgeStyle = p.variant === "rosada" ? ` style="background: rgba(220, 80, 120, 0.15); color: #84243d; border-color: rgba(220, 80, 120, 0.3);"` : "";
        const b2b = p.variant === "b2b" ? " B2B" : "";
        return `
            <div class="product-card${b2b}">
                ${p.badge ? `<div class="product-badge${b2b}"${badgeStyle}>${escapeHtml(p.badge)}</div>` : ""}
                <div class="product-image">
                    <img src="${escapeHtml(p.image)}" alt="${escapeHtml(p.alt)}">
                </div>
                <h3>${escapeHtml(p.title)}</h3>
                <p style="font-size: 0.85rem; color: var(--bg-dark-forest); font-weight: 600; margin-bottom: 0.5rem; font-family: var(--font-display);">${escapeHtml(customerFacingCopy(p.highlight))}</p>
                <p class="price">${formatClp(p.price)}${p.unit ? ` <small>/${escapeHtml(p.unit)}</small>` : ""}</p>
                <p class="desc">${escapeHtml(customerFacingCopy(p.description))}</p>
                <button class="btn ${p.variant === "b2b" ? "btn-secondary" : "btn-primary"} add-to-cart-btn" data-id="${escapeHtml(p.id)}">${escapeHtml(p.button)}</button>
            </div>
        `;
    }).join("");
}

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

    const menuToggle = document.getElementById("mobile-menu-toggle");
    const primaryNavigation = document.getElementById("primary-navigation");
    const setMenuOpen = (open) => {
        if (!menuToggle || !primaryNavigation) return;
        menuToggle.setAttribute("aria-expanded", String(open));
        menuToggle.setAttribute("aria-label", open ? "Cerrar menú" : "Abrir menú");
        primaryNavigation.classList.toggle("open", open);
    };
    menuToggle?.addEventListener("click", () => setMenuOpen(menuToggle.getAttribute("aria-expanded") !== "true"));
    primaryNavigation?.querySelectorAll("a").forEach(link => link.addEventListener("click", () => setMenuOpen(false)));
    document.addEventListener("keydown", event => { if (event.key === "Escape") setMenuOpen(false); });
    document.getElementById("track-order-btn")?.addEventListener("click", () => document.getElementById("tracking-modal")?.classList.add("open"));

    // Referencias DOM
    const openCartBtn = document.getElementById("open-cart-btn");
    const closeCartBtn = document.getElementById("close-cart-btn");
    const cartSidebar = document.getElementById("cart-sidebar");
    const cartBackdrop = document.getElementById("cart-backdrop");
    const checkoutBtn = document.getElementById("checkout-btn");
    
    const checkoutModal = document.getElementById("checkout-modal");
    const checkoutForm = document.getElementById("checkout-form");
    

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
                    <div style="font-family: monospace; font-size: 0.75rem; word-break: break-all; margin-top: 0.4rem;">Firma: ${escapeHtml(order.signature)}</div>
                `;
            } catch (_) {
                resultBox.innerHTML = `<span style="color:#f87171;">Error consultando estado del pedido.</span>`;
            }
        });
    }

    // Inicializar pestaña por defecto de estilos de vida si existe la sección
    if (document.getElementById("lifestyle-content-card")) {
        switchLifestyle('deportistas');
    }
});

function closeTrackingModal() {
    document.getElementById("tracking-modal")?.classList.remove("open");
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
    bubble.setAttribute("role", "button");
    bubble.setAttribute("tabindex", "0");
    bubble.setAttribute("aria-label", "Abrir opciones de accesibilidad");
    bubble.style.cssText = "position: fixed; bottom: 2rem; left: 2rem; width: 60px; height: 60px; background: #2b4c7e; color: white; border-radius: 50%; display: flex; align-items: center; justify-content: center; cursor: pointer; box-shadow: 0 8px 24px rgba(0,0,0,0.4); z-index: 999; transition: transform 0.3s ease;";
    bubble.innerHTML = `<span class="material-symbols-outlined" style="font-size: 2.1rem; color: white; display: flex; align-items: center; justify-content: center;">accessibility_new</span>`;
    
    bubble.addEventListener("mouseenter", () => bubble.style.transform = 'scale(1.06)');
    bubble.addEventListener("mouseleave", () => bubble.style.transform = 'scale(1)');
    bubble.addEventListener("click", toggleAccessibilityPanel);
    bubble.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            toggleAccessibilityPanel();
        }
    });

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

    const main = document.getElementById("main-content");
    if (!main) return;
    main.appendChild(bubble);
    main.appendChild(panel);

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

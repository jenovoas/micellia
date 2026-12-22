#!/usr/bin/env node
/**
 * Prueba de regresión XSS para system/dashboard/app.js.
 *
 * Carga app.js en un DOM mínimo simulado (sin dependencias externas) y verifica
 * que los datos de sesión, pedidos, tareas y logs con payloads HTML se insertan
 * como texto mediante APIs DOM seguras, nunca como HTML.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const appPath = new URL('../app.js', import.meta.url);
const source = await readFile(appPath, 'utf8');

for (const pattern of [
    /\.innerHTML\s*=/,
    /\.outerHTML\s*=/,
    /insertAdjacentHTML\s*\(/,
    /document\.write\s*\(/,
    /\beval\s*\(/,
    /new\s+Function\s*\(/,
]) {
    assert.equal(pattern.test(source), false, `app.js no debe usar ${pattern}`);
}

const PAYLOAD = '<img src=x onerror="window.__xss=1">&"\'';
const TASKS_STORAGE_KEY = 'micelia_tasks_v2';

let innerHTMLWrites = 0;
const createdElements = [];

class FakeTextNode {
    constructor(data) {
        this.nodeType = 3;
        this.data = String(data);
        this.parentNode = null;
    }

    get textContent() {
        return this.data;
    }

    set textContent(value) {
        this.data = String(value ?? '');
    }
}

class FakeElement {
    constructor(tagName, id = '') {
        this.nodeType = 1;
        this.tagName = String(tagName).toUpperCase();
        this.id = id;
        this.parentNode = null;
        this.childNodes = [];
        this._classes = new Set();
        this._listeners = new Map();
        this._innerHTML = '';
        this.style = { cssText: '' };
        this.dataset = {};
        this.attributes = {};
        this.colSpan = 1;
        this.value = '';
        this.selected = false;

        this.classList = {
            add: (...names) => names.forEach(name => this._classes.add(name)),
            remove: (...names) => names.forEach(name => this._classes.delete(name)),
            contains: name => this._classes.has(name),
        };

        createdElements.push(this);
    }

    get className() {
        return [...this._classes].join(' ');
    }

    set className(value) {
        this._classes = new Set(String(value ?? '').split(/\s+/).filter(Boolean));
    }

    get children() {
        return this.childNodes.filter(node => node.nodeType === 1);
    }

    get textContent() {
        return this.childNodes.map(node => node.textContent).join('');
    }

    set textContent(value) {
        this.childNodes = [];
        const text = String(value ?? '');
        if (text !== '') this.appendChild(new FakeTextNode(text));
    }

    get innerHTML() {
        return this._innerHTML;
    }

    set innerHTML(value) {
        innerHTMLWrites += 1;
        this._innerHTML = String(value);
    }

    appendChild(node) {
        const child = typeof node === 'string' ? new FakeTextNode(node) : node;
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
    }

    append(...nodes) {
        nodes.forEach(node => this.appendChild(node));
    }

    replaceChildren(...nodes) {
        this.childNodes = [];
        this.append(...nodes);
    }

    addEventListener(type, listener) {
        if (!this._listeners.has(type)) this._listeners.set(type, []);
        this._listeners.get(type).push(listener);
    }

    dispatchEvent(type, event = {}) {
        const listeners = this._listeners.get(type) || [];
        return Promise.all(listeners.map(listener => listener({
            target: this,
            preventDefault() {},
            ...event,
        })));
    }

    setAttribute(name, value) {
        this.attributes[name] = String(value);
        if (name.startsWith('on')) this[name] = value;
    }
}

const elementsById = new Map();
const elementsBySelector = new Map();

function getElementById(id) {
    if (!elementsById.has(id)) elementsById.set(id, new FakeElement('div', id));
    return elementsById.get(id);
}

function querySelector(selector) {
    if (!elementsBySelector.has(selector)) elementsBySelector.set(selector, new FakeElement('div'));
    return elementsBySelector.get(selector);
}

const timelineSteps = Array.from({ length: 6 }, () => new FakeElement('div'));

const document = {
    getElementById,
    querySelector,
    querySelectorAll(selector) {
        if (selector === '.timeline-step') return timelineSteps;
        return [];
    },
    createElement(tagName) {
        return new FakeElement(tagName);
    },
    createTextNode(data) {
        return new FakeTextNode(data);
    },
    addEventListener() {},
};

function createStorage() {
    const values = new Map();
    return {
        getItem(key) { return values.has(key) ? values.get(key) : null; },
        setItem(key, value) { values.set(key, String(value)); },
        removeItem(key) { values.delete(key); },
        clear() { values.clear(); },
    };
}

const sessionPayload = {
    sub: PAYLOAD,
    email: PAYLOAD,
    tenant_id: PAYLOAD,
    role: PAYLOAD,
    profile: PAYLOAD,
};

const orderPayload = {
    id: `7${PAYLOAD}`,
    timestamp: '2026-12-22T12:00:00Z',
    customer_name: PAYLOAD,
    customer_email: PAYLOAD,
    items: PAYLOAD,
    total_amount: 12345,
    signature: PAYLOAD,
    status: 'Procesando',
};

const taskPayloads = [
    { id: 1, desc: PAYLOAD, assignee: PAYLOAD, priority: PAYLOAD, status: 'Iniciada' },
    { id: 2, desc: PAYLOAD, assignee: 'otro@micelia.cl', priority: 'Alta', status: PAYLOAD },
];

const fetchCalls = [];

function jsonResponse(body, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async json() { return body; },
    };
}

async function fakeFetch(url, options = {}) {
    fetchCalls.push({ url, options });
    if (url === '/api/auth/session') return jsonResponse(sessionPayload);
    if (url === '/api/truthsync/verify') {
        return jsonResponse({ chain_valid: true, tenant_id: PAYLOAD, ledger_entries: 1, orders_count: 1 });
    }
    if (url === '/api/orders') return jsonResponse([orderPayload]);
    if (url === '/api/orders/status') return jsonResponse({ status: 'success' });
    return jsonResponse({}, 404);
}

class FakeWebSocket {
    static OPEN = 1;

    constructor(url) {
        this.url = url;
        this.readyState = FakeWebSocket.OPEN;
        this.sent = [];
    }

    send(data) { this.sent.push(data); }
    close() { this.readyState = 3; }
}

const localStorage = createStorage();
localStorage.setItem(TASKS_STORAGE_KEY, JSON.stringify(taskPayloads));

const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URLSearchParams,
    document,
    localStorage,
    sessionStorage: createStorage(),
    fetch: fakeFetch,
    WebSocket: FakeWebSocket,
    alert() {},
    location: { protocol: 'http:', host: 'localhost', search: '', href: '' },
};
sandbox.window = sandbox;
sandbox.self = sandbox;
sandbox.top = sandbox;
sandbox.globalThis = sandbox;

const context = vm.createContext(sandbox);
vm.runInContext(source, context, { filename: 'app.js' });

// Esperar a initAuthenticatedSession() y verifyTruthSyncStatus().
await new Promise(resolve => setTimeout(resolve, 20));

const subtitle = querySelector('.subtitle');
const subtitleStrong = subtitle.children.find(child => child.tagName === 'STRONG');
assert.ok(subtitleStrong, 'El subtítulo debe conservar el elemento <strong>');
assert.equal(subtitleStrong.textContent, PAYLOAD);
assert.ok(subtitle.textContent.includes(PAYLOAD));
assert.ok(subtitle.textContent.includes('Protocolo Yatra S60'));

sandbox.loadAndRenderUsers();
const usersBody = getElementById('users-table-body');
assert.equal(usersBody.children.length, 1);
assert.equal(usersBody.children[0].children.length, 4);
assert.equal(usersBody.children[0].children[0].textContent, PAYLOAD);
assert.equal(usersBody.children[0].children[1].textContent, PAYLOAD);
assert.equal(usersBody.children[0].children[2].textContent, PAYLOAD);
assert.ok(usersBody.children[0].children[3].textContent.includes(PAYLOAD));

await vm.runInContext('loadAdminOrders()', context);
const ordersBody = getElementById('admin-orders-table-body');
assert.equal(ordersBody.children.length, 1);
const orderRow = ordersBody.children[0];
assert.equal(orderRow.children.length, 7);
assert.ok(orderRow.textContent.includes(PAYLOAD));
const orderSelect = orderRow.children[5].children[0];
assert.equal(orderSelect.tagName, 'SELECT');
assert.equal(orderSelect.children.length, 5);
assert.deepEqual(
    orderSelect.children.filter(option => option.selected).map(option => option.value),
    ['Procesando']
);
orderSelect.value = 'Entregado';
await orderSelect.dispatchEvent('change');
await new Promise(resolve => setTimeout(resolve, 10));
const statusCall = fetchCalls.find(call => call.url === '/api/orders/status');
assert.ok(statusCall, 'Cambiar el estado del pedido debe invocar /api/orders/status');
assert.equal(statusCall.options.method, 'PUT');
const statusBody = JSON.parse(statusCall.options.body);
assert.equal(statusBody.order_id, orderPayload.id);
assert.equal(statusBody.new_status, 'Entregado');

vm.runInContext('loadAndRenderTasks()', context);
const tasksBody = getElementById('tasks-table-body');
assert.equal(tasksBody.children.length, 2);
const ownTaskRow = tasksBody.children[0];
assert.equal(ownTaskRow.children.length, 6);
assert.ok(ownTaskRow.textContent.includes(PAYLOAD));
const taskSelect = ownTaskRow.children[4].children[0];
assert.equal(taskSelect.tagName, 'SELECT');
assert.equal(taskSelect.children.length, 3);
assert.deepEqual(
    taskSelect.children.filter(option => option.selected).map(option => option.value),
    ['Iniciada']
);
const otherTaskRow = tasksBody.children[1];
assert.equal(otherTaskRow.children[4].children[0].tagName, 'SPAN');
assert.equal(otherTaskRow.children[4].children[0].textContent, PAYLOAD);

taskSelect.value = 'Completada';
await taskSelect.dispatchEvent('change');
assert.equal(getElementById('tasks-table-body').children[0].children[4].children[0].children
    .filter(option => option.selected).map(option => option.value)[0], 'Completada');

vm.runInContext(
    `addLog('obs', 'info', ${JSON.stringify(PAYLOAD)})`,
    context
);
const logViewport = getElementById('log-viewport');
assert.ok(logViewport.textContent.includes(PAYLOAD));

vm.runInContext(
    'updateSensors({ temp_raw: 20 * 216000, hum_raw: 90 * 216000, co2_raw: 800 * 216000 })',
    context
);
assert.equal(getElementById('temp-float').textContent, '20.00 °C');
assert.equal(getElementById('hum-float').textContent, '90.00 %');
assert.equal(getElementById('co2-float').textContent, '800 ppm');

assert.equal(innerHTMLWrites, 0, 'app.js no debe asignar innerHTML');
assert.equal(createdElements.some(element => element.tagName === 'IMG'), false);
assert.equal(createdElements.some(element => element.attributes.onerror), false);
assert.equal(sandbox.__xss, undefined);

console.log('OK: regresión XSS y renderizado del dashboard verificados');

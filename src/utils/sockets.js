import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { redis } from './redis.mjs';
import { corsOptions } from './corsOptions.js';
import { verifyAccessToken } from './tokens.mjs';

let io = null;

/**
 * Live updates over Socket.IO, in three rooms:
 *  - `admin`: signed-in staff (new orders, orders moving, returns, messages, reviews).
 *  - `customer:<id>`: one signed-in shopper (their own orders and returns).
 *  - `shop`: anyone on the storefront, with no token. This room only ever
 *    hears which part of the shop changed (`shop:changed { scopes }`), never
 *    any data, so it is safe to leave open; the browser reads the new data
 *    through the public API as usual.
 * A token that is sent must be valid: an expired one is refused, so the
 * client knows to renew it rather than sit in the public room.
 * The Redis adapter carries each event to every PM2 process, so it reaches a
 * browser whichever process it is connected to.
 * @param {import('http').Server} server
 * @param {import('express').Application} app
 * @returns {Promise<Server>}
 */
export const setupSocketIO = async (server, app) => {
    const pub = redis.duplicate();
    const sub = redis.duplicate();
    // Without a listener, a Redis outage would crash the process; the main client already logs it.
    for (const client of [pub, sub]) client.on('error', () => {});
    await Promise.all([pub.connect(), sub.connect()]);
    io = new Server(server, {
        cors: { origin: corsOptions.origin, credentials: corsOptions.credentials },
        adapter: createAdapter(pub, sub),
    });

    // The token is checked once, when the socket connects; a token that expires later keeps the socket until it drops.
    io.use((socket, next) => {
        const token = socket.handshake.auth?.token;
        if (!token) {
            socket.data.realm = 'shop';
            return next();
        }
        const payload = verifyAccessToken(token);
        if (!payload?.id || !['admin', 'customer'].includes(payload.realm)) return next(new Error('Sign in first.'));
        socket.data.realm = payload.realm;
        socket.data.id = payload.id;
        next();
    });

    io.on('connection', (socket) => {
        const { realm, id } = socket.data;
        socket.join(realm === 'admin' ? 'admin' : realm === 'customer' ? `customer:${id}` : 'shop');
    });

    app.set('io', io);
    return io;
};

/** Tell every signed-in admin something happened (a new order, say). Quietly does nothing before start-up. */
export const toAdmins = (event, payload) => io?.to('admin').emit(event, payload);

/** Tell one shopper about their own order or return. */
export const toCustomer = (customerId, event, payload) => {
    if (customerId) io?.to(`customer:${customerId}`).emit(event, payload);
};

/** An order moved (status, payment, cancel, refund, a note): staff lists refresh, and so does the shopper's own order. */
export const orderChanged = (order) => {
    const payload = { id: order.id, ref: order.ref, status: order.status };
    toAdmins('order:updated', payload);
    toCustomer(order.customerId, 'order:updated', payload);
};

/** A return was opened or moved on: staff see it, and the shopper who asked does too. */
export const returnChanged = (ret, event = 'return:updated') => {
    const payload = { id: ret.id, orderId: ret.orderId, status: ret.status };
    toAdmins(event, payload);
    toCustomer(ret.customerId, 'return:updated', payload);
};

/* The storefront */

// `catalog`: products, stock, categories, colours, sizes, filters, reviews, the size chart.
// `content`: settings, delivery, payment methods, the home page, offers, page text, the menu.
const SHOP_SCOPES = new Set(['catalog', 'content']);
const BATCH_MS = 1_000;
let pending = new Set();
let flush = null;

/**
 * Tell every open storefront that part of the shop changed, so it reads it
 * again. Changes inside one second go out as one event: an order that takes
 * five sizes off the shelf is one refresh, not five.
 */
export const shopChanged = (...scopes) => {
    if (!io) return;
    for (const scope of scopes) if (SHOP_SCOPES.has(scope)) pending.add(scope);
    if (flush || !pending.size) return;
    flush = setTimeout(() => {
        io.to('shop').emit('shop:changed', { scopes: [...pending] });
        pending = new Set();
        flush = null;
    }, BATCH_MS);
    flush.unref?.();
};

/** Router middleware: once a write (anything but GET) succeeds, the storefront is told what changed. */
export const announcesShopChange = (...scopes) => (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.on('finish', () => {
            if (res.statusCode < 400) shopChanged(...scopes);
        });
    }
    next();
};

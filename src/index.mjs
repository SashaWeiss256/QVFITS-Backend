import express from "express";
import http from 'http';
import { env } from './env.mjs';
import customizeApp from './app.mjs';
import { setupSocketIO } from './utils/sockets.js';
import { ensureSystemRoles } from './utils/permissions.mjs';
import { ensurePaymentMethods } from './services/shop/paymentMethods.mjs';
import { ensureCategoryLists } from './services/catalog/categories.mjs';
import { connectRedis } from './utils/redis.mjs';
import { startScheduler } from './jobs/scheduler.mjs';
import { startEmailWorker } from './services/emails/queue.mjs';
import { isMailConfigured, mailRoute } from './services/emails/zohoMail.js';
import { isNewsletterMailConfigured } from './services/emails/brevo.mjs';

const app = express();


app.start = async () => {
    console.log("Starting server...");
    const signals = ['SIGINT', 'SIGTERM', 'SIGQUIT'];
    signals.forEach(signal => {
        process.on(signal, () => {
            console.log(`Received ${signal}, shutting down...`);
            process.exit();
        });
    });

    const port = env.PORT;
    app.set('port', port);
    // The rate limiters keep their counters in Redis, so it must be reachable before the app is built.
    await connectRedis();
    customizeApp(app);

    // Owner, Manager and Staff must exist before anyone can be invited to one.
    await ensureSystemRoles();
    // Checkout's ways to pay (MTN, Airtel, card, WhatsApp) must exist for the admin to switch on.
    await ensurePaymentMethods();
    // A piece can sit in several categories; products saved before that get their list.
    await ensureCategoryLists();



    const server = http.createServer(app);

    await setupSocketIO(server, app);

    server.on("error", (error) => {
        if (error.syscall !== 'listen') {
            throw error;
        }
        console.error('Failed to start server', error);
        process.exit(1);
    });

    server.on("listening", () => {
        const addr = server.address();
        const bind =
            typeof addr === 'string' ? `pipe ${addr}` : `port ${addr?.port}`;
        console.log(`Server listening on ${bind}`);
        console.info('Server started ✅');

        // Background tasks: unpaid orders expire, scheduled campaigns go out.
        startScheduler();

        // Emails go out through ZeptoMail (or Zoho SMTP) once one is set up; until then they wait in the Outbox.
        startEmailWorker();
        console.info(isMailConfigured() ? `Email: sending through ${mailRoute() === 'zeptomail' ? 'ZeptoMail' : 'Zoho SMTP'}` : 'Email: no ZeptoMail token or Zoho mailbox set up, so emails stay in the Outbox');
        console.info(isNewsletterMailConfigured() ? 'Newsletter: sending through Brevo' : 'Newsletter: no BREVO_API_KEY, so welcome emails and campaigns are held in the Outbox');
    });

    if (env.NODE_ENV !== 'test') {
        server.listen(port);
    }
}

Promise.resolve(true).then(app.start).catch((err) => {
    console.error(err);
    setTimeout(() => {
        process.exit(1);
    }, 1000);
});

export default app;



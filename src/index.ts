import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { createServer } from 'node:http';

import authRoutes from './routes/auth.routes';
import userRoutes from './routes/user.routes';
import playerRoutes from './routes/player.routes';
import adminRoutes from './routes/admin.routes';
import gameRoutes from './routes/game.routes';

import { getClientOrigin } from './config/session';
import { browserCors, protectBrowserWrites } from './middleware/browser.middleware';
import { SessionModel } from './models/Session.model';
import { AvatarCleanupModel } from './models/AvatarCleanup.model';
import { connectDB } from './config/db';
import { UserModel } from './models/User.model';
import { gameClockService } from './services/gameClock.service';
import { botWorkerService } from './services/botWorker.service';
import { botQueueService } from './services/botQueue.service';
import { initSocket } from './socket/socket';
import { avatarCleanupService } from './services/avatarCleanup.service';

const app = express();
const server = createServer(app);

app.use((_, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
});
const clientOrigin = getClientOrigin();
app.use(browserCors(clientOrigin));
app.use(protectBrowserWrites(clientOrigin));
app.use(express.json());

app.use('/uploads', express.static(path.join(process.cwd(), 'uploads')));

app.use('/auth', authRoutes);
app.use('/users', userRoutes);
app.use('/players', playerRoutes);
app.use('/admin', adminRoutes);
app.use('/game', gameRoutes);

app.get('/', (_, res) => {
    res.json({
        message: 'Server works',
    });
});

async function start() {
    try {
        await connectDB();
        await Promise.all([UserModel.init(), SessionModel.init(), AvatarCleanupModel.init()]);

        initSocket(server, clientOrigin);

        const PORT = process.env.PORT || 3000;
        server.listen(PORT, () => {
            console.log(`SERVER STARTED ON PORT ${PORT}`);

            gameClockService.start();
            botWorkerService.start();
            botQueueService.start();
            avatarCleanupService.start();
        });

    } catch (error) {
        console.log('SERVER START FAILED:', error);
        process.exit(1);
    }
}

start();

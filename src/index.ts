import 'dotenv/config';
import express from 'express';
import cookieParser from 'cookie-parser';
import path from 'path';
import { createServer } from 'http';
import { loadConfig } from './config';
import { createAuthMiddleware } from './auth/authMiddleware';
import { createSessionRoutes, createAuthRoutes, createChatRoutes, createTunnelRoutes } from './api';
import { PtyManager } from './claude';
import { WSManager } from './websocket/server';
import { NgrokManager } from './tunnel/ngrokManager';
import { SessionManager } from './sessions';

const config = loadConfig();
const app = express();
const server = createServer(app);
const ptyManager = new PtyManager(config);

// Initialize SessionManager and load persisted sessions
const sessionManager = new SessionManager(config);
sessionManager.init();  // Fire and forget, errors are logged internally

// Initialize WebSocket manager
const wsManager = new WSManager(server, ptyManager, config.auth.token || '');

// Initialize Ngrok manager
const ngrokManager = new NgrokManager(config);

// Middleware
app.use(express.json());
app.use(cookieParser());

// Serve static files
const staticPath = path.join(__dirname, 'web', 'static');
app.use(express.static(staticPath));

// Auth middleware
const authMiddleware = createAuthMiddleware(config);
app.use('/api', authMiddleware);

// Routes
app.use('/api/auth', createAuthRoutes(config));
app.use('/api/sessions', createSessionRoutes(config));
app.use('/api/chat', createChatRoutes(config, ptyManager, wsManager, sessionManager));
app.use('/api/tunnel', createTunnelRoutes(config, ngrokManager));

// Start server
server.listen(config.port, config.host, () => {
  console.log(`Claude Code Remote Control Server`);
  console.log(`Running on http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`);
  console.log(`Claude config dir: ${config.claude.configDir}`);
});
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const ADMIN_CODE = process.env.ADMIN_PASSWORD || '5258';
const VOYANTE_NAME = process.env.VOYANTE_NAME || 'Lune claire Sarah';

const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'sessions.json');

function loadSessions() {
  try {
    if (!fs.existsSync(DATA_FILE)) return {};
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};

    // Au démarrage, personne n'est connecté en temps réel tant qu'un socket ne se reconnecte pas
    Object.values(parsed).forEach((s) => {
      s.online = false;
      if (!Array.isArray(s.messages)) s.messages = [];
      if (!s.lastActivity) s.lastActivity = 0;
      if (typeof s.unreadCount !== 'number') s.unreadCount = 0;
      if (typeof s.unreadPreview !== 'string') s.unreadPreview = '';
    });
    return parsed;
  } catch {
    return {};
  }
}

let saveTimer = null;
function saveSessions() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmpFile = `${DATA_FILE}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(sessions, null, 2), 'utf8');
      fs.renameSync(tmpFile, DATA_FILE);
    } catch (err) {
      console.error('Erreur sauvegarde sessions:', err.message);
    }
  }, 150);
}

const sessions = loadSessions();

function getSortedSessions() {
  return Object.values(sessions).sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0));
}

function clearSessionUnread(sessionId) {
  const session = sessions[sessionId];
  if (!session) return false;
  session.unreadCount = 0;
  session.unreadPreview = '';
  saveSessions();
  return true;
}

const PUBLIQUE_DIR = path.join(__dirname, 'publique');
const PUBLIC_DIR = path.join(__dirname, 'public');
const STATIC_DIR = fs.existsSync(PUBLIQUE_DIR) ? PUBLIQUE_DIR : PUBLIC_DIR;

app.use(express.json());
app.use(express.static(STATIC_DIR));

// Vérification des messages non lus pour le bandeau de index.html
app.get('/api/unread', (req, res) => {
  const sessionId = String(req.query.sessionId || '').trim();
  const session = sessionId ? sessions[sessionId] : null;
  if (!session || !session.unreadCount) {
    return res.json({ unread: false, count: 0, preview: '' });
  }
  return res.json({
    unread: true,
    count: session.unreadCount,
    preview: session.unreadPreview || ''
  });
});

// Remise à zéro quand la cliente ouvre ou lit le chat
app.post('/api/unread/clear', (req, res) => {
  const sessionId = String(req.body?.sessionId || '').trim();
  if (sessionId) {
    clearSessionUnread(sessionId);
  }
  return res.json({ ok: true });
});

app.get('/admin', (req, res) => {
  const adminInStatic = path.join(STATIC_DIR, 'admin.html');
  const adminInRoot = path.join(__dirname, 'admin.html');
  res.sendFile(fs.existsSync(adminInRoot) ? adminInRoot : adminInStatic);
});

io.on('connection', (socket) => {
  // Reprise d'une discussion existante côté client (sans exiger de renvoyer le prénom)
  socket.on('client:resume', ({ sessionId } = {}) => {
    if (!sessionId || !sessions[sessionId]) {
      socket.emit('session:not_found');
      return;
    }

    const session = sessions[sessionId];
    socket.join(sessionId);
    socket.data.sessionId = sessionId;
    socket.data.role = 'client';
    session.online = true;
    session.lastActivity = Date.now();
    session.unreadCount = 0;
    session.unreadPreview = '';

    socket.emit('session:resumed', {
      sessionId: session.sessionId,
      name: session.name,
      formula: session.formula,
      lang: session.lang,
      messages: session.messages
    });

    io.to('admins').emit('admin:sessions_update', getSortedSessions());
    saveSessions();
  });

  // Entrée ou reconnexion client
  socket.on('client:join', ({ sessionId, name, formula, lang } = {}) => {
    if (!sessionId) return;

    const existing = sessions[sessionId];
    const cleanName = typeof name === 'string' && name.trim() ? name.trim() : existing?.name;
    if (!cleanName) return;

    socket.join(sessionId);
    socket.data.sessionId = sessionId;
    socket.data.role = 'client';

    const now = Date.now();
    if (!existing) {
      sessions[sessionId] = {
        sessionId,
        name: cleanName,
        formula: formula || 'Consultation — 70 €',
        lang: lang || 'fr',
        online: true,
        createdAt: now,
        lastActivity: now,
        unreadCount: 0,
        unreadPreview: '',
        messages: []
      };
    } else {
      existing.name = cleanName;
      existing.online = true;
      existing.lastActivity = now;
      existing.unreadCount = 0;
      existing.unreadPreview = '';
      if (formula) existing.formula = formula;
      if (lang) existing.lang = lang;
    }

    socket.emit('session:history', sessions[sessionId].messages);
    io.to('admins').emit('admin:sessions_update', getSortedSessions());
    saveSessions();
  });

  // Message client
  socket.on('client:message', ({ sessionId, text } = {}) => {
    const session = sessions[sessionId];
    if (!session || !text || !text.trim()) return;

    const now = Date.now();
    const msg = {
      sender: 'client',
      author: session.name,
      text: text.trim(),
      time: new Date(now).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
      timestamp: now
    };

    session.messages.push(msg);
    session.lastActivity = now;
    session.online = true;

    io.to(sessionId).emit('chat:message', { sessionId, msg });
    io.to('admins').emit('chat:message', { sessionId, msg });
    io.to('admins').emit('admin:sessions_update', getSortedSessions());
    saveSessions();
  });

  // Connexion admin
  socket.on('admin:join', ({ code } = {}) => {
    if (String(code || '').trim() !== ADMIN_CODE) {
      socket.emit('admin:auth_error', 'Code incorrect.');
      return;
    }

    socket.join('admins');
    socket.data.role = 'admin';
    socket.data.isAdmin = true;
    socket.emit('admin:auth_ok');
    socket.emit('admin:sessions_update', getSortedSessions());
  });

  // Réponse admin
  socket.on('admin:message', ({ sessionId, text } = {}) => {
    if (!socket.data.isAdmin) {
      socket.emit('admin:auth_error', 'Accès non autorisé.');
      return;
    }

    const session = sessions[sessionId];
    if (!session || !text || !text.trim()) return;

    const now = Date.now();
    const msg = {
      sender: 'admin',
      author: VOYANTE_NAME,
      text: text.trim(),
      time: new Date(now).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
      timestamp: now
    };

    session.messages.push(msg);
    session.lastActivity = now;

    // Si aucun socket client n'est actuellement connecté sur cette session, on garde le compteur non lu
    const roomSockets = io.sockets.adapter.rooms.get(sessionId);
    const hasOnlineClientSocket = Array.from(roomSockets || []).some((socketId) => {
      const s = io.sockets.sockets.get(socketId);
      return s && s.data?.role === 'client';
    });

    if (!hasOnlineClientSocket || !session.online) {
      session.unreadCount = (session.unreadCount || 0) + 1;
      session.unreadPreview = msg.text.slice(0, 110);
    }

    io.to(sessionId).emit('chat:message', { sessionId, msg });
    io.to('admins').emit('chat:message', { sessionId, msg });
    io.to('admins').emit('admin:sessions_update', getSortedSessions());
    saveSessions();
  });

  // Suppression manuelle d'une discussion côté admin (optionnel)
  socket.on('admin:delete_session', ({ sessionId } = {}) => {
    if (!socket.data.isAdmin) {
      socket.emit('admin:auth_error', 'Accès non autorisé.');
      return;
    }
    if (!sessionId || !sessions[sessionId]) return;

    delete sessions[sessionId];
    io.to('admins').emit('admin:sessions_update', getSortedSessions());
    saveSessions();
  });

  // Déconnexion client
  socket.on('disconnect', () => {
    if (socket.data.role === 'client' && socket.data.sessionId) {
      const session = sessions[socket.data.sessionId];
      if (session) {
        session.online = false;
        io.to('admins').emit('admin:sessions_update', getSortedSessions());
        saveSessions();
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Serveur lancé sur http://localhost:${PORT} (static: ${STATIC_DIR})`);
});

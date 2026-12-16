const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const ADMIN_CODE = process.env.ADMIN_PASSWORD || '5258';

// Sert les fichiers publics (index.html, client.html, etc.)
app.use(express.static(path.join(__dirname, 'public')));

// Route dédiée pour la page admin (hors du dossier public)
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

// Garde en mémoire les conversations en cours
const sessions = {};

io.on('connection', (socket) => {
  // Quand un client entre avec son prénom et sa formule
  socket.on('client:join', ({ sessionId, name, formula, lang }) => {
    if (!sessionId || !name) return;

    socket.join(sessionId);
    socket.data.sessionId = sessionId;
    socket.data.role = 'client';

    if (!sessions[sessionId]) {
      sessions[sessionId] = {
        sessionId,
        name: name.trim(),
        formula: formula || 'Consultation — 70 €',
        lang: lang || 'fr',
        online: true,
        messages: []
      };
    } else {
      sessions[sessionId].online = true;
      if (formula) sessions[sessionId].formula = formula;
      if (lang) sessions[sessionId].lang = lang;
    }

    socket.emit('session:history', sessions[sessionId].messages);
    io.to('admins').emit('admin:sessions_update', Object.values(sessions));
  });

  // Quand un client envoie un message
  socket.on('client:message', ({ sessionId, text }) => {
    const session = sessions[sessionId];
    if (!session || !text || !text.trim()) return;

    const msg = {
      sender: 'client',
      author: session.name,
      text: text.trim(),
      time: new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })
    };

    session.messages.push(msg);
    io.to(sessionId).emit('chat:message', { sessionId, msg });
    io.to('admins').emit('chat:message', { sessionId, msg });
    io.to('admins').emit('admin:sessions_update', Object.values(sessions));
  });

  // Quand toi (l'admin / voyant) tentes d'ouvrir ton tableau de bord
  socket.on('admin:join', ({ code } = {}) => {
    if (String(code || '').trim() !== ADMIN_CODE) {
      socket.emit('admin:auth_error', 'Code incorrect.');
      return;
    }

    socket.join('admins');
    socket.data.role = 'admin';
    socket.data.isAdmin = true;
    socket.emit('admin:auth_ok');
    socket.emit('admin:sessions_update', Object.values(sessions));
  });

  // Quand tu réponds à un client précis (vérification admin obligatoire)
  socket.on('admin:message', ({ sessionId, text } = {}) => {
    if (!socket.data.isAdmin) {
      socket.emit('admin:auth_error', 'Accès non autorisé.');
      return;
    }

    const session = sessions[sessionId];
    if (!session || !text || !text.trim()) return;

    const msg = {
      sender: 'admin',
      author: 'Voyant',
      text: text.trim(),
      time: new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })
    };

    session.messages.push(msg);
    io.to(sessionId).emit('chat:message', { sessionId, msg });
    io.to('admins').emit('chat:message', { sessionId, msg });
  });

  // Quand un client quitte ou perd la connexion
  socket.on('disconnect', () => {
    if (socket.data.role === 'client' && socket.data.sessionId) {
      const session = sessions[socket.data.sessionId];
      if (session) {
        session.online = false;
        io.to('admins').emit('admin:sessions_update', Object.values(sessions));
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Serveur lancé sur http://localhost:${PORT}`);
});
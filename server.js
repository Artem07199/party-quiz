const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

app.use(express.static(path.join(__dirname, 'public')));

// In-memory rooms storage
const rooms = new Map();

const QUESTION_DURATION_MS = 15000;

function genCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  do {
    code = '';
    for (let i = 0; i < 4; i++) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
  } while (rooms.has(code));
  return code;
}

function serializeRoom(room) {
  return {
    code: room.code,
    state: room.state,
    mode: room.mode,
    qCount: room.qCount,
    qIndex: room.qIndex,
    questions: room.questions,
    players: room.players,
    answers: room.answers,
    startedAt: room.startedAt,
    vipId: room.vipId
  };
}

function broadcastRoom(code) {
  const room = rooms.get(code);
  if (!room) return;
  io.to(code).emit('room_state', serializeRoom(room));
}

function clearRoomTimer(room) {
  if (room.timer) {
    clearTimeout(room.timer);
    room.timer = null;
  }
}

function revealRoomAnswer(code) {
  const room = rooms.get(code);
  if (!room || room.state !== 'question') return;
  clearRoomTimer(room);

  const q = room.questions[room.qIndex];
  if (!q) return;

  Object.values(room.players).forEach((p) => {
    p.lastDelta = 0;
  });

  Object.entries(room.answers).forEach(([pid, ansObj]) => {
    const player = room.players[pid];
    if (player && ansObj.choice === q.ans) {
      const elapsed = Math.min(QUESTION_DURATION_MS, Math.max(0, ansObj.ts - room.startedAt));
      const bonus = Math.round(500 * (1 - elapsed / QUESTION_DURATION_MS));
      const pts = 500 + bonus;
      player.score = (player.score || 0) + pts;
      player.lastDelta = pts;
    }
  });

  room.state = 'reveal';
  broadcastRoom(code);
}

function scheduleQuestionTimer(code) {
  const room = rooms.get(code);
  if (!room) return;
  clearRoomTimer(room);
  room.timer = setTimeout(() => {
    revealRoomAnswer(code);
  }, QUESTION_DURATION_MS + 250);
}

io.on('connection', (socket) => {
  let joinedCode = null;
  let playerId = null;

  // HOST creates room
  socket.on('create_room', (cb) => {
    const code = genCode();
    const room = {
      code,
      hostSocketId: socket.id,
      state: 'lobby',
      mode: 'mix',
      qCount: 6,
      qIndex: 0,
      questions: [],
      players: {},
      answers: {},
      startedAt: 0,
      vipId: null,
      timer: null
    };
    rooms.set(code, room);
    joinedCode = code;
    socket.join(code);
    if (cb) cb({ ok: true, room: serializeRoom(room) });
  });

  // PLAYER joins room
  socket.on('join_room', ({ code, name, avatar, id }, cb) => {
    const cleanCode = String(code || '').trim().toUpperCase();
    const cleanName = String(name || '').trim().slice(0, 14);
    const room = rooms.get(cleanCode);

    if (!room) return cb && cb({ ok: false, error: 'Комната не найдена' });
    if (!cleanName) return cb && cb({ ok: false, error: 'Введите ваше имя' });
    if (Object.keys(room.players).length >= 8 && !room.players[id]) {
      return cb && cb({ ok: false, error: 'В комнате уже максимум (8 игроков)' });
    }

    joinedCode = cleanCode;
    playerId = id || socket.id;
    socket.join(cleanCode);

    if (!room.players[playerId]) {
      room.players[playerId] = {
        id: playerId,
        name: cleanName,
        avatar: avatar || '🦊',
        score: 0,
        lastDelta: 0
      };
    } else {
      room.players[playerId].name = cleanName;
      room.players[playerId].avatar = avatar || room.players[playerId].avatar;
    }

    if (!room.vipId) room.vipId = playerId;

    broadcastRoom(cleanCode);
    io.to(room.hostSocketId).emit('sfx', 'join');
    if (cb) cb({ ok: true, room: serializeRoom(room), playerId });
  });

  // Update settings (host or VIP)
  socket.on('set_settings', ({ code, mode, qCount }) => {
    const room = rooms.get(code);
    if (!room) return;
    if (mode && ['mix', 'quiz', 'melody', 'tf'].includes(mode)) room.mode = mode;
    if (qCount && [6, 9, 12].includes(Number(qCount))) room.qCount = Number(qCount);
    broadcastRoom(code);
  });

  // Start game (host starts with prepared questions, or VIP triggers host)
  socket.on('vip_action', ({ code, action }) => {
    const room = rooms.get(code);
    if (!room) return;
    io.to(room.hostSocketId).emit('vip_command', action);
  });

  socket.on('host_start_game', ({ code, questions }) => {
    const room = rooms.get(code);
    if (!room || socket.id !== room.hostSocketId) return;
    if (!Array.isArray(questions) || questions.length === 0) return;

    Object.values(room.players).forEach((p) => {
      p.score = 0;
      p.lastDelta = 0;
    });

    room.questions = questions;
    room.qIndex = 0;
    room.answers = {};
    room.state = 'question';
    room.startedAt = Date.now();
    broadcastRoom(code);
    scheduleQuestionTimer(code);
  });

  socket.on('host_reveal', ({ code }) => {
    const room = rooms.get(code);
    if (!room || socket.id !== room.hostSocketId) return;
    revealRoomAnswer(code);
  });

  socket.on('host_leaderboard', ({ code }) => {
    const room = rooms.get(code);
    if (!room || socket.id !== room.hostSocketId) return;
    clearRoomTimer(room);
    room.state = 'leaderboard';
    broadcastRoom(code);
  });

  socket.on('host_next_question', ({ code }) => {
    const room = rooms.get(code);
    if (!room || socket.id !== room.hostSocketId) return;
    const nextIdx = room.qIndex + 1;
    if (nextIdx >= room.questions.length) {
      clearRoomTimer(room);
      room.state = 'final';
      broadcastRoom(code);
      return;
    }
    room.qIndex = nextIdx;
    room.answers = {};
    room.state = 'question';
    room.startedAt = Date.now();
    broadcastRoom(code);
    scheduleQuestionTimer(code);
  });

  socket.on('host_final', ({ code }) => {
    const room = rooms.get(code);
    if (!room || socket.id !== room.hostSocketId) return;
    clearRoomTimer(room);
    room.state = 'final';
    broadcastRoom(code);
  });

  socket.on('host_replay', ({ code }) => {
    const room = rooms.get(code);
    if (!room || socket.id !== room.hostSocketId) return;
    clearRoomTimer(room);
    room.state = 'lobby';
    room.qIndex = 0;
    room.answers = {};
    room.questions = [];
    broadcastRoom(code);
  });

  // Player submits answer
  socket.on('submit_answer', ({ code, id, choice }) => {
    const room = rooms.get(code);
    if (!room || room.state !== 'question') return;
    const pid = id || playerId;
    if (!pid || !room.players[pid] || room.answers[pid]) return;

    room.answers[pid] = { choice: Number(choice), ts: Date.now() };
    broadcastRoom(code);

    const total = Object.keys(room.players).length;
    const answered = Object.keys(room.answers).length;
    if (total > 0 && answered >= total) {
      revealRoomAnswer(code);
    }
  });

  socket.on('disconnect', () => {
    if (!joinedCode) return;
    const room = rooms.get(joinedCode);
    if (!room) return;
    // Clean up room if host closes it and keep timeout slightly generous
    if (room.hostSocketId === socket.id) {
      clearRoomTimer(room);
      rooms.delete(joinedCode);
    }
  });
});

// Healthcheck route for Render
app.get('/health', (req, res) => {
  res.json({ status: 'ok', rooms: rooms.size });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`ПАТИ-КВИЗ запущен на http://localhost:${PORT}`);
});

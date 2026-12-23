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

function resetPlayerGameStats(p) {
  p.score = 0;
  p.lastDelta = 0;
  p.fiftyFiftyUsed = false;
  p.doubleUsed = false;
  p.doubleActive = false;
  p.eliminated = [];
  p.responseTimes = [];
  p.usedDoubleOnCorrect = 0;
  p.streak = 0;
  p.maxStreak = 0;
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

  const isFinalRound = room.qIndex === room.questions.length - 1;

  Object.values(room.players).forEach((p) => {
    p.lastDelta = 0;
    const ansObj = room.answers[p.id];

    if (ansObj) {
      const elapsedMs = Math.min(QUESTION_DURATION_MS, Math.max(0, ansObj.ts - room.startedAt));
      p.responseTimes.push(elapsedMs / 1000);

      if (ansObj.choice === q.ans) {
        const bonus = Math.round(500 * (1 - elapsedMs / QUESTION_DURATION_MS));
        let pts = 500 + bonus;

        if (isFinalRound) pts *= 2;
        if (ansObj.doubled || p.doubleActive) {
          pts *= 2;
          p.usedDoubleOnCorrect = (p.usedDoubleOnCorrect || 0) + 1;
        }

        p.score = (p.score || 0) + pts;
        p.lastDelta = pts;
        p.streak = (p.streak || 0) + 1;
        if (p.streak > (p.maxStreak || 0)) p.maxStreak = p.streak;
      } else {
        p.streak = 0;
      }
    } else {
      p.streak = 0;
    }

    p.doubleActive = false;
    p.eliminated = [];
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
        avatar: avatar || 'av1'
      };
      resetPlayerGameStats(room.players[playerId]);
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
    if (mode && ['mix', 'quiz', 'tf'].includes(mode)) room.mode = mode;
    if (qCount && [6, 9, 12].includes(Number(qCount))) room.qCount = Number(qCount);
    broadcastRoom(code);
  });

  // VIP commands
  socket.on('vip_action', ({ code, action }) => {
    const room = rooms.get(code);
    if (!room) return;
    io.to(room.hostSocketId).emit('vip_command', action);
  });

  socket.on('host_start_game', ({ code, questions }) => {
    const room = rooms.get(code);
    if (!room || socket.id !== room.hostSocketId) return;
    if (!Array.isArray(questions) || questions.length === 0) return;

    Object.values(room.players).forEach(resetPlayerGameStats);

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

    Object.values(room.players).forEach((p) => {
      p.doubleActive = false;
      p.eliminated = [];
    });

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
    Object.values(room.players).forEach(resetPlayerGameStats);
    broadcastRoom(code);
  });

  // Joker: 50/50
  socket.on('use_5050', ({ code, id }) => {
    const room = rooms.get(code);
    if (!room || room.state !== 'question') return;
    const pid = id || playerId;
    const player = room.players[pid];
    const q = room.questions[room.qIndex];
    if (!player || !q || room.answers[pid] || player.fiftyFiftyUsed || q.opts.length <= 2) return;

    const wrongIndices = q.opts.map((_, i) => i).filter((i) => i !== q.ans);
    for (let i = wrongIndices.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [wrongIndices[i], wrongIndices[j]] = [wrongIndices[j], wrongIndices[i]];
    }

    player.fiftyFiftyUsed = true;
    player.eliminated = wrongIndices.slice(0, 2);
    broadcastRoom(code);
  });

  // Joker: Double (x2)
  socket.on('use_double', ({ code, id }) => {
    const room = rooms.get(code);
    if (!room || room.state !== 'question') return;
    const pid = id || playerId;
    const player = room.players[pid];
    if (!player || room.answers[pid] || player.doubleUsed) return;

    player.doubleUsed = true;
    player.doubleActive = true;
    broadcastRoom(code);
  });

  // Player submits answer
  socket.on('submit_answer', ({ code, id, choice }) => {
    const room = rooms.get(code);
    if (!room || room.state !== 'question') return;
    const pid = id || playerId;
    const player = room.players[pid];
    if (!pid || !player || room.answers[pid]) return;

    room.answers[pid] = {
      choice: Number(choice),
      ts: Date.now(),
      doubled: Boolean(player.doubleActive)
    };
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

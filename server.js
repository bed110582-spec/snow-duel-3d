const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });
app.use(express.static("public"));

const PORT = process.env.PORT || 3000;
const rooms = new Map();
const TICK_MS = 50;
const ARENA = { minX: 0.08, maxX: 0.92, minY: 0.18, maxY: 0.82 };

function code() { return crypto.randomBytes(3).toString("hex").toUpperCase(); }
function newPlayer(id, slot) {
  return {
    id, slot, x: slot === 0 ? 0.22 : 0.78, y: slot === 0 ? 0.68 : 0.32,
    score: 0, streak: 0, throws: [], ice: 0, wallUntil: 0,
    invulnerableUntil: 0, lastThrow: 0, input: { x: 0, y: 0 },
    character: slot === 0 ? "girl" : "boy"
  };
}
function snapshot(room) {
  return {
    code: room.code, mode: room.mode, status: room.status,
    winner: room.winner,
    players: [...room.players.values()].map(p => ({
      id: p.id, slot: p.slot, x: p.x, y: p.y, score: p.score,
      streak: p.streak, ice: p.ice, wallUntil: p.wallUntil,
      invulnerableUntil: p.invulnerableUntil, character: p.character
    })),
    balls: room.balls, blocks: room.blocks, walls: room.walls,
    exits: room.exits, serverTime: Date.now()
  };
}
function emitState(room) { io.to(room.code).emit("state", snapshot(room)); }
function createRoom(socket, mode) {
  let roomCode;
  do { roomCode = code(); } while (rooms.has(roomCode));
  const room = {
    code: roomCode, mode: mode === "duel" ? "duel" : "score",
    status: "waiting", winner: null, players: new Map(),
    balls: [], blocks: [], walls: [], exits: [
      {x:.2,y:.34},{x:.5,y:.24},{x:.8,y:.34}
    ], createdAt: Date.now()
  };
  room.players.set(socket.id, newPlayer(socket.id, 0));
  rooms.set(roomCode, room);
  socket.join(roomCode);
  socket.data.roomCode = roomCode;
  socket.emit("room-created", { code: roomCode, mode: room.mode });
  emitState(room);
  return room;
}
function joinRoom(socket, rawCode) {
  const room = rooms.get(String(rawCode || "").toUpperCase());
  if (!room) return socket.emit("error-message", "Комната не найдена. Проверь код приглашения.");
  if (room.players.size >= 2) return socket.emit("error-message", "В комнате уже два игрока.");
  if (room.status !== "waiting") return socket.emit("error-message", "Эта партия уже началась.");
  room.players.set(socket.id, newPlayer(socket.id, 1));
  room.status = "playing";
  socket.join(room.code);
  socket.data.roomCode = room.code;
  io.to(room.code).emit("match-start", { code: room.code, mode: room.mode });
  emitState(room);
  return room;
}
function leaveRoom(socket) {
  const roomCode = socket.data.roomCode;
  if (!roomCode) return;
  const room = rooms.get(roomCode);
  socket.leave(roomCode);
  socket.data.roomCode = null;
  if (!room) return;
  room.players.delete(socket.id);
  if (room.players.size === 0) rooms.delete(roomCode);
  else {
    room.status = "waiting";
    room.winner = null;
    room.balls = []; room.blocks = []; room.walls = [];
    io.to(roomCode).emit("opponent-left");
    emitState(room);
  }
}
function playerFor(socket) {
  const room = rooms.get(socket.data.roomCode);
  if (!room) return [null, null];
  return [room, room.players.get(socket.id) || null];
}
function rand(min,max) { return min + Math.random()*(max-min); }
function spawnBlock(room, near) {
  room.blocks.push({
    id: crypto.randomUUID(),
    x: Math.max(.12, Math.min(.88, near.x + rand(-.13,.13))),
    y: Math.max(.2, Math.min(.8, near.y + rand(-.13,.13))),
    expiresAt: Date.now()+18000
  });
}
function finish(room, winner) {
  if (room.winner) return;
  room.winner = winner.id;
  room.status = "finished";
  io.to(room.code).emit("match-finished", { winnerId: winner.id, winnerSlot: winner.slot });
  emitState(room);
}
function recordThrow(room, shooter, hit) {
  shooter.throws.push(hit);
  if (shooter.throws.length > 7) shooter.throws.shift();
  shooter.streak = hit ? shooter.streak + 1 : 0;
  if (hit) shooter.score++;
  const won = room.mode === "duel"
    ? shooter.streak >= 2
    : shooter.score >= 5;
  if (won) finish(room, shooter);
}
function buildWall(room, p) {
  p.ice = 0;
  const wall = { id: crypto.randomUUID(), ownerId: p.id, x: p.x, y: p.y, expiresAt: Date.now()+3000 };
  room.walls.push(wall);
  p.wallUntil = wall.expiresAt;
}
function tickRoom(room, now) {
  if (room.status !== "playing") return;
  const players = [...room.players.values()];
  if (players.length !== 2) return;
  for (const p of players) {
    if (p.wallUntil > now) continue;
    const mag = Math.hypot(p.input.x,p.input.y) || 1;
    const speed = 0.26;
    p.x = Math.max(ARENA.minX,Math.min(ARENA.maxX,p.x+(p.input.x/mag)*speed*(TICK_MS/1000)));
    p.y = Math.max(ARENA.minY,Math.min(ARENA.maxY,p.y+(p.input.y/mag)*speed*(TICK_MS/1000)));
  }
  for (const wall of [...room.walls]) {
    if (wall.expiresAt <= now) {
      const owner = room.players.get(wall.ownerId);
      room.walls = room.walls.filter(w=>w.id!==wall.id);
      if (owner) {
        owner.wallUntil = 0;
        const spot = room.exits[Math.floor(Math.random()*room.exits.length)];
        owner.x = spot.x; owner.y = spot.y;
        owner.invulnerableUntil = now + 650;
        io.to(room.code).emit("exit-warning", { playerId: owner.id, possible: room.exits });
      }
    }
  }
  room.blocks = room.blocks.filter(b=>b.expiresAt>now);
  for (let i=room.balls.length-1;i>=0;i--) {
    const ball=room.balls[i];
    ball.x += ball.vx*(TICK_MS/1000);
    ball.y += ball.vy*(TICK_MS/1000);
    ball.life -= TICK_MS/1000;
    const target = players.find(p=>p.id!==ball.ownerId);
    if (target && target.wallUntil<=now && target.invulnerableUntil<=now &&
        Math.hypot(ball.x-target.x,ball.y-target.y)<.043) {
      const shooter=room.players.get(ball.ownerId);
      room.balls.splice(i,1);
      if (shooter) {
        recordThrow(room,shooter,true);
        io.to(room.code).emit("hit", { shooterId: shooter.id, targetId: target.id });
      }
      if (room.winner) return;
      continue;
    }
    if (ball.life<=0 || ball.x<0 || ball.x>1 || ball.y<0 || ball.y>1) {
      room.balls.splice(i,1);
      const shooter=room.players.get(ball.ownerId);
      if (shooter) recordThrow(room,shooter,false);
      if (room.winner) return;
    }
  }
  if (now % 150 < TICK_MS) emitState(room);
}
io.on("connection", socket => {
  socket.on("create-room", ({mode}={}) => {
    leaveRoom(socket);
    createRoom(socket,mode);
  });
  socket.on("join-room", ({code: roomCode}={}) => {
    leaveRoom(socket);
    joinRoom(socket,roomCode);
  });
  socket.on("input", input => {
    const [room,p]=playerFor(socket);
    if (!room || !p || room.status!=="playing" || p.wallUntil>Date.now()) return;
    p.input = {
      x: Math.max(-1,Math.min(1,Number(input?.x)||0)),
      y: Math.max(-1,Math.min(1,Number(input?.y)||0))
    };
  });
  socket.on("throw", () => {
    const [room,p]=playerFor(socket);
    if (!room || !p || room.status!=="playing" || room.winner) return;
    const now=Date.now();
    if (p.wallUntil>now || now-p.lastThrow<550) return;
    p.lastThrow=now;
    const target=[...room.players.values()].find(q=>q.id!==p.id);
    if (!target) return;
    const dx=target.x-p.x,dy=target.y-p.y,len=Math.hypot(dx,dy)||1;
    room.balls.push({
      id:crypto.randomUUID(),ownerId:p.id,x:p.x,y:p.y,
      vx:dx/len*.72,vy:dy/len*.72,life:1.3
    });
    spawnBlock(room,target);
    io.to(room.code).emit("throw-made",{playerId:p.id});
    emitState(room);
  });
  socket.on("collect-ice", () => {
    const [room,p]=playerFor(socket);
    if (!room || !p || room.status!=="playing" || p.wallUntil>Date.now()) return;
    const idx=room.blocks.findIndex(b=>Math.hypot(b.x-p.x,b.y-p.y)<.09);
    if (idx<0) return socket.emit("notice","Подойди ближе к ледяному блоку.");
    room.blocks.splice(idx,1);
    p.ice++;
    if (p.ice>=3) buildWall(room,p);
    io.to(room.code).emit("ice-collected",{playerId:p.id,ice:p.ice});
    emitState(room);
  });
  socket.on("disconnect",()=>leaveRoom(socket));
});
setInterval(()=>{const now=Date.now();for(const room of rooms.values())tickRoom(room,now)},TICK_MS);
server.listen(PORT,()=>console.log(`SNOW DUEL server listening on ${PORT}`));

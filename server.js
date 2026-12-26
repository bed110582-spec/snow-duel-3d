const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { Server } = require('socket.io');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });
const PUBLIC = path.join(__dirname, 'public');

// Add the training button to the existing menu without changing its source file.
app.get(['/', '/index.html'], (req, res, next) => {
  fs.readFile(path.join(PUBLIC, 'index.html'), 'utf8', (err, html) => {
    if (err) return next(err);
    html = html.replace(
      '</div><div class="join">',
      '</div><button class="secondary" style="width:100%;margin:4px 0 10px" onclick="createBotRoom(\'score\')">🤖 ТРЕНИРОВКА С БОТОМ</button><div class="join">'
    );
    html = html.replace(
      "window.createRoom=mode=>socket.emit('create-room',{mode});",
      "window.createRoom=mode=>socket.emit('create-room',{mode});window.createBotRoom=mode=>socket.emit('create-bot-room',{mode});"
    );
    html = html.replace("$('enemyScore').textContent=`СОПЕРНИК · ${enemy?enemy.score:0} · 🔥 ${enemy?enemy.streak:0}`;", "$('enemyScore').textContent=`${enemy&&enemy.isBot?'БОТ':'СОПЕРНИК'} · ${enemy?enemy.score:0} · 🔥 ${enemy?enemy.streak:0}`;");
    html = html.replace("$('shareBtn').", "$('shareBtn').");
    res.type('html').send(html);
  });
});
app.use(express.static(PUBLIC));

const PORT = process.env.PORT || 3000;
const rooms = new Map();
const TICK_MS = 50;
const ARENA = { minX: .08, maxX: .92, minY: .18, maxY: .82 };
const rand = (a,b) => a + Math.random() * (b-a);
const id = () => crypto.randomUUID();
function roomCode() { return crypto.randomBytes(3).toString('hex').toUpperCase(); }
function newPlayer(pid, slot, isBot=false) {
  return { id:pid, slot, isBot, x:slot===0?.22:.78, y:slot===0?.68:.32,
    score:0, streak:0, throws:[], ice:0, wallUntil:0, invulnerableUntil:0,
    lastThrow:0, input:{x:0,y:0}, nextBotAction:Date.now()+900, character:slot===0?'girl':'boy' };
}
function snapshot(room) {
  return { code:room.code, mode:room.mode, status:room.status, winner:room.winner,
    players:[...room.players.values()].map(p=>({id:p.id,slot:p.slot,isBot:p.isBot,x:p.x,y:p.y,score:p.score,streak:p.streak,ice:p.ice,wallUntil:p.wallUntil,invulnerableUntil:p.invulnerableUntil,character:p.character})),
    balls:room.balls, blocks:room.blocks, walls:room.walls, exits:room.exits, serverTime:Date.now() };
}
function emitState(room) { io.to(room.code).emit('state',snapshot(room)); }
function makeRoom(socket, mode, withBot=false) {
  let code; do { code=roomCode(); } while(rooms.has(code));
  const room={code,mode:mode==='duel'?'duel':'score',status:withBot?'playing':'waiting',winner:null,
    players:new Map(),balls:[],blocks:[],walls:[],exits:[{x:.2,y:.34},{x:.5,y:.24},{x:.8,y:.34}],createdAt:Date.now()};
  room.players.set(socket.id,newPlayer(socket.id,0));
  if(withBot) room.players.set('BOT-'+code,newPlayer('BOT-'+code,1,true));
  rooms.set(code,room); socket.join(code); socket.data.roomCode=code;
  socket.emit(withBot?'match-start':'room-created',{code,mode:room.mode,bot:withBot});
  emitState(room); return room;
}
function joinRoom(socket, raw) {
  const room=rooms.get(String(raw||'').toUpperCase());
  if(!room)return socket.emit('error-message','Комната не найдена. Проверь код приглашения.');
  if(room.players.size>=2)return socket.emit('error-message','В комнате уже два игрока.');
  if(room.status!=='waiting')return socket.emit('error-message','Эта партия уже началась.');
  room.players.set(socket.id,newPlayer(socket.id,1)); room.status='playing'; socket.join(room.code); socket.data.roomCode=room.code;
  io.to(room.code).emit('match-start',{code:room.code,mode:room.mode}); emitState(room);
}
function leaveRoom(socket) {
  const code=socket.data.roomCode; if(!code)return;
  const room=rooms.get(code); socket.leave(code); socket.data.roomCode=null; if(!room)return;
  room.players.delete(socket.id);
  if(room.players.size===0)rooms.delete(code);
  else { room.status='waiting';room.winner=null;room.balls=[];room.blocks=[];room.walls=[];io.to(code).emit('opponent-left');emitState(room); }
}
function playerFor(socket) { const r=rooms.get(socket.data.roomCode); return [r,r&&r.players.get(socket.id)]; }
function spawnBlock(room, near) { room.blocks.push({id:id(),x:Math.max(.12,Math.min(.88,near.x+rand(-.13,.13))),y:Math.max(.2,Math.min(.8,near.y+rand(-.13,.13))),expiresAt:Date.now()+18000}); }
function finish(room,winner) { if(room.winner)return;room.winner=winner.id;room.status='finished';io.to(room.code).emit('match-finished',{winnerId:winner.id,winnerSlot:winner.slot});emitState(room); }
function recordThrow(room,shooter,hit) {
  shooter.throws.push(hit);if(shooter.throws.length>7)shooter.throws.shift();shooter.streak=hit?shooter.streak+1:0;if(hit)shooter.score++;
  if(room.mode==='duel'?shooter.streak>=2:shooter.score>=5)finish(room,shooter);
}
function buildWall(room,p) { p.ice=0;const w={id:id(),ownerId:p.id,x:p.x,y:p.y,expiresAt:Date.now()+3000};room.walls.push(w);p.wallUntil=w.expiresAt; }
function throwAt(room,p,target,now,bot=false) {
  if(!target||p.wallUntil>now||now-p.lastThrow<550)return;
  p.lastThrow=now;let dx=target.x-p.x,dy=target.y-p.y;
  if(bot){dx+=rand(-.10,.10);dy+=rand(-.10,.10);}
  const len=Math.hypot(dx,dy)||1;
  room.balls.push({id:id(),ownerId:p.id,x:p.x,y:p.y,vx:dx/len*.72,vy:dy/len*.72,life:1.3});
  spawnBlock(room,target);io.to(room.code).emit('throw-made',{playerId:p.id});
}
function botThink(room,bot,target,now) {
  if(bot.wallUntil>now)return;
  // Beginner bot: keeps moving, occasionally changes direction, and dodges nearby snowballs.
  let dx=target.x-bot.x,dy=target.y-bot.y,dist=Math.hypot(dx,dy)||1;
  let dodgeX=0,dodgeY=0;
  for(const b of room.balls){if(b.ownerId===bot.id)continue;const bx=bot.x-b.x,by=bot.y-b.y,d=Math.hypot(bx,by);if(d<.22&&d>.001){dodgeX+=bx/d*(.22-d);dodgeY+=by/d*(.22-d);}}
  const strafe=Math.sin(now/850)*.45;
  bot.input={x:Math.max(-1,Math.min(1,-dx/dist*.35+strafe+dodgeX*5)),y:Math.max(-1,Math.min(1,-dy/dist*.35+dodgeY*5))};
  if(now>=bot.nextBotAction){throwAt(room,bot,target,now,true);bot.nextBotAction=now+rand(1250,2050);}
}
function tickRoom(room,now) {
  if(room.status!=='playing')return;
  const players=[...room.players.values()];if(players.length!==2)return;
  const bot=players.find(p=>p.isBot),human=players.find(p=>!p.isBot);
  if(bot&&human)botThink(room,bot,human,now);
  for(const p of players){if(p.wallUntil>now)continue;const mag=Math.hypot(p.input.x,p.input.y)||1;const speed=p.isBot?.24:.26;p.x=Math.max(ARENA.minX,Math.min(ARENA.maxX,p.x+p.input.x/mag*speed*TICK_MS/1000));p.y=Math.max(ARENA.minY,Math.min(ARENA.maxY,p.y+p.input.y/mag*speed*TICK_MS/1000));}
  for(const w of [...room.walls])if(w.expiresAt<=now){const owner=room.players.get(w.ownerId);room.walls=room.walls.filter(x=>x.id!==w.id);if(owner){owner.wallUntil=0;const spot=room.exits[Math.floor(Math.random()*room.exits.length)];owner.x=spot.x;owner.y=spot.y;owner.invulnerableUntil=now+650;io.to(room.code).emit('exit-warning',{playerId:owner.id,possible:room.exits});}}
  room.blocks=room.blocks.filter(b=>b.expiresAt>now);
  for(let i=room.balls.length-1;i>=0;i--){const b=room.balls[i];b.x+=b.vx*TICK_MS/1000;b.y+=b.vy*TICK_MS/1000;b.life-=TICK_MS/1000;const target=players.find(p=>p.id!==b.ownerId);
    if(target&&target.wallUntil<=now&&target.invulnerableUntil<=now&&Math.hypot(b.x-target.x,b.y-target.y)<.043){const shooter=room.players.get(b.ownerId);room.balls.splice(i,1);if(shooter){recordThrow(room,shooter,true);io.to(room.code).emit('hit',{shooterId:shooter.id,targetId:target.id});}if(room.winner)return;continue;}
    if(b.life<=0||b.x<0||b.x>1||b.y<0||b.y>1){room.balls.splice(i,1);const shooter=room.players.get(b.ownerId);if(shooter)recordThrow(room,shooter,false);if(room.winner)return;}
  }
  if(now%150<TICK_MS)emitState(room);
}
io.on('connection',socket=>{
  socket.on('create-room',({mode}={})=>{leaveRoom(socket);makeRoom(socket,mode,false);});
  socket.on('create-bot-room',({mode}={})=>{leaveRoom(socket);makeRoom(socket,mode,true);});
  socket.on('join-room',({code}={})=>{leaveRoom(socket);joinRoom(socket,code);});
  socket.on('input',input=>{const [r,p]=playerFor(socket);if(!r||!p||r.status!=='playing'||p.wallUntil>Date.now())return;p.input={x:Math.max(-1,Math.min(1,Number(input?.x)||0)),y:Math.max(-1,Math.min(1,Number(input?.y)||0))};});
  socket.on('throw',()=>{const [r,p]=playerFor(socket);if(!r||!p||r.status!=='playing'||r.winner)return;throwAt(r,p,[...r.players.values()].find(q=>q.id!==p.id),Date.now());emitState(r);});
  socket.on('collect-ice',()=>{const [r,p]=playerFor(socket);if(!r||!p||r.status!=='playing'||p.wallUntil>Date.now())return;const i=r.blocks.findIndex(b=>Math.hypot(b.x-p.x,b.y-p.y)<.09);if(i<0)return socket.emit('notice','Подойди ближе к ледяному блоку.');r.blocks.splice(i,1);p.ice++;if(p.ice>=3)buildWall(r,p);io.to(r.code).emit('ice-collected',{playerId:p.id,ice:p.ice});emitState(r);});
  socket.on('disconnect',()=>leaveRoom(socket));
});
setInterval(()=>{const now=Date.now();for(const r of rooms.values())tickRoom(r,now);},TICK_MS);
server.listen(PORT,'0.0.0.0',()=>console.log(`SNOW DUEL server listening on ${PORT}`));

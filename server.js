const express = require('express');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0'; 
const MAX_FILE_MB = 100;
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);
const io = new Server(server, {
  pingInterval: 20000,
  pingTimeout: 30000,
});

const ALLOWED = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/webm': '.weba',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
};

const SERVE_TYPE = {
  '.jpg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.weba': 'audio/webm', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
};

const baseType = (m) => String(m || '').split(';')[0].trim().toLowerCase();

const storage = multer.diskStorage({
  destination: UPLOAD_DIR,
  filename: (req, file, cb) =>
    cb(null, crypto.randomBytes(16).toString('hex') + ALLOWED[baseType(file.mimetype)]),
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    if (ALLOWED[baseType(file.mimetype)]) return cb(null, true);
    cb(new Error('Only photos, videos and audio are allowed'));
  },
}).single('media');

// FIXED: Removed immutable, lowered maxAge, explicitly set Accept-Ranges
app.use('/uploads', express.static(UPLOAD_DIR, {
  maxAge: '1h',
  setHeaders: (res, filepath) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Accept-Ranges', 'bytes');
    const type = SERVE_TYPE[path.extname(filepath).toLowerCase()];
    if (type) res.setHeader('Content-Type', type);
  },
}));

app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (req, res) => res.json({ ok: true, online: [...users.values()].filter((u) => !u.offline).length }));

app.post('/upload', (req, res) => {
  upload(req, res, (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? `File too large (max ${MAX_FILE_MB} MB)`
        : err.message;
      return res.status(400).json({ error: msg });
    }
    if (!req.file) return res.status(400).json({ error: 'No file received' });

    const mime = baseType(req.file.mimetype);
    let fileType = 'image';
    if (mime.startsWith('video/')) fileType = 'video';
    if (mime.startsWith('audio/')) fileType = 'audio';

    console.log(`[upload] ${mime}, ${req.file.size} bytes -> ${req.file.filename}`);
    res.json({
      url: `/uploads/${req.file.filename}`,
      type: fileType,
      size: req.file.size,
    });
  });
});

const users = new Map();
const history = [];      
const HISTORY_LIMIT = 50;
const GRACE_MS = 8000;   

const clean = (s, n) => String(s || '').trim().slice(0, n);
const isOwnUpload = (url) => /^\/uploads\/[a-f0-9]{32}\.\w+$/.test(url);

function onlineNames() {
  return [...users.values()].filter((u) => !u.offline).map((u) => u.name);
}
function broadcastUsers() {
  io.emit('users', onlineNames());
}

io.on('connection', (socket) => {
  socket.on('join', (payload, ack) => {
    const name = typeof payload === 'object' && payload ? payload.name : payload;
    const token = clean(typeof payload === 'object' && payload ? payload.token : '', 64);
    const username = clean(name, 20);
    if (!username) return ack && ack({ ok: false, error: 'Enter a name' });

    const existing = [...users.entries()].find(([, u]) => u.name.toLowerCase() === username.toLowerCase());
    let rejoined = false;
    if (existing) {
      const [oldId, old] = existing;
      if (oldId === socket.id) {
        rejoined = true;
      } else if (token && old.token === token) {
        clearTimeout(old.timer);
        users.delete(oldId);
        rejoined = true;
      } else {
        return ack && ack({ ok: false, error: 'That name is taken' });
      }
    }

    users.set(socket.id, { name: existing && rejoined ? existing[1].name : username, token, offline: false, timer: null });
    ack && ack({ ok: true, username: users.get(socket.id).name, history, rejoined });
    if (!rejoined) socket.broadcast.emit('system', `${username} joined`);
    broadcastUsers();
  });

  socket.on('message', (data) => {
    const user = users.get(socket.id);
    if (!user) return;
    const text = clean(data && data.text, 2000);
    let media = null;
    if (data && data.media && isOwnUpload(data.media.url)) {
      media = {
        url: data.media.url,
        type: ['video', 'audio'].includes(data.media.type) ? data.media.type : 'image',
      };
    }
    if (!text && !media) return;
    const msg = { id: crypto.randomUUID(), user: user.name, text, media, time: Date.now() };
    history.push(msg);
    if (history.length > HISTORY_LIMIT) history.shift();
    io.emit('message', msg);
  });

  socket.on('typing', (isTyping) => {
    const user = users.get(socket.id);
    if (user) socket.broadcast.emit('typing', { user: user.name, isTyping: !!isTyping });
  });

  socket.on('disconnect', () => {
    const user = users.get(socket.id);
    if (!user) return;
    user.offline = true;
    io.emit('typing', { user: user.name, isTyping: false });
    broadcastUsers();
    user.timer = setTimeout(() => {
      if (users.get(socket.id) === user) {
        users.delete(socket.id);
        io.emit('system', `${user.name} left`);
        broadcastUsers();
      }
    }, GRACE_MS);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Chat running at http://localhost:${PORT}`);
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) console.log(`  same Wi-Fi/LAN:  http://${a.address}:${PORT}`);
    }
  }
});